import { and, eq, notInArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { assignments, events, notificationJobs, participants } from '@/database/schema/index.js';
import { AssignmentsService } from '@/modules/assignments/assignments.service.js';
import { createFixture } from '../fixtures/event-fixture.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('secret santa draw (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, services } = f;

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());

  async function assignmentsOf(eventId: string) {
    return db.select().from(assignments).where(eq(assignments.eventId, eventId));
  }
  /** Test cleanup: free the group for the next event regardless of state. */
  async function cancel(eventId: string) {
    await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.id, eventId));
  }

  afterEach(async () => {
    const group = await services.groups.getByChatId(f.chatId);
    await db
      .update(events)
      .set({ status: 'CANCELLED' })
      .where(
        and(
          eq(events.groupId, group!.id),
          notInArray(events.status, ['CANCELLED', 'COMPLETED', 'ARCHIVED']),
        ),
      );
  });

  it('rejects non-organizers', async () => {
    const { event, people } = await f.eventWith(3);
    await expect(
      services.draw.draw({ actor: people[0]!.actor, eventId: event.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await assignmentsOf(event.id)).toHaveLength(0);
    await cancel(event.id);
  });

  it('needs at least three participants', async () => {
    const { event } = await f.eventWith(2);
    await expect(
      services.draw.draw({ actor: f.organizer, eventId: event.id }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await cancel(event.id);
  });

  it('refuses to draw a draft event', async () => {
    const draft = await services.events.createEvent({
      actor: f.organizer,
      groupChatId: f.chatId,
      config: f.config(),
    });
    await expect(
      services.draw.draw({ actor: f.organizer, eventId: draft.id }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await cancel(draft.id);
  });

  it('draws a valid single-cycle assignment and locks registration', async () => {
    const { event, people } = await f.eventWith(7);
    const result = await services.draw.draw({
      actor: f.organizer,
      eventId: event.id,
      expectedParticipants: 7,
    });
    expect(result.event.status).toBe('DRAW_COMPLETED');
    expect(result.event.version).toBe(event.version + 1);

    const rows = await assignmentsOf(event.id);
    expect(rows).toHaveLength(7);
    expect(new Set(rows.map((r) => r.giverId)).size).toBe(7);
    expect(new Set(rows.map((r) => r.recipientId)).size).toBe(7);
    expect(rows.every((r) => r.giverId !== r.recipientId)).toBe(true);
    expect(rows.every((r) => r.giftStatus === 'NOT_PURCHASED')).toBe(true);

    const next = new Map(rows.map((r) => [r.giverId, r.recipientId]));
    expect(rows.every((r) => next.get(r.recipientId) !== r.giverId)).toBe(true);
    let cur = rows[0]!.giverId;
    let steps = 0;
    do {
      cur = next.get(cur)!;
      steps++;
    } while (cur !== rows[0]!.giverId);
    expect(steps).toBe(7);

    // Registration is locked.
    const late = await f.newUser();
    await expect(
      services.participants.join({ actor: late.actor, eventId: event.id, chatId: f.chatId }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(
      services.participants.leave({ actor: people[0]!.actor, eventId: event.id, chatId: f.chatId }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await cancel(event.id).catch(() => undefined);
  });

  it('can start from closed registration too', async () => {
    const { event } = await f.eventWith(3);
    const [e] = await db.select().from(events).where(eq(events.id, event.id));
    const closed = await services.events.transition({
      actor: f.organizer,
      eventId: event.id,
      to: 'REGISTRATION_CLOSED',
      expectedVersion: e!.version,
    });
    const result = await services.draw.draw({ actor: f.organizer, eventId: closed.id });
    expect(result.event.status).toBe('DRAW_COMPLETED');
  });

  it('writes one outbox job per participant in the same transaction', async () => {
    const { event, people } = await f.eventWith(4);
    await services.draw.draw({ actor: f.organizer, eventId: event.id });
    const jobs = await db
      .select()
      .from(notificationJobs)
      .where(eq(notificationJobs.eventId, event.id));
    expect(jobs).toHaveLength(4);
    expect(jobs.every((j) => j.type === 'ASSIGNMENT_AVAILABLE' && j.status === 'PENDING')).toBe(
      true,
    );
    expect(new Set(jobs.map((j) => j.userId))).toEqual(new Set(people.map((p) => p.actor.userId)));
  });

  it('cannot be run twice, even concurrently', async () => {
    const { event } = await f.eventWith(5);
    const results = await Promise.allSettled([
      services.draw.draw({ actor: f.organizer, eventId: event.id }),
      services.draw.draw({ actor: f.organizer, eventId: event.id }),
      services.draw.draw({ actor: f.organizer, eventId: event.id }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results.filter((x): x is PromiseRejectedResult => x.status === 'rejected')) {
      expect((r.reason as { code: string }).code).toBe('CONFLICT');
    }
    expect(await assignmentsOf(event.id)).toHaveLength(5);
    const jobs = await db
      .select()
      .from(notificationJobs)
      .where(eq(notificationJobs.eventId, event.id));
    expect(jobs).toHaveLength(5);
  });

  it('aborts with nothing persisted when the participant list changed', async () => {
    const { event } = await f.eventWith(4);
    await expect(
      services.draw.draw({ actor: f.organizer, eventId: event.id, expectedParticipants: 5 }),
    ).rejects.toMatchObject({ code: 'STALE' });
    expect(await assignmentsOf(event.id)).toHaveLength(0);
    const [e] = await db.select().from(events).where(eq(events.id, event.id));
    expect(e!.status).toBe('REGISTRATION_OPEN');
  });

  it('rolls back completely if generation fails midway', async () => {
    const broken = createFixture(url ?? '', {
      random: () => {
        throw new Error('rng failure');
      },
    });
    await broken.setup();
    try {
      const { event } = await broken.eventWith(3);
      await expect(
        broken.services.draw.draw({ actor: broken.organizer, eventId: event.id }),
      ).rejects.toThrow('rng failure');
      const rows = await broken.db
        .select()
        .from(assignments)
        .where(eq(assignments.eventId, event.id));
      expect(rows).toHaveLength(0);
      const [e] = await broken.db.select().from(events).where(eq(events.id, event.id));
      expect(e!.status).toBe('REGISTRATION_OPEN');
      const jobs = await broken.db
        .select()
        .from(notificationJobs)
        .where(eq(notificationJobs.eventId, event.id));
      expect(jobs).toHaveLength(0);
    } finally {
      await broken.cleanup();
    }
  });

  describe('recipient retrieval', () => {
    it('gives each participant exactly their own recipient, persistently', async () => {
      const { event, people } = await f.eventWith(6);
      await services.draw.draw({ actor: f.organizer, eventId: event.id });
      const rows = await assignmentsOf(event.id);
      const parts = await db.select().from(participants).where(eq(participants.eventId, event.id));
      const userOf = new Map(parts.map((p) => [p.id, p.userId]));
      const nameOf = new Map(people.map((p) => [p.actor.userId, p.name]));

      for (const p of people) {
        const mine = await services.assignments.getMyRecipient(event.id, p.actor.userId);
        const row = rows.find((r) => userOf.get(r.giverId) === p.actor.userId)!;
        expect(mine.recipientName).toBe(nameOf.get(userOf.get(row.recipientId)!));
        expect(mine.recipientName).not.toBe(p.name);
        expect(mine.giftStatus).toBe('NOT_PURCHASED');
      }
      // "Restart": a brand-new service instance reads the same data.
      const fresh = new AssignmentsService(db);
      const again = await fresh.getMyRecipient(event.id, people[0]!.actor.userId);
      const first = await services.assignments.getMyRecipient(event.id, people[0]!.actor.userId);
      expect(again.recipientName).toBe(first.recipientName);
    });

    it('is unavailable before the draw and to non-participants, including the organizer', async () => {
      const { event, people } = await f.eventWith(3);
      await expect(
        services.assignments.getMyRecipient(event.id, people[0]!.actor.userId),
      ).rejects.toMatchObject({ code: 'INVALID_STATE' });

      await services.draw.draw({ actor: f.organizer, eventId: event.id });
      const outsider = await f.newUser();
      await expect(
        services.assignments.getMyRecipient(event.id, outsider.actor.userId),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // The organizer is not a participant here, so they learn nothing.
      await expect(
        services.assignments.getMyRecipient(event.id, f.organizer.userId),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('exposes no API that returns the full mapping', () => {
      const methods = Object.getOwnPropertyNames(AssignmentsService.prototype).sort();
      // Per-person reads plus one aggregate (counts only; see giftProgress tests).
      // incomingGiftStatus returns a status only, never the giver.
      expect(methods).toEqual([
        'constructor',
        'findMyRecipient',
        'getMyRecipient',
        'giftProgress',
        'incomingGiftStatus',
      ]);
    });
  });

  describe('database constraints', () => {
    it('rejects self-assignment and cross-event pairings', async () => {
      const a = await f.eventWith(3);
      const partsA = await db
        .select()
        .from(participants)
        .where(eq(participants.eventId, a.event.id));
      const p1 = partsA[0]!;
      await expect(
        db.insert(assignments).values({ eventId: a.event.id, giverId: p1.id, recipientId: p1.id }),
      ).rejects.toThrow();

      // A participant of a different event cannot be referenced.
      const g2 = await f.newGroup();
      f.gateway.admins.add(`${g2.chatId}:${f.organizer.telegramId}`);
      const eventB = await services.events.createEvent({
        actor: f.organizer,
        groupChatId: g2.chatId,
        config: f.config(),
      });
      await services.events.transition({
        actor: f.organizer,
        eventId: eventB.id,
        to: 'REGISTRATION_OPEN',
        expectedVersion: eventB.version,
      });
      const outsider = await f.newUser();
      f.gateway.members.add(`${g2.chatId}:${outsider.actor.telegramId}`);
      await services.participants.join({
        actor: outsider.actor,
        eventId: eventB.id,
        chatId: g2.chatId,
      });
      const [q1] = await db.select().from(participants).where(eq(participants.eventId, eventB.id));
      await expect(
        db.insert(assignments).values({ eventId: a.event.id, giverId: p1.id, recipientId: q1!.id }),
      ).rejects.toThrow();
    });
  });
});
