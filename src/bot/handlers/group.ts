import { InlineKeyboard, type Bot } from 'grammy';
import { AppError } from '@/shared/errors.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';
import { guarded } from '@/bot/handlers/errors.js';
import { HOW_IT_WORKS_TEXT } from '@/bot/handlers/membership.js';

/** Verify the sender is an admin of this group and offer the private setup link. */
async function startCreate(ctx: BotContext, services: Services): Promise<void> {
  const chat = ctx.chat;
  if (!chat || !ctx.dbUser) {
    throw new AppError('FORBIDDEN', 'Please send this as yourself, not as an anonymous admin.');
  }
  const title = 'title' in chat && chat.title ? chat.title : 'Group';
  const group = await services.groups.register(chat.id, title);
  if (!(await services.gateway.isChatAdmin(chat.id, ctx.dbUser.telegramId))) {
    throw new AppError('FORBIDDEN', 'Only group administrators can create events.');
  }
  const active = await services.events.getActiveEventForGroup(group.id);
  if (active) {
    throw new AppError('CONFLICT', 'This group already has an active event. Use /santa to see it.');
  }
  const link = `https://t.me/${services.botUsername()}?start=create_${chat.id}`;
  await ctx.reply('🎄 Great! Continue the setup in our private chat:', {
    reply_markup: services.ai.isEnabled()
      ? new InlineKeyboard()
          .url('Set up step by step', link)
          .row()
          .url(
            '✨ Describe it to Tovliko',
            `https://t.me/${services.botUsername()}?start=createai_${chat.id}`,
          )
      : new InlineKeyboard().url('Set up Secret Santa', link),
  });
}

export function registerGroupHandlers(bot: Bot<BotContext>, services: Services, logger: Logger) {
  const groups = bot.chatType(['group', 'supergroup']);

  groups.command(
    'create',
    guarded(logger, (ctx) => startCreate(ctx, services)),
  );
  groups.callbackQuery('grp:create', async (ctx) => {
    await ctx.answerCallbackQuery();
    await guarded(logger, (c) => startCreate(c, services))(ctx);
  });
  groups.callbackQuery('grp:how', (ctx) =>
    ctx.answerCallbackQuery({ text: HOW_IT_WORKS_TEXT, show_alert: true }),
  );

  groups.command(
    'santa',
    guarded(logger, async (ctx) => {
      const group = await services.groups.getByChatId(ctx.chat.id);
      const event = group && (await services.events.getActiveEventForGroup(group.id));
      if (!event) {
        await ctx.reply(
          '☃️ There is no active event here yet. An admin can start one with /create.',
        );
        return;
      }
      await services.dashboards.repost(event.id); // also recovers a deleted dashboard
    }),
  );

  groups.command(
    'setup',
    guarded(logger, async (ctx) => {
      if (
        !ctx.dbUser ||
        !(await services.gateway.isChatAdmin(ctx.chat.id, ctx.dbUser.telegramId))
      ) {
        throw new AppError('FORBIDDEN', 'Only group administrators can run setup.');
      }
      await services.groups.register(ctx.chat.id, ctx.chat.title);
      const me = await ctx.api.getChatMember(ctx.chat.id, ctx.me.id);
      const canPin = me.status === 'administrator' && me.can_pin_messages ? 'yes' : 'no (optional)';
      await ctx.reply(
        [
          '☃️ <b>Tovliko setup</b>',
          `Bot status: ${me.status}`,
          `Can pin messages: ${canPin}`,
          '',
          'Everything needed is in place. Use /create to start a Secret Santa.',
        ].join('\n'),
        { parse_mode: 'HTML' },
      );
    }),
  );
}
