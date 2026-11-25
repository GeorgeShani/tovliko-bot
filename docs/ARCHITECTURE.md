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

Other directories from PLAN.md §6 (`modules/`, `ai/`, `jobs/`, `integrations/`, `locales/`)
exist as empty placeholders and are populated by later milestones.

## Conventions

- ESM + NodeNext resolution: internal imports use the `@/` alias (maps to `src/`) and end in `.js`. `pnpm build` runs `tsc-alias` to rewrite them for Node.
- Telegram transport (`bot/`) calls application services; it holds no business rules.
- Exactly one long-polling instance per bot token.
- Startup fails fast if the database is unreachable; migrations run on startup.
