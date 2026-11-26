import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { aiPendingActions, eventOrganizers, events } from '@/database/schema/index.js';
import { createFixture } from '../fixtures/event-fixture.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('AI pending actions (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, app } = f;

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());
  afterEach(async () => {
    const group = await app.groups.getByChatId(f.chatId);
    await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.groupId, group!.id));
    f.gateway.sent.length = 0;
  });

  const statusOf = async (id: string) =>
    (await db.select().from(aiPendingActions).where(eq(aiPendingActions.id, id)))[0]!.status;
  const FUTURE = '2030-06-01T19:59:00.000Z';
  const FUTURE2 = '2030-06-20T19:59:00.000Z';

  describe('safety properties', () => {
    it('only the owner can confirm or cancel; others learn nothing', async () => {
      const { event, people } = await f.eventWith(3);
      const [owner, other] = [people[0]!.actor, people[1]!.actor];
      const p = await app.pending.create({
        actor: owner,
        type: 'WISHLIST_UPDATE',
        eventId: event.id,
        payload: { eventId: event.id, addInterests: ['tea'], addItems: [], preview: 'x' },
      });
      await expect(app.pending.confirm({ actor: other, id: p.id })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(app.pending.cancel({ actor: other, id: p.id })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      // A random id looks exactly the same as someone else's id.
      await expect(
        app.pending.confirm({ actor: owner, id: '00000000-0000-4000-8000-000000000000' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await statusOf(p.id)).toBe('PENDING');
      expect(await app.pending.describe({ actor: other, id: p.id })).toBeUndefined();
      expect(await app.pending.describe({ actor: owner, id: p.id })).toMatchObject({
        preview: 'x',
      });
    });

    it('is single-use, even when confirmed concurrently', async () => {
      const { event, people } = await f.eventWith(3);
      const owner = people[0]!.actor;
      const p = await app.pending.create({
        actor: owner,
        type: 'WISHLIST_UPDATE',
        eventId: event.id,
        payload: {
          eventId: event.id,
          addInterests: [],
          addItems: [{ title: 'Only once' }],
          preview: 'x',
        },
      });
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => app.pending.confirm({ actor: owner, id: p.id })),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const mine = await app.wishlists.getMine(event.id, owner.userId);
      expect(mine.items.filter((i) => i.title === 'Only once')).toHaveLength(1);
      expect(await statusOf(p.id)).toBe('COMPLETED');
      await expect(app.pending.confirm({ actor: owner, id: p.id })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    });

    it('expires', async () => {
      const { event, people } = await f.eventWith(3);
      const owner = people[0]!.actor;
      const p = await app.pending.create({
        actor: owner,
        type: 'GIFT_STATUS_UPDATE',
        eventId: event.id,
        payload: { eventId: event.id, status: 'PURCHASED', preview: 'x' },
      });
      await db
        .update(aiPendingActions)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(aiPendingActions.id, p.id));
      await expect(app.pending.confirm({ actor: owner, id: p.id })).rejects.toMatchObject({
        code: 'INVALID_STATE',
      });
      expect(await statusOf(p.id)).toBe('EXPIRED');
    });

    it('cannot be confirmed after cancelling', async () => {
      const { event, people } = await f.eventWith(3);
      const owner = people[0]!.actor;
      const p = await app.pending.create({
        actor: owner,
        type: 'GIFT_STATUS_UPDATE',
        eventId: event.id,
        payload: { eventId: event.id, status: 'PURCHASED', preview: 'x' },
      });
      await app.pending.cancel({ actor: owner, id: p.id });
      await expect(app.pending.confirm({ actor: owner, id: p.id })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    });

    it('rejects malformed payloads at creation', async () => {
      const { event, people } = await f.eventWith(3);
      await expect(
        app.pending.create({
          actor: people[0]!.actor,
          type: 'ANNOUNCEMENT',
          eventId: event.id,
          payload: { eventId: 'not-a-uuid', text: '', preview: 'x' } as never,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION' });
    });
  });

  describe('execution re-validates everything', () => {
    it('fails if the actor is not authorized when confirming (even though the proposal exists)', async () => {
      const { event } = await f.eventWith(3);
      const p = await app.pending.create({
        actor: f.organizer,
        type: 'REGISTRATION_CLOSE',
        eventId: event.id,
        expectedEventVersion: event.version,
        payload: { eventId: event.id, preview: 'close' },
      });
      // Organizer rights are revoked between proposal and confirmation.
      await db.delete(eventOrganizers).where(eq(eventOrganizers.eventId, event.id));
      await expect(app.pending.confirm({ actor: f.organizer, id: p.id })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(await statusOf(p.id)).toBe('FAILED');
      const [e] = await db.select().from(events).where(eq(events.id, event.id));
      expect(e!.status).toBe('REGISTRATION_OPEN'); // nothing changed
    });

    it('refuses a stale proposal when the event changed in the meantime', async () => {
      const { event } = await f.eventWith(3);
      const p = await app.pending.create({
        actor: f.organizer,
        type: 'EVENT_SETTINGS_UPDATE',
        eventId: event.id,
        expectedEventVersion: event.version,
        payload: { eventId: event.id, patch: { name: 'AI renamed' }, preview: 'rename' },
      });
      await f.services.events.updateSettings({
        actor: f.organizer,
        eventId: event.id,
        expectedVersion: event.version,
        patch: { name: 'Human renamed' },
      });
      await expect(app.pending.confirm({ actor: f.organizer, id: p.id })).rejects.toMatchObject({
        code: 'STALE',
      });
      const [e] = await db.select().from(events).where(eq(events.id, event.id));
      expect(e!.name).toBe('Human renamed');
    });

    it('applies a valid settings change and refreshes the dashboard', async () => {
      const { event } = await f.eventWith(3);
      const p = await app.pending.create({
        actor: f.organizer,
        type: 'EVENT_SETTINGS_UPDATE',
        eventId: event.id,
        expectedEventVersion: event.version,
        payload: {
          eventId: event.id,
          patch: { budgetMaxMinor: 12000, registrationDeadline: FUTURE, exchangeDate: FUTURE2 },
          preview: 'budget',
        },
      });
      const { message } = await app.pending.confirm({ actor: f.organizer, id: p.id });
      expect(message).toMatch(/updated/i);
      const [e] = await db.select().from(events).where(eq(events.id, event.id));
      expect(e).toMatchObject({ budgetMaxMinor: 12000, version: event.version + 1 });
      expect(f.gateway.sent.some((m) => m.view.text.includes('120'))).toBe(true);
    });

    it('rejects an invalid settings change at execution (validation is deterministic)', async () => {
      const { event } = await f.eventWith(3);
      const p = await app.pending.create({
        actor: f.organizer,
        type: 'EVENT_SETTINGS_UPDATE',
        eventId: event.id,
        expectedEventVersion: event.version,
        payload: { eventId: event.id, patch: { budgetMaxMinor: 10 }, preview: 'bad' },
      });
      await expect(app.pending.confirm({ actor: f.organizer, id: p.id })).rejects.toMatchObject({
        code: 'VALIDATION',
      });
    });

    it('closes registration', async () => {
      const { event } = await f.eventWith(3);
      const p = await app.pending.create({
        actor: f.organizer,
        type: 'REGISTRATION_CLOSE',
        eventId: event.id,
        expectedEventVersion: event.version,
        payload: { eventId: event.id, preview: 'close' },
      });
      await app.pending.confirm({ actor: f.organizer, id: p.id });
      const [e] = await db.select().from(events).where(eq(events.id, event.id));
      expect(e!.status).toBe('REGISTRATION_CLOSED');
    });

    it('posts an announcement to the group, escaped, only for organizers', async () => {
      const { event, people } = await f.eventWith(3);
      const bad = await app.pending.create({
        actor: people[0]!.actor,
        type: 'ANNOUNCEMENT',
        eventId: event.id,
        payload: { eventId: event.id, text: 'hi', preview: 'x' },
      });
      await expect(
        app.pending.confirm({ actor: people[0]!.actor, id: bad.id }),
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(
        f.gateway.sent.filter((m) => m.chatId === f.chatId && m.view.text.includes('📣')),
      ).toHaveLength(0);

      const ok = await app.pending.create({
        actor: f.organizer,
        type: 'ANNOUNCEMENT',
        eventId: event.id,
        payload: { eventId: event.id, text: 'Bring <b>cookies</b>!', preview: 'x' },
      });
      await app.pending.confirm({ actor: f.organizer, id: ok.id });
      const post = f.gateway.sent.find((m) => m.chatId === f.chatId && m.view.text.includes('📣'))!;
      expect(post.view.text).toContain('Bring &lt;b&gt;cookies&lt;/b&gt;!');
    });

    it('creates an event only for group administrators', async () => {
      const g = await f.newGroup();
      const admin = f.organizer;
      f.gateway.admins.add(`${g.chatId}:${admin.telegramId}`);
      const stranger = await f.newUser();
      const payload = {
        groupChatId: g.chatId,
        config: {
          name: 'AI Santa',
          currency: 'GEL',
          budgetMinMinor: 1000,
          budgetMaxMinor: 5000,
          registrationDeadline: FUTURE,
          exchangeDate: FUTURE2,
          timezone: 'Asia/Tbilisi',
        },
        preview: 'create',
      };
      const asStranger = await app.pending.create({
        actor: stranger.actor,
        type: 'EVENT_CREATE',
        payload,
      });
      await expect(
        app.pending.confirm({ actor: stranger.actor, id: asStranger.id }),
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });

      const asAdmin = await app.pending.create({ actor: admin, type: 'EVENT_CREATE', payload });
      await app.pending.confirm({ actor: admin, id: asAdmin.id });
      const group = await app.groups.getByChatId(g.chatId);
      const created = await app.events.getActiveEventForGroup(group!.id);
      expect(created).toMatchObject({ name: 'AI Santa', status: 'DRAFT' });
      expect(await app.events.isOrganizer(created!.id, admin.userId)).toBe(true);
    });
  });

  describe('wishlist and gift status', () => {
    it('merges wishlist additions without overwriting what is there', async () => {
      const { event, people } = await f.eventWith(3);
      const me = people[0]!.actor;
      await app.wishlists.updateTexts({
        eventId: event.id,
        userId: me.userId,
        patch: { preferences: 'Books', restrictions: 'No perfume', interests: ['coffee'] },
      });
      await app.wishlists.addItem({
        eventId: event.id,
        userId: me.userId,
        item: { title: 'Novel' },
      });

      const p = await app.pending.create({
        actor: me,
        type: 'WISHLIST_UPDATE',
        eventId: event.id,
        payload: {
          eventId: event.id,
          appendPreferences: 'Tea',
          appendRestrictions: 'no perfume', // already there (case-insensitive): not duplicated
          addInterests: ['Coffee', 'vinyl'],
          addItems: [{ title: 'novel' }, { title: 'Headphones' }],
          preview: 'x',
        },
      });
      await app.pending.confirm({ actor: me, id: p.id });
      const view = await app.wishlists.getMine(event.id, me.userId);
      expect(view.wishlist).toMatchObject({
        preferences: 'Books; Tea',
        restrictions: 'No perfume',
        interests: ['coffee', 'vinyl'],
      });
      expect(view.items.map((i) => i.title)).toEqual(['Novel', 'Headphones']);
    });

    it('lets givers and recipients update only their own side of the gift status', async () => {
      const { event, people } = await f.eventWith(3);
      await app.draw.draw({ actor: f.organizer, eventId: event.id });
      const giver = people[0]!;
      const mine = await app.assignments.getMyRecipient(event.id, giver.actor.userId);
      expect(mine.giftStatus).toBe('NOT_PURCHASED');

      const confirm = async (
        actor: typeof giver.actor,
        status: 'PURCHASED' | 'DELIVERED' | 'RECEIVED',
      ) => {
        const p = await app.pending.create({
          actor,
          type: 'GIFT_STATUS_UPDATE',
          eventId: event.id,
          payload: { eventId: event.id, status, preview: status },
        });
        return app.pending.confirm({ actor, id: p.id });
      };
      await confirm(giver.actor, 'PURCHASED');
      expect((await app.assignments.getMyRecipient(event.id, giver.actor.userId)).giftStatus).toBe(
        'PURCHASED',
      );

      // Confirming receipt is about the gift addressed to *you*, which nobody has bought yet.
      await expect(confirm(giver.actor, 'RECEIVED')).rejects.toMatchObject({
        code: 'INVALID_STATE',
      });
      // Someone outside the event has no gift to update at all.
      const outsider = await f.newUser();
      await expect(confirm(outsider.actor, 'PURCHASED')).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await confirm(giver.actor, 'DELIVERED');

      // The recipient confirms receipt of the gift addressed to them.
      const recipient = people.find((p) => p.name === mine.recipientName)!;
      await confirm(recipient.actor, 'RECEIVED');
      const progress = await app.assignments.giftProgress(event.id);
      expect(progress).toMatchObject({ participants: 3, received: 1, delivered: 1 });
      // Aggregates only: no identities in the progress object.
      expect(Object.keys(progress).sort()).toEqual([
        'delivered',
        'notPurchased',
        'participants',
        'purchased',
        'received',
      ]);
    });

    it('refuses gift status changes before the draw', async () => {
      const { event, people } = await f.eventWith(3);
      await expect(
        app.giftStatus.set({ actor: people[0]!.actor, eventId: event.id, status: 'PURCHASED' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' }); // no assignment exists yet
      void and;
    });
  });
});
