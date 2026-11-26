import { and, asc, count, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { AiConfig } from '@/ai/config.js';
import type { HistoryEntry } from '@/ai/context-builder.js';
import type { Database } from '@/database/client.js';
import {
  aiConversations,
  aiMessages,
  type AiAssistantType,
  type AiConversationRow,
} from '@/database/schema/index.js';

export interface ConversationScope {
  userId: string;
  eventId?: string | null;
  chatId: number;
  threadId?: number | null;
  assistantType: AiAssistantType;
}

/**
 * Persistent, strictly scoped AI memory (PLAN.md §28). A conversation belongs
 * to one user in one chat/topic; there is no API to read another user's
 * history. Only plain user/assistant text is stored (never tool results).
 */
export class AiConversationService {
  constructor(
    private readonly db: Database,
    private readonly config: Pick<
      AiConfig,
      'conversationRetentionDays' | 'summaryTriggerMessages' | 'historyMessages'
    >,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async getOrCreate(scope: ConversationScope): Promise<AiConversationRow> {
    return this.db.transaction(async (tx) => {
      const key = `ai:${scope.userId}:${scope.chatId}:${scope.threadId ?? 0}:${scope.assistantType}:${scope.eventId ?? ''}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const [existing] = await tx
        .select()
        .from(aiConversations)
        .where(
          and(
            eq(aiConversations.userId, scope.userId),
            eq(aiConversations.telegramChatId, scope.chatId),
            scope.threadId != null
              ? eq(aiConversations.messageThreadId, scope.threadId)
              : isNull(aiConversations.messageThreadId),
            scope.eventId != null
              ? eq(aiConversations.eventId, scope.eventId)
              : isNull(aiConversations.eventId),
            eq(aiConversations.assistantType, scope.assistantType),
            eq(aiConversations.status, 'ACTIVE'),
          ),
        );
      if (existing) return existing;
      const [created] = await tx
        .insert(aiConversations)
        .values({
          userId: scope.userId,
          eventId: scope.eventId ?? null,
          telegramChatId: scope.chatId,
          messageThreadId: scope.threadId ?? null,
          assistantType: scope.assistantType,
          expiresAt: this.expiry(),
        })
        .returning();
      return created!;
    });
  }

  /** Newest `limit` messages, oldest first. */
  async history(
    conversationId: string,
    limit = this.config.historyMessages,
  ): Promise<HistoryEntry[]> {
    const rows = await this.db
      .select({
        role: aiMessages.role,
        content: aiMessages.content,
        createdAt: aiMessages.createdAt,
      })
      .from(aiMessages)
      .where(eq(aiMessages.conversationId, conversationId))
      .orderBy(sql`${aiMessages.createdAt} desc, ${aiMessages.id} desc`)
      .limit(limit);
    return rows.reverse().map((r) => ({ role: r.role, text: r.content.text }));
  }

  async append(conversationId: string, entries: HistoryEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const base = this.now().getTime();
    await this.db.insert(aiMessages).values(
      entries.map((e, i) => ({
        conversationId,
        role: e.role,
        content: { text: e.text },
        // Keep strict ordering even when several rows are inserted together.
        createdAt: new Date(base + i),
      })),
    );
    await this.db
      .update(aiConversations)
      .set({ updatedAt: sql`now()`, expiresAt: this.expiry() })
      .where(eq(aiConversations.id, conversationId));
  }

  async summary(conversationId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ summary: aiConversations.summary })
      .from(aiConversations)
      .where(eq(aiConversations.id, conversationId));
    return row?.summary ?? null;
  }

  /**
   * When a conversation grows past the trigger, fold the oldest messages into
   * the summary (via `summarize`) and delete them, keeping the newest ones.
   */
  async compactIfNeeded(
    conversationId: string,
    summarize: (previous: string | null, older: HistoryEntry[]) => Promise<string>,
  ): Promise<boolean> {
    const [total] = await this.db
      .select({ n: count() })
      .from(aiMessages)
      .where(eq(aiMessages.conversationId, conversationId));
    if ((total?.n ?? 0) <= this.config.summaryTriggerMessages) return false;

    const rows = await this.db
      .select({ id: aiMessages.id, role: aiMessages.role, content: aiMessages.content })
      .from(aiMessages)
      .where(eq(aiMessages.conversationId, conversationId))
      .orderBy(asc(aiMessages.createdAt), asc(aiMessages.id));
    const keep = this.config.historyMessages;
    const older = rows.slice(0, Math.max(0, rows.length - keep));
    if (older.length === 0) return false;

    const next = await summarize(
      await this.summary(conversationId),
      older.map((r) => ({ role: r.role, text: r.content.text })),
    );
    await this.db.transaction(async (tx) => {
      await tx
        .update(aiConversations)
        .set({ summary: next.slice(0, 2000) })
        .where(eq(aiConversations.id, conversationId));
      await tx.delete(aiMessages).where(
        inArray(
          aiMessages.id,
          older.map((r) => r.id),
        ),
      );
    });
    return true;
  }

  /** /reset_ai: forget the conversation for this chat/topic only. */
  async reset(scope: Pick<ConversationScope, 'userId' | 'chatId' | 'threadId'>): Promise<number> {
    const rows = await this.db
      .delete(aiConversations)
      .where(
        and(
          eq(aiConversations.userId, scope.userId),
          eq(aiConversations.telegramChatId, scope.chatId),
          scope.threadId != null
            ? eq(aiConversations.messageThreadId, scope.threadId)
            : isNull(aiConversations.messageThreadId),
        ),
      )
      .returning({ id: aiConversations.id });
    return rows.length;
  }

  /** Delete every retained AI conversation of a user (data deletion requests). */
  async deleteAllForUser(userId: string): Promise<number> {
    const rows = await this.db
      .delete(aiConversations)
      .where(eq(aiConversations.userId, userId))
      .returning({ id: aiConversations.id });
    return rows.length;
  }

  /** Retention: remove conversations past their expiry. */
  async purgeExpired(): Promise<number> {
    const rows = await this.db
      .delete(aiConversations)
      .where(lt(aiConversations.expiresAt, this.now()))
      .returning({ id: aiConversations.id });
    return rows.length;
  }

  private expiry(): Date {
    return new Date(this.now().getTime() + this.config.conversationRetentionDays * 86_400_000);
  }
}
