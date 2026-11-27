#!/usr/bin/env bash
# Encrypted PostgreSQL backup (PLAN.md §46), for a database reached by URL (Neon).
#
#   DATABASE_URL=... BACKUP_PASSPHRASE=... infra/scripts/backup.sh
#
# Environment:
#   DATABASE_URL           required; the database to dump (Neon: the direct, non-pooler URL)
#   BACKUP_PASSPHRASE      required; AES-256 passphrase (keep a copy outside the server too!)
#   PG_CLIENT_IMAGE        postgres client image, same or newer major than the server
#                          (default postgres:18-alpine; a newer pg_dump also reads older servers)
#   BACKUP_DIR             local directory (default ./backups)
#   BACKUP_RETENTION_DAYS  local files older than this are deleted (default 14)
#   BACKUP_S3_URI          optional, e.g. s3://my-bucket/tovliko — uploaded with the AWS CLI
#
# Neon also keeps point-in-time history; these dumps are an independent copy you control.
# The dump never touches disk unencrypted: pg_dump | gzip | openssl > file.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
PG_CLIENT_IMAGE="${PG_CLIENT_IMAGE:-postgres:18-alpine}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION="${BACKUP_RETENTION_DAYS:-14}"

umask 077
mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/tovliko-$stamp.dump.gz.enc"
tmp="$file.partial"
trap 'rm -f "$tmp"' EXIT

# The URL goes in through the environment, never on a command line (`ps` would show it).
docker run --rm -e PGURL="$DATABASE_URL" "$PG_CLIENT_IMAGE" \
  sh -c 'exec pg_dump "$PGURL" --format=custom --no-owner --no-privileges' \
  | gzip -9 \
  | openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -out "$tmp"

# pipefail already stops on a pg_dump error. This catches a pipeline that produced no
# dump at all: that encrypts to well under 100 bytes, while a valid dump of a database
# with no tables yet (e.g. before the bot's first start) is about 400 bytes.
size=$(wc -c < "$tmp" | tr -d ' ')
if [ "$size" -lt 200 ]; then
  echo "Backup produced no dump ($size bytes); aborting" >&2
  exit 1
fi
mv "$tmp" "$file"
sha256sum "$file" > "$file.sha256" 2>/dev/null || shasum -a 256 "$file" > "$file.sha256"
echo "Backup written: $file ($size bytes)"

if [ -n "${BACKUP_S3_URI:-}" ]; then
  aws s3 cp "$file" "$BACKUP_S3_URI/" --only-show-errors --sse AES256
  aws s3 cp "$file.sha256" "$BACKUP_S3_URI/" --only-show-errors --sse AES256
  echo "Uploaded to $BACKUP_S3_URI"
fi

find "$BACKUP_DIR" -name 'tovliko-*.dump.gz.enc*' -type f -mtime "+$RETENTION" -print -delete
