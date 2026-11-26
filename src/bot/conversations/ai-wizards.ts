import { AiError } from '@/ai/errors.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import type { Actor } from '@/modules/events/events.service.js';
import { AppError } from '@/shared/errors.js';
import { escapeHtml } from '@/shared/html.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { ask, parsersFor } from '@/bot/conversations/ask.js';
import { t, translateError, type Locale } from '@/i18n/index.js';
import { renderConsentCard, renderPendingCard } from '@/bot/handlers/ai.js';

export const WISHLIST_AI_CONVERSATION = 'wishlistAi';
export const EVENT_AI_CONVERSATION = 'createEventAi';

export type Failure = { ok: false; error: string; consent: boolean };

/** Run a service call outside the replayed body; expected failures become plain data. */
export function attempt<T extends object>(
  conversation: BotConversation,
  run: () => Promise<T>,
  locale: Locale = 'en',
): Promise<({ ok: true } & T) | Failure> {
  return conversation.external(async () => {
    try {
      return { ok: true as const, ...(await run()) };
    } catch (err) {
      if (err instanceof AiError) {
        return {
          ok: false as const,
          error: translateError(err.userMessage, locale),
          consent: err.code === 'NO_CONSENT',
        };
      }
      if (err instanceof AppError)
        return { ok: false as const, error: translateError(err.message, locale), consent: false };
      throw err;
    }
  });
}

export async function replyFailure(
  ctx: ConvContext,
  f: Failure,
  locale: Locale = 'en',
): Promise<void> {
  if (f.consent) {
    const card = renderConsentCard(locale);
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
    locale: Locale,
  ): Promise<void> {
    const m = t(locale);
    const text = (await ask(conversation, ctx, m.wishlist.aiPrompt, parsersFor(locale).text(1000), {
      locale,
    }))!;
    await ctx.replyWithChatAction('typing').catch(() => undefined);

    const result = await attempt(
      conversation,
      async () => {
        const proposal = await services.wishlistAssistant.propose({ actor, eventId, text, locale });
        return { pending: proposal.pending, missing: proposal.missingInformation };
      },
      locale,
    );
    if (!result.ok) return replyFailure(ctx, result, locale);

    const card = renderPendingCard(result.pending, locale);
    const missing =
      result.missing.length > 0
        ? `\n\n${m.wishlist.aiMissing(result.missing.map(escapeHtml).join(', '))}`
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
    locale: Locale,
  ): Promise<void> {
    const m = t(locale);
    let transcript = '';
    let prompt = m.ai.describeEvent;

    for (let round = 0; round < 4; round++) {
      const answer = (await ask(conversation, ctx, prompt, parsersFor(locale).text(800), {
        locale,
      }))!;
      transcript = `${transcript}\n${answer}`.trim();
      await ctx.replyWithChatAction('typing').catch(() => undefined);

      const result = await attempt(
        conversation,
        () => services.eventSetup.propose({ actor, groupChatId, text: transcript, locale }),
        locale,
      );
      if (!result.ok) return replyFailure(ctx, result, locale);

      if (result.kind === 'ready') {
        const card = renderPendingCard(result.pending, locale);
        await ctx.reply(`${card.text}\n\n${m.ai.publishQuestion}`, {
          parse_mode: 'HTML',
          reply_markup: toKeyboard(card),
        });
        return;
      }
      prompt = m.ai.needMore(result.questions.map((q) => `• ${q}`).join('\n'));
    }
    await ctx.reply(m.ai.stepByStepInstead);
  };
}
