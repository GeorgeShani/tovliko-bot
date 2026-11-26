import type { DbExecutor } from '@/database/client.js';
import { eq } from 'drizzle-orm';
import {
  groups,
  notificationJobs,
  type EventRow,
  type NotificationType,
} from '@/database/schema/index.js';

export interface EnqueueInput {
  eventId: string;
  /** A user (delivered to their private chat)… */
  userId?: string | null;
  /** …or a group chat. Exactly one target is expected. */
  telegramChatId?: number | null;
  type: NotificationType;
  /** Stable key: enqueueing the same logical notification twice is a no-op. */
  idempotencyKey: string;
  scheduledAt?: Date;
}

/**
 * Transactional outbox write. Call it with the same transaction as the change
 * being announced so the job exists if and only if the change committed.
 */
export async function enqueueNotifications(
  executor: DbExecutor,
  jobs: readonly EnqueueInput[],
): Promise<void> {
  if (jobs.length === 0) return;
  await executor
    .insert(notificationJobs)
    .values(
      jobs.map((job) => ({
        eventId: job.eventId,
        userId: job.userId ?? null,
        telegramChatId: job.telegramChatId ?? null,
        type: job.type,
        idempotencyKey: job.idempotencyKey,
        ...(job.scheduledAt
          ? { scheduledAt: job.scheduledAt, nextAttemptAt: job.scheduledAt }
          : {}),
      })),
    )
    .onConflictDoNothing({ target: notificationJobs.idempotencyKey });
}

/** Queue a one-off post to the event's group chat (idempotent per event and type). */
export async function announceToGroup(
  executor: DbExecutor,
  event: Pick<EventRow, 'id' | 'groupId'>,
  type: NotificationType,
  keySuffix = '',
): Promise<void> {
  const [group] = await executor
    .select({ chatId: groups.telegramChatId, active: groups.isActive })
    .from(groups)
    .where(eq(groups.id, event.groupId));
  if (!group?.active) return;
  await enqueueNotifications(executor, [
    {
      eventId: event.id,
      telegramChatId: group.chatId,
      type,
      idempotencyKey: `group:${type}:${event.id}${keySuffix}`,
    },
  ]);
}
