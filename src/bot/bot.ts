import { Bot, session } from 'grammy';
import type { Database } from '../database/client.js';
import type { Logger } from '../shared/logger.js';
import { createPostgresSessionStorage, type BotContext } from './session.js';

export function createBot(opts: { token: string; db: Database; logger: Logger }): Bot<BotContext> {
  const { token, db, logger } = opts;
  const bot = new Bot<BotContext>(token);

  bot.use(
    session({
      initial: () => ({}),
      storage: createPostgresSessionStorage(db),
    }),
  );

  bot.command('start', (ctx) =>
    ctx.reply("☃️ Hi! I'm Tovliko.\n\nA little magic. A lot of secrets.\n\n(Setup in progress.)"),
  );
  bot.command('help', (ctx) => ctx.reply('☃️ Tovliko is still waking up. More soon!'));

  bot.catch((err) => {
    // Log the error only; update payloads may contain private user content.
    logger.error({ err: err.error, updateId: err.ctx.update.update_id }, 'Unhandled bot error');
  });

  return bot;
}
