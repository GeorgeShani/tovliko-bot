import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresSessionStorage } from '../../src/bot/session.js';
import { createDatabase } from '../../src/database/client.js';
import { runMigrations } from '../../src/database/migrate.js';

// Runs only when a disposable database is provided, e.g.
// TEST_DATABASE_URL=postgres://tovliko:change-me@localhost:5432/tovliko pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('PostgreSQL session storage', () => {
  const { db, pool } = createDatabase(url ?? '');
  const storage = createPostgresSessionStorage(db);
  const key = `test:${Date.now()}`;

  beforeAll(async () => {
    await runMigrations(db);
  });

  afterAll(async () => {
    await storage.delete(key);
    await pool.end();
  });

  it('returns undefined for a missing key', async () => {
    expect(await storage.read(key)).toBeUndefined();
  });

  it('writes, overwrites and reads back a session', async () => {
    await storage.write(key, { language: 'ka' });
    expect(await storage.read(key)).toEqual({ language: 'ka' });
    await storage.write(key, { language: 'en' });
    expect(await storage.read(key)).toEqual({ language: 'en' });
  });

  it('deletes a session', async () => {
    await storage.delete(key);
    expect(await storage.read(key)).toBeUndefined();
  });
});
