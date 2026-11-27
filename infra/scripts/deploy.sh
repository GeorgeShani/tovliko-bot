#!/usr/bin/env bash
# Host-side rollout (run by the deploy workflow through SSM, or by hand):
#
#   infra/scripts/deploy.sh ghcr.io/<owner>/<repo>:<sha>
#
# 1. encrypted backup  2. pull  3. restart (migrations run at startup)
# 4. wait for /healthz  5. roll back to the previous image on failure.
set -euo pipefail

image="${1:?usage: deploy.sh <immutable-image-ref>}"
case "$image" in
  *:latest | *:latest@*) echo "Refusing a mutable :latest tag" >&2; exit 2 ;;
esac

cd /opt/tovliko
export COMPOSE_FILE=docker-compose.prod.yml
state=.deployed-image
previous="$(cat "$state" 2>/dev/null || true)"

. infra/scripts/load-env.sh .env.production

echo "Backing up before deploy…"
infra/scripts/backup.sh

wait_healthy() {
  for _ in $(seq 1 30); do
    status=$(docker inspect --format '{{.State.Health.Status}}' tovliko-bot 2>/dev/null || echo none)
    [ "$status" = "healthy" ] && return 0
    sleep 5
  done
  return 1
}

docker pull "$image"
TOVLIKO_IMAGE="$image" docker compose up -d --remove-orphans
if wait_healthy; then
  echo "$image" > "$state"
  echo "Deployed $image"
  docker image prune -f >/dev/null
  exit 0
fi

echo "New image is unhealthy; logs:" >&2
docker logs --tail 50 tovliko-bot >&2 || true
if [ -n "$previous" ]; then
  echo "Rolling back to $previous" >&2
  # Migrations are additive (expand/contract), so the previous image still runs.
  TOVLIKO_IMAGE="$previous" docker compose up -d --remove-orphans
  wait_healthy && echo "Rollback healthy" >&2
fi
exit 1
