import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AiService } from '@/ai/ai.service.js';
import { AiError } from '@/ai/errors.js';
import { aiUsage, events } from '@/database/schema/index.js';
import { createFixture, testAiConfig } from '../fixtures/event-fixture.js';
import { json, scriptedModel } from '../fixtures/mock-ai.js';

// Requires a disposable database: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('AiService guards (PostgreSQL, mock models)', () => {
  const f = createFixture(url ?? '');
  const { db, app } = f;
  const defaults = { ...testAiConfig().limits };

  beforeAll(() => f.setup());
  afterAll(() => f.cleanup());
  afterEach(() => {
    Object.assign(f.aiConfig.limits, defaults); // undo per-test limit changes
    app.ai.setKillSwitch(false);
    // Restore the default scripted responses for every model.
    for (const key of ['assistant', 'giftAdvisor', 'structured'] as const) {
      const fresh = scriptedModel([{ text: 'ok' }]).model;
      f.mocks[key].model.doGenerate = fresh.doGenerate;
      f.mocks[key].model.doStream = fresh.doStream;
    }
  });

  const ctxFor = (userId: string, over: object = {}) => ({
    userId,
    assistantType: 'GENERAL' as const,
    model: 'assistant' as const,
    ...over,
  });
  const ask = (userId: string, over: object = {}) =>
    app.ai.text(ctxFor(userId, over), {
      instructions: 'be nice',
      messages: [{ role: 'user', content: 'hi' }],
    });
  const rows = (userId: string) =>
    db.select().from(aiUsage).where(eq(aiUsage.userId, userId)).orderBy(desc(aiUsage.createdAt));
  const reject = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AiError);
    return err as AiError;
  };

  describe('eligibility', () => {
    it('requires consent, honours opt-out and can be re-enabled', async () => {
      const u = await f.newUser('Cold', { ai: false });
      expect((await reject(ask(u.actor.userId))).code).toBe('NO_CONSENT');

      await app.users.setAiConsent(u.actor.userId, true);
      expect((await ask(u.actor.userId)).text).toBe('ok');

      await app.users.setAiEnabled(u.actor.userId, false);
      expect((await reject(ask(u.actor.userId))).code).toBe('USER_OPTED_OUT');
      expect(await app.users.canShareWithAi(u.actor.userId)).toBe(false);

      await app.users.setAiEnabled(u.actor.userId, true);
      expect(await app.users.canShareWithAi(u.actor.userId)).toBe(true);
    });

    it('declining the privacy notice turns AI off', async () => {
      const u = await f.newUser('Decliner', { ai: false });
      await app.users.setAiConsent(u.actor.userId, false);
      expect((await reject(ask(u.actor.userId))).code).toBe('USER_OPTED_OUT');
      expect(await app.users.canShareWithAi(u.actor.userId)).toBe(false);
    });

    it('has a kill switch', async () => {
      const u = await f.newUser();
      app.ai.setKillSwitch(true);
      expect(app.ai.isEnabled()).toBe(false);
      expect((await reject(ask(u.actor.userId))).code).toBe('DISABLED');
      app.ai.setKillSwitch(false);
      expect((await ask(u.actor.userId)).text).toBe('ok');
    });

    it('is disabled without a provider (AI_ENABLED=false)', async () => {
      const off = new AiService(db, testAiConfig({ enabled: false }), null, f.logger);
      const u = await f.newUser();
      expect(off.isEnabled()).toBe(false);
      const err = await off
        .text(ctxFor(u.actor.userId), {
          instructions: 'x',
          messages: [{ role: 'user', content: 'x' }],
        })
        .catch((e: unknown) => e);
      expect((err as AiError).code).toBe('DISABLED');
      expect((err as AiError).userMessage).toContain('taking a little break');
    });

    it('respects the per-event AI switch', async () => {
      const { event, people } = await f.eventWith(3);
      await db.update(events).set({ aiEnabled: false }).where(eq(events.id, event.id));
      const err = await reject(ask(people[0]!.actor.userId, { eventId: event.id }));
      expect(err.code).toBe('EVENT_DISABLED');
      await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.id, event.id));
    });

    it('rejects oversized input before spending anything', () => {
      expect(() => app.ai.assertInputSize('x'.repeat(8000 * 3 + 1))).toThrow(AiError);
      expect(() => app.ai.assertInputSize('hello')).not.toThrow();
    });
  });

  describe('usage tracking and cost', () => {
    it('records tokens, model, duration and an estimated cost', async () => {
      const u = await f.newUser();
      f.mocks.assistant.model.doGenerate = (await import('../fixtures/mock-ai.js')).scriptedModel([
        { text: 'hello', usage: { input: 1000, output: 500, cached: 200 } },
      ]).model.doGenerate;
      await ask(u.actor.userId);
      const [row] = await rows(u.actor.userId);
      expect(row).toMatchObject({
        provider: 'openai',
        model: 'mock-assistant',
        assistantType: 'GENERAL',
        inputTokens: 1000,
        outputTokens: 500,
        cachedTokens: 200,
        status: 'SUCCESS',
      });
      // price table: 1 USD/MTok in, 2 out; cached input billed at the input rate here.
      expect(row!.estimatedCostMicroUsd).toBe(1000 * 1 + 500 * 2);
      expect(row!.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('uses the fallback price for models missing from the table', async () => {
      const u = await f.newUser();
      await app.ai.text(ctxFor(u.actor.userId, { model: 'structured' }), {
        instructions: 'x',
        messages: [{ role: 'user', content: 'x' }],
      });
      const [row] = await rows(u.actor.userId);
      expect(row!.model).toBe('mock-structured');
      expect(row!.estimatedCostMicroUsd).toBeGreaterThan(0);
    });
  });

  describe('limits', () => {
    it('enforces the daily limit per user', async () => {
      f.aiConfig.limits.maxRequestsPerUserPerDay = 2;
      const a = await f.newUser();
      const b = await f.newUser();
      await ask(a.actor.userId);
      await ask(a.actor.userId);
      expect((await reject(ask(a.actor.userId))).code).toBe('USER_LIMIT');
      expect((await ask(b.actor.userId)).text).toBe('ok'); // other users are unaffected
    });

    it('enforces the daily limit per event', async () => {
      const { event, people } = await f.eventWith(3);
      const [x, y, z] = [people[0]!, people[1]!, people[2]!];
      f.aiConfig.limits.maxRequestsPerEventPerDay = 2;
      await ask(x.actor.userId, { eventId: event.id });
      await ask(y.actor.userId, { eventId: event.id });
      expect((await reject(ask(z.actor.userId, { eventId: event.id }))).code).toBe('EVENT_LIMIT');
      await db.update(events).set({ status: 'CANCELLED' }).where(eq(events.id, event.id));
    });

    it('stops at the monthly spending budget', async () => {
      const u = await f.newUser();
      const [spent] = await db
        .select({
          micro: sql<number>`coalesce(sum(${aiUsage.estimatedCostMicroUsd}), 0)`.mapWith(Number),
        })
        .from(aiUsage);
      const micro = spent?.micro ?? 0;
      // Room for exactly one more call (each costs > 0 µUSD).
      f.aiConfig.limits.monthlyBudgetUsd = (micro + 1) / 1_000_000;
      await ask(u.actor.userId);
      expect((await reject(ask(u.actor.userId))).code).toBe('BUDGET');
    });

    it('limits concurrent requests', async () => {
      f.aiConfig.limits.maxConcurrentRequests = 1;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = scriptedModel([{ text: 'slow' }], { before: () => gate });
      f.mocks.assistant.model.doGenerate = slow.model.doGenerate;

      const a = await f.newUser();
      const b = await f.newUser();
      const first = ask(a.actor.userId);
      await new Promise((r) => setTimeout(r, 200)); // let it take the slot
      expect((await reject(ask(b.actor.userId))).code).toBe('BUSY');
      release();
      expect((await first).text).toBe('slow');
      f.mocks.assistant.model.doGenerate = scriptedModel([{ text: 'ok' }]).model.doGenerate;
    });
  });

  describe('failures degrade gracefully', () => {
    const failWith = (err: unknown) => {
      f.mocks.assistant.model.doGenerate = scriptedModel([{ text: 'x' }], {
        before: async () => {
          throw err;
        },
      }).model.doGenerate;
    };
    const apiError = (statusCode: number, body = '') =>
      new APICallError({
        message: `HTTP ${statusCode}`,
        url: 'https://api.test/v1',
        requestBodyValues: {},
        statusCode,
        responseBody: body,
        isRetryable: false,
      });
    afterEach(() => {
      f.mocks.assistant.model.doGenerate = scriptedModel([{ text: 'ok' }]).model.doGenerate;
    });

    it.each([
      [401, '', 'AUTH'],
      [429, 'insufficient_quota: you exceeded your current quota', 'QUOTA'],
      [429, 'rate limit reached', 'RATE_LIMIT'],
      [500, 'boom', 'PROVIDER'],
    ])(
      'maps provider status %i to %s and records the failed attempt',
      async (status, body, code) => {
        const u = await f.newUser();
        failWith(apiError(status, body));
        const err = await reject(ask(u.actor.userId));
        expect(err.code).toBe(code);
        expect(err.userMessage).not.toMatch(/api\.test|HTTP|sk-/); // no provider internals leak
        const [row] = await rows(u.actor.userId);
        expect(row).toMatchObject({ status: 'ERROR', inputTokens: 0 });
      },
    );

    it('times out slow providers', async () => {
      f.aiConfig.limits.requestTimeoutMs = 80;
      f.mocks.assistant.model.doGenerate = scriptedModel([{ text: 'late' }], {
        before: (signal) =>
          new Promise((_, reject2) =>
            signal?.addEventListener('abort', () => reject2(signal.reason)),
          ),
      }).model.doGenerate;
      const u = await f.newUser();
      expect((await reject(ask(u.actor.userId))).code).toBe('TIMEOUT');
      expect((await rows(u.actor.userId))[0]!.status).toBe('TIMEOUT');
    });

    it('treats invalid structured output as INVALID_OUTPUT', async () => {
      f.mocks.structured.model.doGenerate = scriptedModel([
        { text: 'this is not json' },
      ]).model.doGenerate;
      const u = await f.newUser();
      const err = await reject(
        app.ai.object(ctxFor(u.actor.userId, { model: 'structured' }), {
          instructions: 'x',
          messages: [{ role: 'user', content: 'x' }],
          schema: z.object({ a: z.string() }),
        }),
      );
      expect(err.code).toBe('INVALID_OUTPUT');
      expect((await rows(u.actor.userId))[0]!.status).toBe('INVALID_OUTPUT');
    });

    it('returns validated structured output', async () => {
      f.mocks.structured.model.doGenerate = scriptedModel([json({ a: 'hi' })]).model.doGenerate;
      const u = await f.newUser();
      const out = await app.ai.object(ctxFor(u.actor.userId, { model: 'structured' }), {
        instructions: 'x',
        messages: [{ role: 'user', content: 'x' }],
        schema: z.object({ a: z.string() }),
      });
      expect(out).toEqual({ a: 'hi' });
    });

    it('streams text and records usage once', async () => {
      const u = await f.newUser();
      f.mocks.assistant.model.doStream = scriptedModel([
        { text: 'Hello from the stream!', usage: { input: 10, output: 20 } },
      ]).model.doStream;
      const chunks: string[] = [];
      const out = await app.ai.stream(
        ctxFor(u.actor.userId),
        { instructions: 'x', messages: [{ role: 'user', content: 'hi' }] },
        (d) => void chunks.push(d),
      );
      expect(out.text).toBe('Hello from the stream!');
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join('')).toBe(out.text);
      const all = await rows(u.actor.userId);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ inputTokens: 10, outputTokens: 20, status: 'SUCCESS' });
    });

    it('cancelling aborts the stream without a provider error', async () => {
      const u = await f.newUser();
      const controller = new AbortController();
      f.mocks.assistant.model.doStream = scriptedModel([{ text: 'x' }], {
        before: (signal) =>
          new Promise((_, rej) => signal?.addEventListener('abort', () => rej(signal.reason))),
      }).model.doStream;
      const run = app.ai.stream(ctxFor(u.actor.userId), {
        instructions: 'x',
        messages: [{ role: 'user', content: 'hi' }],
        abortSignal: controller.signal,
      });
      setTimeout(() => controller.abort(), 50);
      expect((await reject(run)).code).toBe('CANCELLED');
      expect((await rows(u.actor.userId))[0]!.status).toBe('ABORTED');
    });
  });

  it('does not count failed eligibility checks as usage', async () => {
    const u = await f.newUser('Nope', { ai: false });
    await reject(ask(u.actor.userId));
    expect(await rows(u.actor.userId)).toHaveLength(0);
    // sanity: the MockLanguageModelV4 import is real
    expect(MockLanguageModelV4).toBeDefined();
    void and;
  });
});
