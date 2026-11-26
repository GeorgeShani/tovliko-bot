import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiConversationService } from '@/ai/memory/conversation.service.js';
import { aiConversations, aiMessages } from '@/database/schema/index.js';
import { createFixture } from '../fixtures/event-fixture.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('AI conversation memory (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, app } = f;
  const convos = app.conversations;

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());

  const scope = (u: { actor: { userId: string; telegramId: number } }, over: object = {}) => ({
    userId: u.actor.userId,
    chatId: u.actor.telegramId,
    assistantType: 'GENERAL' as const,
    ...over,
  });

  it('creates one conversation per scope, even under concurrency', async () => {
    const u = await f.newUser();
    const all = await Promise.all(Array.from({ length: 5 }, () => convos.getOrCreate(scope(u))));
    expect(new Set(all.map((c) => c.id)).size).toBe(1);
    expect(all[0]!.expiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('keeps conversations separate per user, topic, event and assistant', async () => {
    const [a, b] = [await f.newUser(), await f.newUser()];
    const { event } = await f.eventWith(3);
    const base = await convos.getOrCreate(scope(a));
    const others = [
      await convos.getOrCreate(scope(b, { chatId: a.actor.telegramId })), // other user, same chat id
      await convos.getOrCreate(scope(a, { threadId: 42 })),
      await convos.getOrCreate(scope(a, { eventId: event.id })),
      await convos.getOrCreate(scope(a, { assistantType: 'ORGANIZER' })),
    ];
    expect(new Set([base.id, ...others.map((c) => c.id)]).size).toBe(5);
  });

  it('returns history oldest-first, bounded, and never another user’s messages', async () => {
    const [a, b] = [await f.newUser(), await f.newUser()];
    const ca = await convos.getOrCreate(scope(a));
    const cb = await convos.getOrCreate(scope(b));
    await convos.append(ca.id, [
      { role: 'user', text: 'a-1' },
      { role: 'assistant', text: 'a-2' },
      { role: 'user', text: 'a-3' },
    ]);
    await convos.append(cb.id, [{ role: 'user', text: 'SECRET-OF-B' }]);

    expect((await convos.history(ca.id)).map((m) => m.text)).toEqual(['a-1', 'a-2', 'a-3']);
    expect((await convos.history(ca.id, 2)).map((m) => m.text)).toEqual(['a-2', 'a-3']);
    const everything = JSON.stringify(await convos.history(ca.id, 100));
    expect(everything).not.toContain('SECRET-OF-B');
  });

  it('stores only plain text, never tool data', async () => {
    const u = await f.newUser();
    const c = await convos.getOrCreate(scope(u));
    await convos.append(c.id, [{ role: 'user', text: 'hi' }]);
    const rows = await db.select().from(aiMessages).where(eq(aiMessages.conversationId, c.id));
    expect(rows.every((r) => Object.keys(r.content).join() === 'text')).toBe(true);
  });

  it('/reset_ai forgets only the matching chat and topic', async () => {
    const u = await f.newUser();
    const main = await convos.getOrCreate(scope(u));
    const topic = await convos.getOrCreate(scope(u, { threadId: 7 }));
    await convos.append(main.id, [{ role: 'user', text: 'x' }]);
    await convos.append(topic.id, [{ role: 'user', text: 'y' }]);

    expect(
      await convos.reset({ userId: u.actor.userId, chatId: u.actor.telegramId, threadId: null }),
    ).toBe(1);
    expect(
      await db.select().from(aiMessages).where(eq(aiMessages.conversationId, main.id)),
    ).toHaveLength(0);
    expect(await convos.history(topic.id)).toHaveLength(1); // the topic was untouched

    // Another user's identical chat id is never affected.
    const other = await f.newUser();
    expect(
      await convos.reset({ userId: other.actor.userId, chatId: u.actor.telegramId, threadId: 7 }),
    ).toBe(0);
    expect(await convos.history(topic.id)).toHaveLength(1);
  });

  it('summarizes older messages once a conversation grows', async () => {
    const small = new AiConversationService(db, {
      conversationRetentionDays: 30,
      summaryTriggerMessages: 5,
      historyMessages: 2,
    });
    const u = await f.newUser();
    const c = await small.getOrCreate(scope(u));
    const texts = Array.from({ length: 8 }, (_, i) => `m${i}`);
    await small.append(
      c.id,
      texts.map((t, i) => ({ role: i % 2 ? 'assistant' : 'user', text: t }) as const),
    );

    const seen: string[][] = [];
    const did = await small.compactIfNeeded(c.id, async (prev, older) => {
      seen.push(older.map((m) => m.text));
      return `${prev ?? ''}S(${older.length})`;
    });
    expect(did).toBe(true);
    expect(seen[0]).toEqual(texts.slice(0, 6)); // everything but the newest 2
    expect((await small.history(c.id, 10)).map((m) => m.text)).toEqual(['m6', 'm7']);
    expect(await small.summary(c.id)).toBe('S(6)');

    // Below the trigger nothing happens.
    expect(await small.compactIfNeeded(c.id, async () => 'never')).toBe(false);
  });

  it('purges expired conversations and deletes everything for a user on request', async () => {
    const u = await f.newUser();
    const c = await convos.getOrCreate(scope(u));
    await convos.append(c.id, [{ role: 'user', text: 'old' }]);
    await db
      .update(aiConversations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(aiConversations.id, c.id));
    expect(await convos.purgeExpired()).toBeGreaterThanOrEqual(1);
    expect(
      await db.select().from(aiConversations).where(eq(aiConversations.id, c.id)),
    ).toHaveLength(0);

    const again = await convos.getOrCreate(scope(u));
    await convos.getOrCreate(scope(u, { threadId: 9 }));
    expect(await convos.deleteAllForUser(u.actor.userId)).toBe(2);
    expect(
      await db.select().from(aiMessages).where(eq(aiMessages.conversationId, again.id)),
    ).toHaveLength(0);
  });
});
