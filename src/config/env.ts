import { z } from 'zod';

const int = (def: number) => z.coerce.number().int().nonnegative().default(def);

const baseSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  APP_NAME: z.string().default('Tovliko'),

  BOT_TOKEN: z.string().min(1, 'BOT_TOKEN is required'),
  BOT_USERNAME: z.string().default(''),
  BOT_TRANSPORT: z.enum(['polling', 'webhook']).default('polling'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),

  DEFAULT_LANGUAGE: z.enum(['en', 'ka']).default('en'),
  DEFAULT_TIMEZONE: z.string().default('Asia/Tbilisi'),
  DEFAULT_CURRENCY: z.string().length(3).default('GEL'),

  AI_ENABLED: z.stringbool().default(false),
  OPENAI_API_KEY: z.string().optional(),
  AI_ASSISTANT_MODEL: z.string().optional(),
  AI_GIFT_MODEL: z.string().optional(),
  AI_STRUCTURED_MODEL: z.string().optional(),
  AI_MAX_INPUT_TOKENS: int(8000),
  AI_MAX_OUTPUT_TOKENS: int(1500),
  AI_MAX_STEPS: int(5),
  AI_REQUEST_TIMEOUT_MS: int(60000),
  AI_MAX_REQUESTS_PER_USER_PER_DAY: int(30),
  AI_MAX_REQUESTS_PER_EVENT_PER_DAY: int(300),
  AI_MAX_CONCURRENT_REQUESTS: int(5),
  AI_MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().default(10),
  AI_CONVERSATION_RETENTION_DAYS: int(30),
  AI_WEB_SEARCH_ENABLED: z.stringbool().default(false),
  /** Route short, simple chat questions to AI_STRUCTURED_MODEL to save cost. */
  AI_ECONOMY_ROUTING: z.stringbool().default(true),
  AI_MAX_WEB_SEARCHES_PER_USER_PER_DAY: int(5),
  /** JSON: { "<model-id>": { "inputPerMTok": 2.5, "outputPerMTok": 10, "cachedInputPerMTok": 1.25 } } (USD) */
  AI_PRICING_JSON: z.string().optional(),
  /** Used for models missing from AI_PRICING_JSON; deliberately conservative. */
  AI_FALLBACK_INPUT_USD_PER_MTOK: z.coerce.number().nonnegative().default(2.5),
  AI_FALLBACK_OUTPUT_USD_PER_MTOK: z.coerce.number().nonnegative().default(10),
  AI_PENDING_ACTION_TTL_MINUTES: int(30),
  AI_HISTORY_MESSAGES: int(12),
  AI_SUMMARY_TRIGGER_MESSAGES: int(30),
  /** Comma-separated Telegram user ids allowed to use operator commands such as /ai_kill. */
  ADMIN_TELEGRAM_IDS: z.string().optional(),

  NOTIFICATION_POLL_INTERVAL_MS: int(5000),
  NOTIFICATION_MAX_ATTEMPTS: int(5),
  /** How often reminders and deadline transitions are evaluated. */
  SCHEDULER_INTERVAL_MS: int(60_000),

  /** Health/metrics HTTP server. Port 0 disables it. Keep it on loopback unless a proxy needs it. */
  HEALTH_HOST: z.string().default('127.0.0.1'),
  HEALTH_PORT: int(8080),
  /** Hard limit for a graceful shutdown before the process exits anyway. */
  SHUTDOWN_TIMEOUT_MS: int(15_000),

  WEBHOOK_URL: z.string().optional(),
  WEBHOOK_SECRET: z.string().optional(),

  ANONYMOUS_MESSAGE_RETENTION_DAYS: int(90),
  /** Archived events (participants and pairs only) are deleted this long after archiving. */
  EVENT_RETENTION_DAYS: int(400),
  /** Finished (completed or cancelled) events are archived this long after they ended. */
  EVENT_ARCHIVE_AFTER_DAYS: int(30),
  /** Recurring events: next year's draft appears this many days before the exchange anniversary. */
  NEXT_EDITION_LEAD_DAYS: int(60),
  ANONYMOUS_MAX_PER_HOUR: int(10),
  ANONYMOUS_MAX_PER_DAY: int(40),
  /** Reports (one per message per reporter) against a sender in an event before they are muted. */
  ANONYMOUS_REPORT_MUTE_THRESHOLD: int(3),
});

/** Treat empty strings (e.g. `KEY=` in .env files) as unset. */
function stripEmpty(source: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''));
}

export const envSchema = baseSchema.superRefine((env, ctx) => {
  const require = (keys: (keyof typeof env)[], reason: string) => {
    for (const key of keys) {
      if (!env[key]) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${String(key)} is required ${reason}`,
        });
      }
    }
  };
  if (env.AI_ENABLED) {
    require([
      'OPENAI_API_KEY',
      'AI_ASSISTANT_MODEL',
      'AI_GIFT_MODEL',
      'AI_STRUCTURED_MODEL',
    ], 'when AI_ENABLED=true');
  }
  if (env.BOT_TRANSPORT === 'webhook') {
    require(['WEBHOOK_URL', 'WEBHOOK_SECRET'], 'when BOT_TRANSPORT=webhook');
  }
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const result = envSchema.safeParse(stripEmpty(source));
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return result.data;
}
