import type { Server } from 'node:http';
import { loadEnv } from '@/config/env.js';
import { buildAiConfig } from '@/ai/config.js';
import { createAiModels } from '@/ai/providers/openai.provider.js';
import { createBot, registerCommands } from '@/bot/bot.js';
import { createDatabase } from '@/database/client.js';
import { closeServer, startHealthServer } from '@/integrations/http/health-server.js';
import { NotificationProcessor } from '@/jobs/processor.js';
import { ReminderScheduler } from '@/jobs/scheduler.js';
import { runMigrations } from '@/database/migrate.js';
import { createLogger } from '@/shared/logger.js';

const ALERT_INTERVAL_MS = 5 * 60_000;

export async function start() {
  const env = loadEnv();
  const logger = createLogger(env);

  // Crashes are logged with context before the process dies; nothing is swallowed.
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'Unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'Uncaught exception');
    process.exit(1);
  });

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
  // Retention: forget expired AI conversations and anonymous messages hourly.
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
    botUsername: () => bot.botInfo.username ?? '',
  });
  const scheduler = new ReminderScheduler(db, logger, {
    onEventChanged: (eventId) => services.dashboards.refresh(eventId),
    createNextEdition: (previousId) => services.events.createNextEdition(previousId),
    archive: services.archive,
    lifecycle: {
      archiveAfterDays: env.EVENT_ARCHIVE_AFTER_DAYS,
      retentionDays: env.EVENT_RETENTION_DAYS,
      nextEditionLeadDays: env.NEXT_EDITION_LEAD_DAYS,
    },
  });

  let health: Server | undefined;
  if (env.HEALTH_PORT > 0) {
    health = await startHealthServer({
      host: env.HEALTH_HOST,
      port: env.HEALTH_PORT,
      snapshot: () => services.monitoring.snapshot(),
      logger,
    });
  }

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'Shutting down');
    // If something hangs (a stuck request, a slow query), exit anyway.
    setTimeout(() => {
      logger.error('Graceful shutdown timed out; exiting');
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS).unref();
    try {
      await bot.stop(); // stop taking new updates first
      services.monitoring.stop();
      await scheduler.stop();
      await notifications.stop(); // lets an in-flight send finish
      if (health) await closeServer(health);
      await pool.end();
      logger.info('Shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await registerCommands(bot.api);
  await bot.init(); // bot.botInfo is needed by the processor before polling starts
  notifications.start(env.NOTIFICATION_POLL_INTERVAL_MS);
  scheduler.start(env.SCHEDULER_INTERVAL_MS);
  services.monitoring.start(ALERT_INTERVAL_MS);

  // Exactly one active long-polling instance per token.
  await bot.start({
    onStart: (me) => logger.info({ username: me.username }, 'Bot started (long polling)'),
  });
}
