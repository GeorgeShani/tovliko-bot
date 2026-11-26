import { and, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from '@/database/client.js';
import { assignments, events, participants, type GiftStatus } from '@/database/schema/index.js';
import type { Actor } from '@/modules/events/events.service.js';
import { AppError } from '@/shared/errors.js';

/** The giver moves their own gift forward (or back one step to fix a mistake). */
const GIVER_TRANSITIONS: Record<GiftStatus, readonly GiftStatus[]> = {
  NOT_PURCHASED: ['PURCHASED'],
  PURCHASED: ['NOT_PURCHASED', 'DELIVERED'],
  DELIVERED: ['PURCHASED'],
  RECEIVED: [],
};

export const GIVER_STATUSES: readonly GiftStatus[] = ['NOT_PURCHASED', 'PURCHASED', 'DELIVERED'];

/**
 * Gift tracking (PLAN.md §35). The giver controls purchase and delivery; the
 * recipient confirms receipt. Each person can only touch their own side.
 */
export class GiftStatusService {
  constructor(private readonly db: Database) {}

  async set(input: { actor: Actor; eventId: string; status: GiftStatus }): Promise<GiftStatus> {
    return this.db.transaction(async (tx) => {
      const giver = alias(participants, 'giver');
      const recipient = alias(participants, 'recipient');
      // RECEIVED is the recipient's call; everything else is the giver's.
      const asRecipient = input.status === 'RECEIVED';
      const [row] = await tx
        .select({ id: assignments.id, status: assignments.giftStatus, eventStatus: events.status })
        .from(assignments)
        .innerJoin(giver, eq(giver.id, assignments.giverId))
        .innerJoin(recipient, eq(recipient.id, assignments.recipientId))
        .innerJoin(events, eq(events.id, assignments.eventId))
        .where(
          and(
            eq(assignments.eventId, input.eventId),
            asRecipient
              ? and(eq(recipient.userId, input.actor.userId), eq(recipient.status, 'ACTIVE'))
              : and(eq(giver.userId, input.actor.userId), eq(giver.status, 'ACTIVE')),
          ),
        )
        .for('update', { of: assignments });
      if (!row) throw new AppError('FORBIDDEN', 'You have no gift to update in this event.');
      if (row.eventStatus !== 'DRAW_COMPLETED') {
        throw new AppError('INVALID_STATE', 'Gift status can only change after the draw.');
      }
      if (row.status === input.status) return row.status;

      // A recipient may confirm receipt even if their Santa never updated the status.
      const allowed = asRecipient || GIVER_TRANSITIONS[row.status].includes(input.status);
      if (!allowed) {
        throw new AppError(
          'INVALID_STATE',
          `Cannot change a gift from ${label(row.status)} to ${label(input.status)}.`,
        );
      }
      await tx
        .update(assignments)
        .set({ giftStatus: input.status })
        .where(eq(assignments.id, row.id));
      return input.status;
    });
  }
}

export function label(status: GiftStatus): string {
  return status.toLowerCase().replace('_', ' ');
}
