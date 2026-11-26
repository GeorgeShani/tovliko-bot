import { AiService, type AiModelSet } from '@/ai/ai.service.js';
import { AssistantService } from '@/ai/assistant.service.js';
import type { AiConfig } from '@/ai/config.js';
import { EventSetupService } from '@/ai/event-setup.service.js';
import { GiftAdvisorService } from '@/ai/gift-advisor/gift-advisor.service.js';
import { AiConversationService } from '@/ai/memory/conversation.service.js';
import { createExecutors } from '@/ai/pending-actions/executors.js';
import { PendingActionsService } from '@/ai/pending-actions/pending-actions.service.js';
import type { ToolDeps } from '@/ai/tools/types.js';
import { WishlistAssistantService } from '@/ai/wishlist-assistant.service.js';
import { MessagingAssistantService } from '@/ai/messaging-assistant.service.js';
import { AnonymousMessagesService } from '@/modules/messaging/anonymous-messages.service.js';
import type { Env } from '@/config/env.js';
import type { Database } from '@/database/client.js';
import { AssignmentsService } from '@/modules/assignments/assignments.service.js';
import { DrawService } from '@/modules/assignments/draw.service.js';
import { GiftStatusService } from '@/modules/assignments/gift-status.service.js';
import { PrivateSpaceService } from '@/modules/topics/private-space.service.js';
import { WishlistsService } from '@/modules/wishlists/wishlists.service.js';
import { DashboardsService } from '@/modules/dashboards/dashboards.service.js';
import type { ChatGateway } from '@/modules/dashboards/chat-gateway.js';
import { EventsService } from '@/modules/events/events.service.js';
import { InvitationsService } from '@/modules/invitations/invitations.service.js';
import { ParticipantsService } from '@/modules/participants/participants.service.js';
import { GroupsService } from '@/modules/groups/groups.service.js';
import { UsersService } from '@/modules/users/users.service.js';
import { MonitoringService } from '@/modules/monitoring/monitoring.service.js';
import { ExclusionsService } from '@/modules/exclusions/exclusions.service.js';
import { ArchiveService } from '@/modules/events/archive.service.js';
import type { Locale } from '@/i18n/index.js';
import type { Logger } from '@/shared/logger.js';

/** Composition root for application services (transport-independent). */
export interface Services {
  users: UsersService;
  groups: GroupsService;
  events: EventsService;
  participants: ParticipantsService;
  assignments: AssignmentsService;
  giftStatus: GiftStatusService;
  draw: DrawService;
  wishlists: WishlistsService;
  privateSpace: PrivateSpaceService;
  invitations: InvitationsService;
  dashboards: DashboardsService;
  // AI (all of it is inert when AI is disabled)
  ai: AiService;
  conversations: AiConversationService;
  pending: PendingActionsService;
  advisor: GiftAdvisorService;
  assistant: AssistantService;
  wishlistAssistant: WishlistAssistantService;
  eventSetup: EventSetupService;
  anonymous: AnonymousMessagesService;
  messagingAssistant: MessagingAssistantService;
  monitoring: MonitoringService;
  exclusions: ExclusionsService;
  archive: ArchiveService;
  defaultLocale: Locale;
  gateway: ChatGateway;
  botUsername: () => string;
}

export function createServices(deps: {
  db: Database;
  gateway: ChatGateway;
  env: Pick<
    Env,
    | 'DEFAULT_TIMEZONE'
    | 'DEFAULT_CURRENCY'
    | 'DEFAULT_LANGUAGE'
    | 'ANONYMOUS_MAX_PER_HOUR'
    | 'ANONYMOUS_MAX_PER_DAY'
    | 'ANONYMOUS_REPORT_MUTE_THRESHOLD'
    | 'ANONYMOUS_MESSAGE_RETENTION_DAYS'
  >;
  aiConfig: AiConfig;
  aiProvider: AiModelSet | null;
  logger: Logger;
  botUsername: () => string;
}): Services {
  const { db, gateway, env, logger, botUsername, aiConfig, aiProvider } = deps;
  const now = () => new Date();

  const users = new UsersService(db);
  const groups = new GroupsService(db, {
    timezone: env.DEFAULT_TIMEZONE,
    currency: env.DEFAULT_CURRENCY,
    locale: env.DEFAULT_LANGUAGE,
  });
  const events = new EventsService(db, gateway);
  const participants = new ParticipantsService(db, gateway);
  const assignments = new AssignmentsService(db);
  const giftStatus = new GiftStatusService(db);
  const wishlists = new WishlistsService(db);
  const dashboards = new DashboardsService(db, gateway, botUsername, logger, participants);

  const ai = new AiService(db, aiConfig, aiProvider, logger);
  const privateSpace = new PrivateSpaceService(db, gateway, assignments, logger, () =>
    ai.isEnabled(),
  );
  const conversations = new AiConversationService(db, aiConfig);
  const anonymous = new AnonymousMessagesService(
    db,
    privateSpace,
    {
      maxPerHour: env.ANONYMOUS_MAX_PER_HOUR,
      maxPerDay: env.ANONYMOUS_MAX_PER_DAY,
      muteThreshold: env.ANONYMOUS_REPORT_MUTE_THRESHOLD,
      retentionDays: env.ANONYMOUS_MESSAGE_RETENTION_DAYS,
    },
    logger,
  );
  const advisor = new GiftAdvisorService(db, ai, assignments, wishlists, users);
  const pending = new PendingActionsService(
    db,
    aiConfig,
    createExecutors({ events, wishlists, giftStatus, dashboards, groups, gateway, logger }),
  );

  const toolDeps: ToolDeps = {
    events,
    participants,
    wishlists,
    assignments,
    groups,
    users,
    privateSpace,
    advisor,
    pending,
    now,
  };

  return {
    users,
    groups,
    events,
    participants,
    assignments,
    giftStatus,
    draw: new DrawService(db),
    wishlists,
    privateSpace,
    invitations: new InvitationsService(db, participants),
    dashboards,
    ai,
    conversations,
    pending,
    advisor,
    assistant: new AssistantService(ai, conversations, toolDeps, botUsername, logger),
    wishlistAssistant: new WishlistAssistantService(ai, participants, pending),
    eventSetup: new EventSetupService(ai, groups, events, pending, (chatId, telegramId) =>
      gateway.isChatAdmin(chatId, telegramId),
    ),
    anonymous,
    messagingAssistant: new MessagingAssistantService(ai, anonymous, wishlists, users),
    exclusions: new ExclusionsService(db),
    archive: new ArchiveService(db),
    defaultLocale: env.DEFAULT_LANGUAGE,
    monitoring: new MonitoringService({
      db,
      gateway,
      logger,
      adminTelegramIds: aiConfig.adminTelegramIds,
      monthlyBudgetUsd: aiConfig.limits.monthlyBudgetUsd,
      aiEnabled: () => ai.isEnabled(),
    }),
    gateway,
    botUsername,
  };
}
