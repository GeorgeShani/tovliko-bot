import type { Bot } from 'grammy';
import { t } from '@/i18n/index.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import type { EventRow } from '@/database/schema/index.js';
import type { MessageView } from '@/modules/dashboards/chat-gateway.js';
import {
  EXCLUSION_PATTERNS,
  PANEL_CALLBACK_PATTERN,
  PARTICIPANT_REMOVE_PATTERN,
  renderArchiveConfirm,
  renderCancelConfirm,
  renderCompleteConfirm,
  renderEditMenu,
  renderExclusionDirection,
  renderExclusionPicker,
  renderExclusions,
  renderPanel,
  renderParticipantsMenu,
  type PanelAction,
} from '@/modules/events/event-panel-view.js';
import { isEditableStatus } from '@/modules/events/event-lifecycle.js';
import type { Actor } from '@/modules/events/events.service.js';
import { INVITE_TOKEN_PATTERN } from '@/modules/invitations/invitations.service.js';
import { renderDrawConfirm } from '@/modules/topics/private-views.js';
import { AppError } from '@/shared/errors.js';
import { escapeHtml } from '@/shared/html.js';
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

/** Panel actions that only navigate (no mutation); they still require a fresh version. */
const NAVIGATION = new Set<PanelAction>([
  'back',
  'edit',
  'cancel',
  'complete',
  'archive',
  'people',
  'draw',
  'excl',
  'exadd',
]);

function actorOf(ctx: BotContext): Actor {
  if (!ctx.dbUser) throw new AppError('FORBIDDEN', 'I could not identify you.');
  return { userId: ctx.dbUser.id, telegramId: ctx.dbUser.telegramId };
}

async function sendView(ctx: BotContext, view: MessageView): Promise<void> {
  await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) });
}

async function editView(ctx: BotContext, view: MessageView): Promise<void> {
  await ctx
    .editMessageText(view.text, { parse_mode: 'HTML', reply_markup: toKeyboard(view) })
    .catch((err: unknown) => {
      if (!String(err).includes('message is not modified')) throw err;
    });
}

export function registerPrivateHandlers(bot: Bot<BotContext>, services: Services, logger: Logger) {
  const priv = bot.chatType('private');

  const refreshDashboard = (eventId: string) =>
    services.dashboards
      .refresh(eventId)
      .catch((err: unknown) => logger.error({ err, eventId }, 'Dashboard refresh failed'));

  async function panelView(ctx: BotContext, eventId: string): Promise<MessageView> {
    const event = await services.events.getEvent(eventId);
    if (!event) throw new AppError('NOT_FOUND', 'Event not found.');
    const stats = await services.participants.stats(eventId);
    const gifts =
      event.status === 'DRAW_COMPLETED'
        ? await services.assignments.giftProgress(eventId)
        : undefined;
    const exclusions = isEditableStatus(event.status)
      ? (await services.exclusions.list(eventId, actorOf(ctx))).length
      : undefined;
    return renderPanel(
      event,
      gifts ? { ...stats, gifts } : stats,
      { available: services.ai.isEnabled(), webAvailable: services.ai.webSearchAvailable },
      { locale: ctx.locale, ...(exclusions !== undefined ? { exclusions } : {}) },
    );
  }

  async function drawConfirm(ctx: BotContext, event: EventRow): Promise<MessageView> {
    const n = await services.participants.countActiveParticipants(event.id);
    const rules = await services.exclusions.list(event.id, actorOf(ctx));
    return renderDrawConfirm(event, n, ctx.locale, rules.length);
  }

  async function exclusionsView(ctx: BotContext, eventId: string): Promise<MessageView> {
    const actor = actorOf(ctx);
    const event = await services.events.assertOrganizer(eventId, actor);
    return renderExclusions(event, await services.exclusions.list(eventId, actor), ctx.locale);
  }

  async function assertCanCreateIn(groupChatId: number, actor: Actor) {
    const group = await services.groups.getByChatId(groupChatId);
    if (!group?.isActive) throw new AppError('NOT_FOUND', 'I am not active in that group.');
    // Never trust the payload: re-verify admin rights and state.
    if (!(await services.gateway.isChatAdmin(groupChatId, actor.telegramId))) {
      throw new AppError('FORBIDDEN', 'Only administrators of that group can create events.');
    }
    if (await services.events.getActiveEventForGroup(group.id)) {
      throw new AppError('CONFLICT', 'That group already has an active event.');
    }
  }

  priv.command(
    'start',
    guarded(logger, async (ctx) => {
      const payload = typeof ctx.match === 'string' ? ctx.match.trim() : '';
      const actor = actorOf(ctx);

      const create = /^create_(-?\d{1,20})$/.exec(payload);
      if (create) {
        const groupChatId = Number(create[1]);
        await assertCanCreateIn(groupChatId, actor);
        await ctx.conversation.enter(CREATE_EVENT_CONVERSATION, groupChatId, actor, ctx.locale);
        return;
      }

      const createAi = /^createai_(-?\d{1,20})$/.exec(payload);
      if (createAi) {
        if (!services.ai.isEnabled())
          throw new AppError('INVALID_STATE', 'AI features are not available right now.');
        const groupChatId = Number(createAi[1]);
        await assertCanCreateIn(groupChatId, actor);
        await ctx.conversation.enter(EVENT_AI_CONVERSATION, groupChatId, actor, ctx.locale);
        return;
      }

      const draw = /^draw_([0-9a-f-]{36})$/.exec(payload);
      if (draw) {
        const event = await services.events.assertOrganizer(draw[1]!, actor);
        await sendView(ctx, await drawConfirm(ctx, event));
        return;
      }

      const manage = /^manage_([0-9a-f-]{36})$/.exec(payload);
      if (manage && UUID.test(manage[1]!)) {
        await services.events.assertOrganizer(manage[1]!, actor);
        await sendView(ctx, await panelView(ctx, manage[1]!));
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

      await ctx.reply(t(ctx.locale).private.start);
    }),
  );

  priv.command('help', (ctx) => ctx.reply(t(ctx.locale).private.help));

  // Organizer management panel. Authorization and event version are re-checked
  // on every click, so stale or forwarded buttons cannot act.
  priv.callbackQuery(
    PANEL_CALLBACK_PATTERN,
    guarded(logger, async (ctx) => {
      const [, eventId, versionText, actionText] = ctx.match as unknown as string[];
      const action = actionText as PanelAction;
      const version = Number(versionText);
      const actor = actorOf(ctx);
      const m = t(ctx.locale);
      let event = await services.events.assertOrganizer(eventId!, actor);

      if (NAVIGATION.has(action)) {
        if (event.version !== version) throw new AppError('STALE', 'This panel is out of date.');
        if (action === 'exadd') {
          const people = await services.participants.list(event.id);
          if (people.length < 2) {
            await ctx.answerCallbackQuery({ text: m.exclusions.tooFew, show_alert: true });
            return;
          }
          ctx.session.exclusion = { eventId: event.id };
          await ctx.answerCallbackQuery();
          await editView(ctx, renderExclusionPicker(event, people, 'first', ctx.locale));
          return;
        }
        await ctx.answerCallbackQuery();
        if (action === 'edit') await editView(ctx, renderEditMenu(event, ctx.locale));
        else if (action === 'cancel') await editView(ctx, renderCancelConfirm(event, ctx.locale));
        else if (action === 'complete')
          await editView(ctx, renderCompleteConfirm(event, ctx.locale));
        else if (action === 'archive') await editView(ctx, renderArchiveConfirm(event, ctx.locale));
        else if (action === 'draw') await editView(ctx, await drawConfirm(ctx, event));
        else if (action === 'excl') await editView(ctx, await exclusionsView(ctx, event.id));
        else if (action === 'people') {
          const people = await services.participants.list(event.id);
          await editView(ctx, renderParticipantsMenu(event, people, ctx.locale));
        } else await editView(ctx, await panelView(ctx, event.id));
        return;
      }

      const field = EDIT_FIELDS[action];
      if (field) {
        if (event.version !== version) throw new AppError('STALE', 'This panel is out of date.');
        await ctx.answerCallbackQuery();
        await ctx.conversation.enter(
          EDIT_EVENT_CONVERSATION,
          eventId,
          field,
          version,
          actor,
          ctx.locale,
        );
        return;
      }

      const OPTION_TOGGLES: Partial<Record<PanelAction, object>> = {
        toggle_ai: { aiEnabled: !event.aiEnabled },
        toggle_web: { aiWebSearchEnabled: !event.aiWebSearchEnabled },
        toggle_anon: { anonymousMessagingEnabled: !event.anonymousMessagingEnabled },
        toggle_rec: { recurring: !event.recurring },
        toggle_prev: { excludePreviousRecipients: !event.excludePreviousRecipients },
      };
      const toggle = OPTION_TOGGLES[action];
      if (toggle) {
        const updated = await services.events.setAiOptions({
          actor,
          eventId: eventId!,
          expectedVersion: version,
          ...toggle,
        });
        await ctx.answerCallbackQuery({ text: m.common.updated });
        await editView(ctx, await panelView(ctx, updated.id));
        return;
      }

      if (action === 'archiveyes') {
        event = await services.events.archive({
          actor,
          eventId: eventId!,
          expectedVersion: version,
        });
        await ctx.answerCallbackQuery({ text: m.common.done });
        await editView(ctx, await panelView(ctx, event.id));
        return;
      }

      if (action === 'next') {
        if (event.version !== version) throw new AppError('STALE', 'This panel is out of date.');
        const next = (await services.events.createNextEdition(event.id, actor))!;
        await ctx.answerCallbackQuery({ text: m.common.done });
        await refreshDashboard(next.id);
        await ctx.reply(m.panel.nextEditionCreated(escapeHtml(next.name)), { parse_mode: 'HTML' });
        await sendView(ctx, await panelView(ctx, next.id));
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
      await ctx.answerCallbackQuery({ text: m.common.done });
      await editView(ctx, await panelView(ctx, event.id));
      await refreshDashboard(event.id);
    }),
  );

  // ---- exclusions (organizer) -----------------------------------------------------------
  // The picks are kept in the session; the service authorizes and validates the rule.

  function pendingPick(ctx: BotContext) {
    const state = ctx.session.exclusion;
    if (!state) throw new AppError('VALIDATION', t('en').exclusions.expired);
    return state;
  }

  priv.callbackQuery(
    EXCLUSION_PATTERNS.first,
    guarded(logger, async (ctx) => {
      const state = pendingPick(ctx);
      const pid = (ctx.match as unknown as string[])[1]!;
      const event = await services.events.assertOrganizer(state.eventId, actorOf(ctx));
      const people = await services.participants.list(event.id);
      const first = people.find((p) => p.participantId === pid);
      if (!first) throw new AppError('NOT_FOUND', 'Participant not found.');
      ctx.session.exclusion = { eventId: event.id, first: pid };
      await ctx.answerCallbackQuery();
      await editView(
        ctx,
        renderExclusionPicker(
          event,
          people.filter((p) => p.participantId !== pid),
          'second',
          ctx.locale,
          first.firstName,
        ),
      );
    }),
  );

  priv.callbackQuery(
    EXCLUSION_PATTERNS.second,
    guarded(logger, async (ctx) => {
      const state = pendingPick(ctx);
      const pid = (ctx.match as unknown as string[])[1]!;
      if (!state.first) throw new AppError('VALIDATION', t('en').exclusions.expired);
      const event = await services.events.assertOrganizer(state.eventId, actorOf(ctx));
      const people = await services.participants.list(event.id);
      const a = people.find((p) => p.participantId === state.first);
      const b = people.find((p) => p.participantId === pid);
      if (!a || !b) throw new AppError('NOT_FOUND', 'Participant not found.');
      ctx.session.exclusion = { ...state, second: pid };
      await ctx.answerCallbackQuery();
      await editView(ctx, renderExclusionDirection(event, a.firstName, b.firstName, ctx.locale));
    }),
  );

  priv.callbackQuery(
    EXCLUSION_PATTERNS.direction,
    guarded(logger, async (ctx) => {
      const state = pendingPick(ctx);
      if (!state.first || !state.second) {
        throw new AppError('VALIDATION', t('en').exclusions.expired);
      }
      const mutual = (ctx.match as unknown as string[])[1] === 'both';
      await services.exclusions.add({
        actor: actorOf(ctx),
        eventId: state.eventId,
        aParticipantId: state.first,
        bParticipantId: state.second,
        mutual,
      });
      ctx.session.exclusion = undefined;
      await ctx.answerCallbackQuery({ text: t(ctx.locale).exclusions.added });
      await editView(ctx, await exclusionsView(ctx, state.eventId));
    }),
  );

  priv.callbackQuery(
    EXCLUSION_PATTERNS.remove,
    guarded(logger, async (ctx) => {
      const [, eventId, versionText, indexText] = ctx.match as unknown as string[];
      const actor = actorOf(ctx);
      const event = await services.events.assertOrganizer(eventId!, actor);
      if (event.version !== Number(versionText)) {
        throw new AppError('STALE', 'This panel is out of date.');
      }
      const rule = (await services.exclusions.list(event.id, actor))[Number(indexText)];
      if (!rule) throw new AppError('STALE', 'This panel is out of date.');
      await services.exclusions.remove({
        actor,
        eventId: event.id,
        aParticipantId: rule.aParticipantId,
        bParticipantId: rule.bParticipantId,
      });
      await ctx.answerCallbackQuery({ text: t(ctx.locale).common.removed });
      await editView(ctx, await exclusionsView(ctx, event.id));
    }),
  );

  // Organizer removes a participant (before the draw). Authorization is
  // enforced by the service from the participant's own event.
  priv.callbackQuery(
    PARTICIPANT_REMOVE_PATTERN,
    guarded(logger, async (ctx) => {
      const participantId = (ctx.match as unknown as string[])[1]!;
      const event = await services.participants.remove({ actor: actorOf(ctx), participantId });
      await ctx.answerCallbackQuery({ text: t(ctx.locale).common.removed });
      const fresh = (await services.events.getEvent(event.id))!;
      const people = await services.participants.list(event.id);
      await editView(ctx, renderParticipantsMenu(fresh, people, ctx.locale)).catch(() => undefined);
      await refreshDashboard(event.id);
    }),
  );
}
