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

## Milestone 4–5 tables

- `assignments` — giver → recipient per event (participant ids). Database constraints: unique giver
  and unique recipient per event, `giver <> recipient`, and composite foreign keys
  `(event_id, participant_id)` so both sides provably belong to the same event. No service returns
  the whole mapping; reads are always scoped to the requesting participant's own row.
- `notification_jobs` — transactional outbox. Rows are written in the same transaction as the change
  they announce (e.g. the draw). `idempotency_key` is unique; workers claim jobs with
  `FOR UPDATE SKIP LOCKED`, retry with exponential backoff, and recover stale claims after a crash.
- `private_topics` — one Telegram topic per (event, user) in the user's private chat with the bot.
  `status`: `ACTIVE`, `UNAVAILABLE` (Telegram offered no topics; the plain chat is used) or `DELETED`
  (user removed it; recreated on demand).
- `wishlists` / `wishlist_items` — one wishlist per participant; visible to its owner and, after the
  draw, to the owner's assigned giver only.

## Milestone 6–8 tables

- `ai_conversations` / `ai_messages` — per user, chat and topic memory (plain text only), with a
  summary column and an expiry used by the retention purge.
- `ai_usage` — one row per AI call: model, tokens, cached tokens, estimated cost in micro-USD, web
  searches, duration, status. Drives the daily and monthly limits.
- `ai_pending_actions` — AI proposals awaiting confirmation (`PENDING` → `EXECUTING` →
  `COMPLETED` / `FAILED` / `CANCELLED` / `EXPIRED`), bound to the user and optionally an event version.
- `ai_gift_recommendations` — recommendation history per assignment, with research sources.

## Milestone 9 tables

- `anonymous_messages` — relayed messages per assignment. `direction`: `TO_RECIPIENT` (written by
  the giver, who stays anonymous) or `TO_SANTA` (the recipient writing to their unknown Santa).
  Delivery status is `PENDING` until the bot posts it into the recipient's private space. Deleted
  after `ANONYMOUS_MESSAGE_RETENTION_DAYS`.
- `anonymous_blocks` — the blocker refuses further messages from the other side of an assignment.
- `anonymous_reports` — one per message per reporter; kept after the message is purged so repeated
  reports can mute a sender (`ANONYMOUS_REPORT_MUTE_THRESHOLD`).

## Milestone 11

- `exclusions` — organizer rules: `giver_id` never draws `excluded_recipient_id` (couples are two
  rows). Both columns reference `(event_id, id)` of `participants`, so a rule can never span events.
- `events`: `recurring`, `previous_event_id` (self-reference, unique: at most one successor),
  `exclude_previous_recipients`, `archived_at`.
- `users.locale` (explicit language choice) and `groups.locale` (language of group posts).
- Notification type `NEXT_EDITION_READY`.
