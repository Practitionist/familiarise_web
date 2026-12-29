#!/usr/bin/env bash
# The browser journeys (playwright.config.ts) against a production build on a disposable Postgres
# and Redis on this machine, with a stand-in for Razorpay and every other vendor
# off. It overwrites this checkout's .next directory.
# Usage: scripts/dev/e2e-local.sh [playwright test args...]
set -eu

HEAVY="$(cd "$(dirname "$0")" && pwd)/heavy.sh"
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

# The installed binaries only: npx could fetch and run a package on demand.
BIN=node_modules/.bin
for tool in prisma next tsx playwright; do
  if [[ ! -x "$BIN/$tool" ]]; then
    echo "missing $BIN/$tool: install or link node_modules in $ROOT first" >&2
    exit 2
  fi
done
docker info >/dev/null 2>&1 || {
  echo "docker is not running" >&2
  exit 2
}

PG="fw-e2e-pg-$$"
REDIS="fw-e2e-redis-$$"
# Both containers and their volumes go on every exit.
trap 'docker rm -fv "$PG" "$REDIS" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT TERM HUP

# The same official images, tried from a mirror first: anonymous pulls are rate limited.
pull() { # pull <image>, prints the reference that answered
  local image="$1" registry
  for registry in public.ecr.aws/docker/library mirror.gcr.io/library docker.io/library; do
    if docker pull -q "$registry/$image" >/dev/null 2>&1; then
      echo "$registry/$image"
      return 0
    fi
  done
  echo "could not pull $image from any registry" >&2
  return 1
}

published_port() { # published_port <container> <port>
  local container="$1" port="$2" address
  address="$(docker port "$container" "$port/tcp" | head -n 1)"
  echo "${address##*:}"
}

PG_IMAGE="$(pull postgres:17)"
REDIS_IMAGE="$(pull redis:7)"
# An empty host port makes Docker pick a free one, so two runs never collide on these.
docker run -d --name "$PG" -p 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ci "$PG_IMAGE" >/dev/null
docker run -d --name "$REDIS" -p 127.0.0.1::6379 "$REDIS_IMAGE" >/dev/null

# Over TCP on purpose: first-boot init runs a socket-only temporary server.
READY=false
for _ in $(seq 1 60); do
  if docker exec "$PG" pg_isready -h 127.0.0.1 -U postgres -d ci >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 1
done
if [[ "$READY" != true ]]; then
  echo "Postgres did not become ready in 60 s" >&2
  exit 1
fi

E2E_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:$(published_port "$PG" 5432)/ci"
E2E_REDIS_URL="redis://127.0.0.1:$(published_port "$REDIS" 6379)"
# The fixture accounts' password, minted for this run only.
E2E_PASSWORD="Aa1-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
export E2E_DATABASE_URL E2E_REDIS_URL E2E_PASSWORD
# A shell's own database settings are replaced, never read.
unset DATABASE_URL DIRECT_URL SHADOW_DATABASE_URL UPSTASH_REDIS_REST_URL

"$BIN/prisma" generate
"$HEAVY" --label e2e-build --mem 6144 -- \
  env NODE_OPTIONS=--max-old-space-size=5120 "$BIN/tsx" tests/e2e/support/build-app.ts

# The one build is served twice: unregistered for GST, as the platform launches, then registered,
# which organisation billing needs. A spec named as an argument runs in the suite that has it.
STATUS=0
"$HEAVY" --label e2e-journeys --mem 3072 -- \
  "$BIN/playwright" test --pass-with-no-tests "$@" || STATUS=$?
"$HEAVY" --label e2e-journeys-registered --mem 3072 -- env E2E_GST_REGISTERED=true \
  "$BIN/playwright" test --pass-with-no-tests "$@" || STATUS=$?
exit "$STATUS"
