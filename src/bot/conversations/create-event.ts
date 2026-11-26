import { InlineKeyboard } from 'grammy';
import { escapeHtml } from '@/shared/html.js';
import { AppError } from '@/shared/errors.js';
import { formatBudget } from '@/shared/money.js';
import { formatDate } from '@/shared/time.js';
import { renderPanel } from '@/modules/events/event-panel-view.js';
import type { Actor } from '@/modules/events/events.service.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import { ask, parsers } from '@/bot/conversations/ask.js';

export const CREATE_EVENT_CONVERSATION = 'createEvent';

/**
 * Traditional event setup (PLAN.md §10), run in the organizer's private chat.
 * Everything here is replayed by the conversations plugin, so side effects
 * (database, group messages) live inside `conversation.external`.
 */
export function createEventWizard(services: Services) {
  return async function createEvent(
    conversation: BotConversation,
    ctx: ConvContext,
    groupChatId: number,
    actor: Actor,
  ): Promise<void> {
    const defaults = await conversation.external(async () => {
      const group = await services.groups.getByChatId(groupChatId);
      return group
        ? { title: group.title, timezone: group.timezone, currency: group.defaultCurrency }
        : null;
    });
    if (!defaults) {
      await ctx.reply('☃️ I am no longer in that group.');
      return;
    }

    await ctx.reply(
      `☃️ Let's set up a Secret Santa for <b>${escapeHtml(defaults.title)}</b>!\nSend /cancel at any time to stop.`,
      { parse_mode: 'HTML' },
    );

    const name = (await ask(conversation, ctx, 'What should the event be called?', parsers.name))!;
    const description = await ask(
      conversation,
      ctx,
      'Add a short description?',
      parsers.description,
      { skippable: true },
    );
    const budgetMinMinor = (await ask(
      conversation,
      ctx,
      'Minimum gift budget? (just the number, e.g. 50)',
      parsers.amount,
    ))!;
    const budgetMaxMinor = (await ask(conversation, ctx, 'Maximum gift budget?', (text) => {
      const parsed = parsers.amount(text);
      return parsed.ok && parsed.value < budgetMinMinor
        ? { ok: false, error: 'The maximum cannot be below the minimum.' }
        : parsed;
    }))!;
    const currency =
      (await ask(conversation, ctx, `Currency? (default ${defaults.currency})`, parsers.currency, {
        skippable: true,
      })) ?? defaults.currency;
    const timezone =
      (await ask(
        conversation,
        ctx,
        `Event time zone? (default ${defaults.timezone})`,
        parsers.timezone,
        { skippable: true },
      )) ?? defaults.timezone;
    const registrationDeadline = (await ask(
      conversation,
      ctx,
      'Registration deadline? (YYYY-MM-DD)',
      parsers.endOfDay(timezone),
    ))!;
    const exchangeDate = (await ask(
      conversation,
      ctx,
      'Gift exchange date? (YYYY-MM-DD)',
      parsers.endOfDay(timezone),
    ))!;
    const maxParticipants = await ask(
      conversation,
      ctx,
      'Maximum number of participants?',
      parsers.positiveInt,
      { skippable: true },
    );

    const summary = [
      '📝 <b>Here is your event</b>',
      '',
      `Name: ${escapeHtml(name)}`,
      ...(description ? [`Description: ${escapeHtml(description)}`] : []),
      `Budget: ${escapeHtml(formatBudget(budgetMinMinor, budgetMaxMinor, currency))}`,
      `Registration closes: ${formatDate(registrationDeadline, timezone)}`,
      `Gift exchange: ${formatDate(exchangeDate, timezone)}`,
      `Time zone: ${escapeHtml(timezone)}`,
      `Participant limit: ${maxParticipants ?? 'none'}`,
      '',
      'Publish it to the group?',
    ].join('\n');
    await ctx.reply(summary, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().text('✅ Publish', 'wz:ok').text('❌ Cancel', 'wz:no'),
    });

    const choice = await conversation.waitForCallbackQuery(/^wz:(ok|no)$/);
    await choice.answerCallbackQuery();
    if (choice.callbackQuery.data === 'wz:no') {
      await ctx.reply('Cancelled. Nothing was created.');
      return;
    }

    const result = await conversation.external(async () => {
      try {
        const event = await services.events.createEvent({
          actor,
          groupChatId,
          config: {
            name,
            description: description ?? null,
            currency,
            budgetMinMinor,
            budgetMaxMinor,
            registrationDeadline,
            exchangeDate,
            timezone,
            maxParticipants: maxParticipants ?? null,
          },
        });
        await services.dashboards.refresh(event.id);
        return {
          ok: true as const,
          panel: renderPanel(event, await services.participants.stats(event.id), {
            available: services.ai.isEnabled(),
            webAvailable: services.ai.webSearchAvailable,
          }),
        };
      } catch (err) {
        if (err instanceof AppError) return { ok: false as const, error: err.message };
        throw err;
      }
    });

    if (!result.ok) {
      await ctx.reply(`☃️ I couldn't create the event: ${result.error}`);
      return;
    }
    await ctx.reply(
      '🎉 Published! The dashboard is now in the group. Open registration when ready:',
    );
    await ctx.reply(result.panel.text, {
      parse_mode: 'HTML',
      reply_markup: toKeyboard(result.panel),
    });
  };
}
