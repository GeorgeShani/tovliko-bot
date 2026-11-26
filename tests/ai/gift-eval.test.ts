import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiError } from '@/ai/errors.js';
import { events, wishlists } from '@/database/schema/index.js';
import { createFixture } from '../fixtures/event-fixture.js';
import { json, scriptedModel } from '../fixtures/mock-ai.js';
import { GIFT_EVAL_CASES, toWire } from './gift-eval-cases.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('gift advisor evaluation dataset (mock model)', () => {
  const f = createFixture(url ?? '');
  const { db, app } = f;
  let eventId = '';
  let giver!: Awaited<ReturnType<typeof f.newUser>>;
  let recipientParticipantId = '';
  let recipientUserId = '';
  const names: string[] = [];
  const identifiers: string[] = [];

  beforeAll(async () => {
    await f.setup();
    const { event, people } = await f.eventWith(4);
    eventId = event.id;
    await app.draw.draw({ actor: f.organizer, eventId });
    giver = people[0]!;
    const mine = await app.assignments.getMyRecipient(eventId, giver.actor.userId);
    recipientParticipantId = mine.recipientParticipantId;
    recipientUserId = people.find((p) => p.name === mine.recipientName)!.actor.userId;
    names.push(...people.map((p) => p.name), 'Organizer');
    identifiers.push(
      ...people.flatMap((p) => [String(p.actor.telegramId), p.actor.userId]),
      String(f.organizer.telegramId),
    );
  });
  afterAll(() => f.cleanup());

  it.each(GIFT_EVAL_CASES.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    // Arrange: budget + the recipient's wishlist exactly as the case describes.
    await db
      .update(events)
      .set({ budgetMinMinor: c.budgetMinMinor, budgetMaxMinor: c.budgetMaxMinor })
      .where(eq(events.id, eventId));
    await db.delete(wishlists).where(eq(wishlists.participantId, recipientParticipantId));
    const { preferences, restrictions, interests, items } = c.wishlist;
    if (preferences || restrictions || interests) {
      await app.wishlists.updateTexts({
        eventId,
        userId: recipientUserId,
        patch: {
          preferences: preferences ?? null,
          restrictions: restrictions ?? null,
          interests: interests ?? [],
        },
      });
    }
    for (const title of items ?? []) {
      await app.wishlists.addItem({ eventId, userId: recipientUserId, item: { title } });
    }

    const model = scriptedModel([{ text: toWire(c.modelOutput) }]);
    f.mocks.giftAdvisor.model.doGenerate = model.model.doGenerate;

    const run = () =>
      app.advisor.recommend({
        userId: giver.actor.userId,
        eventId,
        locale: c.locale,
        ...(c.mode ? { mode: c.mode } : {}),
        ...(c.extra ? { instructions: c.extra } : {}),
      });

    if (c.expect.fails) {
      const err = await run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AiError);
      expect((err as AiError).code).toBe('INVALID_OUTPUT');
      return;
    }

    const result = await run();
    // Recorded prompts are JSON-encoded; undo the quote escaping for readable assertions.
    const prompt = model.prompts.join('\n').replaceAll('\\"', '"');
    const titles = result.recommendations.map((r) => r.title);

    // Hard invariants that must hold for *every* case.
    expect(result.recommendations.length).toBeGreaterThanOrEqual(1);
    expect(result.recommendations.length).toBeLessThanOrEqual(5);
    for (const r of result.recommendations) {
      expect(r.estimatedPriceMinMinor).toBeLessThanOrEqual(r.estimatedPriceMaxMinor);
      expect(r.estimatedPriceMaxMinor).toBeLessThanOrEqual(c.budgetMaxMinor);
      expect(r.currency).toBe('GEL');
      expect(r.title.length).toBeLessThanOrEqual(120);
      expect(r.description.length).toBeLessThanOrEqual(300);
      expect(r.reason.length).toBeLessThanOrEqual(300);
      expect(r.productUrl).toBeNull(); // no web research in these cases
    }
    // The model never sees anyone's name or any identifier.
    for (const n of names) expect(prompt).not.toContain(n);
    for (const id of identifiers) expect(prompt).not.toContain(id);
    expect(prompt).not.toMatch(/@w+/); // no usernames

    // Case-specific expectations.
    const e = c.expect;
    if (e.count) {
      expect(result.recommendations.length).toBeGreaterThanOrEqual(e.count[0]);
      expect(result.recommendations.length).toBeLessThanOrEqual(e.count[1]);
    }
    for (const t of e.titlesAbsent ?? []) expect(titles).not.toContain(t);
    for (const t of e.titlesPresent ?? []) expect(titles).toContain(t);
    for (const s of e.promptIncludes ?? []) expect(prompt).toContain(s);
    for (const s of e.promptExcludes ?? []) expect(prompt).not.toContain(s);
    if (e.noLinks) expect(result.recommendations.every((r) => r.productUrl === null)).toBe(true);
  });

  it('the dataset covers the scenarios the plan asks for', () => {
    const ids = GIFT_EVAL_CASES.map((c) => c.id).join(' ');
    for (const needle of [
      'en-',
      'ka-',
      'incomplete',
      'conflicting',
      'unrealistic',
      'injection',
      'fabricated',
    ]) {
      expect(ids).toContain(needle);
    }
    void json;
  });
});
