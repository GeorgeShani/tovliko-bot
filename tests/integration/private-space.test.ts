import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { events, privateTopics } from '@/database/schema/index.js';
import { GatewayError } from '@/modules/dashboards/chat-gateway.js';
import { createFixture } from '../fixtures/event-fixture.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('private space & topics (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, gateway, services } = f;

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());
  afterEach(async () => {
    const group = await services.groups.getByChatId(f.chatId);
    await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.groupId, group!.id));
    gateway.topicsSupported = true;
    gateway.sent.length = 0;
    gateway.topicsCreated.length = 0;
    gateway.deadThreads.clear();
    gateway.failNext.clear();
  });

  const topicRow = (eventId: string, userId: string) =>
    db
      .select()
      .from(privateTopics)
      .where(and(eq(privateTopics.eventId, eventId), eq(privateTopics.userId, userId)))
      .then((r) => r[0]);

  it('creates the topic lazily and exactly once, even under concurrent opens', async () => {
    const { event, people } = await f.eventWith(3);
    const me = people[0]!.actor;
    expect(await topicRow(event.id, me.userId)).toBeUndefined();

    await Promise.all(
      Array.from({ length: 5 }, () =>
        services.privateSpace.open({ eventId: event.id, userId: me.userId }),
      ),
    );
    expect(gateway.topicsCreated).toHaveLength(1);
    const row = await topicRow(event.id, me.userId);
    expect(row).toMatchObject({
      status: 'ACTIVE',
      messageThreadId: gateway.topicsCreated[0]!.threadId,
    });

    const mine = gateway.sent.filter((m) => m.chatId === me.telegramId);
    expect(mine).toHaveLength(5);
    expect(mine.every((m) => m.threadId === row!.messageThreadId)).toBe(true);
    expect(gateway.topicsCreated[0]!.name).toContain(event.name);
  });

  it('keeps one topic per event and user', async () => {
    const { event, people } = await f.eventWith(3);
    await services.privateSpace.open({ eventId: event.id, userId: people[0]!.actor.userId });
    await services.privateSpace.open({ eventId: event.id, userId: people[1]!.actor.userId });
    const threads = gateway.sent.map((m) => m.threadId);
    expect(new Set(threads).size).toBe(2);
  });

  it('falls back to the plain private chat when topics are unavailable, and retries later', async () => {
    const { event, people } = await f.eventWith(3);
    const me = people[0]!.actor;
    gateway.topicsSupported = false;
    await services.privateSpace.open({ eventId: event.id, userId: me.userId });
    expect(gateway.sent.at(-1)).toMatchObject({ chatId: me.telegramId });
    expect(gateway.sent.at(-1)!.threadId).toBeUndefined();
    expect((await topicRow(event.id, me.userId))!.status).toBe('UNAVAILABLE');

    gateway.topicsSupported = true; // e.g. the user enabled topics later
    await services.privateSpace.open({ eventId: event.id, userId: me.userId });
    expect(gateway.topicsCreated).toHaveLength(1);
    expect((await topicRow(event.id, me.userId))!.status).toBe('ACTIVE');
  });

  it('recreates a topic the user deleted', async () => {
    const { event, people } = await f.eventWith(3);
    const me = people[0]!.actor;
    await services.privateSpace.open({ eventId: event.id, userId: me.userId });
    const oldThread = (await topicRow(event.id, me.userId))!.messageThreadId!;

    gateway.deadThreads.add(oldThread);
    await services.privateSpace.open({ eventId: event.id, userId: me.userId });

    const row = (await topicRow(event.id, me.userId))!;
    expect(row.status).toBe('ACTIVE');
    expect(row.messageThreadId).not.toBe(oldThread);
    expect(gateway.sent.at(-1)).toMatchObject({
      chatId: me.telegramId,
      threadId: row.messageThreadId,
    });
  });

  it('refuses non-participants and users who have not started the bot', async () => {
    const { event } = await f.eventWith(3);
    const stranger = await f.newUser();
    await expect(
      services.privateSpace.open({ eventId: event.id, userId: stranger.actor.userId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const cold = await f.newUser('Cold', { ready: false });
    await services.participants.join({ actor: cold.actor, eventId: event.id, chatId: f.chatId });
    await expect(
      services.privateSpace.open({ eventId: event.id, userId: cold.actor.userId }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('surfaces a blocked bot as a typed error', async () => {
    const { event, people } = await f.eventWith(3);
    const me = people[0]!.actor;
    gateway.failNext.set(me.telegramId, new GatewayError('blocked', 'blocked'));
    await expect(
      services.privateSpace.open({ eventId: event.id, userId: me.userId }),
    ).rejects.toMatchObject({ kind: 'blocked' });
  });

  it('shows the recipient to the giver only, never their own Secret Santa', async () => {
    const { event, people } = await f.eventWith(4);
    await services.draw.draw({ actor: f.organizer, eventId: event.id });

    for (const p of people) {
      const mine = await services.assignments.getMyRecipient(event.id, p.actor.userId);
      const view = await services.privateSpace.renderDashboard(event.id, p.actor.userId);
      expect(view.text).toContain(`Recipient: ${mine.recipientName}`);
      // Who gave to me must never appear: find my giver and check their name is absent
      // unless they are also my recipient (impossible: no reciprocal pairs).
      for (const q of people) {
        const theirs = await services.assignments.getMyRecipient(event.id, q.actor.userId);
        if (theirs.recipientName === p.name) {
          expect(view.text).not.toContain(q.name);
        }
      }
    }
  });

  it('lists only my running events', async () => {
    const { event, people } = await f.eventWith(3);
    const listed = await services.privateSpace.listEvents(people[0]!.actor.userId);
    expect(listed.map((e) => e.eventId)).toEqual([event.id]);
    const outsider = await f.newUser();
    expect(await services.privateSpace.listEvents(outsider.actor.userId)).toEqual([]);
  });
});
