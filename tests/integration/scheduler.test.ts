import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { events, notificationJobs } from '@/database/schema/index.js';
import { NotificationProcessor } from '@/jobs/processor.js';
import { ReminderScheduler, isDue, REMINDER_GRACE_MS } from '@/jobs/scheduler.js';
import { createFixture } from '../fixtures/event-fixture.js';

const url = process.env.TEST_DATABASE_URL;
const HOUR = 3_600_000;

describe('isDue', () => {
  it('fires once the time has come, within the grace period only', () => {
    const now = Date.UTC(2026, 11, 20, 12);
    expect(isDue(now - 1000, now)).toBe(true);
    expect(isDue(now + 1000, now)).toBe(false);
    expect(isDue(now - REMINDER_GRACE_MS - 1, now)).toBe(false);
  });
});

describe.skipIf(!url)('reminder scheduler (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, gateway, services } = f;
  const clock = { now: new Date('2026-12-01T00:00:00Z') };
  let groupId = '';
  const changed: string[] = [];
  const scheduler = () =>
    new ReminderScheduler(
      db,
      f.logger,
      { onEventChanged: async (id) => void changed.push(id) },
      () => clock.now,
      { groupIds: [groupId] },
    );
  const at = (iso: string, offsetMs = 0) => {
    clock.now = new Date(new Date(iso).getTime() + offsetMs);
  };

  // Fixture defaults: deadline 2026-12-10T19:59Z, exchange 2026-12-25T19:59Z.
  const DEADLINE = '2026-12-10T19:59:00Z';
  const EXCHANGE = '2026-12-25T19:59:00Z';

  beforeAll(async () => {
    await f.setup();
    groupId = (await services.groups.getByChatId(f.chatId))!.id;
  });
  afterAll(() => f.cleanup());
  afterEach(async () => {
    await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.groupId, groupId));
    gateway.sent.length = 0;
    changed.length = 0;
  });

  const jobsOf = (eventId: string, type?: (typeof notificationJobs.$inferSelect)['type']) =>
    db
      .select()
      .from(notificationJobs)
      .where(
        type
          ? and(eq(notificationJobs.eventId, eventId), eq(notificationJobs.type, type))
          : eq(notificationJobs.eventId, eventId),
      );

  async function drawn(n = 3) {
    const { event, people } = await f.eventWith(n);
    await services.draw.draw({ actor: f.organizer, eventId: event.id });
    return { event, people };
  }

  it('closes registration at the deadline, tells the group and organizers, once', async () => {
    const { event } = await f.eventWith(3);
    at(DEADLINE, 60_000);
    const result = await scheduler().tick();
    expect(result.closed).toBeGreaterThanOrEqual(1);
    const [fresh] = await db.select().from(events).where(eq(events.id, event.id));
    expect(fresh!.status).toBe('REGISTRATION_CLOSED');
    expect(changed).toContain(event.id);

    const jobs = await jobsOf(event.id, 'REGISTRATION_CLOSED');
    expect(jobs.filter((j) => j.telegramChatId === f.chatId)).toHaveLength(1);
    expect(jobs.filter((j) => j.userId === f.organizer.userId)).toHaveLength(1);

    await scheduler().tick();
    expect(await jobsOf(event.id, 'REGISTRATION_CLOSED')).toHaveLength(jobs.length);
  });

  it('posts "closing soon" to the group 24h before the deadline, not earlier and not twice', async () => {
    const { event } = await f.eventWith(2);
    at(DEADLINE, -30 * HOUR);
    await scheduler().tick();
    expect(await jobsOf(event.id, 'REGISTRATION_CLOSING_SOON')).toHaveLength(0);

    at(DEADLINE, -23 * HOUR);
    await scheduler().tick();
    await scheduler().tick();
    const jobs = await jobsOf(event.id, 'REGISTRATION_CLOSING_SOON');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.telegramChatId).toBe(f.chatId);
    expect(jobs[0]!.userId).toBeNull();
  });

  it('sends exchange reminders to every participant, idempotently', async () => {
    const { event, people } = await drawn(3);
    at(EXCHANGE, -3 * 24 * HOUR + HOUR);
    await scheduler().tick();
    await scheduler().tick();
    const jobs = await jobsOf(event.id, 'GIFT_EXCHANGE_APPROACHING');
    expect(jobs).toHaveLength(3);
    expect(new Set(jobs.map((j) => j.userId))).toEqual(new Set(people.map((p) => p.actor.userId)));
  });

  it('after downtime, only the latest due reminder is sent', async () => {
    const { event } = await drawn(3);
    // Both the 1-day and the morning-of reminders are due here.
    at(EXCHANGE, -14 * HOUR);
    await scheduler().tick();
    const jobs = await jobsOf(event.id, 'GIFT_EXCHANGE_APPROACHING');
    expect(jobs).toHaveLength(3);
    const morning = new Date(new Date(EXCHANGE).getTime() - (14 * HOUR + 59 * 60_000));
    expect(jobs.every((j) => j.idempotencyKey.endsWith(morning.toISOString()))).toBe(true);
  });

  it('asks for receipt confirmation only where the gift is not marked received', async () => {
    const { event, people } = await drawn(3);
    at(EXCHANGE, -HOUR);
    await f.app.giftStatus.set({ actor: people[0]!.actor, eventId: event.id, status: 'RECEIVED' });
    at(EXCHANGE, 13 * HOUR);
    await scheduler().tick();
    const jobs = await jobsOf(event.id, 'GIFT_RECEIPT_CONFIRMATION');
    expect(jobs).toHaveLength(2);
    expect(jobs.some((j) => j.userId === people[0]!.actor.userId)).toBe(false);
  });

  it('completes drawn events a week after the exchange and announces it', async () => {
    const { event } = await drawn(3);
    at(EXCHANGE, 7 * 24 * HOUR + HOUR);
    const result = await scheduler().tick();
    expect(result.completed).toBeGreaterThanOrEqual(1);
    const [fresh] = await db.select().from(events).where(eq(events.id, event.id));
    expect(fresh!.status).toBe('COMPLETED');
    expect(fresh!.completedAt).not.toBeNull();
    expect(await jobsOf(event.id, 'EVENT_COMPLETED')).toHaveLength(1);
  });

  it('the processor delivers group-targeted jobs to the group chat', async () => {
    const { event } = await f.eventWith(2);
    at(DEADLINE, 60_000);
    await scheduler().tick();
    const processor = new NotificationProcessor(db, gateway, f.logger, {
      maxAttempts: 3,
      now: () => clock.now,
      sendDelayMs: 0,
      botUsername: () => 'TovlikoTestBot',
    });
    // Earlier tests left jobs in the queue too: drain it.
    while ((await processor.tick()) > 0);
    const toGroup = gateway.sent.filter((m) => m.chatId === f.chatId);
    expect(toGroup.some((m) => m.view.text.includes('Registration for'))).toBe(true);
    const toOrganizer = gateway.sent.find((m) => m.chatId === f.organizer.telegramId);
    expect(toOrganizer?.view.buttons[0]?.[0]?.url).toContain('TovlikoTestBot');
    const jobs = await jobsOf(event.id, 'REGISTRATION_CLOSED');
    expect(jobs.every((j) => j.status === 'SENT')).toBe(true);
  });

  it('organizers can complete an event by hand; the group is told', async () => {
    const { event } = await drawn(3);
    const current = (await services.events.getEvent(event.id))!;
    const done = await services.events.transition({
      actor: f.organizer,
      eventId: event.id,
      to: 'COMPLETED',
      expectedVersion: current.version,
    });
    expect(done.status).toBe('COMPLETED');
    expect(done.completedAt).not.toBeNull();
    expect(await jobsOf(event.id, 'EVENT_COMPLETED')).toHaveLength(1);
  });
});
