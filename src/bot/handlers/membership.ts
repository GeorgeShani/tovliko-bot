import { InlineKeyboard, type Bot } from 'grammy';
import { isLocale, t } from '@/i18n/index.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';

/** Detect the bot being added to / removed from chats (PLAN.md §9). */
export function registerMembership(bot: Bot<BotContext>, services: Services, logger: Logger) {
  bot.on('my_chat_member', async (ctx) => {
    const update = ctx.myChatMember;
    const { chat } = update;
    const status = update.new_chat_member.status;
    const wasPresent = ['member', 'administrator', 'creator', 'restricted'].includes(
      update.old_chat_member.status,
    );

    if (chat.type === 'private') {
      if (status === 'kicked') await services.users.markPrivateChatBlocked(update.from.id);
      else if (ctx.dbUser) await services.users.setPrivateChat(ctx.dbUser.id, chat.id, true);
      return;
    }
    if (chat.type !== 'group' && chat.type !== 'supergroup') return;

    if (status === 'left' || status === 'kicked') {
      await services.groups.deactivate(chat.id);
      logger.info({ chatId: chat.id }, 'Removed from group');
      return;
    }
    if (status === 'member' || status === 'administrator') {
      // A new group starts in the language of whoever added the bot.
      const group = await services.groups.register(chat.id, chat.title, ctx.locale);
      if (wasPresent) return; // e.g. promoted to admin; no second introduction
      logger.info({ chatId: chat.id }, 'Added to group');
      const m = t(isLocale(group.locale) ? group.locale : ctx.locale).group;
      await ctx.api
        .sendMessage(chat.id, m.intro, {
          parse_mode: 'HTML',
          reply_markup: new InlineKeyboard()
            .text(m.createButton, 'grp:create')
            .row()
            .text(m.howButton, 'grp:how'),
        })
        .catch((err: unknown) =>
          logger.warn({ err, chatId: chat.id }, 'Could not send introduction'),
        );
    }
  });
}
