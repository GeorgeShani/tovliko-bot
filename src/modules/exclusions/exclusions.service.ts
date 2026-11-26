import { and, asc, eq, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database, DbExecutor } from '@/database/client.js';
import {
  assignments,
  eventOrganizers,
  events,
  exclusions,
  participants,
  users,
  type EventRow,
} from '@/database/schema/index.js';
import { MIN_DRAW_PARTICIPANTS } from '@/modules/assignments/assignment-generator.js';
import {
  DrawImpossibleError,
  generateConstrainedAssignments,
  type ForbiddenPair,
} from '@/modules/assignments/constrained-matching.js';
import type { Actor } from '@/modules/events/events.service.js';
import { isEditableStatus } from '@/modules/events/event-lifecycle.js';
import { AppError } from '@/shared/errors.js';

/** One rule as the organizer sees it; mutual rules are shown once. */
export interface ExclusionView {
  aParticipantId: string;
  aName: string;
  bParticipantId: string;
  bName: string;
  mutual: boolean;
}

/**
 * Organizer-managed draw restrictions (PLAN.md §15): couples, family members,
 * custom rules. Only organizers can see or change them, only before the draw,
 * and a change that would make the draw impossible is refused right away.
 */
export class ExclusionsService {
  constructor(private readonly db: Database) {}

  private async assertOrganizerTx(tx: DbExecutor, eventId: string, actor: Actor) {
    const [event] = await tx.select().from(events).where(eq(events.id, eventId)).for('update');
    if (!event) throw new AppError('NOT_FOUND', 'Event not found.');
    const [org] = await tx
      .select({ userId: eventOrganizers.userId })
      .from(eventOrganizers)
      .where(and(eq(eventOrganizers.eventId, eventId), eq(eventOrganizers.userId, actor.userId)));
    if (!org) throw new AppError('FORBIDDEN', 'Only the event organizer can do that.');
    if (!isEditableStatus(event.status)) {
      throw new AppError('INVALID_STATE', 'Exclusions can only change before the draw.');
    }
    return event;
  }

  async list(eventId: string, actor: Actor): Promise<ExclusionView[]> {
    const [org] = await this.db
      .select({ userId: eventOrganizers.userId })
      .from(eventOrganizers)
      .where(and(eq(eventOrganizers.eventId, eventId), eq(eventOrganizers.userId, actor.userId)));
    if (!org) throw new AppError('FORBIDDEN', 'Only the event organizer can do that.');

    const giver = alias(participants, 'giver');
    const recipient = alias(participants, 'recipient');
    const giverUser = alias(users, 'giver_user');
    const recipientUser = alias(users, 'recipient_user');
    const rows = await this.db
      .select({
        giverId: exclusions.giverId,
        recipientId: exclusions.excludedRecipientId,
        giverName: giverUser.firstName,
        recipientName: recipientUser.firstName,
      })
      .from(exclusions)
      .innerJoin(giver, eq(giver.id, exclusions.giverId))
      .innerJoin(recipient, eq(recipient.id, exclusions.excludedRecipientId))
      .innerJoin(giverUser, eq(giverUser.id, giver.userId))
      .innerJoin(recipientUser, eq(recipientUser.id, recipient.userId))
      .where(
        and(
          eq(exclusions.eventId, eventId),
          eq(giver.status, 'ACTIVE'),
          eq(recipient.status, 'ACTIVE'),
        ),
      )
      .orderBy(asc(exclusions.createdAt));

    const has = new Set(rows.map((r) => `${r.giverId}>${r.recipientId}`));
    const seen = new Set<string>();
    const views: ExclusionView[] = [];
    for (const r of rows) {
      const mutual = has.has(`${r.recipientId}>${r.giverId}`);
      const id = mutual
        ? [r.giverId, r.recipientId].sort().join('|')
        : `${r.giverId}>${r.recipientId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      views.push({
        aParticipantId: r.giverId,
        aName: r.giverName,
        bParticipantId: r.recipientId,
        bName: r.recipientName,
        mutual,
      });
    }
    return views;
  }

  /** Add "a never draws b" (and the reverse when `mutual`, e.g. couples). */
  async add(input: {
    actor: Actor;
    eventId: string;
    aParticipantId: string;
    bParticipantId: string;
    mutual: boolean;
  }): Promise<EventRow> {
    if (input.aParticipantId === input.bParticipantId) {
      throw new AppError('VALIDATION', 'Pick two different people.');
    }
    return this.db.transaction(async (tx) => {
      const event = await this.assertOrganizerTx(tx, input.eventId, input.actor);
      const found = await tx
        .select({ id: participants.id })
        .from(participants)
        .where(
          and(
            eq(participants.eventId, event.id),
            eq(participants.status, 'ACTIVE'),
            or(
              eq(participants.id, input.aParticipantId),
              eq(participants.id, input.bParticipantId),
            ),
          ),
        );
      if (found.length !== 2) throw new AppError('NOT_FOUND', 'Both people must be participants.');

      const rows = [{ giverId: input.aParticipantId, excludedRecipientId: input.bParticipantId }];
      if (input.mutual) {
        rows.push({ giverId: input.bParticipantId, excludedRecipientId: input.aParticipantId });
      }
      await tx
        .insert(exclusions)
        .values(rows.map((r) => ({ ...r, eventId: event.id })))
        .onConflictDoNothing();

      // Refuse rules that make the draw impossible for the people already in.
      const ids = await activeParticipantIds(tx, event.id);
      if (ids.length >= MIN_DRAW_PARTICIPANTS) {
        const forbidden = await forbiddenPairs(tx, event, ids);
        try {
          generateConstrainedAssignments(ids, forbidden, { maxSteps: 50_000 });
        } catch (err) {
          if (err instanceof DrawImpossibleError) {
            throw new AppError(
              'VALIDATION',
              'That rule would make the draw impossible with the current participants.',
            );
          }
          throw err;
        }
      }
      return bumpVersion(tx, event.id);
    });
  }

  /** Remove the rule between a and b in both directions. */
  async remove(input: {
    actor: Actor;
    eventId: string;
    aParticipantId: string;
    bParticipantId: string;
  }): Promise<EventRow> {
    return this.db.transaction(async (tx) => {
      const event = await this.assertOrganizerTx(tx, input.eventId, input.actor);
      await tx
        .delete(exclusions)
        .where(
          and(
            eq(exclusions.eventId, event.id),
            or(
              and(
                eq(exclusions.giverId, input.aParticipantId),
                eq(exclusions.excludedRecipientId, input.bParticipantId),
              ),
              and(
                eq(exclusions.giverId, input.bParticipantId),
                eq(exclusions.excludedRecipientId, input.aParticipantId),
              ),
            ),
          ),
        );
      return bumpVersion(tx, event.id);
    });
  }
}

async function bumpVersion(tx: DbExecutor, eventId: string): Promise<EventRow> {
  const [updated] = await tx
    .update(events)
    .set({ version: sql`${events.version} + 1`, updatedAt: sql`now()` })
    .where(eq(events.id, eventId))
    .returning();
  return updated!;
}

async function activeParticipantIds(tx: DbExecutor, eventId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: participants.id })
    .from(participants)
    .where(and(eq(participants.eventId, eventId), eq(participants.status, 'ACTIVE')));
  return rows.map((r) => r.id);
}

/**
 * Every pair the draw must avoid for these participants: organizer
 * exclusions plus, for a recurring event, last edition's pairings (matched by
 * user, since participant ids differ between editions). Internal only: the
 * previous mapping never leaves this function.
 */
export async function forbiddenPairs(
  tx: DbExecutor,
  event: Pick<EventRow, 'id' | 'previousEventId' | 'excludePreviousRecipients'>,
  participantIds: readonly string[],
): Promise<ForbiddenPair[]> {
  const active = new Set(participantIds);
  const manual = await tx
    .select({ giverId: exclusions.giverId, recipientId: exclusions.excludedRecipientId })
    .from(exclusions)
    .where(eq(exclusions.eventId, event.id));
  const pairs = manual.filter((p) => active.has(p.giverId) && active.has(p.recipientId));

  if (event.previousEventId && event.excludePreviousRecipients) {
    const prevGiver = alias(participants, 'prev_giver');
    const prevRecipient = alias(participants, 'prev_recipient');
    const previous = await tx
      .select({ giverUser: prevGiver.userId, recipientUser: prevRecipient.userId })
      .from(assignments)
      .innerJoin(prevGiver, eq(prevGiver.id, assignments.giverId))
      .innerJoin(prevRecipient, eq(prevRecipient.id, assignments.recipientId))
      .where(eq(assignments.eventId, event.previousEventId));
    if (previous.length > 0) {
      const current = await tx
        .select({ id: participants.id, userId: participants.userId })
        .from(participants)
        .where(and(eq(participants.eventId, event.id), eq(participants.status, 'ACTIVE')));
      const byUser = new Map(current.map((p) => [p.userId, p.id]));
      for (const p of previous) {
        const g = byUser.get(p.giverUser);
        const r = byUser.get(p.recipientUser);
        if (g && r) pairs.push({ giverId: g, recipientId: r });
      }
    }
  }
  return pairs;
}
