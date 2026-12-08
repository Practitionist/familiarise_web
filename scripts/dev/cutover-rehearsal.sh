#!/usr/bin/env bash
# Cutover rehearsals on a throwaway local Postgres 17 in UTC; the container goes on exit.
# Usage: scripts/dev/cutover-rehearsal.sh [--supabase | --dry-run-9] [<log-file>]
#   (none)       rehearsals 1 and 2
#   --supabase   rehearsal 9: builds on the Supabase project named by REHEARSAL_SUPABASE_*; this container is the old-way reference
#   --dry-run-9  rehearsal 9's build and diff on this container alone (CI runs the same code with --local-dry-run)
set -uo pipefail

SCRIPT=scripts/db/cutover-rehearsal.ts
ARGS=()
case "${1:-}" in
  --supabase) SCRIPT=scripts/db/rehearsal-9-supabase.ts; ARGS=(--report "${REHEARSAL_REPORT:-/tmp/rehearsal-9-report.md}"); shift ;;
  --dry-run-9) SCRIPT=scripts/db/rehearsal-9-supabase.ts; ARGS=(--local-dry-run --report "${REHEARSAL_REPORT:-/tmp/rehearsal-9-dry-run.md}"); shift ;;
esac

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
  node_modules/.bin/tsx "$SCRIPT" ${ARGS[@]+"${ARGS[@]}"} 2>&1 | tee "$1"
  exit "${PIPESTATUS[0]}"
fi
node_modules/.bin/tsx "$SCRIPT" ${ARGS[@]+"${ARGS[@]}"}
