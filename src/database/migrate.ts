import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { loadEnv } from '@/config/env.js';
import { createDatabase, type Database } from '@/database/client.js';

export const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));

export async function runMigrations(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder });
}

// CLI entry: `pnpm db:migrate`
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = loadEnv();
  const { db, pool } = createDatabase(env.DATABASE_URL);
  try {
    await runMigrations(db);
    console.log('Migrations applied.');
  } finally {
    await pool.end();
  }
}
