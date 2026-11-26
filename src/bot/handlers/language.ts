import type { Bot } from 'grammy';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import { t, type Locale } from '@/i18n/index.js';
import { PRIVATE_PATTERNS, renderLanguagePicker } from '@/modules/topics/private-views.js';
import { AppError } from '@/shared/errors.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';
import { guarded } from '@/bot/handlers/errors.js';

const GROUP_LANGUAGE = /^glang:(en|ka)$/;

/**
 * /language (PLAN.md §40). In a private chat it sets the user's language; in
 * a group an administrator sets the language of the dashboard and posts.
 */
export function registerLanguage(bot: Bot<BotContext>, services: Services, logger: Logger) {
  bot.command(
    'language',
    guarded(logger, async (ctx) => {
      const view = renderLanguagePicker(ctx.chat?.type === 'private' ? 'user' : 'group');
      await ctx.reply(view.text, { reply_markup: toKeyboard(view) });
    }),
  );

  bot.chatType('private').callbackQuery(
    PRIVATE_PATTERNS.language,
    guarded(logger, async (ctx) => {
      const locale = (ctx.match as unknown as string[])[1] as Locale;
      if (!ctx.dbUser) throw new AppError('FORBIDDEN', 'I could not identify you.');
      await services.users.setLocale(ctx.dbUser.id, locale);
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(t(locale).language.set).catch(() => undefined);
    }),
  );

  bot.chatType(['group', 'supergroup']).callbackQuery(
    GROUP_LANGUAGE,
    guarded(logger, async (ctx) => {
      const locale = (ctx.match as unknown as string[])[1] as Locale;
      const user = ctx.dbUser;
      if (!user || !(await services.gateway.isChatAdmin(ctx.chat.id, user.telegramId))) {
        await ctx.answerCallbackQuery({
          text: t(ctx.locale).language.adminsOnly,
          show_alert: true,
        });
        return;
      }
      const group = await services.groups.setLocale(ctx.chat.id, locale);
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(t(locale).language.groupSet).catch(() => undefined);
      const event = group && (await services.events.getActiveEventForGroup(group.id));
      if (event) {
        await services.dashboards
          .refresh(event.id)
          .catch((err: unknown) => logger.warn({ err }, 'Dashboard refresh failed'));
      }
    }),
  );
}
