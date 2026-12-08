#!/usr/bin/env bash
# Cutover rehearsals 1 and 2 on a throwaway local Postgres 17 in UTC; the container goes on exit.
# Usage: scripts/dev/cutover-rehearsal.sh [<log-file>]
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel)" || exit 1
cd "$ROOT" || exit 1
die() { echo "cutover-rehearsal: $*" >&2; exit 1; }

[[ -x node_modules/.bin/tsx && -x node_modules/.bin/prisma ]] ||
  die "missing node_modules/.bin/tsx or prisma: install or link node_modules first"
command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "docker is not running"

NAME="fw-rehearsal-$$-$(date +%s)"
trap 'docker rm -fv "$NAME" >/dev/null 2>&1' EXIT
trap 'exit 130' INT TERM HUP

# The image CI's database job runs; an empty host port lets Docker pick a free one.
docker run -d --name "$NAME" -p 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD=postgres postgres:17 -c timezone=UTC >/dev/null ||
  die "docker run failed"
PORT="$(docker port "$NAME" 5432/tcp | head -n 1)"
PORT="${PORT##*:}"
[[ "$PORT" =~ ^[0-9]+$ ]] || die "could not read the container's port"

# Over TCP: during first-boot init the entrypoint runs a socket-only temporary server.
for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 || die "postgres did not start"
echo "server: $(docker exec "$NAME" postgres --version), port $PORT, container $NAME"

export REHEARSAL_SERVER_URL="postgresql://postgres:postgres@localhost:$PORT/postgres"
if [[ $# -gt 0 ]]; then
  node_modules/.bin/tsx scripts/db/cutover-rehearsal.ts 2>&1 | tee "$1"
  exit "${PIPESTATUS[0]}"
fi
node_modules/.bin/tsx scripts/db/cutover-rehearsal.ts
