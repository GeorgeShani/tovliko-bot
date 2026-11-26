import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { users, type UserRow } from '@/database/schema/index.js';
import type { Locale } from '@/i18n/index.js';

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

  /** Record the user's answer to the AI privacy notice. Declining turns AI off for them. */
  async setAiConsent(userId: string, accepted: boolean): Promise<void> {
    await this.db
      .update(users)
      .set(
        accepted
          ? { aiEnabled: true, aiDataConsentAt: sql`now()`, updatedAt: sql`now()` }
          : { aiEnabled: false, updatedAt: sql`now()` },
      )
      .where(eq(users.id, userId));
  }

  /** Opt out (or back in, which counts as accepting the privacy notice). */
  async setAiEnabled(userId: string, enabled: boolean): Promise<void> {
    await this.setAiConsent(userId, enabled);
  }

  /** True only if the user has accepted the AI notice and has not opted out. */
  async canShareWithAi(userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ aiEnabled: users.aiEnabled, consent: users.aiDataConsentAt })
      .from(users)
      .where(eq(users.id, userId));
    return Boolean(row?.aiEnabled && row.consent);
  }

  /** Explicit language choice (/language). */
  async setLocale(userId: string, locale: Locale): Promise<void> {
    await this.db
      .update(users)
      .set({ locale, updatedAt: sql`now()` })
      .where(eq(users.id, userId));
  }

  async markPrivateChatBlocked(telegramId: number): Promise<void> {
    await this.db
      .update(users)
      .set({ privateChatReady: false, updatedAt: sql`now()` })
      .where(eq(users.telegramId, telegramId));
  }
}
