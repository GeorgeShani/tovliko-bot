import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiUsage, notificationJobs } from '@/database/schema/index.js';
import {
  MonitoringService,
  renderMetrics,
  renderStatus,
} from '@/modules/monitoring/monitoring.service.js';
import { createFixture } from '../fixtures/event-fixture.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('monitoring (PostgreSQL)', () => {
  const f = createFixture(url ?? '');
  const { db, gateway } = f;
  // A month far away from any real usage, so budgets are deterministic.
  const clock = { now: new Date('2099-03-15T12:00:00Z') };
  const ADMIN = 777_000_001;
  let userId = '';
  let eventId = '';

  const monitoring = () =>
    new MonitoringService({
      db,
      gateway,
      logger: f.logger,
      adminTelegramIds: [ADMIN],
      monthlyBudgetUsd: 1,
      aiEnabled: () => true,
      now: () => clock.now,
    });
  const spend = (usd: number) =>
    db.insert(aiUsage).values({
      userId,
      provider: 'openai',
      model: 'test',
      assistantType: 'GENERAL',
      estimatedCostMicroUsd: Math.round(usd * 1_000_000),
      status: 'SUCCESS',
      createdAt: new Date('2099-03-14T10:00:00Z'),
    });
  const adminMessages = () => gateway.sent.filter((m) => m.chatId === ADMIN);

  beforeAll(async () => {
    await f.setup();
    userId = (await f.newUser('Spender')).actor.userId;
    eventId = (await f.openEvent()).id;
  });
  afterAll(async () => {
    await db.delete(aiUsage).where(eq(aiUsage.userId, userId));
    await f.cleanup();
  });

  it('reports database, jobs and AI spend in a snapshot without user data', async () => {
    await spend(0.25);
    const m = monitoring();
    m.markUpdate();
    const s = await m.snapshot();
    expect(s.ok).toBe(true);
    expect(s.database).toBe(true);
    expect(s.lastUpdateAgeSeconds).toBe(0);
    expect(s.ai.costMonthUsd).toBeCloseTo(0.25);
    expect(s.ai.budgetUsedPercent).toBe(25);

    const metrics = renderMetrics(s);
    expect(metrics).toContain('tovliko_up 1');
    expect(metrics).toContain('tovliko_ai_budget_used_ratio 0.25');
    expect(renderStatus(s)).toContain('25%');
  });

  it('alerts operators at 80% and 100% of the budget, once each', async () => {
    const m = monitoring();
    gateway.sent.length = 0;
    await m.checkAlerts(); // 25%: nothing yet (sets the failure baseline)
    expect(adminMessages()).toHaveLength(0);

    await spend(0.6); // 85%
    expect(await m.checkAlerts()).toEqual([expect.stringContaining('85%')]);
    expect(await m.checkAlerts()).toEqual([]);

    await spend(0.2); // 105%
    expect(await m.checkAlerts()).toEqual([expect.stringContaining('exhausted')]);
    expect(await m.checkAlerts()).toEqual([]);
    expect(adminMessages()).toHaveLength(2);
  });

  it('alerts when notifications fail permanently', async () => {
    const m = monitoring();
    await m.checkAlerts(); // baseline
    await db.insert(notificationJobs).values({
      eventId,
      userId,
      type: 'WISHLIST_UPDATED',
      status: 'FAILED',
      idempotencyKey: `monitoring-test:${eventId}`,
      lastErrorCode: 'SEND_FAILED',
    });
    const alerts = await m.checkAlerts();
    expect(alerts.some((a) => a.includes('1 notification(s) failed'))).toBe(true);
  });
});
