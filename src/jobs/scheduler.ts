import { and, eq, gt, inArray, lt, lte, ne, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from '@/database/client.js';
import {
  assignments,
  eventOrganizers,
  events,
  participants,
  type EventRow,
} from '@/database/schema/index.js';
import {
  announceToGroup,
  enqueueNotifications,
  type EnqueueInput,
} from '@/modules/notifications/outbox.js';
import type { Logger } from '@/shared/logger.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** If the bot was down for longer than this, a missed reminder is skipped rather than sent late. */
export const REMINDER_GRACE_MS = 12 * HOUR;
/** Drawn events complete automatically this long after the exchange. */
export const AUTO_COMPLETE_AFTER_MS = 7 * DAY;

/** Exchange reminders before the gift exchange (PLAN.md §37). */
export const EXCHANGE_REMINDERS_MS = [7 * DAY, 3 * DAY, 1 * DAY];

/**
 * Exchange dates are stored as 23:59 local time on the exchange day, so
 * "on the day" means 09:00 local, i.e. 14h59m before that instant.
 */
export const DAY_OF_OFFSET_MS = 14 * HOUR + 59 * 60_000;
/** Receipt confirmation goes out the next day (about noon local). */
export const RECEIPT_AFTER_MS = 12 * HOUR;

export interface SchedulerHooks {
  /** Called after the scheduler changed an event (e.g. to refresh its dashboard). */
  onEventChanged?: (eventId: string) => Promise<void>;
}

export interface TickResult {
  closed: number;
  completed: number;
  enqueued: number;
}

/** A reminder is due once its time has come, unless it is older than the grace period. */
export function isDue(at: number, now: number): boolean {
  return at <= now && at > now - REMINDER_GRACE_MS;
}

/**
 * Persistent scheduling (PLAN.md §37). Nothing is kept in memory: every tick
 * derives what is due from the events themselves and writes outbox jobs with
 * deterministic idempotency keys, so restarts and overlapping ticks never
 * send anything twice. Delivery, retries and rate limits are the processor's job.
 */
export class ReminderScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly hooks: SchedulerHooks = {},
    private readonly now: () => Date = () => new Date(),
    /** Restrict to some groups (tests share a database with other data). */
    private readonly scope: { groupIds?: readonly string[] } = {},
  ) {}

  private scoped(...conditions: SQL[]): SQL | undefined {
    const ids = this.scope.groupIds;
    return ids ? and(...conditions, inArray(events.groupId, [...ids])) : and(...conditions);
  }

  start(intervalMs: number): void {
    const run = () => {
      if (this.running) return;
      this.running = true;
      this.tick()
        .catch((err: unknown) => this.logger.error({ err }, 'Scheduler tick failed'))
        .finally(() => {
          this.running = false;
        });
    };
    run();
    this.timer = setInterval(run, intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.running) await new Promise((r) => setTimeout(r, 50));
  }

  async tick(): Promise<TickResult> {
    const closed = await this.closeExpiredRegistrations();
    const completed = await this.completeFinishedEvents();
    const enqueued = (await this.registrationReminders()) + (await this.exchangeReminders());
    for (const id of [...closed, ...completed]) {
      await this.hooks
        .onEventChanged?.(id)
        .catch((err: unknown) => this.logger.warn({ err, eventId: id }, 'Post-change hook failed'));
    }
    return { closed: closed.length, completed: completed.length, enqueued };
  }

  /** Registration closes by itself at the deadline; group and organizers are told. */
  private async closeExpiredRegistrations(): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(events)
        .set({
          status: 'REGISTRATION_CLOSED',
          version: sql`${events.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(
          this.scoped(
            eq(events.status, 'REGISTRATION_OPEN'),
            lte(events.registrationDeadline, this.now()),
          ),
        )
        .returning();
      for (const event of rows) {
        await announceToGroup(tx, event, 'REGISTRATION_CLOSED');
        const organizers = await tx
          .select({ userId: eventOrganizers.userId })
          .from(eventOrganizers)
          .where(eq(eventOrganizers.eventId, event.id));
        await enqueueNotifications(
          tx,
          organizers.map((o) => ({
            eventId: event.id,
            userId: o.userId,
            type: 'REGISTRATION_CLOSED' as const,
            idempotencyKey: `organizer:REGISTRATION_CLOSED:${event.id}:${o.userId}:${event.version}`,
          })),
        );
      }
      if (rows.length) this.logger.info({ count: rows.length }, 'Registrations closed at deadline');
      return rows.map((r) => r.id);
    });
  }

  /** Drawn events whose exchange is well past become COMPLETED. */
  private async completeFinishedEvents(): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(events)
        .set({
          status: 'COMPLETED',
          completedAt: sql`now()`,
          version: sql`${events.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(
          this.scoped(
            eq(events.status, 'DRAW_COMPLETED'),
            lt(events.exchangeDate, new Date(this.now().getTime() - AUTO_COMPLETE_AFTER_MS)),
          ),
        )
        .returning();
      for (const event of rows) await announceToGroup(tx, event, 'EVENT_COMPLETED');
      return rows.map((r) => r.id);
    });
  }

  /** "Closing soon" in the group, 24h before the deadline. */
  private async registrationReminders(): Promise<number> {
    const now = this.now().getTime();
    const open = await this.db
      .select()
      .from(events)
      .where(
        this.scoped(
          eq(events.status, 'REGISTRATION_OPEN'),
          gt(events.registrationDeadline, new Date(now)),
          lte(events.registrationDeadline, new Date(now + DAY)),
        ),
      );
    let n = 0;
    for (const event of open) {
      if (!isDue(event.registrationDeadline.getTime() - DAY, now)) continue;
      // The deadline is part of the key: moving the deadline re-arms the reminder.
      await announceToGroup(
        this.db,
        event,
        'REGISTRATION_CLOSING_SOON',
        `:${event.registrationDeadline.toISOString()}`,
      );
      n++;
    }
    return n;
  }

  /** Private reminders before the exchange, and a receipt check the day after. */
  private async exchangeReminders(): Promise<number> {
    const now = this.now().getTime();
    const drawn = await this.db
      .select()
      .from(events)
      .where(
        this.scoped(
          eq(events.status, 'DRAW_COMPLETED'),
          gt(events.exchangeDate, new Date(now - RECEIPT_AFTER_MS - REMINDER_GRACE_MS)),
          lte(events.exchangeDate, new Date(now + 7 * DAY + REMINDER_GRACE_MS)),
        ),
      );
    let n = 0;
    for (const event of drawn) {
      const exchange = event.exchangeDate.getTime();
      const points = [
        ...EXCHANGE_REMINDERS_MS.map((ms) => exchange - ms),
        exchange - DAY_OF_OFFSET_MS,
      ];
      const due = points.filter((at) => isDue(at, now));
      if (due.length > 0) {
        // Several points can be due after downtime: only the latest one is sent.
        const at = Math.max(...due);
        const people = await this.activeParticipants(event);
        n += await this.enqueue(
          people.map((userId) => ({
            eventId: event.id,
            userId,
            type: 'GIFT_EXCHANGE_APPROACHING' as const,
            idempotencyKey: `exchange:${event.id}:${userId}:${new Date(at).toISOString()}`,
          })),
        );
      }
      if (isDue(exchange + RECEIPT_AFTER_MS, now)) {
        n += await this.enqueue(
          (await this.awaitingReceipt(event)).map((userId) => ({
            eventId: event.id,
            userId,
            type: 'GIFT_RECEIPT_CONFIRMATION' as const,
            idempotencyKey: `receipt:${event.id}:${userId}`,
          })),
        );
      }
    }
    return n;
  }

  private async enqueue(jobs: EnqueueInput[]): Promise<number> {
    await enqueueNotifications(this.db, jobs);
    return jobs.length;
  }

  private async activeParticipants(event: EventRow): Promise<string[]> {
    const rows = await this.db
      .select({ userId: participants.userId })
      .from(participants)
      .where(and(eq(participants.eventId, event.id), eq(participants.status, 'ACTIVE')));
    return rows.map((r) => r.userId);
  }

  /** Recipients whose incoming gift is not marked as received yet. */
  private async awaitingReceipt(event: EventRow): Promise<string[]> {
    const recipient = alias(participants, 'recipient');
    const rows = await this.db
      .select({ userId: recipient.userId })
      .from(assignments)
      .innerJoin(recipient, eq(recipient.id, assignments.recipientId))
      .where(
        and(
          eq(assignments.eventId, event.id),
          ne(assignments.giftStatus, 'RECEIVED'),
          inArray(recipient.status, ['ACTIVE']),
        ),
      );
    return rows.map((r) => r.userId);
  }
}
