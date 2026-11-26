# Security review (Milestone 10)

Scope: the application, its data, the container and the deployment templates.
Reviewed on 2026-11-26. `pnpm audit --prod`: no known vulnerabilities.

## Secrecy of the draw

- No API returns the full giver→recipient mapping. `AssignmentsService` exposes
  per-user reads (`findMyRecipient`, `getMyRecipient`), an aggregate
  (`giftProgress`, counts only) and `incomingGiftStatus` (a status, never the
  giver). A test pins this list.
- Organizers see counts (bought / delivered / received), not pairs.
- Notifications, logs, `/status`, `/healthz` and `/metrics` contain no names
  and no pairings.
- Gift status buttons (`gs:<event>:<status>`) carry no identities; the service
  resolves the actor's own row and rejects everything else.

## Authorization

- Identity always comes from the authenticated Telegram update; callback data
  only _locates_ things and every action re-checks permissions in the service.
- Organizer panel buttons carry the event version; stale or forwarded buttons fail.
- Operator commands (`/ai_kill`, `/status`) are silent for non-operators.
- AI tools are authorized independently of the prompt (see AI-TOOLS.md).

## Input and output

- All external input is validated (Zod for env and AI output; regexes for
  callback data; services for business rules).
- All user text rendered in HTML is escaped; untrusted text given to models is
  fenced as data.

## Abuse limits

- AI: per-user, per-event, web-search and monthly budget limits; kill switch;
  budget alerts at 80/100%.
- Anonymous messages: hourly/daily limits, blocking, reporting with an automatic
  mute threshold, retention purge.
- Telegram rate limits are honoured with retry-after; blocked users are marked
  and skipped.

## Data protection

- Retention: AI conversations and anonymous messages are purged hourly after
  their retention periods.
- Backups are encrypted (AES-256, PBKDF2 with 200k iterations) before they
  touch disk; S3 is private, versioned, TLS-only, SSE-encrypted; the host can
  only write.

## Runtime and infrastructure

- Container: non-root user, read-only root filesystem, all capabilities dropped,
  `no-new-privileges`, memory limit, rotated logs.
- PostgreSQL has no published port and sits on an internal network without egress.
- Health server binds to loopback by default and serves no user data.
- EC2: no inbound rules (SSM Session Manager only), IMDSv2 required, encrypted
  gp3 volume, automatic recovery on system check failure.
- CI/CD: GitHub OIDC with a role limited to `ssm:SendCommand` on this one
  instance, only from the `production` environment; images are immutable
  (`<git-sha>`), `:latest` is refused by the deploy script.
- Secrets live in `.env.production` on the host (chmod 600), never in the image
  or the repository (`.dockerignore` excludes `.env*`).

## Accepted risks / follow-ups

- Budget alert state is in memory: after a restart an alert may repeat once.
- The AI cost is an estimate; set a hard limit on the OpenAI project too.
- Webhook transport is not implemented; long polling needs no inbound access.
- A real-group end-to-end test and the AWS provisioning are still to be done
  by the operator.
