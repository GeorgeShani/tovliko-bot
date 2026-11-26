import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { events, participants, privateTopics, users } from '@/database/schema/index.js';
import type { AssignmentsService } from '@/modules/assignments/assignments.service.js';
import {
  GatewayError,
  type ChatGateway,
  type MessageView,
} from '@/modules/dashboards/chat-gateway.js';
import { renderPrivateDashboard } from '@/modules/topics/private-views.js';
import { resolveLocale } from '@/i18n/index.js';
import { AppError } from '@/shared/errors.js';
import type { Logger } from '@/shared/logger.js';

export interface UserEventSummary {
  eventId: string;
  name: string;
  status: string;
}

/**
 * A participant's private space (PLAN.md §17–18): one topic per event inside
 * their direct chat with the bot, falling back to the plain chat whenever
 * Telegram does not offer topics. Everything is delivered to the user's own
 * private chat only.
 */
export class PrivateSpaceService {
  constructor(
    private readonly db: Database,
    private readonly gateway: ChatGateway,
    private readonly assignments: AssignmentsService,
    private readonly logger: Logger,
    /** Whether to offer AI buttons in dashboards. */
    private readonly showAi: () => boolean = () => false,
  ) {}

  /** Events the user takes part in that are still running, newest first. */
  async listEvents(userId: string): Promise<UserEventSummary[]> {
    const rows = await this.db
      .select({ eventId: events.id, name: events.name, status: events.status })
      .from(participants)
      .innerJoin(events, eq(events.id, participants.eventId))
      .where(
        and(
          eq(participants.userId, userId),
          eq(participants.status, 'ACTIVE'),
          sql`${events.status} not in ('COMPLETED', 'CANCELLED', 'ARCHIVED')`,
        ),
      )
      .orderBy(asc(events.createdAt));
    return rows;
  }

  /** Build the personal dashboard for a participant (never shows their own Santa). */
  async renderDashboard(eventId: string, userId: string): Promise<MessageView> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId));
    const locale = resolveLocale(user);
    const [membership] = await this.db
      .select({ id: participants.id })
      .from(participants)
      .where(
        and(
          eq(participants.eventId, eventId),
          eq(participants.userId, userId),
          eq(participants.status, 'ACTIVE'),
        ),
      );
    if (!membership) throw new AppError('FORBIDDEN', 'You are not participating in this event.');
    const mine = await this.assignments.findMyRecipient(eventId, userId);
    if (mine) {
      return renderPrivateDashboard({
        event: mine.event,
        recipientName: mine.recipientName,
        giftStatus: mine.giftStatus,
        incomingStatus: await this.assignments.incomingGiftStatus(eventId, userId),
        showAi: this.showAi(),
        showAnonymous: mine.event.anonymousMessagingEnabled,
        locale,
      });
    }
    const [event] = await this.db.select().from(events).where(eq(events.id, eventId));
    return renderPrivateDashboard({ event: event!, locale });
  }

  /** Which event a topic belongs to, for routing AI messages written inside it. */
  async eventForThread(
    userId: string,
    chatId: number,
    threadId: number,
  ): Promise<string | undefined> {
    const [row] = await this.db
      .select({ eventId: privateTopics.eventId })
      .from(privateTopics)
      .where(
        and(
          eq(privateTopics.userId, userId),
          eq(privateTopics.telegramChatId, chatId),
          eq(privateTopics.messageThreadId, threadId),
          eq(privateTopics.status, 'ACTIVE'),
        ),
      );
    return row?.eventId;
  }

  /**
   * Show the dashboard in the user's event topic (created lazily, recreated if
   * deleted) or in the plain private chat. Throws GatewayError if the user
   * cannot be reached (e.g. blocked the bot) and AppError if not reachable yet.
   */
  async open(input: { eventId: string; userId: string }): Promise<void> {
    const view = await this.renderDashboard(input.eventId, input.userId);
    await this.sendToSpace(input.eventId, input.userId, view);
  }

  /** Deliver any view into the user's space for this event (topic or main chat). */
  async sendToSpace(eventId: string, userId: string, view: MessageView): Promise<void> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId));
    if (!user?.privateChatReady || user.privateChatId == null) {
      throw new AppError('INVALID_STATE', 'Start a private chat with me first.');
    }
    const chatId = user.privateChatId;
    let threadId = await this.ensureTopic(eventId, userId, chatId);
    try {
      await this.gateway.sendMessage(chatId, view, threadId ? { threadId } : undefined);
    } catch (err) {
      if (!(err instanceof GatewayError) || err.kind !== 'thread_missing' || !threadId) throw err;
      // The user deleted the topic: mark it, create a new one, resend once.
      this.logger.info({ eventId }, 'Private topic was deleted; recreating');
      await this.db
        .update(privateTopics)
        .set({ status: 'DELETED', updatedAt: sql`now()` })
        .where(and(eq(privateTopics.eventId, eventId), eq(privateTopics.userId, userId)));
      threadId = await this.ensureTopic(eventId, userId, chatId);
      await this.gateway.sendMessage(chatId, view, threadId ? { threadId } : undefined);
    }
  }

  /**
   * Returns the topic's thread id, creating it when needed, or null when the
   * chat does not support topics. Serialized per (event, user) so concurrent
   * opens never create two topics.
   */
  async ensureTopic(eventId: string, userId: string, chatId: number): Promise<number | null> {
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`topic:${eventId}:${userId}`}, 0))`,
      );
      const [existing] = await tx
        .select()
        .from(privateTopics)
        .where(and(eq(privateTopics.eventId, eventId), eq(privateTopics.userId, userId)));
      if (existing?.status === 'ACTIVE' && existing.messageThreadId != null) {
        return existing.messageThreadId;
      }

      const [event] = await tx
        .select({ name: events.name })
        .from(events)
        .where(eq(events.id, eventId));
      const threadId = await this.gateway.createPrivateTopic(
        chatId,
        `🎄 ${event?.name ?? 'Secret Santa'}`,
      );
      await tx
        .insert(privateTopics)
        .values({
          eventId,
          userId,
          telegramChatId: chatId,
          messageThreadId: threadId,
          status: threadId === null ? 'UNAVAILABLE' : 'ACTIVE',
        })
        .onConflictDoUpdate({
          target: [privateTopics.eventId, privateTopics.userId],
          set: {
            telegramChatId: chatId,
            messageThreadId: threadId,
            status: threadId === null ? 'UNAVAILABLE' : 'ACTIVE',
            updatedAt: sql`now()`,
          },
        });
      return threadId;
    });
  }
}
