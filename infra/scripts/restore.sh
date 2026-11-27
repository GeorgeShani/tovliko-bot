#!/usr/bin/env bash
# Restore an encrypted backup made by backup.sh into an EMPTY database (PLAN.md §46).
#
#   BACKUP_PASSPHRASE=... RESTORE_DATABASE_URL=... infra/scripts/restore.sh <backup-file> --yes
#
# With Neon, create a new branch (or database) to restore into, check it, and only then
# point the bot's DATABASE_URL at it. The script refuses a target that already has tables,
# so it can never overwrite live data.
#
# Environment:
#   RESTORE_DATABASE_URL  required; the empty target database
#   BACKUP_PASSPHRASE     required
#   PG_CLIENT_IMAGE       postgres client image (default postgres:18-alpine)
set -euo pipefail

file="${1:?usage: restore.sh <backup-file> --yes}"
if [ "${2:-}" != "--yes" ]; then
  echo "Refusing to restore without --yes" >&2
  exit 2
fi
: "${RESTORE_DATABASE_URL:?RESTORE_DATABASE_URL is required (an empty target database)}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
PG_CLIENT_IMAGE="${PG_CLIENT_IMAGE:-postgres:18-alpine}"

if [ -f "$file.sha256" ]; then
  (cd "$(dirname "$file")" && (sha256sum -c "$(basename "$file").sha256" 2>/dev/null \
    || shasum -a 256 -c "$(basename "$file").sha256")) >/dev/null
  echo "Checksum OK"
fi

# psql/pg_restore in a throwaway client container; the URL travels in the environment.
pg_() { docker run --rm -i -e PGURL="$RESTORE_DATABASE_URL" "$PG_CLIENT_IMAGE" sh -c "$1"; }

tables=$(pg_ 'psql "$PGURL" -tAc "select count(*) from pg_tables where schemaname = '\''public'\''"')
if [ "$(echo "$tables" | tr -d '[:space:]')" != "0" ]; then
  echo "The target database is not empty ($tables tables); refusing to restore into it" >&2
  exit 3
fi

openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$file" \
  | gunzip \
  | pg_ 'exec pg_restore --dbname="$PGURL" --no-owner --no-privileges --exit-on-error'

echo "Restored. Row counts:"
pg_ 'psql "$PGURL" -c "select '\''users'\'' as t, count(*) from users union all select '\''events'\'', count(*) from events union all select '\''participants'\'', count(*) from participants union all select '\''assignments'\'', count(*) from assignments"'
