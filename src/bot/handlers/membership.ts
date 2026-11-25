import { InlineKeyboard, type Bot } from 'grammy';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';

export const INTRO_TEXT = [
  "☃️ Hi! I'm <b>Tovliko</b>.",
  '',
  "I'm here to make your Secret Santa a little more magical.",
  '',
  "Create an event, invite your friends, and I'll take care of the secrets.",
].join('\n');

export const HOW_IT_WORKS_TEXT = [
  '1. A group admin creates an event with /create.',
  '2. Friends join; nobody is added without clicking Join.',
  '3. The organizer draws names — I tell each person their recipient privately.',
  '4. Nobody, not even the organizer, sees who has whom.',
].join('\n');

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
      await services.groups.register(chat.id, chat.title);
      if (wasPresent) return; // e.g. promoted to admin; no second introduction
      logger.info({ chatId: chat.id }, 'Added to group');
      await ctx.api
        .sendMessage(chat.id, INTRO_TEXT, {
          parse_mode: 'HTML',
          reply_markup: new InlineKeyboard()
            .text('🎄 Create Secret Santa', 'grp:create')
            .row()
            .text('❓ How It Works', 'grp:how'),
        })
        .catch((err: unknown) =>
          logger.warn({ err, chatId: chat.id }, 'Could not send introduction'),
        );
    }
  });
}
