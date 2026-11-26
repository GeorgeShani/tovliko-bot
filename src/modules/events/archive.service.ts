import { and, eq, inArray, isNotNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database, DbExecutor } from '@/database/client.js';
import {
  aiConversations,
  aiGiftRecommendations,
  aiPendingActions,
  anonymousMessages,
  assignments,
  events,
  groupDashboards,
  invitations,
  notificationJobs,
  participants,
  privateTopics,
  wishlists,
  type EventRow,
} from '@/database/schema/index.js';
import { FINAL_STATUSES } from '@/modules/events/event-lifecycle.js';

const DAY = 86_400_000;

/**
 * Archiving (PLAN.md §36): a finished event becomes read-only history.
 * Personal content is deleted at once (wishlists, anonymous messages, AI
 * conversations and recommendations, invitations, private topic records,
 * queued notifications). Who took part and the pairings are kept for the
 * retention period only, so next year's edition can avoid repeating them;
 * after that the whole event is deleted.
 */
export class ArchiveService {
  constructor(private readonly db: Database) {}

  /** Archive one COMPLETED or CANCELLED event inside the caller's transaction. */
  async archive(tx: DbExecutor, event: Pick<EventRow, 'id'>): Promise<EventRow | undefined> {
    const [updated] = await tx
      .update(events)
      .set({
        status: 'ARCHIVED',
        archivedAt: sql`now()`,
        version: sql`${events.version} + 1`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(events.id, event.id), inArray(events.status, ['COMPLETED', 'CANCELLED'])))
      .returning();
    if (!updated) return undefined;

    const eventParticipants = tx
      .select({ id: participants.id })
      .from(participants)
      .where(eq(participants.eventId, event.id));
    const eventAssignments = tx
      .select({ id: assignments.id })
      .from(assignments)
      .where(eq(assignments.eventId, event.id));

    await tx.delete(wishlists).where(inArray(wishlists.participantId, eventParticipants));
    await tx
      .delete(anonymousMessages)
      .where(inArray(anonymousMessages.assignmentId, eventAssignments));
    await tx
      .delete(aiGiftRecommendations)
      .where(inArray(aiGiftRecommendations.assignmentId, eventAssignments));
    await tx.delete(aiConversations).where(eq(aiConversations.eventId, event.id));
    await tx.delete(aiPendingActions).where(eq(aiPendingActions.eventId, event.id));
    await tx.delete(invitations).where(eq(invitations.eventId, event.id));
    await tx.delete(privateTopics).where(eq(privateTopics.eventId, event.id));
    await tx.delete(groupDashboards).where(eq(groupDashboards.eventId, event.id));
    await tx
      .delete(notificationJobs)
      .where(and(eq(notificationJobs.eventId, event.id), eq(notificationJobs.status, 'PENDING')));
    return updated;
  }

  /** Archive finished events older than `afterDays`. Returns the archived ids. */
  async archiveFinished(
    now: Date,
    afterDays: number,
    groupIds?: readonly string[],
  ): Promise<string[]> {
    const cutoff = new Date(now.getTime() - afterDays * DAY);
    return this.db.transaction(async (tx) => {
      const due = await tx
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            or(
              and(eq(events.status, 'COMPLETED'), lt(events.completedAt, cutoff)),
              and(eq(events.status, 'CANCELLED'), lt(events.updatedAt, cutoff)),
            ),
            groupIds ? inArray(events.groupId, [...groupIds]) : undefined,
          ),
        )
        .for('update', { skipLocked: true });
      const archived: string[] = [];
      for (const e of due) if (await this.archive(tx, e)) archived.push(e.id);
      return archived;
    });
  }

  /**
   * Delete archived events past retention. An edition that a not-yet-drawn
   * successor still needs (previous-year exclusions) is kept until that draw.
   */
  async purgeArchived(
    now: Date,
    retentionDays: number,
    groupIds?: readonly string[],
  ): Promise<number> {
    const cutoff = new Date(now.getTime() - retentionDays * DAY);
    const successor = alias(events, 'successor');
    const stillNeeded = this.db
      .select({ id: successor.previousEventId })
      .from(successor)
      .where(
        and(
          isNotNull(successor.previousEventId),
          notInArray(successor.status, ['DRAW_COMPLETED', ...FINAL_STATUSES]),
        ),
      );
    const deleted = await this.db
      .delete(events)
      .where(
        and(
          eq(events.status, 'ARCHIVED'),
          lt(events.archivedAt, cutoff),
          notInArray(events.id, stillNeeded),
          groupIds ? inArray(events.groupId, [...groupIds]) : undefined,
        ),
      )
      .returning({ id: events.id });
    return deleted.length;
  }
}
