import { and, asc, count, eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import {
  assignments,
  eventOrganizers,
  events,
  participants,
  users,
  type EventRow,
} from '@/database/schema/index.js';
import {
  MIN_DRAW_PARTICIPANTS,
  generateAssignments,
  type RandomInt,
} from '@/modules/assignments/assignment-generator.js';
import type { Actor } from '@/modules/events/events.service.js';
import {
  DrawImpossibleError,
  generateConstrainedAssignments,
} from '@/modules/assignments/constrained-matching.js';
import { forbiddenPairs } from '@/modules/exclusions/exclusions.service.js';
import { enqueueNotifications } from '@/modules/notifications/outbox.js';
import { AppError } from '@/shared/errors.js';

export interface DrawResult {
  event: EventRow;
  participants: number;
}

/**
 * Executes the Secret Santa draw (PLAN.md §14). Only deterministic code runs
 * here; AI is never involved. Everything happens in one transaction under a
 * row lock, so a draw is all-or-nothing and can never run twice.
 */
export class DrawService {
  constructor(
    private readonly db: Database,
    private readonly random?: RandomInt,
  ) {}

  async draw(input: {
    actor: Actor;
    eventId: string;
    /** The count shown to the organizer; the draw aborts if it changed since. */
    expectedParticipants?: number;
  }): Promise<DrawResult> {
    return this.db.transaction(async (tx) => {
      const [event] = await tx
        .select()
        .from(events)
        .where(eq(events.id, input.eventId))
        .for('update');
      if (!event) throw new AppError('NOT_FOUND', 'Event not found.');

      const organizer = await tx
        .select({ userId: eventOrganizers.userId })
        .from(eventOrganizers)
        .where(
          and(
            eq(eventOrganizers.eventId, event.id),
            eq(eventOrganizers.userId, input.actor.userId),
          ),
        );
      if (organizer.length === 0) {
        throw new AppError('FORBIDDEN', 'Only the event organizer can do that.');
      }

      if (event.status === 'DRAW_COMPLETED') {
        throw new AppError('CONFLICT', 'The names were already distributed.');
      }
      if (event.status !== 'REGISTRATION_OPEN' && event.status !== 'REGISTRATION_CLOSED') {
        throw new AppError('INVALID_STATE', 'The draw is not available in the current state.');
      }

      const [existing] = await tx
        .select({ n: count() })
        .from(assignments)
        .where(eq(assignments.eventId, event.id));
      if ((existing?.n ?? 0) > 0) {
        throw new AppError('CONFLICT', 'The names were already distributed.');
      }

      // join/leave/remove also lock the event row, so this list cannot change underneath us.
      const people = await tx
        .select({ id: participants.id, userId: participants.userId, name: users.firstName })
        .from(participants)
        .innerJoin(users, eq(users.id, participants.userId))
        .where(and(eq(participants.eventId, event.id), eq(participants.status, 'ACTIVE')))
        .orderBy(asc(participants.joinedAt));

      const needed = Math.max(MIN_DRAW_PARTICIPANTS, event.minParticipants);
      if (people.length < needed) {
        throw new AppError(
          'INVALID_STATE',
          `At least ${needed} participants are needed (currently ${people.length}).`,
        );
      }
      if (
        input.expectedParticipants !== undefined &&
        input.expectedParticipants !== people.length
      ) {
        throw new AppError(
          'STALE',
          'The participant list changed. Please review it and try again.',
        );
      }

      const ids = people.map((p) => p.id);
      const forbidden = await forbiddenPairs(tx, event, ids);
      let pairings;
      if (forbidden.length === 0) {
        pairings = generateAssignments(ids, this.random);
      } else {
        try {
          pairings = generateConstrainedAssignments(ids, forbidden, {
            ...(this.random ? { random: this.random } : {}),
          }).pairings;
        } catch (err) {
          if (!(err instanceof DrawImpossibleError)) throw err;
          // Nothing was written: the event stays as it was.
          const names = people
            .filter((p) => err.blockedParticipantIds.includes(p.id))
            .map((p) => p.name);
          throw new AppError(
            'INVALID_STATE',
            [
              'The exclusions make a fair draw impossible.',
              names.length ? `Nobody is left for: ${names.join(', ')}.` : '',
              event.previousEventId && event.excludePreviousRecipients
                ? "Remove an exclusion or allow last year's pairs again, then try again."
                : 'Remove an exclusion, then try again.',
            ]
              .filter(Boolean)
              .join(' '),
          );
        }
      }
      await tx.insert(assignments).values(
        pairings.map((p) => ({
          eventId: event.id,
          giverId: p.giverId,
          recipientId: p.recipientId,
        })),
      );

      // Outbox rows commit atomically with the draw; delivery happens later and
      // can never cause the assignments to be regenerated.
      await enqueueNotifications(
        tx,
        people.map((p) => ({
          eventId: event.id,
          userId: p.userId,
          type: 'ASSIGNMENT_AVAILABLE' as const,
          idempotencyKey: `assignment-available:${event.id}:${p.userId}`,
        })),
      );

      const [updated] = await tx
        .update(events)
        .set({
          status: 'DRAW_COMPLETED',
          version: sql`${events.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(eq(events.id, event.id))
        .returning();
      return { event: updated!, participants: people.length };
    });
  }
}
