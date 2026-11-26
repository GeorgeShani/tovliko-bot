import { InlineKeyboard } from 'grammy';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import type { AnonymousDirection } from '@/database/schema/index.js';
import type { Actor } from '@/modules/events/events.service.js';
import { MAX_MESSAGE_LENGTH } from '@/modules/messaging/anonymous-messages.service.js';
import { checkDisclosure, type SenderProfile } from '@/modules/messaging/disclosure.js';
import { renderSendPreview } from '@/modules/messaging/messaging-views.js';
import { escapeHtml } from '@/shared/html.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { ask, parsersFor } from '@/bot/conversations/ask.js';
import { attempt, replyFailure, type Failure } from '@/bot/conversations/ai-wizards.js';
import { t, type Locale } from '@/i18n/index.js';

export const ANON_COMPOSE_CONVERSATION = 'anonCompose';

/**
 * Compose an anonymous message (PLAN.md §24): write it yourself, or let AI
 * draft it / suggest questions; review it with disclosure warnings; edit,
 * translate or check it; and only then send it with an explicit button press.
 */
export function anonComposeWizard(services: Services) {
  return async function anonCompose(
    conversation: BotConversation,
    ctx: ConvContext,
    eventId: string,
    direction: AnonymousDirection,
    actor: Actor,
    locale: Locale,
    sender: SenderProfile,
  ): Promise<void> {
    const a = t(locale).anon;
    const text_ = parsersFor(locale).text;
    const tryIt = <T extends object>(run: () => Promise<T>) => attempt(conversation, run, locale);
    const fail = (f: Failure) => replyFailure(ctx, f, locale);
    const eligible = await tryIt(async () => {
      await services.anonymous.resolve({ actor, eventId, direction });
      return { ai: services.ai.isEnabled() };
    });
    if (!eligible.ok) return fail(eligible);
    const aiOn = eligible.ai;
    const to = direction === 'TO_RECIPIENT' ? a.toRecipient : a.toSanta;

    // ---- 1. get a first draft --------------------------------------------------------
    let draft = '';
    let aiDrafted = false;
    let intent = '';
    let aiRisks: string[] = [];

    while (!draft) {
      await ctx.reply(
        a.askWhat(to, MAX_MESSAGE_LENGTH, aiOn),
        aiOn
          ? {
              reply_markup: new InlineKeyboard()
                .text(a.helpWrite, 'ac:ai')
                .row()
                .text(a.suggestQuestions, 'ac:q'),
            }
          : {},
      );
      const next = await conversation.waitFor(['message:text', 'callback_query:data']);
      if (next.callbackQuery) {
        await next.answerCallbackQuery().catch(() => undefined);
        const data = next.callbackQuery.data;
        if (data === 'ac:ai' && aiOn) {
          intent = (await ask(conversation, ctx, a.askIntent, text_(500), { locale }))!;
          const res = await tryIt(() =>
            services.messagingAssistant.draft({ actor, eventId, direction, intent, locale }),
          );
          if (!res.ok) {
            await fail(res);
            continue;
          }
          draft = res.message;
          aiRisks = res.identityRisks;
          aiDrafted = true;
        } else if (data === 'ac:q' && aiOn) {
          const res = await tryIt(async () => ({
            questions: await services.messagingAssistant.suggestQuestions({
              actor,
              eventId,
              direction,
              locale,
            }),
          }));
          if (!res.ok) {
            await fail(res);
            continue;
          }
          const keyboard = new InlineKeyboard();
          res.questions.forEach((_, i) => keyboard.text(`${i + 1}`, `ac:q${i}`));
          await ctx.reply(
            a.ideas(res.questions.map((q, i) => `${i + 1}. ${escapeHtml(q)}`).join('\n')),
            { parse_mode: 'HTML', reply_markup: keyboard },
          );
          const pick = await conversation.waitForCallbackQuery(/^ac:q\d$/);
          await pick.answerCallbackQuery().catch(() => undefined);
          draft = res.questions[Number(pick.callbackQuery.data.slice(4))] ?? '';
          aiDrafted = true;
        }
      } else {
        const text = next.message!.text.trim();
        if (text.startsWith('/')) {
          await ctx.reply(a.writeOrCancel);
          continue;
        }
        if (text.length > MAX_MESSAGE_LENGTH) {
          await ctx.reply(a.tooLong(MAX_MESSAGE_LENGTH));
          continue;
        }
        draft = text;
      }
    }

    // ---- 2. review loop: nothing is sent without an explicit press ---------------------
    for (;;) {
      const preview = renderSendPreview({
        direction,
        draft,
        check: checkDisclosure(draft, sender),
        aiRisks,
        aiAvailable: aiOn,
        aiDrafted,
        locale,
      });
      await ctx.reply(preview.text, { parse_mode: 'HTML', reply_markup: toKeyboard(preview) });
      const choice = await conversation.waitForCallbackQuery(
        /^ac:(send|edit|again|chk|tr_en|tr_ka|no)$/,
      );
      await choice.answerCallbackQuery().catch(() => undefined);
      const action = choice.callbackQuery.data.slice(3);

      if (action === 'no') {
        await ctx.reply(a.nothingSent);
        return;
      }
      if (action === 'send') {
        const res = await tryIt(() =>
          services.anonymous.send({
            actor,
            eventId,
            direction,
            text: draft,
            aiAssisted: aiDrafted,
          }),
        );
        if (!res.ok) return fail(res);
        await ctx.reply(res.delivered ? a.sent : a.saved);
        return;
      }
      if (action === 'edit') {
        draft = (await ask(conversation, ctx, a.newVersion, text_(MAX_MESSAGE_LENGTH), {
          locale,
        }))!;
        aiRisks = [];
        continue;
      }
      if (action === 'again') {
        const res = await tryIt(() =>
          services.messagingAssistant.draft({
            actor,
            eventId,
            direction,
            intent: intent || draft,
            locale,
            avoid: draft,
          }),
        );
        if (!res.ok) await fail(res);
        else {
          draft = res.message;
          aiRisks = res.identityRisks;
        }
        continue;
      }
      if (action === 'chk') {
        const res = await tryIt(async () => ({
          risks: await services.messagingAssistant.checkHints({
            actor,
            eventId,
            direction,
            text: draft,
            locale,
          }),
        }));
        if (!res.ok) await fail(res);
        else {
          aiRisks = res.risks;
          if (res.risks.length === 0) await ctx.reply(a.noHints);
        }
        continue;
      }
      // Translation only on the sender's explicit request.
      const target = action === 'tr_ka' ? 'ka' : 'en';
      const res = await tryIt(async () => ({
        text: await services.messagingAssistant.translate({ actor, eventId, text: draft, target }),
      }));
      if (!res.ok) await fail(res);
      else draft = res.text.slice(0, MAX_MESSAGE_LENGTH);
    }
  };
}
