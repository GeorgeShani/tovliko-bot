import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { invitations } from '@/database/schema/index.js';
import type { ParticipantsService } from '@/modules/participants/participants.service.js';
import { AppError } from '@/shared/errors.js';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const INVITE_MAX_USES = 5;

/** Telegram `start` payloads are limited to 64 chars of [A-Za-z0-9_-]. */
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,52}$/;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** One generic message for every failure so tokens cannot be probed. */
const INVALID = () => new AppError('NOT_FOUND', 'This link is no longer valid.');

export class InvitationsService {
  constructor(
    private readonly db: Database,
    private readonly participants: ParticipantsService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Mint a private-chat onboarding token bound to one active participant. */
  async issueForParticipant(input: { eventId: string; userId: string }): Promise<string> {
    if (!(await this.participants.getActive(input.eventId, input.userId))) {
      throw new AppError('FORBIDDEN', 'Join the event first.');
    }
    const token = randomBytes(24).toString('base64url'); // 32 chars, 192 bits
    await this.db.insert(invitations).values({
      eventId: input.eventId,
      userId: input.userId,
      tokenHash: hashToken(token),
      expiresAt: new Date(this.now().getTime() + INVITE_TTL_MS),
      maxUses: INVITE_MAX_USES,
    });
    return token;
  }

  /**
   * Resolve a token to its event. Succeeds only for the user it was issued to,
   * while it is unexpired, unrevoked, under its use limit, and that user is
   * still an active participant.
   */
  async redeem(input: { token: string; userId: string }): Promise<{ eventId: string }> {
    if (!INVITE_TOKEN_PATTERN.test(input.token)) throw INVALID();
    const tokenHash = hashToken(input.token);

    const [invite] = await this.db
      .select()
      .from(invitations)
      .where(eq(invitations.tokenHash, tokenHash));
    if (!invite || invite.userId !== input.userId) throw INVALID();

    // Atomic consume: re-checks every condition in the UPDATE itself.
    const consumed = await this.db
      .update(invitations)
      .set({ uses: sql`${invitations.uses} + 1` })
      .where(
        and(
          eq(invitations.id, invite.id),
          isNull(invitations.revokedAt),
          or(isNull(invitations.expiresAt), gt(invitations.expiresAt, this.now())),
          or(isNull(invitations.maxUses), lt(invitations.uses, invitations.maxUses)),
        ),
      )
      .returning({ eventId: invitations.eventId });
    if (consumed.length === 0) throw INVALID();

    const eventId = consumed[0]!.eventId;
    if (!(await this.participants.getActive(eventId, input.userId))) {
      throw new AppError('FORBIDDEN', 'You are not participating in this event.');
    }
    return { eventId };
  }
}
