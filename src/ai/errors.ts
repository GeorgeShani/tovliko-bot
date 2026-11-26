import { APICallError, NoObjectGeneratedError } from 'ai';

export type AiErrorCode =
  | 'DISABLED'
  | 'NO_CONSENT'
  | 'USER_OPTED_OUT'
  | 'EVENT_DISABLED'
  | 'USER_LIMIT'
  | 'EVENT_LIMIT'
  | 'WEB_LIMIT'
  | 'BUDGET'
  | 'BUSY'
  | 'TOO_LONG'
  | 'AUTH'
  | 'QUOTA'
  | 'RATE_LIMIT'
  | 'PROVIDER'
  | 'TIMEOUT'
  | 'INVALID_OUTPUT'
  | 'MODERATION'
  | 'CANCELLED';

/** The fallback shown whenever AI cannot help; core features keep working (PLAN.md §33). */
export const AI_FALLBACK_MESSAGE = [
  '☃️ My AI magic is taking a little break.',
  '',
  'You can still view your recipient, manage your wishlist, and participate in Secret Santa.',
  '',
  'Please try the AI assistant again later.',
].join('\n');

const USER_MESSAGES: Record<AiErrorCode, string> = {
  DISABLED: AI_FALLBACK_MESSAGE,
  NO_CONSENT: 'Please review and accept the AI privacy notice first.',
  USER_OPTED_OUT: 'AI features are turned off for you. You can turn them on in /settings.',
  EVENT_DISABLED: 'The organizer turned AI features off for this event.',
  USER_LIMIT: "☃️ You've reached today's AI limit. Please try again tomorrow.",
  EVENT_LIMIT: "☃️ This event has reached today's AI limit. Please try again tomorrow.",
  WEB_LIMIT: "☃️ You've used today's product searches. Please try again tomorrow.",
  BUDGET: AI_FALLBACK_MESSAGE,
  BUSY: '☃️ I am a little busy right now. Please try again in a moment.',
  TOO_LONG: '☃️ That message is too long for me. Could you shorten it?',
  AUTH: AI_FALLBACK_MESSAGE,
  QUOTA: AI_FALLBACK_MESSAGE,
  RATE_LIMIT: '☃️ I am getting too many requests. Please try again in a minute.',
  PROVIDER: AI_FALLBACK_MESSAGE,
  TIMEOUT: '☃️ That took too long. Please try again.',
  INVALID_OUTPUT: "☃️ I couldn't put together a good answer. Please try again.",
  MODERATION: "☃️ I can't help with that one.",
  CANCELLED: 'Cancelled.',
};

/** Expected AI failure with a message that is safe to show to the user. */
export class AiError extends Error {
  readonly userMessage: string;
  constructor(
    public readonly code: AiErrorCode,
    detail?: string,
  ) {
    super(detail ?? code);
    this.name = 'AiError';
    this.userMessage = USER_MESSAGES[code];
  }
}

/**
 * Map any provider/SDK failure onto an AiError. Raw provider text is never
 * shown to users and credentials never appear in messages.
 */
export function classifyProviderError(
  err: unknown,
  signals?: { timedOut?: boolean; cancelled?: boolean },
): AiError {
  if (err instanceof AiError) return err;
  if (signals?.timedOut) return new AiError('TIMEOUT');
  if (signals?.cancelled) return new AiError('CANCELLED');
  if (NoObjectGeneratedError.isInstance(err)) return new AiError('INVALID_OUTPUT');
  if (APICallError.isInstance(err)) {
    const status = err.statusCode;
    const body =
      `${err.message} ${typeof err.responseBody === 'string' ? err.responseBody : ''}`.toLowerCase();
    if (status === 401 || status === 403)
      return new AiError('AUTH', `provider rejected credentials (${status})`);
    if (status === 429 && (body.includes('quota') || body.includes('billing'))) {
      return new AiError('QUOTA', 'provider quota exhausted');
    }
    if (status === 429) return new AiError('RATE_LIMIT', 'provider rate limited');
    if (body.includes('content_filter') || body.includes('content policy')) {
      return new AiError('MODERATION');
    }
    return new AiError('PROVIDER', `provider error (${status ?? 'no status'})`);
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return new AiError('TIMEOUT');
  }
  return new AiError('PROVIDER', err instanceof Error ? err.name : 'unknown error');
}
