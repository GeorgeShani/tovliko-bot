import { loadEnv } from '@/config/env.js';
import { buildAiConfig } from '@/ai/config.js';
import { createAiModels } from '@/ai/providers/openai.provider.js';
import { createBot, registerCommands } from '@/bot/bot.js';
import { createDatabase } from '@/database/client.js';
import { NotificationProcessor } from '@/jobs/processor.js';
import { runMigrations } from '@/database/migrate.js';
import { createLogger } from '@/shared/logger.js';

export async function start() {
  const env = loadEnv();
  const logger = createLogger(env);

  const { db, pool } = createDatabase(env.DATABASE_URL);
  await pool.query('select 1'); // fail fast if the database is unreachable
  await runMigrations(db);
  logger.info('Database connected and migrations applied');

  if (env.BOT_TRANSPORT === 'webhook') {
    throw new Error('Webhook transport is not implemented yet; use BOT_TRANSPORT=polling');
  }

  // Misconfigured AI (missing key or model ids) fails here, not on the first user request.
  const aiConfig = buildAiConfig(env);
  const aiProvider = aiConfig.enabled ? createAiModels(aiConfig) : null;
  logger.info(
    { ai: aiConfig.enabled },
    aiConfig.enabled ? 'AI features enabled' : 'AI features disabled',
  );
  const { bot, services } = createBot({
    token: env.BOT_TOKEN,
    db,
    env,
    aiConfig,
    aiProvider,
    logger,
  });
  // Retention: forget expired AI conversations hourly.
  const purge = setInterval(() => {
    services.conversations
      .purgeExpired()
      .catch((err: unknown) => logger.warn({ err }, 'AI retention purge failed'));
    services.anonymous
      .purgeExpired()
      .catch((err: unknown) => logger.warn({ err }, 'Anonymous message retention purge failed'));
  }, 3_600_000);
  purge.unref();
  const notifications = new NotificationProcessor(db, services.gateway, logger, {
    maxAttempts: env.NOTIFICATION_MAX_ATTEMPTS,
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'Shutting down');
    notifications.stop();
    await bot.stop();
    await pool.end();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await registerCommands(bot.api);
  notifications.start(env.NOTIFICATION_POLL_INTERVAL_MS);

  // Exactly one active long-polling instance per token.
  await bot.start({
    onStart: (me) => logger.info({ username: me.username }, 'Bot started (long polling)'),
  });
}
