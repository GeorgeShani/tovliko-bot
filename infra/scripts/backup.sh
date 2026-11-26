#!/usr/bin/env bash
# Encrypted PostgreSQL backup (PLAN.md §46).
#
#   BACKUP_PASSPHRASE=... infra/scripts/backup.sh
#
# Environment:
#   BACKUP_PASSPHRASE      required; AES-256 passphrase (keep it outside the server too!)
#   COMPOSE_FILE           compose file with the `postgres` service (default docker-compose.prod.yml)
#   POSTGRES_USER/DB       default tovliko/tovliko
#   BACKUP_DIR             local directory (default ./backups)
#   BACKUP_RETENTION_DAYS  local files older than this are deleted (default 14)
#   BACKUP_S3_URI          optional, e.g. s3://my-bucket/tovliko — uploaded with the AWS CLI
#
# The dump never touches disk unencrypted: pg_dump | gzip | openssl > file.
set -euo pipefail

: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
PGUSER_="${POSTGRES_USER:-tovliko}"
PGDB_="${POSTGRES_DB:-tovliko}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION="${BACKUP_RETENTION_DAYS:-14}"

umask 077
mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/tovliko-$stamp.dump.gz.enc"
tmp="$file.partial"
trap 'rm -f "$tmp"' EXIT

docker compose -f "$COMPOSE_FILE" exec -T postgres \
  pg_dump -U "$PGUSER_" -d "$PGDB_" --format=custom --no-owner --no-privileges \
  | gzip -9 \
  | openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -out "$tmp"

# A valid custom-format dump is never tiny; catch a silently failed pipeline.
size=$(wc -c < "$tmp" | tr -d ' ')
if [ "$size" -lt 512 ]; then
  echo "Backup looks empty ($size bytes); aborting" >&2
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
