import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { assignments, events, notificationJobs, participants } from '@/database/schema/index.js';
import { MAX_WISHLIST_ITEMS } from '@/modules/wishlists/wishlists.service.js';
import { createFixture } from '../fixtures/event-fixture.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('wishlists (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, services } = f;

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());
  afterEach(async () => {
    const group = await services.groups.getByChatId(f.chatId);
    await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.groupId, group!.id));
  });

  const jobsFor = (eventId: string) =>
    db
      .select()
      .from(notificationJobs)
      .where(
        and(eq(notificationJobs.eventId, eventId), eq(notificationJobs.type, 'WISHLIST_UPDATED')),
      );

  it('lets participants build a wishlist and validates input', async () => {
    const { event, people } = await f.eventWith(3);
    const me = people[0]!.actor;
    const item = await services.wishlists.addItem({
      eventId: event.id,
      userId: me.userId,
      item: {
        title: ' Sci-fi novel ',
        description: 'Hard sci-fi',
        productUrl: 'https://example.com/book',
        estimatedPriceMinor: 3500,
      },
    });
    expect(item.title).toBe('Sci-fi novel');
    await services.wishlists.updateTexts({
      eventId: event.id,
      userId: me.userId,
      patch: { preferences: 'Books', restrictions: 'No perfume', interests: ['coffee', 'vinyl'] },
    });
    const mine = await services.wishlists.getMine(event.id, me.userId);
    expect(mine.items).toHaveLength(1);
    expect(mine.wishlist).toMatchObject({
      preferences: 'Books',
      restrictions: 'No perfume',
      interests: ['coffee', 'vinyl'],
    });

    const bad = (itemInput: object) =>
      services.wishlists.addItem({
        eventId: event.id,
        userId: me.userId,
        item: itemInput as never,
      });
    await expect(bad({ title: '' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(bad({ title: 'x'.repeat(101) })).rejects.toMatchObject({ code: 'VALIDATION' });
    for (const url of [
      'javascript:alert(1)',
      'ftp://x.test/a',
      'not a url',
      'https://u:p@x.test/',
    ]) {
      await expect(bad({ title: 'x', productUrl: url })).rejects.toMatchObject({
        code: 'VALIDATION',
      });
    }
    await expect(
      services.wishlists.updateTexts({
        eventId: event.id,
        userId: me.userId,
        patch: { interests: Array.from({ length: 11 }, (_, i) => `i${i}`) },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('is limited to participants', async () => {
    const { event } = await f.eventWith(3);
    const outsider = await f.newUser();
    await expect(services.wishlists.getMine(event.id, outsider.actor.userId)).rejects.toMatchObject(
      { code: 'FORBIDDEN' },
    );
    await expect(
      services.wishlists.addItem({
        eventId: event.id,
        userId: outsider.actor.userId,
        item: { title: 'x' },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('caps the number of items, even with concurrent adds', async () => {
    const { event, people } = await f.eventWith(3);
    const me = people[0]!.actor;
    const add = (i: number) =>
      services.wishlists.addItem({
        eventId: event.id,
        userId: me.userId,
        item: { title: `T${i}` },
      });
    await Promise.allSettled(Array.from({ length: MAX_WISHLIST_ITEMS + 5 }, (_, i) => add(i)));
    const mine = await services.wishlists.getMine(event.id, me.userId);
    expect(mine.items).toHaveLength(MAX_WISHLIST_ITEMS);
    await expect(add(999)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('only the owner can remove an item', async () => {
    const { event, people } = await f.eventWith(3);
    const [owner, other] = [people[0]!.actor, people[1]!.actor];
    const item = await services.wishlists.addItem({
      eventId: event.id,
      userId: owner.userId,
      item: { title: 'Mine' },
    });
    await expect(
      services.wishlists.removeItem({ itemId: item.id, userId: other.userId }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await services.wishlists.removeItem({ itemId: item.id, userId: owner.userId })).toBe(
      event.id,
    );
    expect((await services.wishlists.getMine(event.id, owner.userId)).items).toHaveLength(0);
  });

  describe('visibility to the assigned giver', () => {
    it('is not available before the draw', async () => {
      const { event, people } = await f.eventWith(3);
      await expect(
        services.wishlists.getRecipientWishlist(event.id, people[0]!.actor.userId),
      ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });

    it('lets each giver read exactly their recipient’s wishlist', async () => {
      const { event, people } = await f.eventWith(5);
      for (const p of people) {
        await services.wishlists.addItem({
          eventId: event.id,
          userId: p.actor.userId,
          item: { title: `Gift for ${p.name}` },
        });
      }
      await services.draw.draw({ actor: f.organizer, eventId: event.id });

      for (const p of people) {
        const mine = await services.assignments.getMyRecipient(event.id, p.actor.userId);
        const view = await services.wishlists.getRecipientWishlist(event.id, p.actor.userId);
        expect(view.ownerName).toBe(mine.recipientName);
        expect(view.items.map((i) => i.title)).toEqual([`Gift for ${mine.recipientName}`]);
        // nobody else's wishlist leaks into it
        expect(view.items.some((i) => i.title.includes(p.name))).toBe(false);
      }
    });

    it('is denied to the organizer and outsiders', async () => {
      const { event } = await f.eventWith(3);
      await services.draw.draw({ actor: f.organizer, eventId: event.id });
      const outsider = await f.newUser();
      await expect(
        services.wishlists.getRecipientWishlist(event.id, outsider.actor.userId),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        services.wishlists.getRecipientWishlist(event.id, f.organizer.userId),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  describe('update notifications', () => {
    it('does not notify anyone before the draw', async () => {
      const { event, people } = await f.eventWith(3);
      await services.wishlists.addItem({
        eventId: event.id,
        userId: people[0]!.actor.userId,
        item: { title: 'Early' },
      });
      expect(await jobsFor(event.id)).toHaveLength(0);
    });

    it('notifies only the giver after the draw, debounced', async () => {
      const { event, people } = await f.eventWith(4);
      await services.draw.draw({ actor: f.organizer, eventId: event.id });
      const owner = people[0]!;

      // Find who gives to the owner.
      const parts = await db.select().from(participants).where(eq(participants.eventId, event.id));
      const ownerPart = parts.find((p) => p.userId === owner.actor.userId)!;
      const [row] = await db
        .select()
        .from(assignments)
        .where(and(eq(assignments.eventId, event.id), eq(assignments.recipientId, ownerPart.id)));
      const giverUserId = parts.find((p) => p.id === row!.giverId)!.userId;

      const item = await services.wishlists.addItem({
        eventId: event.id,
        userId: owner.actor.userId,
        item: { title: 'New thing' },
      });
      await services.wishlists.updateTexts({
        eventId: event.id,
        userId: owner.actor.userId,
        patch: { preferences: 'Updated' },
      });
      await services.wishlists.removeItem({ itemId: item.id, userId: owner.actor.userId });

      const jobs = await jobsFor(event.id);
      expect(jobs).toHaveLength(1); // three edits in one window -> one notification
      expect(jobs[0]!.userId).toBe(giverUserId);
      expect(jobs[0]!.userId).not.toBe(owner.actor.userId);

      // A later window notifies again.
      f.clock.now = new Date(f.clock.now.getTime() + 11 * 60_000);
      await services.wishlists.updateTexts({
        eventId: event.id,
        userId: owner.actor.userId,
        patch: { preferences: 'Later' },
      });
      expect(await jobsFor(event.id)).toHaveLength(2);
    });
  });
});
