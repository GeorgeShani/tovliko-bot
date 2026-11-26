import { GatewayError } from '@/modules/dashboards/chat-gateway.js';

/** The two Telegram operations streaming needs; implemented over ChatGateway. */
export interface StreamTransport {
  send(text: string): Promise<number>;
  edit(messageId: number, text: string): Promise<void>;
}

export interface StreamWriterOptions {
  /** Minimum time between edits (Telegram limits edits per chat). */
  throttleMs?: number;
  /** Do not edit for tiny changes. */
  minDelta?: number;
  /** Telegram's hard limit is 4096; leave headroom. */
  maxLength?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Split text into chunks of at most `max`, preferring paragraph/line/word boundaries. */
export function splitForTelegram(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const cut = Math.max(
      window.lastIndexOf('\n\n'),
      window.lastIndexOf('\n'),
      window.lastIndexOf(' '),
    );
    const at = cut > max * 0.5 ? cut : max;
    chunks.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * Progressive delivery of a streamed model reply (PLAN.md §29). It buffers
 * tokens, edits one message at a throttled pace, rolls over to a new message
 * before the length limit, respects retry_after, and always ends with the
 * complete text — falling back to fresh messages if edits keep failing.
 */
export class TelegramStreamWriter {
  private readonly throttleMs: number;
  private readonly minDelta: number;
  private readonly maxLength: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private text = '';
  /** Index in `text` where the current Telegram message starts. */
  private segmentStart = 0;
  private messageId: number | undefined;
  private shownLength = 0;
  private lastEdit = 0;
  private blockedUntil = 0;

  constructor(
    private readonly transport: StreamTransport,
    options: StreamWriterOptions = {},
  ) {
    this.throttleMs = options.throttleMs ?? 1200;
    this.minDelta = options.minDelta ?? 30;
    this.maxLength = options.maxLength ?? 3800;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get fullText(): string {
    return this.text;
  }

  /** Add streamed text; flushes only when the throttle allows. */
  async append(chunk: string): Promise<void> {
    this.text += chunk;
    const pending = this.text.length - this.segmentStart - this.shownLength;
    const due = this.now() - this.lastEdit >= this.throttleMs && this.now() >= this.blockedUntil;
    if (due && pending >= this.minDelta) await this.flush(false);
  }

  /** Deliver the complete text. Never throws for Telegram-side failures. */
  async finish(finalText?: string): Promise<void> {
    if (finalText !== undefined) this.text = finalText;
    if (!this.text.trim()) return;
    await this.flush(true);
  }

  /** Stream ended abnormally: keep what we have and tell the user. */
  async fail(note: string): Promise<void> {
    this.text = `${this.text.trimEnd()}${this.text ? '\n\n' : ''}${note}`;
    await this.flush(true);
  }

  private async flush(final: boolean): Promise<void> {
    // Roll over to new messages while the current segment is too long.
    for (;;) {
      const segment = this.text.slice(this.segmentStart);
      if (segment.length <= this.maxLength) break;
      const [head] = splitForTelegram(segment, this.maxLength);
      await this.write(head!, true);
      this.segmentStart += head!.length;
      while (/\s/.test(this.text[this.segmentStart] ?? '')) this.segmentStart++;
      this.messageId = undefined;
      this.shownLength = 0;
    }
    const segment = this.text.slice(this.segmentStart);
    if (!segment.trim()) return;
    if (!final && segment.length === this.shownLength) return;
    await this.write(segment, final);
    this.shownLength = segment.length;
  }

  private async write(segment: string, mustSucceed: boolean): Promise<void> {
    for (let attempt = 0; attempt < (mustSucceed ? 3 : 1); attempt++) {
      try {
        if (this.messageId === undefined) this.messageId = await this.transport.send(segment);
        else if (segment.length !== this.shownLength)
          await this.transport.edit(this.messageId, segment);
        this.lastEdit = this.now();
        this.shownLength = segment.length;
        return;
      } catch (err) {
        if (err instanceof GatewayError && err.kind === 'rate_limited') {
          const waitMs = (err.retryAfterSeconds ?? 3) * 1000;
          this.blockedUntil = this.now() + waitMs;
          if (!mustSucceed) return; // try again at a later flush
          await this.sleep(Math.min(waitMs, 10_000));
          continue;
        }
        if (!mustSucceed) return; // a missed progressive edit is harmless
        if (this.messageId !== undefined) this.messageId = undefined; // edit failed: send anew
      }
    }
  }
}
