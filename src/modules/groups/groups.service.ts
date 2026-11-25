import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { groups, type GroupRow } from '@/database/schema/index.js';

export interface GroupDefaults {
  timezone: string;
  currency: string;
}

export class GroupsService {
  constructor(
    private readonly db: Database,
    private readonly defaults: GroupDefaults,
  ) {}

  /** Register (or reactivate) a group when the bot is added to it. */
  async register(chatId: number, title: string): Promise<GroupRow> {
    const [row] = await this.db
      .insert(groups)
      .values({
        telegramChatId: chatId,
        title,
        timezone: this.defaults.timezone,
        defaultCurrency: this.defaults.currency,
      })
      .onConflictDoUpdate({
        target: groups.telegramChatId,
        set: { title, isActive: true, updatedAt: sql`now()` },
      })
      .returning();
    return row!;
  }

  /** Mark a group inactive when the bot is removed; data is retained. */
  async deactivate(chatId: number): Promise<void> {
    await this.db
      .update(groups)
      .set({ isActive: false, updatedAt: sql`now()` })
      .where(eq(groups.telegramChatId, chatId));
  }

  async getByChatId(chatId: number): Promise<GroupRow | undefined> {
    const rows = await this.db
      .select()
      .from(groups)
      .where(eq(groups.telegramChatId, chatId))
      .limit(1);
    return rows[0];
  }

  async getById(id: string): Promise<GroupRow | undefined> {
    const rows = await this.db.select().from(groups).where(eq(groups.id, id)).limit(1);
    return rows[0];
  }
}
