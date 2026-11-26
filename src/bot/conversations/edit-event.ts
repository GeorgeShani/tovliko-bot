import { AppError } from '@/shared/errors.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import { renderPanel } from '@/modules/events/event-panel-view.js';
import type { Actor, EventSettingsPatch } from '@/modules/events/events.service.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { ask, parsers } from '@/bot/conversations/ask.js';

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
  ): Promise<void> {
    const timezone = await conversation.external(async () => {
      const event = await services.events.getEvent(eventId);
      return event?.timezone ?? null;
    });
    if (!timezone) {
      await ctx.reply('☃️ That event no longer exists.');
      return;
    }

    let patch: EventSettingsPatch;
    switch (field) {
      case 'name': {
        const name = (await ask(conversation, ctx, 'New event name?', parsers.name))!;
        patch = { name };
        break;
      }
      case 'budget': {
        const min = (await ask(conversation, ctx, 'New minimum budget?', parsers.amount))!;
        const max = (await ask(conversation, ctx, 'New maximum budget?', (text) => {
          const parsed = parsers.amount(text);
          return parsed.ok && parsed.value < min
            ? { ok: false, error: 'The maximum cannot be below the minimum.' }
            : parsed;
        }))!;
        patch = { budgetMinMinor: min, budgetMaxMinor: max };
        break;
      }
      case 'deadline': {
        const date = (await ask(
          conversation,
          ctx,
          'New registration deadline? (YYYY-MM-DD)',
          parsers.endOfDay(timezone),
        ))!;
        patch = { registrationDeadline: date };
        break;
      }
      case 'exchange': {
        const date = (await ask(
          conversation,
          ctx,
          'New gift exchange date? (YYYY-MM-DD)',
          parsers.endOfDay(timezone),
        ))!;
        patch = { exchangeDate: date };
        break;
      }
      case 'max': {
        const max = await ask(
          conversation,
          ctx,
          'New participant limit? (/skip for no limit)',
          parsers.positiveInt,
          { skippable: true },
        );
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
      await ctx.reply(`☃️ I couldn't update that: ${result.error}`);
      return;
    }
    await ctx.reply('✅ Updated.');
    await ctx.reply(result.panel.text, {
      parse_mode: 'HTML',
      reply_markup: toKeyboard(result.panel),
    });
  };
}
