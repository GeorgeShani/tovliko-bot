import { InlineKeyboard } from 'grammy';
import { formatDateIn, t, translateError, type Locale } from '@/i18n/index.js';
import { escapeHtml } from '@/shared/html.js';
import { AppError } from '@/shared/errors.js';
import { formatBudget } from '@/shared/money.js';
import { renderPanel } from '@/modules/events/event-panel-view.js';
import type { Actor } from '@/modules/events/events.service.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import { ask, parsersFor } from '@/bot/conversations/ask.js';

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
    locale: Locale = 'en',
  ): Promise<void> {
    const m = t(locale);
    const w = m.wizard;
    const parsers = parsersFor(locale);
    const opt = { locale };
    const defaults = await conversation.external(async () => {
      const group = await services.groups.getByChatId(groupChatId);
      return group
        ? { title: group.title, timezone: group.timezone, currency: group.defaultCurrency }
        : null;
    });
    if (!defaults) {
      await ctx.reply(w.groupGone);
      return;
    }

    await ctx.reply(w.intro(escapeHtml(defaults.title)), { parse_mode: 'HTML' });

    const name = (await ask(conversation, ctx, w.askName, parsers.name, opt))!;
    const description = await ask(conversation, ctx, w.askDescription, parsers.description, {
      ...opt,
      skippable: true,
    });
    const budgetMinMinor = (await ask(conversation, ctx, w.askMin, parsers.amount, opt))!;
    const budgetMaxMinor = (await ask(
      conversation,
      ctx,
      w.askMax,
      (text) => {
        const parsed = parsers.amount(text);
        return parsed.ok && parsed.value < budgetMinMinor
          ? { ok: false, error: w.maxBelowMin }
          : parsed;
      },
      opt,
    ))!;
    const currency =
      (await ask(conversation, ctx, w.askCurrency(defaults.currency), parsers.currency, {
        ...opt,
        skippable: true,
      })) ?? defaults.currency;
    const timezone =
      (await ask(conversation, ctx, w.askTimezone(defaults.timezone), parsers.timezone, {
        ...opt,
        skippable: true,
      })) ?? defaults.timezone;
    const registrationDeadline = (await ask(
      conversation,
      ctx,
      w.askDeadline,
      parsers.endOfDay(timezone),
      opt,
    ))!;
    const exchangeDate = (await ask(
      conversation,
      ctx,
      w.askExchange,
      parsers.endOfDay(timezone),
      opt,
    ))!;
    const maxParticipants = await ask(
      conversation,
      ctx,
      w.askMaxParticipants,
      parsers.positiveInt,
      { ...opt, skippable: true },
    );

    const summary = [
      w.summaryTitle,
      '',
      m.event.name(escapeHtml(name)),
      ...(description ? [m.event.description(escapeHtml(description))] : []),
      m.event.budget(escapeHtml(formatBudget(budgetMinMinor, budgetMaxMinor, currency))),
      m.event.registrationCloses(formatDateIn(locale, registrationDeadline, timezone)),
      m.event.exchange(formatDateIn(locale, exchangeDate, timezone)),
      m.event.timezone(escapeHtml(timezone)),
      m.event.participantLimit(String(maxParticipants ?? m.common.none)),
      '',
      w.publishQuestion,
    ].join('\n');
    await ctx.reply(summary, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().text(w.publish, 'wz:ok').text(m.common.cancel, 'wz:no'),
    });

    const choice = await conversation.waitForCallbackQuery(/^wz:(ok|no)$/);
    await choice.answerCallbackQuery();
    if (choice.callbackQuery.data === 'wz:no') {
      await ctx.reply(w.nothingCreated);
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
          panel: renderPanel(
            event,
            await services.participants.stats(event.id),
            { available: services.ai.isEnabled(), webAvailable: services.ai.webSearchAvailable },
            { locale, exclusions: 0 },
          ),
        };
      } catch (err) {
        if (err instanceof AppError) return { ok: false as const, error: err.message };
        throw err;
      }
    });

    if (!result.ok) {
      await ctx.reply(w.createFailed(translateError(result.error, locale)));
      return;
    }
    await ctx.reply(w.published);
    await ctx.reply(result.panel.text, {
      parse_mode: 'HTML',
      reply_markup: toKeyboard(result.panel),
    });
  };
}
