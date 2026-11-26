# Deployment and operations

Tovliko runs as **one bot container plus PostgreSQL** on a single host
(PLAN.md §45). Telegram long polling allows exactly one consumer per token, so
never run two bot replicas against the same token.

Nothing in this repository deploys by itself. Creating the AWS stack, pushing
images and running the deploy workflow are deliberate, manual steps.

## Pieces

| File                           | Purpose                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `Dockerfile`                   | Multi-stage, non-root, multi-arch image with a `/healthz` `HEALTHCHECK`                                                                 |
| `docker-compose.prod.yml`      | Bot + PostgreSQL; DB on an internal network with no published port                                                                      |
| `infra/scripts/backup.sh`      | `pg_dump` → gzip → AES-256 (openssl, PBKDF2) → optional S3                                                                              |
| `infra/scripts/restore.sh`     | Decrypts and restores into a named database (requires `--yes`)                                                                          |
| `infra/scripts/deploy.sh`      | Host-side rollout: backup, pull, restart, health wait, rollback                                                                         |
| `infra/aws/tovliko.yml`        | CloudFormation: EC2 (t4g.small, encrypted gp3, IMDSv2, SSM only), S3 backup bucket, GitHub OIDC deploy role, cost budget, auto-recovery |
| `.github/workflows/ci.yml`     | Lint, format, typecheck, tests (with PostgreSQL), audit, build, Docker build                                                            |
| `.github/workflows/deploy.yml` | Manual: build multi-arch image → GHCR → SSM rollout                                                                                     |

## First-time setup (AWS)

1. Review `infra/aws/tovliko.yml` (instance size, budget, e-mail) and its cost.
2. Create the stack (console or `aws cloudformation deploy --capabilities CAPABILITY_IAM ...`).
3. Connect with **Session Manager** (no SSH, no inbound ports) and as the
   `tovliko` user in `/opt/tovliko`:
   - clone the repository (only `docker-compose.prod.yml` and `infra/` are needed),
   - create `.env.production` (`chmod 600`) from `.env.example` with
     `BOT_TOKEN`, `POSTGRES_PASSWORD`, `OPENAI_API_KEY`, `ADMIN_TELEGRAM_IDS`,
     `BACKUP_PASSPHRASE`, … Store the backup passphrase somewhere else too.
4. In GitHub: set repository variables `AWS_REGION`, `AWS_DEPLOY_ROLE_ARN`,
   `EC2_INSTANCE_ID` (stack outputs) and add required reviewers to the
   `production` environment.
5. Run the **Deploy** workflow.

## Deploying

The Deploy workflow builds `ghcr.io/<owner>/tovliko:<git-sha>` and runs
`infra/scripts/deploy.sh <image>` on the host via SSM:

1. encrypted backup,
2. `docker pull` the immutable tag (`:latest` is refused),
3. `docker compose up -d` — migrations run at startup,
4. wait for the container to become `healthy`,
5. on failure, print logs and roll back to the previously deployed image.

Migrations must be **additive** (expand/contract) so that a rollback image can
still run against the migrated schema.

## Backups

- Nightly at ~03:30 UTC via the `tovliko-backup.timer` systemd unit.
- The host role can only **put** objects; it cannot read or delete backups.
- S3 lifecycle expires backups after 35 days; local copies after 14.
- Test a restore regularly, into a scratch database:

```bash
BACKUP_PASSPHRASE=... infra/scripts/restore.sh backups/tovliko-<stamp>.dump.gz.enc tovliko_restore_check --yes
```

A local backup → restore → row-count comparison was performed during M10.

## Monitoring

- `GET /healthz` (200/503) and `GET /metrics` (Prometheus text) on
  `HEALTH_HOST:HEALTH_PORT` — loopback by default, used by the Docker healthcheck.
- `/status` (alias `/ai_usage`) in a private chat with the bot, for ids in
  `ADMIN_TELEGRAM_IDS`: DB state, uptime, last update, job queue, AI spend.
- Operators get a private message when AI spend reaches 80% and 100% of
  `AI_MONTHLY_BUDGET_USD`, and when notifications fail permanently.
- `/ai_kill on|off` switches AI off at runtime.
- Logs: JSON (pino) to stdout, rotated by Docker (`10m × 5`). They never contain
  assignments, anonymous message bodies, tokens or keys.

Also set a **monthly usage limit on the OpenAI project** in the OpenAI dashboard;
the bot's own budget is an estimate from the price table, the provider bill is
authoritative.

## Shutdown

`SIGTERM` (e.g. `docker compose stop`) stops polling, the alert timer, the
scheduler and the notification worker (an in-flight send is allowed to finish),
closes the health server and the DB pool. If that takes longer than
`SHUTDOWN_TIMEOUT_MS` the process exits anyway. `stop_grace_period` is 20s.
