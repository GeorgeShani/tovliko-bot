import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { events, notificationJobs, users } from '@/database/schema/index.js';
import { NotificationProcessor, backoffMs } from '@/jobs/processor.js';
import { GatewayError } from '@/modules/dashboards/chat-gateway.js';
import { enqueueNotifications } from '@/modules/notifications/outbox.js';
import { createFixture } from '../fixtures/event-fixture.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe('backoff', () => {
  it('grows exponentially and is capped at one hour', () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(20)).toBe(3_600_000);
  });
});

describe.skipIf(!url)('notification outbox & worker (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, gateway, services } = f;
  const clock = { now: new Date('2026-12-02T10:00:00Z') };
  const processor = (maxAttempts = 3) =>
    new NotificationProcessor(db, gateway, f.logger, {
      maxAttempts,
      now: () => clock.now,
      sendDelayMs: 0,
    });

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());
  afterEach(async () => {
    const group = await services.groups.getByChatId(f.chatId);
    await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.groupId, group!.id));
    gateway.failNext.clear();
    gateway.failSendTo.clear();
    gateway.sent.length = 0;
  });

  async function drawn(n: number, ready = true) {
    const { event, people } = await f.eventWith(n);
    if (!ready) await services.users.markPrivateChatBlocked(people[0]!.actor.telegramId);
    await services.draw.draw({ actor: f.organizer, eventId: event.id });
    return { event, people };
  }
  const jobsOf = (eventId: string) =>
    db.select().from(notificationJobs).where(eq(notificationJobs.eventId, eventId));

  it('delivers assignment notifications privately, without revealing anyone', async () => {
    const { event, people } = await drawn(3);
    const handled = await processor().tick();
    expect(handled).toBe(3);

    const jobs = await jobsOf(event.id);
    expect(jobs.every((j) => j.status === 'SENT')).toBe(true);
    const dms = gateway.sent.filter((m) => people.some((p) => p.actor.telegramId === m.chatId));
    expect(dms).toHaveLength(3);
    for (const dm of dms) {
      for (const p of people) expect(dm.view.text).not.toContain(p.name); // no names in the DM
      expect(dm.view.buttons[0]![0]!.callbackData).toBe(`rv:${event.id}`);
    }
  });

  it('skips users who never started the bot and users who blocked it', async () => {
    const { event, people } = await drawn(3, false);
    gateway.failSendTo.add(people[1]!.actor.telegramId);
    await processor().tick();

    const jobs = await jobsOf(event.id);
    const by = (i: number) => jobs.find((j) => j.userId === people[i]!.actor.userId)!;
    expect(by(0)).toMatchObject({ status: 'SKIPPED', lastErrorCode: 'NO_PRIVATE_CHAT' });
    expect(by(1)).toMatchObject({ status: 'SKIPPED', lastErrorCode: 'BLOCKED' });
    expect(by(2).status).toBe('SENT');
    const [u] = await db.select().from(users).where(eq(users.id, people[1]!.actor.userId));
    expect(u!.privateChatReady).toBe(false);
  });

  it('retries transient failures with backoff, then succeeds', async () => {
    const { event, people } = await drawn(3);
    gateway.failNext.set(people[0]!.actor.telegramId, new GatewayError('other', 'boom'));
    const p = processor();
    await p.tick();

    let job = (await jobsOf(event.id)).find((j) => j.userId === people[0]!.actor.userId)!;
    expect(job.status).toBe('PENDING');
    expect(job.attempts).toBe(1);
    expect(job.nextAttemptAt.getTime()).toBe(clock.now.getTime() + backoffMs(1));

    expect(await p.tick()).toBe(0); // not due yet
    clock.now = new Date(clock.now.getTime() + backoffMs(1) + 1);
    expect(await p.tick()).toBe(1);
    job = (await jobsOf(event.id)).find((j) => j.userId === people[0]!.actor.userId)!;
    expect(job.status).toBe('SENT');
    expect(job.attempts).toBe(2);
  });

  it('gives up after the maximum attempts, leaving the assignments untouched', async () => {
    const { event, people } = await drawn(3);
    const before = await services.assignments.getMyRecipient(event.id, people[0]!.actor.userId);
    const p = processor(2);
    for (let i = 0; i < 2; i++) {
      gateway.failNext.set(people[0]!.actor.telegramId, new GatewayError('other', 'boom'));
      await p.tick();
      clock.now = new Date(clock.now.getTime() + 3_600_000);
    }
    const job = (await jobsOf(event.id)).find((j) => j.userId === people[0]!.actor.userId)!;
    expect(job).toMatchObject({ status: 'FAILED', lastErrorCode: 'SEND_FAILED', attempts: 2 });
    const after = await services.assignments.getMyRecipient(event.id, people[0]!.actor.userId);
    expect(after.recipientName).toBe(before.recipientName);
  });

  it('honours Telegram rate limits without burning attempts', async () => {
    const { event, people } = await drawn(3);
    gateway.failNext.set(
      people[0]!.actor.telegramId,
      new GatewayError('rate_limited', 'Too Many Requests', 17),
    );
    await processor().tick();
    const job = (await jobsOf(event.id)).find((j) => j.userId === people[0]!.actor.userId)!;
    expect(job.status).toBe('PENDING');
    expect(job.attempts).toBe(0);
    expect(job.nextAttemptAt.getTime()).toBe(clock.now.getTime() + 17_000);
  });

  it('never sends a job twice when processors run concurrently', async () => {
    const { event, people } = await drawn(5);
    await Promise.all([processor().tick(), processor().tick(), processor().tick()]);
    const dms = gateway.sent.filter((m) => people.some((p) => p.actor.telegramId === m.chatId));
    expect(dms).toHaveLength(5);
    expect((await jobsOf(event.id)).every((j) => j.status === 'SENT')).toBe(true);
  });

  it('recovers jobs abandoned by a crashed worker', async () => {
    const { event } = await drawn(3);
    // Simulate a worker that claimed the jobs and died.
    const claimedAt = new Date(clock.now.getTime() - 10 * 60_000);
    await db
      .update(notificationJobs)
      .set({ status: 'PROCESSING', claimedAt, attempts: 1 })
      .where(eq(notificationJobs.eventId, event.id));

    // Fresh claims are left alone...
    const fresh = new NotificationProcessor(db, gateway, f.logger, {
      maxAttempts: 3,
      now: () => new Date(claimedAt.getTime() + 60_000),
      sendDelayMs: 0,
    });
    expect(await fresh.tick()).toBe(0);
    // ...stale ones are picked up again.
    expect(await processor().tick()).toBe(3);
    expect((await jobsOf(event.id)).every((j) => j.status === 'SENT')).toBe(true);
  });

  it('enqueueing the same logical notification twice is a no-op', async () => {
    const { event, people } = await drawn(3);
    const job = {
      eventId: event.id,
      userId: people[0]!.actor.userId,
      type: 'WISHLIST_UPDATED' as const,
      idempotencyKey: `test-dup:${event.id}`,
    };
    await enqueueNotifications(db, [job]);
    await enqueueNotifications(db, [job]);
    const rows = await db
      .select()
      .from(notificationJobs)
      .where(eq(notificationJobs.idempotencyKey, job.idempotencyKey));
    expect(rows).toHaveLength(1);
  });

  it('writes nothing if the surrounding transaction rolls back (outbox atomicity)', async () => {
    const { event, people } = await drawn(3);
    const key = `rolled-back:${event.id}`;
    await expect(
      db.transaction(async (tx) => {
        await enqueueNotifications(tx, [
          {
            eventId: event.id,
            userId: people[0]!.actor.userId,
            type: 'WISHLIST_UPDATED',
            idempotencyKey: key,
          },
        ]);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    const rows = await db.execute(
      sql`select 1 from notification_jobs where idempotency_key = ${key}`,
    );
    expect(rows.rows).toHaveLength(0);
  });
});
