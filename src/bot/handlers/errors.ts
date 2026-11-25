import { AppError } from '@/shared/errors.js';
import type { Logger } from '@/shared/logger.js';
import type { BotContext } from '@/bot/context.js';

/** Run a handler, turning expected AppErrors into a private, user-friendly reply. */
export function guarded<C extends BotContext>(
  logger: Logger,
  handler: (ctx: C) => Promise<void>,
): (ctx: C) => Promise<void> {
  return async (ctx) => {
    try {
      await handler(ctx);
    } catch (err) {
      if (err instanceof AppError) {
        if (ctx.callbackQuery) {
          await ctx.answerCallbackQuery({ text: err.message, show_alert: true }).catch(() => {});
        } else {
          await ctx.reply(`☃️ ${err.message}`).catch(() => {});
        }
        return;
      }
      logger.error({ err, updateId: ctx.update.update_id }, 'Handler failed');
      const text = '☃️ Something went wrong. Please try again in a moment.';
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text }).catch(() => {});
      else await ctx.reply(text).catch(() => {});
    }
  };
}
