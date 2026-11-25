import type { DbExecutor } from '@/database/client.js';
import { notificationJobs, type NotificationType } from '@/database/schema/index.js';

export interface EnqueueInput {
  eventId: string;
  userId: string;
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
        userId: job.userId,
        type: job.type,
        idempotencyKey: job.idempotencyKey,
        ...(job.scheduledAt
          ? { scheduledAt: job.scheduledAt, nextAttemptAt: job.scheduledAt }
          : {}),
      })),
    )
    .onConflictDoNothing({ target: notificationJobs.idempotencyKey });
}
