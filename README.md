# Tovliko (თოვლიკო)

> A little magic. A lot of secrets.

AI-powered, group-first Secret Santa bot for Telegram. See [PLAN.md](PLAN.md) for the full
product and architecture plan.

## Requirements

- Node.js >= 22
- pnpm 12 (`packageManager` is pinned in `package.json`)
- Docker (for local PostgreSQL)

## Getting started

```bash
pnpm install
cp .env.example .env        # set BOT_TOKEN (use a development bot) and passwords
docker compose up -d        # PostgreSQL on 127.0.0.1:5432
pnpm dev                    # applies migrations, then starts long polling
```

Never use the production bot token for development or tests.

## Scripts

| Script              | Purpose                                      |
| ------------------- | -------------------------------------------- |
| `pnpm dev`          | Run the bot with file watching               |
| `pnpm build`        | Compile to `dist/`                           |
| `pnpm typecheck`    | TypeScript strict type check                 |
| `pnpm lint`         | ESLint                                       |
| `pnpm format:check` | Prettier check                               |
| `pnpm test`         | Vitest                                       |
| `pnpm db:generate`  | Generate a Drizzle migration from the schema |
| `pnpm db:migrate`   | Apply migrations                             |

## Docs

See [docs/](docs/): architecture and database notes. Status of work is tracked in the
milestone checklists in [PLAN.md](PLAN.md).
