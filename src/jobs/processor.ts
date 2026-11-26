import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { events, notificationJobs, users, type NotificationType } from '@/database/schema/index.js';
import { GatewayError, type ChatGateway } from '@/modules/dashboards/chat-gateway.js';
import { renderNotification } from '@/modules/notifications/templates.js';
import type { Logger } from '@/shared/logger.js';

export interface ProcessorOptions {
  maxAttempts: number;
  batchSize?: number;
  /** Claims older than this are considered abandoned (crash recovery). */
  staleClaimMs?: number;
  now?: () => Date;
  /** Pause between sends to stay under Telegram's ~30 msg/s limit. */
  sendDelayMs?: number;
  /** Used for deep links in notifications (e.g. organizer settings). */
  botUsername?: () => string;
}

/** Exponential backoff: 30s, 1m, 2m, ... capped at 1 hour. */
export function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);
}

type ClaimedJob = {
  id: string;
  event_id: string;
  user_id: string | null;
  telegram_chat_id: string | number | null;
  type: NotificationType;
  attempts: number;
};

/**
 * Delivers outbox rows. Claiming uses FOR UPDATE SKIP LOCKED, so several
 * processors (or a restart) never send the same job twice at once.
 */
export class NotificationProcessor {
  private readonly batchSize: number;
  private readonly staleClaimMs: number;
  private readonly now: () => Date;
  private readonly sendDelayMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly gateway: ChatGateway,
    private readonly logger: Logger,
    private readonly options: ProcessorOptions,
  ) {
    this.batchSize = options.batchSize ?? 20;
    this.staleClaimMs = options.staleClaimMs ?? 5 * 60_000;
    this.now = options.now ?? (() => new Date());
    this.sendDelayMs = options.sendDelayMs ?? 40;
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.tick()
        .catch((err: unknown) => this.logger.error({ err }, 'Notification tick failed'))
        .finally(() => {
          this.running = false;
        });
    }, intervalMs);
  }

  /** Stop polling and wait for the current batch (if any) to finish. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.running) await new Promise((r) => setTimeout(r, 50));
  }

  /** Claim and deliver one batch. Returns the number of jobs handled. */
  async tick(): Promise<number> {
    const now = this.now();
    const staleBefore = new Date(now.getTime() - this.staleClaimMs);
    const claimed = await this.db.execute<ClaimedJob>(sql`
      update notification_jobs
         set status = 'PROCESSING', claimed_at = ${now}, attempts = attempts + 1
       where id in (
         select id from notification_jobs
          where (status = 'PENDING' and next_attempt_at <= ${now})
             or (status = 'PROCESSING' and claimed_at < ${staleBefore})
          order by next_attempt_at
          limit ${this.batchSize}
          for update skip locked)
      returning id, event_id, user_id, telegram_chat_id, type, attempts`);

    for (const job of claimed.rows) {
      await this.deliver(job);
      if (this.sendDelayMs > 0) await new Promise((r) => setTimeout(r, this.sendDelayMs));
    }
    return claimed.rows.length;
  }

  private async deliver(job: ClaimedJob): Promise<void> {
    const [event] = await this.db.select().from(events).where(eq(events.id, job.event_id));
    if (!event) return this.finish(job.id, 'FAILED', 'MISSING_REFERENCE');

    // Resolve the destination: a user's private chat, or a group chat.
    let chatId: number;
    let userId: string | null = null;
    if (job.user_id) {
      const [user] = await this.db.select().from(users).where(eq(users.id, job.user_id));
      if (!user) return this.finish(job.id, 'FAILED', 'MISSING_REFERENCE');
      if (!user.privateChatReady || user.privateChatId == null) {
        return this.finish(job.id, 'SKIPPED', 'NO_PRIVATE_CHAT');
      }
      chatId = user.privateChatId;
      userId = user.id;
    } else if (job.telegram_chat_id != null) {
      chatId = Number(job.telegram_chat_id);
    } else {
      return this.finish(job.id, 'FAILED', 'NO_TARGET');
    }

    const view = renderNotification(job.type, event, {
      target: userId ? 'user' : 'group',
      now: this.now(),
      botUsername: this.options.botUsername?.() ?? '',
    });
    if (!view) return this.finish(job.id, 'FAILED', 'UNSUPPORTED_TYPE');

    try {
      await this.gateway.sendMessage(chatId, view);
      await this.finish(job.id, 'SENT', null);
    } catch (err) {
      const kind = err instanceof GatewayError ? err.kind : 'other';
      if (kind === 'blocked') {
        if (userId) {
          await this.db
            .update(users)
            .set({ privateChatReady: false, updatedAt: sql`now()` })
            .where(eq(users.id, userId));
        }
        return this.finish(job.id, 'SKIPPED', 'BLOCKED');
      }
      if (kind === 'rate_limited') {
        const wait = (err instanceof GatewayError ? err.retryAfterSeconds : undefined) ?? 5;
        // Rate limiting is not the job's fault: give the attempt back.
        return this.retryLater(job, wait * 1000, 'RATE_LIMITED', true);
      }
      this.logger.warn({ jobId: job.id, type: job.type, kind }, 'Notification send failed');
      if (job.attempts >= this.options.maxAttempts) {
        return this.finish(job.id, 'FAILED', 'SEND_FAILED');
      }
      return this.retryLater(job, backoffMs(job.attempts), 'SEND_FAILED', false);
    }
  }

  private async finish(
    id: string,
    status: 'SENT' | 'FAILED' | 'SKIPPED',
    errorCode: string | null,
  ): Promise<void> {
    await this.db
      .update(notificationJobs)
      .set({ status, lastErrorCode: errorCode })
      .where(eq(notificationJobs.id, id));
  }

  private async retryLater(
    job: ClaimedJob,
    delayMs: number,
    errorCode: string,
    refundAttempt: boolean,
  ): Promise<void> {
    await this.db
      .update(notificationJobs)
      .set({
        status: 'PENDING',
        nextAttemptAt: new Date(this.now().getTime() + delayMs),
        lastErrorCode: errorCode,
        ...(refundAttempt ? { attempts: sql`greatest(${notificationJobs.attempts} - 1, 0)` } : {}),
      })
      .where(eq(notificationJobs.id, job.id));
  }
}
