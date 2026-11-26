import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AiError } from '@/ai/errors.js';
import { aiUsage, events } from '@/database/schema/index.js';
import { createFixture } from '../fixtures/event-fixture.js';
import { scriptedModel, type Step } from '../fixtures/mock-ai.js';
import { toWire } from '../ai/gift-eval-cases.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

const rec = (title: string, min = 2000, max = 6000, extra: object = {}) => ({
  title,
  min,
  max,
  ...extra,
});

describe.skipIf(!url)('gift advisor service (PostgreSQL, mock model)', () => {
  const f = createFixture(url ?? '');
  const { db, app } = f;

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());
  afterEach(async () => {
    await db
      .update(events)
      .set({ status: 'CANCELLED' })
      .where(eq(events.organizerId, f.organizer.userId));
    f.aiConfig.webSearchEnabled = false;
    Object.assign(f.aiConfig.limits, { maxWebSearchesPerUserPerDay: 5 });
  });

  /** A drawn event; returns the giver, and who they are matched with. */
  async function drawn(open = { web: false }) {
    const { event, people } = await f.eventWith(4);
    if (open.web)
      await db.update(events).set({ aiWebSearchEnabled: true }).where(eq(events.id, event.id));
    await app.draw.draw({ actor: f.organizer, eventId: event.id });
    const giver = people[0]!;
    const mine = await app.assignments.getMyRecipient(event.id, giver.actor.userId);
    const recipient = people.find((p) => p.name === mine.recipientName)!;
    return { event, giver, recipient, people };
  }
  const script = (steps: Step[]) => {
    const m = scriptedModel(steps);
    f.mocks.giftAdvisor.model.doGenerate = m.model.doGenerate;
    return m;
  };
  const wire = (...r: ReturnType<typeof rec>[]) => ({ text: toWire(r as never) });
  const unescape = (s: string) => s.replaceAll('\\"', '"');

  it('returns validated ideas, stores them, and keeps a private history', async () => {
    const { event, giver, recipient } = await drawn();
    await app.wishlists.updateTexts({
      eventId: event.id,
      userId: recipient.actor.userId,
      patch: { interests: ['coffee'] },
    });
    script([wire(rec('Coffee set'), rec('Mug', 1000, 2500))]);

    const result = await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id });
    expect(result.recommendations.map((r) => r.title)).toEqual(['Coffee set', 'Mug']);
    expect(result.currency).toBe('GEL');
    expect(result.usedRecipientData).toBe(true);
    expect(result.sources).toEqual([]);

    const history = await app.advisor.history(event.id, giver.actor.userId);
    expect(history).toHaveLength(1);
    expect(history[0]!.recommendations.map((r) => r.title)).toEqual(['Coffee set', 'Mug']);
    // The recipient cannot read the giver's history (it is scoped by assignment and user).
    await expect(app.advisor.history(event.id, recipient.actor.userId)).resolves.not.toEqual(
      history,
    );
  });

  it('only helps real givers, after the draw', async () => {
    const { event, people } = await f.eventWith(3);
    await expect(
      app.advisor.recommend({ userId: people[0]!.actor.userId, eventId: event.id }),
    ).rejects.toMatchObject({
      code: 'INVALID_STATE',
    });
    await app.draw.draw({ actor: f.organizer, eventId: event.id });
    const outsider = await f.newUser();
    await expect(
      app.advisor.recommend({ userId: outsider.actor.userId, eventId: event.id }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const unconsented = await f.newUser('NoAi', { ai: false });
    f.gateway.members.add(`${f.chatId}:${unconsented.actor.telegramId}`);
    await expect(
      app.advisor.recommend({ userId: unconsented.actor.userId, eventId: event.id }),
    ).rejects.toBeInstanceOf(Error);
  });

  it('does not send a recipient’s wishlist to the model when they opted out of AI', async () => {
    const { event, giver, recipient } = await drawn();
    await app.wishlists.updateTexts({
      eventId: event.id,
      userId: recipient.actor.userId,
      patch: { preferences: 'PRIVATE-PREFERENCE-TEXT', interests: ['private-interest'] },
    });
    await app.wishlists.addItem({
      eventId: event.id,
      userId: recipient.actor.userId,
      item: { title: 'PRIVATE-ITEM' },
    });
    await app.users.setAiEnabled(recipient.actor.userId, false);

    const model = script([wire(rec('General gift'))]);
    const result = await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id });
    const prompt = model.prompts.join('\n');
    for (const secret of ['PRIVATE-PREFERENCE-TEXT', 'private-interest', 'PRIVATE-ITEM']) {
      expect(prompt).not.toContain(secret);
    }
    expect(prompt).toContain('No preference data is available');
    expect(result.usedRecipientData).toBe(false);
  });

  it('retries once with a corrective note, then gives up cleanly', async () => {
    const { event, giver } = await drawn();
    // 1st answer breaks the budget, 2nd is fine.
    const retry = script([wire(rec('Too pricey', 50000, 90000)), wire(rec('Affordable'))]);
    const ok = await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id });
    expect(ok.recommendations.map((r) => r.title)).toEqual(['Affordable']);
    expect(retry.calls()).toBe(2);
    expect(unescape(retry.prompts[1]!)).toContain('Your previous answer broke the rules');

    const hopeless = script([wire(rec('Pricey', 50000, 90000))]);
    const err = await app.advisor
      .recommend({ userId: giver.actor.userId, eventId: event.id })
      .catch((e: unknown) => e);
    expect((err as AiError).code).toBe('INVALID_OUTPUT');
    expect(hopeless.calls()).toBe(2); // exactly one retry, never a loop
  });

  it('"cheaper" lowers the ceiling and enforces it strictly', async () => {
    const { event, giver } = await drawn(); // budget 50–100 GEL
    const model = script([wire(rec('Mid-range', 5000, 8000), rec('Cheap', 2000, 6500))]);
    const result = await app.advisor.recommend({
      userId: giver.actor.userId,
      eventId: event.id,
      mode: 'cheaper',
    });
    expect(unescape(model.prompts[0]!)).toContain('strict maximum is 7000 minor units');
    expect(result.recommendations.map((r) => r.title)).toEqual(['Cheap']); // 8000 > 70% of 10000
  });

  it('"more ideas" tells the model what it already suggested', async () => {
    const { event, giver } = await drawn();
    script([wire(rec('First idea'))]);
    await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id });
    const model = script([wire(rec('Second idea'))]);
    await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id, mode: 'more' });
    const prompt = unescape(model.prompts[0]!);
    expect(prompt).toContain('First idea');
    expect(prompt).toContain('different gifts');
  });

  it('can reuse a recent result instead of paying for a new one', async () => {
    const { event, giver } = await drawn();
    const first = script([wire(rec('Cached idea'))]);
    const a = await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id });
    expect(first.calls()).toBe(1);
    const b = await app.advisor.recommend({
      userId: giver.actor.userId,
      eventId: event.id,
      reuseWithinMs: 60_000,
    });
    expect(first.calls()).toBe(1); // no new model call
    expect(b.id).toBe(a.id);
  });

  it('caps what the giver can add and fences it', async () => {
    const { event, giver } = await drawn();
    const model = script([wire(rec('Idea'))]);
    await app.advisor.recommend({
      userId: giver.actor.userId,
      eventId: event.id,
      instructions: 'A'.repeat(1000),
    });
    const prompt = unescape(model.prompts[0]!);
    expect(prompt).toContain('<untrusted-data label="giver-instructions">');
    expect(prompt).not.toContain('A'.repeat(301));
  });

  describe('web research (optional)', () => {
    it('is off unless configured globally and for the event', async () => {
      const { event, giver } = await drawn();
      script([wire(rec('Idea'))]);
      const err = await app.advisor
        .recommend({ userId: giver.actor.userId, eventId: event.id, mode: 'products' })
        .catch((e: unknown) => e);
      expect((err as AiError).code).toBe('DISABLED');
      expect(app.ai.webSearchAvailable).toBe(false);

      f.aiConfig.webSearchEnabled = true; // global on, event still off
      const err2 = await app.advisor
        .recommend({ userId: giver.actor.userId, eventId: event.id, mode: 'products' })
        .catch((e: unknown) => e);
      expect((err2 as AiError).code).toBe('DISABLED');
    });

    it('keeps only links that research actually found, with sources and timestamps', async () => {
      f.aiConfig.webSearchEnabled = true;
      const { event, giver } = await drawn({ web: true });
      const FOUND = 'https://shop.example.ge/products/espresso-set';
      const model = script([
        {
          text: 'Found: Espresso set at shop.example.ge ~45 GEL',
          sources: [FOUND, 'https://blog.example.com/gift-ideas'],
        },
        wire(
          rec('Espresso set', 4000, 5000, { productUrl: `${FOUND}/` }), // trailing slash still matches
          rec('Invented gadget', 3000, 6000, {
            productUrl: 'https://made-up-store.example/gadget',
          }),
        ),
      ]);
      const result = await app.advisor.recommend({
        userId: giver.actor.userId,
        eventId: event.id,
        mode: 'products',
      });
      expect(model.calls()).toBe(2); // research, then structuring
      expect(result.recommendations.find((r) => r.title === 'Espresso set')!.productUrl).toBe(
        `${FOUND}/`,
      );
      expect(
        result.recommendations.find((r) => r.title === 'Invented gadget')!.productUrl,
      ).toBeNull();
      expect(result.sources.map((s) => s.url)).toEqual([
        FOUND,
        'https://blog.example.com/gift-ideas',
      ]);
      expect(result.sources.every((s) => !Number.isNaN(Date.parse(s.retrievedAt)))).toBe(true);
      // Research text is fenced as untrusted in the structuring prompt.
      expect(unescape(model.prompts[1]!)).toContain('<untrusted-data label="web-research">');
    });

    it('enforces the per-user daily search limit', async () => {
      f.aiConfig.webSearchEnabled = true;
      f.aiConfig.limits.maxWebSearchesPerUserPerDay = 1;
      const { event, giver } = await drawn({ web: true });
      await db.insert(aiUsage).values({
        userId: giver.actor.userId,
        provider: 'openai',
        model: 'm',
        assistantType: 'GIFT_ADVISOR',
        status: 'SUCCESS',
        webSearches: 1,
      });
      script([wire(rec('Idea'))]);
      const err = await app.advisor
        .recommend({ userId: giver.actor.userId, eventId: event.id, mode: 'products' })
        .catch((e: unknown) => e);
      expect((err as AiError).code).toBe('WEB_LIMIT');
    });
  });

  describe('organizer AI preferences', () => {
    it('toggles AI and web research for an event, only for its organizer, with version checks', async () => {
      const { event, people } = await f.eventWith(3);
      const flipped = await app.events.setAiOptions({
        actor: f.organizer,
        eventId: event.id,
        expectedVersion: event.version,
        aiWebSearchEnabled: true,
      });
      expect(flipped).toMatchObject({
        aiWebSearchEnabled: true,
        aiEnabled: true,
        version: event.version + 1,
      });

      await expect(
        app.events.setAiOptions({
          actor: f.organizer,
          eventId: event.id,
          expectedVersion: event.version,
          aiEnabled: false,
        }),
      ).rejects.toMatchObject({ code: 'STALE' });
      await expect(
        app.events.setAiOptions({
          actor: people[0]!.actor,
          eventId: event.id,
          expectedVersion: flipped.version,
          aiEnabled: false,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('reports web research as available only when both switches are on', async () => {
      const { event, giver } = await drawn();
      script([wire(rec('Idea'))]);
      const a = await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id });
      expect(a.webAvailable).toBe(false); // bot-wide web search is off

      f.aiConfig.webSearchEnabled = true;
      script([wire(rec('Idea 2'))]);
      const b = await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id });
      expect(b.webAvailable).toBe(false); // event switch still off

      await db.update(events).set({ aiWebSearchEnabled: true }).where(eq(events.id, event.id));
      script([wire(rec('Idea 3'))]);
      const c = await app.advisor.recommend({ userId: giver.actor.userId, eventId: event.id });
      expect(c.webAvailable).toBe(true);
      expect((await app.advisor.history(event.id, giver.actor.userId))[0]!.webAvailable).toBe(true);
    });
  });
});
