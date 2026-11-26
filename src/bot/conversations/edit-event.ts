import { t, translateError, type Locale } from '@/i18n/index.js';
import { AppError } from '@/shared/errors.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import { renderPanel } from '@/modules/events/event-panel-view.js';
import type { Actor, EventSettingsPatch } from '@/modules/events/events.service.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { ask, parsersFor } from '@/bot/conversations/ask.js';

export const EDIT_EVENT_CONVERSATION = 'editEvent';
export type EditableField = 'name' | 'budget' | 'deadline' | 'exchange' | 'max';

/** Edit a single event setting from the organizer panel. */
export function editEventWizard(services: Services) {
  return async function editEvent(
    conversation: BotConversation,
    ctx: ConvContext,
    eventId: string,
    field: EditableField,
    expectedVersion: number,
    actor: Actor,
    locale: Locale = 'en',
  ): Promise<void> {
    const w = t(locale).wizard;
    const parsers = parsersFor(locale);
    const opt = { locale };
    const timezone = await conversation.external(async () => {
      const event = await services.events.getEvent(eventId);
      return event?.timezone ?? null;
    });
    if (!timezone) {
      await ctx.reply(w.eventGone);
      return;
    }

    let patch: EventSettingsPatch;
    switch (field) {
      case 'name': {
        const name = (await ask(conversation, ctx, w.askNewName, parsers.name, opt))!;
        patch = { name };
        break;
      }
      case 'budget': {
        const min = (await ask(conversation, ctx, w.askNewMin, parsers.amount, opt))!;
        const max = (await ask(
          conversation,
          ctx,
          w.askNewMax,
          (text) => {
            const parsed = parsers.amount(text);
            return parsed.ok && parsed.value < min ? { ok: false, error: w.maxBelowMin } : parsed;
          },
          opt,
        ))!;
        patch = { budgetMinMinor: min, budgetMaxMinor: max };
        break;
      }
      case 'deadline': {
        const date = (await ask(
          conversation,
          ctx,
          w.askNewDeadline,
          parsers.endOfDay(timezone),
          opt,
        ))!;
        patch = { registrationDeadline: date };
        break;
      }
      case 'exchange': {
        const date = (await ask(
          conversation,
          ctx,
          w.askNewExchange,
          parsers.endOfDay(timezone),
          opt,
        ))!;
        patch = { exchangeDate: date };
        break;
      }
      case 'max': {
        const max = await ask(conversation, ctx, w.askNewLimit, parsers.positiveInt, {
          ...opt,
          skippable: true,
        });
        patch = { maxParticipants: max ?? null };
        break;
      }
    }

    const result = await conversation.external(async () => {
      try {
        const event = await services.events.updateSettings({
          actor,
          eventId,
          expectedVersion,
          patch,
        });
        await services.dashboards.refresh(event.id);
        return {
          ok: true as const,
          panel: renderPanel(
            event,
            await services.participants.stats(event.id),
            { available: services.ai.isEnabled(), webAvailable: services.ai.webSearchAvailable },
            { locale },
          ),
        };
      } catch (err) {
        if (err instanceof AppError) return { ok: false as const, error: err.message };
        throw err;
      }
    });

    if (!result.ok) {
      await ctx.reply(w.updateFailed(translateError(result.error, locale)));
      return;
    }
    await ctx.reply(w.updated);
    await ctx.reply(result.panel.text, {
      parse_mode: 'HTML',
      reply_markup: toKeyboard(result.panel),
    });
  };
}
