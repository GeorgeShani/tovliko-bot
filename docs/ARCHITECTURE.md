# Architecture

Tovliko is a modular monolith (see PLAN.md §5). Current state (Milestone 1):

```text
src/
  index.ts          entry point
  app.ts            wiring: env -> logger -> database -> migrations -> bot (long polling)
  config/env.ts     Zod-validated environment (AI/webhook vars required only when enabled)
  shared/logger.ts  pino logger with secret redaction
  database/         Drizzle client, schema, migrations, migration runner
  bot/              grammY bot, PostgreSQL-backed sessions
```

`modules/` holds the transport-independent application services, one folder per feature:
users, groups, events, dashboards, participants, invitations, assignments (generator, draw, reads),
notifications (outbox + templates), topics (private space), wishlists. `jobs/` holds the outbox
worker, `integrations/telegram` the grammY adapter behind the `ChatGateway` port. `ai/`, `locales/`
remain placeholders for later milestones.

## The draw

`DrawService.draw` runs in one transaction under a row lock on the event: authorize organizer →
check state and participant count → generate (Fisher–Yates with `crypto.randomInt`, single cycle) →
validate → insert assignments → insert outbox jobs → mark `DRAW_COMPLETED`. Telegram side effects
(announcement, dashboard, DMs) happen after the commit, so a failed message can never change or
regenerate assignments.

With exclusions (organizer rules such as couples, plus last year's pairs for a repeated event)
the draw uses `generateConstrainedAssignments` (`constrained-matching.ts`): a bipartite-matching
check proves feasibility and explains who is blocked, then a randomized search prefers one single
gift cycle and otherwise accepts several cycles, never a reciprocal pair. An impossible
configuration leaves the event untouched and returns an actionable error; a rule that would make
the draw impossible is refused when it is added.

## Event lifecycle after the exchange

Completed and cancelled events are archived after `EVENT_ARCHIVE_AFTER_DAYS` (or by hand):
personal content (wishlists, anonymous messages, AI chats, invitations) is deleted at once; who
took part and the pairs are kept for `EVENT_RETENTION_DAYS`, so next year's edition can avoid
repeats, then the event is deleted. Recurring events get next year's draft
`NEXT_EDITION_LEAD_DAYS` before the anniversary; organizers review it and open registration.

## Localization

All UI text lives in `src/i18n/` (`en.ts` is the source; `ka.ts` must have the same shape, which a
test enforces). Personal replies use the user's language (`/language`, else the Telegram client
language, else `DEFAULT_LANGUAGE`); group posts use the group's language, chosen by an admin.
Services raise English errors; `translateError` translates them for the reader.

## Conventions

- ESM + NodeNext resolution: internal imports use the `@/` alias (maps to `src/`) and end in `.js`. `pnpm build` runs `tsc-alias` to rewrite them for Node.
- Telegram transport (`bot/`) calls application services; it holds no business rules.
- Exactly one long-polling instance per bot token.
- Startup fails fast if the database is unreachable; migrations run on startup.
