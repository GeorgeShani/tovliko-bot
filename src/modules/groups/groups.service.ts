import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { groups, type GroupRow } from '@/database/schema/index.js';
import type { Locale } from '@/i18n/index.js';

export interface GroupDefaults {
  timezone: string;
  currency: string;
  locale?: Locale;
}

export class GroupsService {
  constructor(
    private readonly db: Database,
    private readonly defaults: GroupDefaults,
  ) {}

  /** Register (or reactivate) a group when the bot is added to it. */
  /** `locale` only applies to a newly seen group (e.g. the language of whoever added the bot). */
  async register(chatId: number, title: string, locale?: Locale): Promise<GroupRow> {
    const [row] = await this.db
      .insert(groups)
      .values({
        telegramChatId: chatId,
        title,
        timezone: this.defaults.timezone,
        defaultCurrency: this.defaults.currency,
        locale: locale ?? this.defaults.locale ?? 'en',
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

  /** Language for the group's dashboard and announcements. */
  async setLocale(chatId: number, locale: Locale): Promise<GroupRow | undefined> {
    const [row] = await this.db
      .update(groups)
      .set({ locale, updatedAt: sql`now()` })
      .where(eq(groups.telegramChatId, chatId))
      .returning();
    return row;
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
