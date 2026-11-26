import type { Bot } from 'grammy';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import {
  PANEL_CALLBACK_PATTERN,
  PARTICIPANT_REMOVE_PATTERN,
  renderCancelConfirm,
  renderCompleteConfirm,
  renderEditMenu,
  renderPanel,
  renderParticipantsMenu,
  type PanelAction,
} from '@/modules/events/event-panel-view.js';
import type { Actor } from '@/modules/events/events.service.js';
import { INVITE_TOKEN_PATTERN } from '@/modules/invitations/invitations.service.js';
import { renderDrawConfirm } from '@/modules/topics/private-views.js';
import { AppError } from '@/shared/errors.js';
import type { Logger } from '@/shared/logger.js';
import type { Services } from '@/services.js';
import type { BotContext } from '@/bot/context.js';
import { CREATE_EVENT_CONVERSATION } from '@/bot/conversations/create-event.js';
import { EDIT_EVENT_CONVERSATION, type EditableField } from '@/bot/conversations/edit-event.js';
import { guarded } from '@/bot/handlers/errors.js';
import { EVENT_AI_CONVERSATION } from '@/bot/conversations/ai-wizards.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const EDIT_FIELDS: Record<string, EditableField> = {
  ef_name: 'name',
  ef_budget: 'budget',
  ef_deadline: 'deadline',
  ef_exchange: 'exchange',
  ef_max: 'max',
};

function actorOf(ctx: BotContext): Actor {
  if (!ctx.dbUser) throw new AppError('FORBIDDEN', 'I could not identify you.');
  return { userId: ctx.dbUser.id, telegramId: ctx.dbUser.telegramId };
}

async function sendView(ctx: BotContext, view: MessageView): Promise<void> {
  await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) });
}

export function registerPrivateHandlers(bot: Bot<BotContext>, services: Services, logger: Logger) {
  const priv = bot.chatType('private');

  const refreshDashboard = (eventId: string) =>
    services.dashboards
      .refresh(eventId)
      .catch((err: unknown) => logger.error({ err, eventId }, 'Dashboard refresh failed'));

  async function panelView(eventId: string): Promise<MessageView> {
    const event = await services.events.getEvent(eventId);
    if (!event) throw new AppError('NOT_FOUND', 'Event not found.');
    const stats = await services.participants.stats(eventId);
    const gifts =
      event.status === 'DRAW_COMPLETED'
        ? await services.assignments.giftProgress(eventId)
        : undefined;
    return renderPanel(event, gifts ? { ...stats, gifts } : stats, {
      available: services.ai.isEnabled(),
      webAvailable: services.ai.webSearchAvailable,
    });
  }

  priv.command(
    'start',
    guarded(logger, async (ctx) => {
      const payload = typeof ctx.match === 'string' ? ctx.match.trim() : '';
      const actor = actorOf(ctx);

      const create = /^create_(-?\d{1,20})$/.exec(payload);
      if (create) {
        const groupChatId = Number(create[1]);
        const group = await services.groups.getByChatId(groupChatId);
        if (!group?.isActive) throw new AppError('NOT_FOUND', 'I am not active in that group.');
        // Never trust the payload: re-verify admin rights and state.
        if (!(await services.gateway.isChatAdmin(groupChatId, actor.telegramId))) {
          throw new AppError('FORBIDDEN', 'Only administrators of that group can create events.');
        }
        if (await services.events.getActiveEventForGroup(group.id)) {
          throw new AppError('CONFLICT', 'That group already has an active event.');
        }
        await ctx.conversation.enter(CREATE_EVENT_CONVERSATION, groupChatId, actor);
        return;
      }

      const createAi = /^createai_(-?\d{1,20})$/.exec(payload);
      if (createAi) {
        if (!services.ai.isEnabled())
          throw new AppError('INVALID_STATE', 'AI features are not available right now.');
        const groupChatId = Number(createAi[1]);
        const group = await services.groups.getByChatId(groupChatId);
        if (!group?.isActive) throw new AppError('NOT_FOUND', 'I am not active in that group.');
        if (!(await services.gateway.isChatAdmin(groupChatId, actor.telegramId))) {
          throw new AppError('FORBIDDEN', 'Only administrators of that group can create events.');
        }
        if (await services.events.getActiveEventForGroup(group.id)) {
          throw new AppError('CONFLICT', 'That group already has an active event.');
        }
        await ctx.conversation.enter(
          EVENT_AI_CONVERSATION,
          groupChatId,
          actor,
          ctx.dbUser?.languageCode === 'ka' ? 'ka' : 'en',
        );
        return;
      }

      const draw = /^draw_([0-9a-f-]{36})$/.exec(payload);
      if (draw) {
        const event = await services.events.assertOrganizer(draw[1]!, actor);
        const n = await services.participants.countActiveParticipants(event.id);
        await sendView(ctx, renderDrawConfirm(event, n));
        return;
      }

      const manage = /^manage_([0-9a-f-]{36})$/.exec(payload);
      if (manage && UUID.test(manage[1]!)) {
        await services.events.assertOrganizer(manage[1]!, actor);
        await sendView(ctx, await panelView(manage[1]!));
        return;
      }

      // Private-space onboarding (PLAN.md §13). The token only locates the
      // event; the service also requires it to be issued to this very user
      // and the user to be an active participant.
      const invite = /^event_([A-Za-z0-9_-]+)$/.exec(payload);
      if (invite && INVITE_TOKEN_PATTERN.test(invite[1]!)) {
        const { eventId } = await services.invitations.redeem({
          token: invite[1]!,
          userId: actor.userId,
        });
        await services.privateSpace.open({ eventId, userId: actor.userId });
        await services.anonymous
          .deliverPending(actor.userId, eventId)
          .catch((err: unknown) => logger.warn({ err }, 'Pending anonymous delivery failed'));
        return;
      }

      await ctx.reply(
        "☃️ Hi! I'm Tovliko. Add me to a group and send /create there to start a Secret Santa.",
      );
    }),
  );

  priv.command('help', (ctx) =>
    ctx.reply('☃️ Add me to a group, then an admin can send /create. I will guide the setup here.'),
  );

  // Organizer management panel. Authorization and event version are re-checked
  // on every click, so stale or forwarded buttons cannot act.
  priv.callbackQuery(
    PANEL_CALLBACK_PATTERN,
    guarded(logger, async (ctx) => {
      const [, eventId, versionText, actionText] = ctx.match as unknown as string[];
      const action = actionText as PanelAction;
      const version = Number(versionText);
      const actor = actorOf(ctx);
      let event = await services.events.assertOrganizer(eventId!, actor);

      const show = async (view: MessageView) => {
        await ctx
          .editMessageText(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) })
          .catch((err: unknown) => {
            if (!String(err).includes('message is not modified')) throw err;
          });
      };

      // Pure navigation needs no mutation.
      if (
        action === 'back' ||
        action === 'edit' ||
        action === 'cancel' ||
        action === 'complete' ||
        action === 'people' ||
        action === 'draw'
      ) {
        if (event.version !== version) throw new AppError('STALE', 'This panel is out of date.');
        await ctx.answerCallbackQuery();
        if (action === 'edit') await show(renderEditMenu(event));
        else if (action === 'cancel') await show(renderCancelConfirm(event));
        else if (action === 'complete') await show(renderCompleteConfirm(event));
        else if (action === 'draw') {
          const n = await services.participants.countActiveParticipants(event.id);
          await show(renderDrawConfirm(event, n));
        } else if (action === 'people') {
          await show(renderParticipantsMenu(event, await services.participants.list(event.id)));
        } else await show(await panelView(event.id));
        return;
      }

      const field = EDIT_FIELDS[action];
      if (field) {
        if (event.version !== version) throw new AppError('STALE', 'This panel is out of date.');
        await ctx.answerCallbackQuery();
        await ctx.conversation.enter(EDIT_EVENT_CONVERSATION, eventId, field, version, actor);
        return;
      }

      if (action === 'toggle_ai' || action === 'toggle_web' || action === 'toggle_anon') {
        const updated = await services.events.setAiOptions({
          actor,
          eventId: eventId!,
          expectedVersion: version,
          ...(action === 'toggle_ai'
            ? { aiEnabled: !event.aiEnabled }
            : action === 'toggle_web'
              ? { aiWebSearchEnabled: !event.aiWebSearchEnabled }
              : { anonymousMessagingEnabled: !event.anonymousMessagingEnabled }),
        });
        await ctx.answerCallbackQuery({ text: 'Updated ✅' });
        await show(await panelView(updated.id));
        return;
      }

      const target =
        action === 'open' || action === 'reopen'
          ? 'REGISTRATION_OPEN'
          : action === 'close'
            ? 'REGISTRATION_CLOSED'
            : action === 'cancelyes'
              ? 'CANCELLED'
              : action === 'completeyes'
                ? 'COMPLETED'
                : undefined;
      if (!target) throw new AppError('VALIDATION', 'Unknown action.');

      event = await services.events.transition({
        actor,
        eventId: eventId!,
        to: target,
        expectedVersion: version,
      });
      await ctx.answerCallbackQuery({ text: 'Done ✅' });
      await show(await panelView(event.id));
      await refreshDashboard(event.id);
    }),
  );

  // Organizer removes a participant (before the draw). Authorization is
  // enforced by the service from the participant's own event.
  priv.callbackQuery(
    PARTICIPANT_REMOVE_PATTERN,
    guarded(logger, async (ctx) => {
      const participantId = (ctx.match as unknown as string[])[1]!;
      const event = await services.participants.remove({ actor: actorOf(ctx), participantId });
      await ctx.answerCallbackQuery({ text: 'Removed ✅' });
      const fresh = (await services.events.getEvent(event.id))!;
      const view = renderParticipantsMenu(fresh, await services.participants.list(event.id));
      await ctx
        .editMessageText(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) })
        .catch(() => undefined);
      await refreshDashboard(event.id);
    }),
  );
}
