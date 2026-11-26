import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { organizerTools } from '@/ai/tools/organizer.js';
import { selectTools } from '@/ai/tools/registry.js';
import type { AiScope, ToolDeps } from '@/ai/tools/types.js';
import { aiPendingActions, events } from '@/database/schema/index.js';
import { createFixture } from '../fixtures/event-fixture.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

type Tool = { execute?: (input: unknown, options: unknown) => unknown };
const call = async (tools: Record<string, unknown>, name: string, input: unknown = {}) => {
  const tool = tools[name] as Tool | undefined;
  if (!tool?.execute) throw new Error(`tool ${name} not offered`);
  return (await tool.execute(input, { toolCallId: 't', messages: [] })) as Record<string, unknown>;
};

describe.skipIf(!url)('AI tools: scoping and authorization (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, app } = f;
  const deps: ToolDeps = {
    events: app.events,
    participants: app.participants,
    wishlists: app.wishlists,
    assignments: app.assignments,
    groups: app.groups,
    users: app.users,
    privateSpace: app.privateSpace,
    advisor: app.advisor,
    pending: app.pending,
    now: () => new Date(),
  };

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());
  afterEach(async () => {
    // Retire every event this test run created (also those in side groups).
    await db
      .update(events)
      .set({ status: 'CANCELLED' })
      .where(eq(events.organizerId, f.organizer.userId));
  });

  const scopeFor = (
    u: { actor: { userId: string; telegramId: number } },
    over: Partial<AiScope> = {},
  ): AiScope => ({
    userId: u.actor.userId,
    telegramId: u.actor.telegramId,
    chatKind: 'private',
    chatId: u.actor.telegramId,
    locale: 'en',
    pendingActionIds: [],
    ...over,
  });
  const pendingCount = async (userId: string) =>
    (await db.select().from(aiPendingActions).where(eq(aiPendingActions.userId, userId))).length;

  describe('tool selection', () => {
    it('gives participants participant tools only', async () => {
      const { people } = await f.eventWith(3);
      const { profile, tools } = await selectTools(scopeFor(people[0]!), deps);
      expect(profile).toBe('GENERAL');
      expect(Object.keys(tools)).toContain('getMyWishlist');
      expect(Object.keys(tools)).not.toContain('prepareRegistrationClosure');
    });

    it('adds organizer tools for organizers', async () => {
      await f.eventWith(3);
      const { profile, tools } = await selectTools(scopeFor({ actor: f.organizer }), deps);
      expect(profile).toBe('ORGANIZER');
      expect(Object.keys(tools)).toEqual(
        expect.arrayContaining(['getParticipantCount', 'prepareRegistrationClosure']),
      );
    });

    it('groups only ever get public tools; event creation is for admins', async () => {
      const { event } = await f.eventWith(3);
      const base = scopeFor(
        { actor: f.organizer },
        { chatKind: 'group', chatId: f.chatId, eventId: event.id },
      );
      const member = await selectTools({ ...base, isGroupAdmin: false }, deps);
      expect(Object.keys(member.tools).sort()).toEqual([
        'explainSecretSantaRules',
        'getPublicEventDetails',
        'getPublicExchangeDate',
        'getPublicParticipantCount',
        'getPublicRegistrationStatus',
      ]);
      const admin = await selectTools({ ...base, isGroupAdmin: true }, deps);
      expect(Object.keys(admin.tools)).toContain('prepareEventCreation');
      expect(Object.keys(admin.tools)).not.toContain('getMyWishlist');
    });
  });

  describe('participant tools', () => {
    it('only show events the user takes part in, and reject foreign event ids', async () => {
      const mine = await f.eventWith(3);
      // A second, unrelated event the user is NOT part of.
      const other = await f.newGroup();
      f.gateway.admins.add(`${other.chatId}:${f.organizer.telegramId}`);
      const foreign = await app.events.createEvent({
        actor: f.organizer,
        groupChatId: other.chatId,
        config: f.config({ name: 'TOP-SECRET-FOREIGN' }),
      });

      const user = mine.people[0]!;
      const { tools } = await selectTools(scopeFor(user), deps);
      const listed = JSON.stringify(await call(tools, 'getMyEvents'));
      expect(listed).toContain(mine.event.id);
      expect(listed).not.toContain('TOP-SECRET-FOREIGN');

      // The model may *ask* for any id; the service decides.
      for (const name of [
        'getCurrentEvent',
        'getEventBudget',
        'getExchangeDeadline',
        'getMyWishlist',
        'getMyRecipientPreferences',
        'getMyGiftStatus',
      ]) {
        const out = await call(tools, name, { eventId: foreign.id });
        expect(out, name).toHaveProperty('error');
        expect(JSON.stringify(out)).not.toContain('TOP-SECRET-FOREIGN');
      }
      expect(await call(tools, 'getCurrentEvent', { eventId: 'not-a-uuid' })).toHaveProperty(
        'error',
      );
    });

    it('answers questions about the user’s own event from real data', async () => {
      const { event, people } = await f.eventWith(3);
      const { tools } = await selectTools(scopeFor(people[0]!), deps);
      expect(await call(tools, 'getCurrentEvent', { eventId: null })).toMatchObject({
        name: 'Friends',
        participants: 3,
      });
      expect(await call(tools, 'getEventBudget', { eventId: null })).toMatchObject({
        display: '50–100 GEL',
      });
      const dates = await call(tools, 'getExchangeDeadline', { eventId: event.id });
      expect(dates).toHaveProperty('giftExchangeDate');
      expect(dates).toHaveProperty('daysUntilGiftExchange');
    });

    it('asks which event when there are several and none is implied', async () => {
      // Two events for one user across two groups.
      const first = await f.eventWith(3);
      const second = await f.newGroup();
      f.gateway.admins.add(`${second.chatId}:${f.organizer.telegramId}`);
      const e2 = await app.events.createEvent({
        actor: f.organizer,
        groupChatId: second.chatId,
        config: f.config({ name: 'Second' }),
      });
      await app.events.transition({
        actor: f.organizer,
        eventId: e2.id,
        to: 'REGISTRATION_OPEN',
        expectedVersion: e2.version,
      });
      const user = first.people[0]!;
      f.gateway.members.add(`${second.chatId}:${user.actor.telegramId}`);
      await app.participants.join({ actor: user.actor, eventId: e2.id, chatId: second.chatId });

      const { tools } = await selectTools(scopeFor(user), deps);
      const out = await call(tools, 'getCurrentEvent', { eventId: null });
      expect(String(out.error)).toMatch(/Which event/);
      expect(await call(tools, 'getCurrentEvent', { eventId: e2.id })).toMatchObject({
        name: 'Second',
      });
    });

    it('never reveals the recipient’s name, and honours their AI opt-out', async () => {
      const { event, people } = await f.eventWith(4);
      for (const p of people) {
        await app.wishlists.addItem({
          eventId: event.id,
          userId: p.actor.userId,
          item: { title: `Wish of ${p.name}` },
        });
      }
      await app.draw.draw({ actor: f.organizer, eventId: event.id });

      const giver = people[0]!;
      const mine = await app.assignments.getMyRecipient(event.id, giver.actor.userId);
      const { tools } = await selectTools(scopeFor(giver), deps);

      const prefs = await call(tools, 'getMyRecipientPreferences', { eventId: null });
      expect(prefs).toMatchObject({ available: true });
      const text = JSON.stringify(prefs);
      expect(text).toContain(`Wish of ${mine.recipientName}`); // the wishlist content is there…
      for (const p of people) expect(text).not.toContain(`"${p.name}"`); // …but no names/ids
      expect(text).not.toMatch(/userId|telegram/i);

      const recipient = people.find((p) => p.name === mine.recipientName)!;
      await app.users.setAiEnabled(recipient.actor.userId, false);
      const denied = await call(tools, 'getMyRecipientPreferences', { eventId: null });
      expect(denied).toMatchObject({ available: false });
      expect(JSON.stringify(denied)).not.toContain('Wish of');
    });

    it('has no tool that exposes assignments or other users', async () => {
      const { people } = await f.eventWith(3);
      const { tools } = await selectTools(scopeFor({ actor: f.organizer }), deps);
      const names = [
        ...Object.keys(tools),
        ...Object.keys((await selectTools(scopeFor(people[0]!), deps)).tools),
      ];
      for (const n of names) expect(n).not.toMatch(/assignment|allRecipients|whoHas|mapping|draw/i);
    });
  });

  describe('prepare tools only propose', () => {
    it('prepareWishlistUpdate creates a pending action and changes nothing', async () => {
      const { event, people } = await f.eventWith(3);
      const user = people[0]!;
      const scope = scopeFor(user);
      const { tools } = await selectTools(scope, deps);
      const out = await call(tools, 'prepareWishlistUpdate', {
        eventId: event.id,
        preferencesToAdd: 'Likes tea',
        restrictionsToAdd: null,
        interestsToAdd: ['tea'],
        itemsToAdd: [
          {
            title: 'Teapot',
            description: null,
            link: 'https://example.com/pot',
            approximatePrice: 25,
          },
        ],
      });
      expect(out).toMatchObject({ proposed: true });
      expect(scope.pendingActionIds).toHaveLength(1);
      const mine = await app.wishlists.getMine(event.id, user.actor.userId);
      expect(mine.items).toHaveLength(0);
      expect(mine.wishlist?.preferences ?? null).toBeNull();
    });

    it('rejects unsafe links and empty proposals without creating anything', async () => {
      const { event, people } = await f.eventWith(3);
      const user = people[0]!;
      const { tools } = await selectTools(scopeFor(user), deps);
      const base = {
        eventId: event.id,
        preferencesToAdd: null,
        restrictionsToAdd: null,
        interestsToAdd: [],
      };
      expect(
        await call(tools, 'prepareWishlistUpdate', {
          ...base,
          itemsToAdd: [
            { title: 'x', description: null, link: 'javascript:alert(1)', approximatePrice: null },
          ],
        }),
      ).toHaveProperty('error');
      expect(
        await call(tools, 'prepareWishlistUpdate', { ...base, itemsToAdd: [] }),
      ).toHaveProperty('error');
      expect(await pendingCount(user.actor.userId)).toBe(0);
    });

    it('prepareGiftStatusUpdate cannot target an event the user is not in', async () => {
      const { people } = await f.eventWith(3);
      const outsider = await f.newUser();
      const { tools } = await selectTools(scopeFor(outsider), deps);
      const { event } = { event: (await app.privateSpace.listEvents(people[0]!.actor.userId))[0]! };
      const out = await call(tools, 'prepareGiftStatusUpdate', {
        eventId: event.eventId,
        status: 'PURCHASED',
      });
      expect(out).toHaveProperty('error');
      expect(await pendingCount(outsider.actor.userId)).toBe(0);
    });
  });

  describe('organizer tools authorize independently of tool availability', () => {
    it('refuses a non-organizer even if the tools are (wrongly) handed to them', async () => {
      const { event, people } = await f.eventWith(3);
      const intruder = people[0]!;
      const tools = organizerTools(deps, scopeFor(intruder));
      for (const name of [
        'getOrganizerEventDetails',
        'getParticipantCount',
        'getRegistrationStatus',
        'getAggregateGiftProgress',
        'getPrivateChatReadiness',
        'prepareRegistrationClosure',
      ]) {
        const out = await call(tools, name, { eventId: event.id });
        expect(out, name).toHaveProperty('error');
      }
      expect(
        await call(tools, 'prepareAnnouncement', { eventId: event.id, text: 'hi' }),
      ).toHaveProperty('error');
      expect(
        await call(tools, 'prepareEventSettingsUpdate', {
          eventId: event.id,
          name: 'Hacked',
          description: null,
          minBudget: null,
          maxBudget: null,
          registrationDeadline: null,
          giftExchangeDate: null,
          participantLimit: null,
          removeParticipantLimit: null,
        }),
      ).toHaveProperty('error');
      expect(await pendingCount(intruder.actor.userId)).toBe(0);
    });

    it('returns aggregate data only', async () => {
      const { event } = await f.eventWith(3);
      const { tools } = await selectTools(scopeFor({ actor: f.organizer }), deps);
      expect(await call(tools, 'getParticipantCount', { eventId: event.id })).toMatchObject({
        participants: 3,
        minimumToDraw: 3,
      });
      expect(await call(tools, 'getPrivateChatReadiness', { eventId: null })).toMatchObject({
        participants: 3,
        privateChatReady: 3,
      });
      expect(await call(tools, 'getAggregateGiftProgress', { eventId: null })).toMatchObject({
        available: false,
      });
      await app.draw.draw({ actor: f.organizer, eventId: event.id });
      expect(await call(tools, 'getAggregateGiftProgress', { eventId: null })).toMatchObject({
        available: true,
        participants: 3,
        notPurchased: 3,
      });
    });

    it('prepareEventSettingsUpdate validates for real and previews old → new', async () => {
      const { event } = await f.eventWith(3);
      const scope = scopeFor({ actor: f.organizer });
      const { tools } = await selectTools(scope, deps);
      const change = {
        eventId: event.id,
        name: null,
        description: null,
        minBudget: null,
        registrationDeadline: null,
        giftExchangeDate: null,
        participantLimit: null,
        removeParticipantLimit: null,
      };

      const ok = await call(tools, 'prepareEventSettingsUpdate', { ...change, maxBudget: 120 });
      expect(ok).toMatchObject({ proposed: true });
      expect(String(ok.preview)).toContain('Maximum budget: 100 → 120 GEL');
      const [row] = await db
        .select()
        .from(aiPendingActions)
        .where(
          and(
            eq(aiPendingActions.userId, f.organizer.userId),
            eq(aiPendingActions.eventId, event.id),
          ),
        );
      expect(row).toMatchObject({
        actionType: 'EVENT_SETTINGS_UPDATE',
        expectedEventVersion: event.version,
        status: 'PENDING',
      });

      // Impossible changes are explained instead of proposed.
      const before = scope.pendingActionIds.length;
      expect(
        await call(tools, 'prepareEventSettingsUpdate', { ...change, maxBudget: 10 }),
      ).toHaveProperty('error');
      expect(
        await call(tools, 'prepareEventSettingsUpdate', { ...change, participantLimit: 1 }),
      ).toHaveProperty('error');
      expect(
        await call(tools, 'prepareEventSettingsUpdate', {
          ...change,
          giftExchangeDate: '2020-01-01',
        }),
      ).toHaveProperty('error');
      expect(await call(tools, 'prepareEventSettingsUpdate', change)).toHaveProperty('error'); // nothing to change
      expect(scope.pendingActionIds).toHaveLength(before);
      // And the event itself was never touched.
      const [e] = await db.select().from(events).where(eq(events.id, event.id));
      expect(e!.budgetMaxMinor).toBe(10000);
    });
  });

  describe('public (group) tools', () => {
    it('describe only public facts', async () => {
      const { event, people } = await f.eventWith(3);
      const user = people[0]!;
      await app.wishlists.addItem({
        eventId: event.id,
        userId: user.actor.userId,
        item: { title: 'PRIVATE-WISH' },
      });
      await app.draw.draw({ actor: f.organizer, eventId: event.id });
      const scope = scopeFor(user, { chatKind: 'group', chatId: f.chatId, eventId: event.id });
      const { tools } = await selectTools(scope, deps);
      const all = JSON.stringify(await Promise.all(Object.keys(tools).map((n) => call(tools, n))));
      expect(all).toContain('Friends');
      expect(all).not.toContain('PRIVATE-WISH');
      for (const p of people) expect(all).not.toContain(p.name);
      expect(all).not.toMatch(/recipient|giftStatus|userId|telegramId/i);
    });

    it('say there is no event when the group has none', async () => {
      const { tools } = await selectTools(
        scopeFor({ actor: f.organizer }, { chatKind: 'group', chatId: f.chatId }),
        deps,
      );
      expect(await call(tools, 'getPublicEventDetails')).toHaveProperty('error');
    });

    it('lets only group admins propose event creation, and validates it', async () => {
      const g = await f.newGroup();
      f.gateway.admins.add(`${g.chatId}:${f.organizer.telegramId}`);
      const input = {
        name: 'Class Santa',
        description: null,
        currency: null,
        minBudget: 20,
        maxBudget: 50,
        registrationDeadline: '2030-12-10',
        giftExchangeDate: '2030-12-24',
        timezone: null,
        participantLimit: null,
      };
      const member = await f.newUser();
      const memberScope = scopeFor(member, {
        chatKind: 'group',
        chatId: g.chatId,
        isGroupAdmin: false,
      });
      // Even if a non-admin somehow obtained the tool, the tool itself refuses.
      const { eventCreationTools } = await import('@/ai/tools/organizer.js');
      expect(
        await call(eventCreationTools(deps, memberScope), 'prepareEventCreation', input),
      ).toHaveProperty('error');

      const adminScope = scopeFor(
        { actor: f.organizer },
        { chatKind: 'group', chatId: g.chatId, isGroupAdmin: true },
      );
      const tools = eventCreationTools(deps, adminScope);
      const ok = await call(tools, 'prepareEventCreation', input);
      expect(ok).toMatchObject({ proposed: true });
      expect(String(ok.preview)).toContain('20–50 GEL');
      expect(adminScope.pendingActionIds).toHaveLength(1);

      // Invalid: deadline after the exchange / in the past / bad date.
      for (const bad of [
        { registrationDeadline: '2030-12-30' },
        { registrationDeadline: '2020-01-01', giftExchangeDate: '2020-02-01' },
        { registrationDeadline: '10 December' },
        { minBudget: 80 },
      ]) {
        expect(await call(tools, 'prepareEventCreation', { ...input, ...bad })).toHaveProperty(
          'error',
        );
      }
      expect(adminScope.pendingActionIds).toHaveLength(1);
      expect(await app.events.getActiveEventForGroup(g.id)).toBeUndefined(); // nothing created yet
    });
  });
});
