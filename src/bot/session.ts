import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/database/client.js';
import { botSessions } from '@/database/schema/index.js';

export interface SessionData {
  /** Preferred UI language; set from the Telegram user and overridable in /settings. */
  language?: 'en' | 'ka';
  /** Organizer adding an exclusion: picks made so far (private chat). */
  exclusion?: { eventId: string; first?: string; second?: string };
}

/**
 * PostgreSQL-backed key/value storage with the `read/write/delete` shape that
 * grammY sessions and the conversations plugin expect. `prefix` keeps the
 * two consumers from colliding in the shared `bot_sessions` table.
 */
export function createPostgresStorage<T>(db: Database, prefix = '') {
  return {
    async read(key: string): Promise<T | undefined> {
      const rows = await db
        .select({ value: botSessions.value })
        .from(botSessions)
        .where(eq(botSessions.key, prefix + key))
        .limit(1);
      return rows[0]?.value as T | undefined;
    },
    async write(key: string, value: T): Promise<void> {
      await db
        .insert(botSessions)
        .values({ key: prefix + key, value })
        .onConflictDoUpdate({
          target: botSessions.key,
          set: { value, updatedAt: sql`now()` },
        });
    },
    async delete(key: string): Promise<void> {
      await db.delete(botSessions).where(eq(botSessions.key, prefix + key));
    },
  };
}

export function createPostgresSessionStorage(db: Database) {
  return createPostgresStorage<SessionData>(db);
}
