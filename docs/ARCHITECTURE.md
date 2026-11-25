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

## Conventions

- ESM + NodeNext resolution: internal imports use the `@/` alias (maps to `src/`) and end in `.js`. `pnpm build` runs `tsc-alias` to rewrite them for Node.
- Telegram transport (`bot/`) calls application services; it holds no business rules.
- Exactly one long-polling instance per bot token.
- Startup fails fast if the database is unreachable; migrations run on startup.
