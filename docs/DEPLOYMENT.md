# Deployment and operations

Tovliko runs as **one bot container** on a single host, with **managed PostgreSQL on
Neon** (PLAN.md §45). Use Neon's **direct** connection string (host without `-pooler`,
`?sslmode=require`); the bot keeps its own small connection pool and runs migrations at startup. Telegram long polling allows exactly one consumer per token, so
never run two bot replicas against the same token.

Nothing in this repository deploys by itself. Creating the AWS stack, pushing
images and running the deploy workflow are deliberate, manual steps.

## Pieces

| File                           | Purpose                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `Dockerfile`                   | Multi-stage, non-root, multi-arch image with a `/healthz` `HEALTHCHECK`                                                                 |
| `docker-compose.prod.yml`      | The bot container; `DATABASE_URL` (Neon) comes from `.env.production`                                                                   |
| `infra/scripts/backup.sh`      | `pg_dump` of `DATABASE_URL` (client container) → gzip → AES-256 → optional S3                                                           |
| `infra/scripts/restore.sh`     | Decrypts and restores into an **empty** database (`RESTORE_DATABASE_URL`, `--yes`)                                                      |
| `infra/scripts/deploy.sh`      | Host-side rollout: backup, pull, restart, health wait, rollback                                                                         |
| `infra/aws/tovliko.yml`        | CloudFormation: EC2 (t4g.small, encrypted gp3, IMDSv2, SSM only), S3 backup bucket, GitHub OIDC deploy role, cost budget, auto-recovery |
| `.github/workflows/ci.yml`     | Lint, format, typecheck, tests (with PostgreSQL), audit, build, Docker build                                                            |
| `.github/workflows/deploy.yml` | Manual: build multi-arch image → GHCR → SSM rollout                                                                                     |

## First-time setup

### 1. Database (Neon)

Create a Neon project in the region closest to the server (e.g. `aws-eu-central-1` for Frankfurt)
and copy the **direct** connection string. The bot creates its tables on first start.

### 2. Server (EC2, Ubuntu)

Either create `infra/aws/tovliko.yml` with CloudFormation (Amazon Linux 2023), or set up an Ubuntu
instance by hand:

1. IAM role `tovliko-ec2` for EC2 with `AmazonSSMManagedInstanceCore`.
2. A security group with **no inbound rules** (Session Manager only).
3. Launch Ubuntu Server 24.04 LTS (Arm), `t4g.micro`/`t4g.small`, no key pair, a public subnet
   with a public IP, encrypted 20 GB gp3, the `tovliko-ec2` instance profile, IMDSv2 only.
4. Connect with **Session Manager**, install Docker Engine with the compose plugin, `git` and
   `openssl`, and create a `tovliko` user in the `docker` group owning `/opt/tovliko`.
5. As `tovliko`: clone the repository into `/opt/tovliko` with a read-only deploy key, and
   `docker login ghcr.io` with a classic token that has only `read:packages`.
6. Create `/opt/tovliko/.env.production` (`chmod 600`): `NODE_ENV=production`, the **production**
   `BOT_TOKEN`, the Neon `DATABASE_URL`, AI settings, `ADMIN_TELEGRAM_IDS`, `BACKUP_PASSPHRASE`.
   Store the backup passphrase somewhere else too.

### 3. GitHub → AWS

1. IAM → Identity providers → OpenID Connect: `https://token.actions.githubusercontent.com`,
   audience `sts.amazonaws.com`.
2. Role `tovliko-github-deploy` (web identity) whose trust policy requires
   `token.actions.githubusercontent.com:sub` = the repository's subject plus
   `:environment:production`, with `ssm:SendCommand` on the instance and the
   `AWS-RunShellScript` document, and `ssm:GetCommandInvocation` / `ssm:ListCommandInvocations`.
   Newer repositories use GitHub's **immutable** subject, which includes numeric ids
   (`repo:<owner>@<owner-id>/<repo>@<repo-id>`); check yours with
   `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` (`sub_claim_prefix`). This
   repository's is `repo:GeorgeShani@121453590/tovliko-bot@1474183493`.
3. Repository variables: `AWS_REGION`, `AWS_DEPLOY_ROLE_ARN`, `EC2_INSTANCE_ID`
   (`gh variable set <NAME> --body <value>`). The `production` environment must exist.
4. Run the **Deploy** workflow.

## Deploying

The Deploy workflow builds `ghcr.io/<owner>/<repo>:<git-sha>` and runs
`infra/scripts/deploy.sh <image>` on the host via SSM:

1. encrypted backup,
2. `docker pull` the immutable tag (`:latest` is refused),
3. `docker compose up -d` — migrations run at startup,
4. wait for the container to become `healthy`,
5. on failure, print logs and roll back to the previously deployed image.

Migrations must be **additive** (expand/contract) so that a rollback image can
still run against the migrated schema.

## Backups

- Neon keeps point-in-time history of the database; `backup.sh` adds an independent, encrypted
  copy that you control. It dumps `DATABASE_URL` with a throwaway `postgres:18-alpine` client
  container (the URL is passed via the environment, never on a command line).
- Every deploy takes a backup first. For nightly backups, schedule `backup.sh` (the CloudFormation
  template installs a `tovliko-backup.timer` systemd unit; on a hand-made server add a cron job or
  timer that sources `.env.production`).
- With S3: the host role should only be allowed to **put** objects; expire old backups with a
  lifecycle rule. Local copies are deleted after `BACKUP_RETENTION_DAYS` (14).
- Test a restore regularly into an **empty** database, e.g. a new Neon branch or database. The
  script refuses a target that already has tables:

```bash
RESTORE_DATABASE_URL=... BACKUP_PASSPHRASE=... infra/scripts/restore.sh backups/tovliko-<stamp>.dump.gz.enc --yes
```

A backup → restore → row-count comparison via database URLs was performed on 2026-11-27.

## Monitoring

- `GET /healthz` (200/503) and `GET /metrics` (Prometheus text) on
  `HEALTH_HOST:HEALTH_PORT` — loopback by default, used by the Docker healthcheck.
- `/status` (alias `/ai_usage`) in a private chat with the bot, for ids in
  `ADMIN_TELEGRAM_IDS`: DB state, uptime, last update, job queue, AI spend.
- Operators get a private message when AI spend reaches 80% and 100% of
  `AI_MONTHLY_BUDGET_USD`, and when notifications fail permanently.
- `/ai_kill on|off` switches AI off at runtime.
- Logs: JSON (pino) to stdout, rotated by Docker (`10m × 5`). They never contain
  assignments, wishlist contents, tokens or keys.

Also set a **monthly usage limit on the OpenAI project** in the OpenAI dashboard;
the bot's own budget is an estimate from the price table, the provider bill is
authoritative.

## Shutdown

`SIGTERM` (e.g. `docker compose stop`) stops polling, the alert timer, the
scheduler and the notification worker (an in-flight send is allowed to finish),
closes the health server and the DB pool. If that takes longer than
`SHUTDOWN_TIMEOUT_MS` the process exits anyway. `stop_grace_period` is 20s.
