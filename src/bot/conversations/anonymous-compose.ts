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
import { ask, parsers } from '@/bot/conversations/ask.js';
import { attempt, replyFailure } from '@/bot/conversations/ai-wizards.js';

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
    locale: 'en' | 'ka',
    sender: SenderProfile,
  ): Promise<void> {
    const eligible = await attempt(conversation, async () => {
      await services.anonymous.resolve({ actor, eventId, direction });
      return { ai: services.ai.isEnabled() };
    });
    if (!eligible.ok) return replyFailure(ctx, eligible);
    const aiOn = eligible.ai;
    const to = direction === 'TO_RECIPIENT' ? 'your recipient' : 'your Secret Santa';

    // ---- 1. get a first draft --------------------------------------------------------
    let draft = '';
    let aiDrafted = false;
    let intent = '';
    let aiRisks: string[] = [];

    while (!draft) {
      await ctx.reply(
        `💬 What would you like to say to ${to}? Just send it as a message (max ${MAX_MESSAGE_LENGTH} characters).${aiOn ? '\n\nOr let me help:' : ''}\n\n/cancel to stop.`,
        aiOn
          ? {
              reply_markup: new InlineKeyboard()
                .text('✨ Help me write it', 'ac:ai')
                .row()
                .text('💡 Suggest questions', 'ac:q'),
            }
          : {},
      );
      const next = await conversation.waitFor(['message:text', 'callback_query:data']);
      if (next.callbackQuery) {
        await next.answerCallbackQuery().catch(() => undefined);
        const data = next.callbackQuery.data;
        if (data === 'ac:ai' && aiOn) {
          intent = (await ask(
            conversation,
            ctx,
            'What would you like to say or find out? (e.g. "ask what music they like without making it obvious who I am")',
            parsers.text(500),
          ))!;
          const res = await attempt(conversation, () =>
            services.messagingAssistant.draft({ actor, eventId, direction, intent, locale }),
          );
          if (!res.ok) {
            await replyFailure(ctx, res);
            continue;
          }
          draft = res.message;
          aiRisks = res.identityRisks;
          aiDrafted = true;
        } else if (data === 'ac:q' && aiOn) {
          const res = await attempt(conversation, async () => ({
            questions: await services.messagingAssistant.suggestQuestions({
              actor,
              eventId,
              direction,
              locale,
            }),
          }));
          if (!res.ok) {
            await replyFailure(ctx, res);
            continue;
          }
          const keyboard = new InlineKeyboard();
          res.questions.forEach((_, i) => keyboard.text(`${i + 1}`, `ac:q${i}`));
          await ctx.reply(
            `💡 Some ideas:\n\n${res.questions.map((q, i) => `${i + 1}. ${escapeHtml(q)}`).join('\n')}\n\nPick one:`,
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
          await ctx.reply('Please write your message, or send /cancel to stop.');
          continue;
        }
        if (text.length > MAX_MESSAGE_LENGTH) {
          await ctx.reply(
            `That's a bit long — please keep it under ${MAX_MESSAGE_LENGTH} characters.`,
          );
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
      });
      await ctx.reply(preview.text, { parse_mode: 'HTML', reply_markup: toKeyboard(preview) });
      const choice = await conversation.waitForCallbackQuery(
        /^ac:(send|edit|again|chk|tr_en|tr_ka|no)$/,
      );
      await choice.answerCallbackQuery().catch(() => undefined);
      const action = choice.callbackQuery.data.slice(3);

      if (action === 'no') {
        await ctx.reply('Cancelled. Nothing was sent.');
        return;
      }
      if (action === 'send') {
        const res = await attempt(conversation, () =>
          services.anonymous.send({
            actor,
            eventId,
            direction,
            text: draft,
            aiAssisted: aiDrafted,
          }),
        );
        if (!res.ok) return replyFailure(ctx, res);
        await ctx.reply(
          res.delivered
            ? '📨 Sent anonymously! 🤫'
            : "📨 Saved. I'll deliver it as soon as they open their private chat with me.",
        );
        return;
      }
      if (action === 'edit') {
        draft = (await ask(
          conversation,
          ctx,
          'Send the new version:',
          parsers.text(MAX_MESSAGE_LENGTH),
        ))!;
        aiRisks = [];
        continue;
      }
      if (action === 'again') {
        const res = await attempt(conversation, () =>
          services.messagingAssistant.draft({
            actor,
            eventId,
            direction,
            intent: intent || draft,
            locale,
            avoid: draft,
          }),
        );
        if (!res.ok) await replyFailure(ctx, res);
        else {
          draft = res.message;
          aiRisks = res.identityRisks;
        }
        continue;
      }
      if (action === 'chk') {
        const res = await attempt(conversation, async () => ({
          risks: await services.messagingAssistant.checkHints({
            actor,
            eventId,
            direction,
            text: draft,
            locale,
          }),
        }));
        if (!res.ok) await replyFailure(ctx, res);
        else {
          aiRisks = res.risks;
          if (res.risks.length === 0)
            await ctx.reply('🔍 I found no obvious hints. (This is never a guarantee.)');
        }
        continue;
      }
      // Translation only on the sender's explicit request.
      const target = action === 'tr_ka' ? 'ka' : 'en';
      const res = await attempt(conversation, async () => ({
        text: await services.messagingAssistant.translate({ actor, eventId, text: draft, target }),
      }));
      if (!res.ok) await replyFailure(ctx, res);
      else draft = res.text.slice(0, MAX_MESSAGE_LENGTH);
    }
  };
}
