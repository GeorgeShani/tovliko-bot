import { and, count, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from '@/database/client.js';
import {
  assignments,
  events,
  participants,
  users,
  type EventRow,
  type GiftStatus,
} from '@/database/schema/index.js';
import { AppError } from '@/shared/errors.js';

/** Cumulative counts: "purchased" includes gifts that were also delivered or received. */
export interface GiftProgress {
  participants: number;
  notPurchased: number;
  purchased: number;
  delivered: number;
  received: number;
}

export interface MyRecipient {
  event: EventRow;
  /** The recipient's participant id: only meaningful to the services that need it. */
  assignmentId: string;
  recipientParticipantId: string;
  recipientName: string;
  giftStatus: GiftStatus;
}

/**
 * Read access to assignments. Every method is scoped to the requesting user's
 * OWN row; no method returns the full mapping, so neither organizers, other
 * participants, nor AI tools built on this service can enumerate who has whom.
 */
export class AssignmentsService {
  constructor(private readonly db: Database) {}

  /** The recipient assigned to `userId` in `eventId`, or undefined before the draw. */
  async findMyRecipient(eventId: string, userId: string): Promise<MyRecipient | undefined> {
    const giver = alias(participants, 'giver');
    const recipient = alias(participants, 'recipient');
    const [row] = await this.db
      .select({
        event: events,
        recipientParticipantId: recipient.id,
        recipientName: users.firstName,
        assignmentId: assignments.id,
        giftStatus: assignments.giftStatus,
      })
      .from(assignments)
      .innerJoin(giver, eq(giver.id, assignments.giverId))
      .innerJoin(recipient, eq(recipient.id, assignments.recipientId))
      .innerJoin(users, eq(users.id, recipient.userId))
      .innerJoin(events, eq(events.id, assignments.eventId))
      .where(
        and(eq(assignments.eventId, eventId), eq(giver.userId, userId), eq(giver.status, 'ACTIVE')),
      );
    return row;
  }

  /**
   * Aggregate gift progress for an event. Counts only: no identities and no
   * giver/recipient pairing, so it is safe to show organizers.
   */
  async giftProgress(eventId: string): Promise<GiftProgress> {
    const rows = await this.db
      .select({ status: assignments.giftStatus, n: count() })
      .from(assignments)
      .where(eq(assignments.eventId, eventId))
      .groupBy(assignments.giftStatus);
    const by = Object.fromEntries(rows.map((r) => [r.status, r.n])) as Partial<
      Record<GiftStatus, number>
    >;
    const total = rows.reduce((sum, r) => sum + r.n, 0);
    return {
      participants: total,
      notPurchased: by.NOT_PURCHASED ?? 0,
      purchased: (by.PURCHASED ?? 0) + (by.DELIVERED ?? 0) + (by.RECEIVED ?? 0),
      delivered: (by.DELIVERED ?? 0) + (by.RECEIVED ?? 0),
      received: by.RECEIVED ?? 0,
    };
  }

  /**
   * Status of the gift coming TO `userId` (so they can confirm receipt). Only
   * the status is returned, never who the giver is.
   */
  async incomingGiftStatus(eventId: string, userId: string): Promise<GiftStatus | undefined> {
    const recipient = alias(participants, 'recipient');
    const [row] = await this.db
      .select({ status: assignments.giftStatus })
      .from(assignments)
      .innerJoin(recipient, eq(recipient.id, assignments.recipientId))
      .where(and(eq(assignments.eventId, eventId), eq(recipient.userId, userId)));
    return row?.status;
  }

  /** Like findMyRecipient but throws a friendly error when there is nothing to reveal. */
  async getMyRecipient(eventId: string, userId: string): Promise<MyRecipient> {
    const [membership] = await this.db
      .select({ id: participants.id })
      .from(participants)
      .where(
        and(
          eq(participants.eventId, eventId),
          eq(participants.userId, userId),
          eq(participants.status, 'ACTIVE'),
        ),
      );
    if (!membership) throw new AppError('FORBIDDEN', 'You are not participating in this event.');
    const mine = await this.findMyRecipient(eventId, userId);
    if (!mine) throw new AppError('INVALID_STATE', "The names haven't been distributed yet.");
    return mine;
  }
}
