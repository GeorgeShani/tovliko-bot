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

## Milestone 2–3 tables

- `events` — event configuration and lifecycle `status`; `version` is an optimistic-concurrency
  token. Check constraints enforce budget range, deadline < exchange date and participant limits.
  A partial unique index allows at most one non-final event per group.
- `event_organizers` — organizer authorization (event, user).
- `group_dashboards` — the persisted Telegram dashboard message (one per event).
- `participants` — one row per (event, user), unique. `status`: `ACTIVE`, `LEFT` (may rejoin),
  `REMOVED` (organizer removal; cannot rejoin).
- `invitations` — private-chat onboarding tokens. Only a SHA-256 hash is stored. Each token is
  bound to one user, expires after 7 days and has a use limit; redemption additionally requires
  the user to be an active participant.
