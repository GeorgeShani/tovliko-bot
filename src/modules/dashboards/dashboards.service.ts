import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { events, groupDashboards, groups, users } from '@/database/schema/index.js';
import type { Logger } from '@/shared/logger.js';
import type { ChatGateway, MessageView } from '@/modules/dashboards/chat-gateway.js';
import type { ParticipantsService } from '@/modules/participants/participants.service.js';
import { renderDashboard } from '@/modules/dashboards/dashboard-view.js';
import { isLocale } from '@/i18n/index.js';

export class DashboardsService {
  constructor(
    private readonly db: Database,
    private readonly gateway: ChatGateway,
    private readonly botUsername: () => string,
    private readonly logger: Logger,
    private readonly participants: ParticipantsService,
  ) {}

  /**
   * Bring the group dashboard in sync with the event. Creates the message if
   * none exists and transparently recreates it if it was deleted.
   */
  async refresh(eventId: string): Promise<void> {
    const ctx = await this.load(eventId);
    if (!ctx) return;
    const view = await this.render(ctx);

    if (!ctx.dashboard) {
      await this.sendAndStore(ctx.chatId, eventId, view);
      return;
    }
    const result = await this.gateway.editMessage(
      ctx.dashboard.telegramChatId,
      ctx.dashboard.telegramMessageId,
      view,
    );
    if (result === 'missing') {
      this.logger.info({ eventId }, 'Dashboard message missing; recreating');
      await this.sendAndStore(ctx.chatId, eventId, view);
    }
  }

  /** Post a fresh dashboard (e.g. /santa) and retire the previous message. */
  async repost(eventId: string): Promise<void> {
    const ctx = await this.load(eventId);
    if (!ctx) return;
    if (ctx.dashboard) {
      await this.gateway
        .deleteMessage(ctx.dashboard.telegramChatId, ctx.dashboard.telegramMessageId)
        .catch(() => undefined); // best effort: it may already be gone
    }
    await this.sendAndStore(ctx.chatId, eventId, await this.render(ctx));
  }

  private async render(
    ctx: NonNullable<Awaited<ReturnType<DashboardsService['load']>>>,
  ): Promise<MessageView> {
    return renderDashboard({
      event: ctx.event,
      organizer: ctx.organizer,
      participantCount: await this.participants.countActiveParticipants(ctx.event.id),
      botUsername: this.botUsername(),
      locale: isLocale(ctx.locale) ? ctx.locale : 'en',
    });
  }

  private async sendAndStore(chatId: number, eventId: string, view: MessageView): Promise<void> {
    const messageId = await this.gateway.sendMessage(chatId, view);
    await this.db
      .insert(groupDashboards)
      .values({ eventId, telegramChatId: chatId, telegramMessageId: messageId })
      .onConflictDoUpdate({
        target: groupDashboards.eventId,
        set: {
          telegramChatId: chatId,
          telegramMessageId: messageId,
          updatedAt: sql`now()`,
        },
      });
  }

  private async load(eventId: string) {
    const [row] = await this.db
      .select({ event: events, group: groups, organizer: users })
      .from(events)
      .innerJoin(groups, eq(groups.id, events.groupId))
      .innerJoin(users, eq(users.id, events.organizerId))
      .where(eq(events.id, eventId))
      .limit(1);
    if (!row) return undefined;
    const [dashboard] = await this.db
      .select()
      .from(groupDashboards)
      .where(eq(groupDashboards.eventId, eventId))
      .limit(1);
    return {
      event: row.event,
      organizer: row.organizer,
      chatId: row.group.telegramChatId,
      locale: row.group.locale,
      dashboard,
    };
  }
}
