import { t, translateError } from '@/i18n/index.js';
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
        // Callback alerts are private to the clicker; replies are seen by the chat.
        if (ctx.callbackQuery) {
          const text = translateError(err.message, ctx.locale ?? 'en').slice(0, 200);
          await ctx.answerCallbackQuery({ text, show_alert: true }).catch(() => {});
        } else {
          const text = translateError(err.message, ctx.chatLocale ?? 'en');
          await ctx.reply(`☃️ ${text}`).catch(() => {});
        }
        return;
      }
      logger.error({ err, updateId: ctx.update.update_id }, 'Handler failed');
      const text = t(ctx.locale ?? 'en').common.somethingWrong;
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text }).catch(() => {});
      else await ctx.reply(text).catch(() => {});
    }
  };
}
