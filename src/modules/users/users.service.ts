import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { users, type UserRow } from '@/database/schema/index.js';

export interface TelegramProfile {
  telegramId: number;
  username?: string | undefined;
  firstName: string;
  lastName?: string | undefined;
  languageCode?: string | undefined;
}

export class UsersService {
  constructor(private readonly db: Database) {}

  /** Create or refresh the user row for an authenticated Telegram identity. */
  async upsertFromTelegram(profile: TelegramProfile): Promise<UserRow> {
    const language = profile.languageCode?.toLowerCase().startsWith('ka') ? 'ka' : 'en';
    const [row] = await this.db
      .insert(users)
      .values({
        telegramId: profile.telegramId,
        username: profile.username ?? null,
        firstName: profile.firstName,
        lastName: profile.lastName ?? null,
        languageCode: language,
      })
      .onConflictDoUpdate({
        target: users.telegramId,
        set: {
          username: profile.username ?? null,
          firstName: profile.firstName,
          lastName: profile.lastName ?? null,
          updatedAt: sql`now()`,
        },
      })
      .returning();
    return row!;
  }

  async setPrivateChat(userId: string, chatId: number, ready: boolean): Promise<void> {
    await this.db
      .update(users)
      .set({ privateChatId: chatId, privateChatReady: ready, updatedAt: sql`now()` })
      .where(eq(users.id, userId));
  }

  async markPrivateChatBlocked(telegramId: number): Promise<void> {
    await this.db
      .update(users)
      .set({ privateChatReady: false, updatedAt: sql`now()` })
      .where(eq(users.telegramId, telegramId));
  }
}
