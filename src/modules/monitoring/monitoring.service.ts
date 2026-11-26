import { count, gte, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { aiUsage, notificationJobs, type NotificationStatus } from '@/database/schema/index.js';
import type { ChatGateway } from '@/modules/dashboards/chat-gateway.js';
import { escapeHtml } from '@/shared/html.js';
import type { Logger } from '@/shared/logger.js';

export interface HealthSnapshot {
  ok: boolean;
  database: boolean;
  uptimeSeconds: number;
  /** Seconds since the last Telegram update was handled (null before the first one). */
  lastUpdateAgeSeconds: number | null;
  jobs: Partial<Record<NotificationStatus, number>>;
  ai: {
    enabled: boolean;
    requestsToday: number;
    costTodayUsd: number;
    costMonthUsd: number;
    monthlyBudgetUsd: number;
    budgetUsedPercent: number;
  };
}

export interface MonitoringDeps {
  db: Database;
  gateway: ChatGateway;
  logger: Logger;
  adminTelegramIds: readonly number[];
  monthlyBudgetUsd: number;
  aiEnabled: () => boolean;
  now?: () => Date;
}

const BUDGET_THRESHOLDS = [80, 100] as const;

const startOfUtcDay = (d: Date) =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const startOfUtcMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const usd = (micro: number) => Math.round(micro / 10_000) / 100;

/**
 * Operational visibility (PLAN.md §44): a health snapshot for /healthz,
 * /metrics and the admin /status command, plus alerts to the operators.
 * It only ever reports counts and totals, never message content or who is
 * whose Secret Santa.
 */
export class MonitoringService {
  private readonly startedAt: number;
  private lastUpdateAt: number | null = null;
  private readonly alerted = new Set<string>();
  private failedBaseline: number | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: MonitoringDeps) {
    this.startedAt = this.now().getTime();
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Called by the bot for every handled update; feeds the liveness check. */
  markUpdate(): void {
    this.lastUpdateAt = this.now().getTime();
  }

  async snapshot(): Promise<HealthSnapshot> {
    const now = this.now();
    let database = true;
    const jobs: HealthSnapshot['jobs'] = {};
    let today = { n: 0, micro: 0 };
    let monthMicro = 0;
    try {
      const rows = await this.deps.db
        .select({ status: notificationJobs.status, n: count() })
        .from(notificationJobs)
        .groupBy(notificationJobs.status);
      for (const r of rows) jobs[r.status] = r.n;
      const [t] = await this.deps.db
        .select({
          n: count(),
          micro: sql<number>`coalesce(sum(${aiUsage.estimatedCostMicroUsd}), 0)`.mapWith(Number),
        })
        .from(aiUsage)
        .where(gte(aiUsage.createdAt, startOfUtcDay(now)));
      today = { n: t?.n ?? 0, micro: t?.micro ?? 0 };
      monthMicro = await this.monthSpendMicro(now);
    } catch (err) {
      database = false;
      this.deps.logger.warn({ err }, 'Health snapshot: database query failed');
    }
    const budget = this.deps.monthlyBudgetUsd;
    return {
      ok: database,
      database,
      uptimeSeconds: Math.round((now.getTime() - this.startedAt) / 1000),
      lastUpdateAgeSeconds:
        this.lastUpdateAt === null ? null : Math.round((now.getTime() - this.lastUpdateAt) / 1000),
      jobs,
      ai: {
        enabled: this.deps.aiEnabled(),
        requestsToday: today.n,
        costTodayUsd: usd(today.micro),
        costMonthUsd: usd(monthMicro),
        monthlyBudgetUsd: budget,
        budgetUsedPercent: budget > 0 ? Math.round((monthMicro / (budget * 1_000_000)) * 100) : 0,
      },
    };
  }

  private async monthSpendMicro(now: Date): Promise<number> {
    const [m] = await this.deps.db
      .select({
        micro: sql<number>`coalesce(sum(${aiUsage.estimatedCostMicroUsd}), 0)`.mapWith(Number),
      })
      .from(aiUsage)
      .where(gte(aiUsage.createdAt, startOfUtcMonth(now)));
    return m?.micro ?? 0;
  }

  /** Check budget and delivery failures and tell the operators about anything new. */
  async checkAlerts(): Promise<string[]> {
    if (this.deps.adminTelegramIds.length === 0) return [];
    const alerts: string[] = [];
    const now = this.now();

    const budget = this.deps.monthlyBudgetUsd;
    if (budget > 0) {
      const percent = ((await this.monthSpendMicro(now)) / (budget * 1_000_000)) * 100;
      const month = `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}`;
      // Only the highest threshold reached is reported, once per month.
      const reached = BUDGET_THRESHOLDS.filter((t) => percent >= t).at(-1);
      if (reached !== undefined && !this.alerted.has(`budget:${month}:${reached}`)) {
        for (const t of BUDGET_THRESHOLDS)
          if (t <= reached) this.alerted.add(`budget:${month}:${t}`);
        alerts.push(
          reached >= 100
            ? `🚨 AI monthly budget exhausted ($${budget}). AI requests are refused until next month or a budget change.`
            : `⚠️ AI spend reached ${Math.floor(percent)}% of the $${budget} monthly budget.`,
        );
      }
    }

    const [failed] = await this.deps.db
      .select({ n: count() })
      .from(notificationJobs)
      .where(sql`${notificationJobs.status} = 'FAILED'`);
    const total = failed?.n ?? 0;
    if (this.failedBaseline !== null && total > this.failedBaseline) {
      alerts.push(
        `⚠️ ${total - this.failedBaseline} notification(s) failed permanently since the last check (${total} in total). Check the logs for error codes.`,
      );
    }
    this.failedBaseline = total;

    for (const text of alerts) await this.notifyAdmins(text);
    return alerts;
  }

  private async notifyAdmins(text: string): Promise<void> {
    for (const id of this.deps.adminTelegramIds) {
      try {
        await this.deps.gateway.sendMessage(id, { text: escapeHtml(text), buttons: [] });
      } catch (err) {
        this.deps.logger.warn({ err }, 'Could not deliver an operator alert');
      }
    }
  }

  start(intervalMs: number): void {
    const run = () =>
      void this.checkAlerts().catch((err: unknown) =>
        this.deps.logger.warn({ err }, 'Alert check failed'),
      );
    run();
    this.timer = setInterval(run, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** Human-readable status for the admin command. */
export function renderStatus(s: HealthSnapshot): string {
  const jobs = Object.entries(s.jobs)
    .map(([k, v]) => `${k.toLowerCase()} ${v}`)
    .join(', ');
  const last = s.lastUpdateAgeSeconds === null ? 'none yet' : `${s.lastUpdateAgeSeconds}s ago`;
  return [
    `<b>Tovliko status</b> ${s.ok ? '🟢' : '🔴'}`,
    `Database: ${s.database ? 'ok' : 'unreachable'}`,
    `Uptime: ${Math.floor(s.uptimeSeconds / 3600)}h ${Math.floor((s.uptimeSeconds % 3600) / 60)}m`,
    `Last update: ${last}`,
    `Notifications: ${jobs || 'none'}`,
    '',
    `<b>AI</b> ${s.ai.enabled ? 'on' : 'off'}`,
    `Today: ${s.ai.requestsToday} requests, $${s.ai.costTodayUsd.toFixed(2)}`,
    `This month: $${s.ai.costMonthUsd.toFixed(2)} of $${s.ai.monthlyBudgetUsd} (${s.ai.budgetUsedPercent}%)`,
  ].join('\n');
}

/** Prometheus text exposition of the snapshot. */
export function renderMetrics(s: HealthSnapshot): string {
  const lines = [
    '# TYPE tovliko_up gauge',
    `tovliko_up ${s.ok ? 1 : 0}`,
    '# TYPE tovliko_uptime_seconds gauge',
    `tovliko_uptime_seconds ${s.uptimeSeconds}`,
    '# TYPE tovliko_notification_jobs gauge',
    ...Object.entries(s.jobs).map(
      ([status, n]) => `tovliko_notification_jobs{status="${status.toLowerCase()}"} ${n}`,
    ),
    '# TYPE tovliko_ai_requests_today gauge',
    `tovliko_ai_requests_today ${s.ai.requestsToday}`,
    '# TYPE tovliko_ai_cost_month_usd gauge',
    `tovliko_ai_cost_month_usd ${s.ai.costMonthUsd}`,
    '# TYPE tovliko_ai_budget_used_ratio gauge',
    `tovliko_ai_budget_used_ratio ${s.ai.budgetUsedPercent / 100}`,
  ];
  if (s.lastUpdateAgeSeconds !== null) {
    lines.push(
      '# TYPE tovliko_last_update_age_seconds gauge',
      `tovliko_last_update_age_seconds ${s.lastUpdateAgeSeconds}`,
    );
  }
  return lines.join('\n') + '\n';
}
