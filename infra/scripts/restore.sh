#!/usr/bin/env bash
# Restore an encrypted backup made by backup.sh (PLAN.md §46).
#
#   BACKUP_PASSPHRASE=... infra/scripts/restore.sh <backup-file> <target-db> --yes
#
# Restores into <target-db> inside the compose `postgres` service. The target
# database is created if missing and must otherwise be empty. Restore into a
# scratch database first, verify it, and only then switch the bot over.
set -euo pipefail

file="${1:?usage: restore.sh <backup-file> <target-db> --yes}"
target="${2:?usage: restore.sh <backup-file> <target-db> --yes}"
if [ "${3:-}" != "--yes" ]; then
  echo "Refusing to restore without --yes (target database: $target)" >&2
  exit 2
fi
if ! [[ "$target" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
  echo "Target database name must match ^[a-z_][a-z0-9_]*$" >&2
  exit 2
fi
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
PGUSER_="${POSTGRES_USER:-tovliko}"

if [ -f "$file.sha256" ]; then
  (cd "$(dirname "$file")" && (sha256sum -c "$(basename "$file").sha256" 2>/dev/null \
    || shasum -a 256 -c "$(basename "$file").sha256")) >/dev/null
  echo "Checksum OK"
fi

psql_() { docker compose -f "$COMPOSE_FILE" exec -T postgres psql -U "$PGUSER_" -v ON_ERROR_STOP=1 "$@"; }

exists=$(psql_ -d postgres -tAc "select 1 from pg_database where datname = '$target'")
if [ "$exists" != "1" ]; then
  psql_ -d postgres -c "create database \"$target\""
fi

openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$file" \
  | gunzip \
  | docker compose -f "$COMPOSE_FILE" exec -T postgres \
      pg_restore -U "$PGUSER_" -d "$target" --no-owner --no-privileges --exit-on-error

echo "Restored into database '$target'. Row counts:"
psql_ -d "$target" -c "select 'users' as t, count(*) from users union all select 'events', count(*) from events union all select 'participants', count(*) from participants union all select 'assignments', count(*) from assignments"
