# Database

PostgreSQL with Drizzle ORM. Schema: `src/database/schema/index.ts`. Migrations:
`src/database/migrations` (generated with `pnpm db:generate`, applied on startup or with
`pnpm db:migrate`).

## Milestone 1 tables

- `users` — Telegram users and preferences.
- `groups` — registered Telegram groups.
- `bot_sessions` — grammY session storage (`key` -> JSONB `value`).

Conventions: UUID primary keys, BIGINT Telegram ids (mapped to JS `number`; Telegram ids stay
below 2^53), timezone-aware timestamps, money in minor units. The remaining tables from
PLAN.md §38 are added by the milestone that first needs them.
