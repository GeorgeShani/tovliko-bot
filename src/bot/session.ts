import { eq, sql } from 'drizzle-orm';
import type { Context, SessionFlavor } from 'grammy';
import type { Database } from '../database/client.js';
import { botSessions } from '../database/schema/index.js';

export interface SessionData {
  /** Preferred UI language; set from the Telegram user and overridable in /settings. */
  language?: 'en' | 'ka';
}

export type BotContext = Context & SessionFlavor<SessionData>;

/** PostgreSQL-backed storage compatible with grammY's session `storage` option. */
export function createPostgresSessionStorage(db: Database) {
  return {
    async read(key: string): Promise<SessionData | undefined> {
      const rows = await db
        .select({ value: botSessions.value })
        .from(botSessions)
        .where(eq(botSessions.key, key))
        .limit(1);
      return rows[0]?.value as SessionData | undefined;
    },
    async write(key: string, value: SessionData): Promise<void> {
      await db
        .insert(botSessions)
        .values({ key, value })
        .onConflictDoUpdate({
          target: botSessions.key,
          set: { value, updatedAt: sql`now()` },
        });
    },
    async delete(key: string): Promise<void> {
      await db.delete(botSessions).where(eq(botSessions.key, key));
    },
  };
}
