import { AiError } from '@/ai/errors.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import type { Actor } from '@/modules/events/events.service.js';
import { AppError } from '@/shared/errors.js';
import { escapeHtml } from '@/shared/html.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { ask, parsers } from '@/bot/conversations/ask.js';
import { renderConsentCard, renderPendingCard } from '@/bot/handlers/ai.js';

export const WISHLIST_AI_CONVERSATION = 'wishlistAi';
export const EVENT_AI_CONVERSATION = 'createEventAi';

export type Failure = { ok: false; error: string; consent: boolean };

/** Run a service call outside the replayed body; expected failures become plain data. */
export function attempt<T extends object>(
  conversation: BotConversation,
  run: () => Promise<T>,
): Promise<({ ok: true } & T) | Failure> {
  return conversation.external(async () => {
    try {
      return { ok: true as const, ...(await run()) };
    } catch (err) {
      if (err instanceof AiError) {
        return { ok: false as const, error: err.userMessage, consent: err.code === 'NO_CONSENT' };
      }
      if (err instanceof AppError)
        return { ok: false as const, error: err.message, consent: false };
      throw err;
    }
  });
}

export async function replyFailure(ctx: ConvContext, f: Failure): Promise<void> {
  if (f.consent) {
    const card = renderConsentCard();
    await ctx.reply(card.text, { parse_mode: 'HTML', reply_markup: toKeyboard(card) });
  } else {
    await ctx.reply(`☃️ ${f.error}`);
  }
}

/** "Build with AI": describe your wishes in your own words; confirm before anything is saved. */
export function wishlistAiWizard(services: Services) {
  return async function wishlistAi(
    conversation: BotConversation,
    ctx: ConvContext,
    eventId: string,
    actor: Actor,
    locale: 'en' | 'ka',
  ): Promise<void> {
    const text = (await ask(
      conversation,
      ctx,
      'Tell me what you like, in your own words — hobbies, favorite things, and anything you do NOT want. ✨',
      parsers.text(1000),
    ))!;
    await ctx.replyWithChatAction('typing').catch(() => undefined);

    const result = await attempt(conversation, async () => {
      const proposal = await services.wishlistAssistant.propose({ actor, eventId, text, locale });
      return { pending: proposal.pending, missing: proposal.missingInformation };
    });
    if (!result.ok) return replyFailure(ctx, result);

    const card = renderPendingCard(result.pending);
    const missing =
      result.missing.length > 0
        ? `\n\n💡 You could also tell me: ${result.missing.map(escapeHtml).join(', ')}`
        : '';
    await ctx.reply(card.text + missing, { parse_mode: 'HTML', reply_markup: toKeyboard(card) });
  };
}

/** AI-assisted event setup: extract, ask about gaps, then ask for confirmation. */
export function eventAiWizard(services: Services) {
  return async function createEventAi(
    conversation: BotConversation,
    ctx: ConvContext,
    groupChatId: number,
    actor: Actor,
    locale: 'en' | 'ka',
  ): Promise<void> {
    let transcript = '';
    let prompt =
      '☃️ Describe your Secret Santa in your own words — name, budget, when registration closes and when you exchange gifts (please include the year).\n\nSend /cancel to stop.';

    for (let round = 0; round < 4; round++) {
      const answer = (await ask(conversation, ctx, prompt, parsers.text(800)))!;
      transcript = `${transcript}\n${answer}`.trim();
      await ctx.replyWithChatAction('typing').catch(() => undefined);

      const result = await attempt(conversation, () =>
        services.eventSetup.propose({ actor, groupChatId, text: transcript, locale }),
      );
      if (!result.ok) return replyFailure(ctx, result);

      if (result.kind === 'ready') {
        const card = renderPendingCard(result.pending);
        await ctx.reply(`${card.text}\n\nShall I publish it to the group?`, {
          parse_mode: 'HTML',
          reply_markup: toKeyboard(card),
        });
        return;
      }
      prompt = `I need a bit more:\n${result.questions.map((q) => `• ${q}`).join('\n')}`;
    }
    await ctx.reply(
      "☃️ Let's do this step by step instead — send /create in the group and choose the guided setup.",
    );
  };
}
