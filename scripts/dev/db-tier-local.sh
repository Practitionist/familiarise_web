#!/usr/bin/env bash
# The database tier (jest.db.config.ts and vitest.db.config.mts) on a disposable
# Postgres 17 container for the current worktree. Each heavy step queues in heavy.sh.
# Never touches a shared database: the URL it builds must be @localhost:<port>/ci.
# Usage: scripts/dev/db-tier-local.sh [--log-statements] <log-file> [runner args...]
# Files ending .db.vt.test.ts go to Vitest, other files and patterns to Jest; with
# neither, both run the whole tier. Options go to each runner that runs.
# --log-statements runs Postgres with log_statement=all and writes the
# statements the tests issued to <log-file>.statements; exit 3 when they passed but
# the count is unavailable (no log, no marker, no statements).
# Exit 4: the shared Prisma client was rewritten during the run, even with the
# same content, so the results are void.
set -u

LOG_STATEMENTS=false
if [[ "${1:-}" == "--log-statements" ]]; then
  LOG_STATEMENTS=true
  shift
fi
if [[ "$#" -lt 1 ]]; then
  echo "usage: $0 [--log-statements] <log-file> [runner args...]" >&2
  exit 2
fi
LOG_ARG="$1"
shift

HEAVY="$(cd "$(dirname "$0")" && pwd)/heavy.sh"
ROOT="$(git rev-parse --show-toplevel)" || exit 2
mkdir -p "$(dirname "$LOG_ARG")" || exit 2
LOG_FILE="$(cd "$(dirname "$LOG_ARG")" && pwd)/$(basename "$LOG_ARG")"
STATEMENTS_FILE="$LOG_FILE.statements"
cd "$ROOT" || exit 2

# Everything goes to the log; fd 3 keeps the caller's stdout for the summary.
exec 3>&1 >"$LOG_FILE" 2>&1

die() {
  echo "ABORT: $*"
  echo "ABORT: $* (log: $LOG_FILE)" >&3
  exit 1
}

# The installed binaries only: npx could fetch and run a package on demand.
BIN=node_modules/.bin
for tool in prisma jest vitest tsx; do
  [[ -x "$BIN/$tool" ]] || die "missing $BIN/$tool: install or link node_modules in $ROOT first"
done
command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "docker is not running"

NAME="fw-dbtier-$$-$(date +%s)"
WORK="$(mktemp -d)"

# The container with its data volume and the scratch directory go on every exit.
trap 'docker rm -fv "$NAME" >/dev/null 2>&1; rm -rf "$WORK"' EXIT
trap 'exit 130' INT TERM HUP

heavy() { # heavy <label> <MB> <command...>
  local label="$1" mem="$2"
  shift 2
  "$HEAVY" --label "$label" --mem "$mem" -- "$@"
}

HEAD_START="$(git rev-parse --short HEAD)"
echo "head start: $HEAD_START"
START=$SECONDS

PG_ARGS=()
if [[ "$LOG_STATEMENTS" == true ]]; then PG_ARGS=(-c log_statement=all); fi
# An empty host port makes Docker pick a free one, so two runs never collide.
docker run -d --name "$NAME" -p 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ci \
  postgres:17 "${PG_ARGS[@]+"${PG_ARGS[@]}"}" >/dev/null ||
  die "docker run failed"

PORT="$(docker port "$NAME" 5432/tcp | head -n 1)"
PORT="${PORT##*:}"
case "$PORT" in
  '' | *[!0-9]*) die "could not read the container's port" ;;
  *) ;;
esac

READY=false
for _ in $(seq 1 60); do
  if docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres -d ci >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 1
done
[[ "$READY" == true ]] || die "Postgres did not become ready in 60 s"

# Blank every key the worktree's .env files name, so next/jest and
# prisma.config.ts cannot load a live credential, then point at the container.
# Keys come from dotenv's own parser, the grammar next/jest loads; values are
# never read out. Templates are never loaded, and a blank would defeat
# jest.setup.ts's `??=`.
ENV_FILES=()
for f in .env*; do
  [[ -f "$f" ]] || continue
  case "$f" in
    *.sample | *.example | *.template) continue ;;
    *) ENV_FILES+=("$f") ;;
  esac
done
if [[ "${#ENV_FILES[@]}" -gt 0 ]]; then
  [[ -f node_modules/dotenv/package.json ]] || die "missing node_modules/dotenv: install or link node_modules in $ROOT first"
  KEYS="$(node -e '
    const fs = require("fs");
    const dotenv = require("dotenv");
    for (const file of process.argv.slice(1)) {
      for (const key of Object.keys(dotenv.parse(fs.readFileSync(file)))) console.log(key);
    }
  ' "${ENV_FILES[@]}")" || die "could not parse ${ENV_FILES[*]} with dotenv"
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] ||
      die "cannot blank the .env key '$key': not a shell variable name"
    case "$key" in
      PATH | HOME | USER | SHELL | TMPDIR | PWD) continue ;;
      *) ;;
    esac
    export "$key="
  done <<<"$KEYS"
fi
export CI=true
export BETTER_AUTH_SECRET=dummy-secret-for-local-db-tier-0123456789abcdef
export DATABASE_URL="postgresql://postgres:postgres@localhost:$PORT/ci"
export DIRECT_URL="$DATABASE_URL"

for url in "$DATABASE_URL" "$DIRECT_URL"; do
  case "$url" in
    *@localhost:*/ci) ;;
    *) die "refusing a database URL that is not @localhost:<port>/ci" ;;
  esac
done
echo "target: host=localhost port=$PORT database=ci container=$NAME"

# A worktree with a symlinked node_modules shares its client, so a generate elsewhere can rewrite it
# mid-run. File identity and times show a rewrite that a content hash would miss.
CLIENT=node_modules/.prisma/client
client_fingerprint() {
  node -e '
    const fs = require("fs");
    for (const file of process.argv.slice(1)) {
      const s = fs.statSync(file, { bigint: true });
      console.log([file, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(" "));
    }
  ' "$CLIENT/index.js" "$CLIENT/schema.prisma"
}

# Compares the schema inside the index.js that the tests load with the given file,
# without whitespace: generate formats the schema and writes LF.
client_schema_check() {
  local schema="$1"
  node -e '
    const fs = require("fs");
    const [client, schema] = process.argv.slice(1);
    const lines = fs.readFileSync(client, "utf8").split("\n").map((l) => l.trim());
    const found = lines.filter((l) => l.startsWith("\"inlineSchema\":"));
    if (found.length !== 1) throw new Error("expected one inlineSchema line, found " + found.length);
    const inline = JSON.parse("{" + found[0].replace(/,$/, "") + "}").inlineSchema;
    const strip = (text) => text.replace(/\s+/g, "");
    console.log(strip(inline) === strip(fs.readFileSync(schema, "utf8")) ? "same" : "different");
  ' "$CLIENT/index.js" "$schema"
}

heavy generate 1024 "$BIN/prisma" generate || die "prisma generate failed"
# The fingerprint comes first, so a swap after it still changes the last one.
CLIENT_START="$(client_fingerprint)" || die "no generated client in $CLIENT"
CLIENT_SCHEMA="$(client_schema_check prisma/schema.prisma)" ||
  die "could not compare $CLIENT/index.js with prisma/schema.prisma"
[[ "$CLIENT_SCHEMA" == same ]] ||
  die "the generated client does not match prisma/schema.prisma: another generate replaced it; rerun"

heavy migrate 1024 "$BIN/prisma" migrate deploy || die "prisma migrate deploy failed"
docker exec "$NAME" psql -U postgres -d ci -v ON_ERROR_STOP=1 -q -c "ALTER DATABASE ci SET timezone TO 'UTC'" ||
  die "could not set the database time zone"
echo "migration history applied"

# The diff wipes its shadow database. Without CI set, no base ref is needed here: CI compares with one.
docker exec "$NAME" createdb -U postgres migrations_shadow ||
  die "could not create the shadow database"
heavy migration-gate 1024 env -u CI SHADOW_DATABASE_URL="${DATABASE_URL%/ci}/migrations_shadow" \
  "$BIN/tsx" scripts/ci/check-migrations.ts || die "the migration gate failed"

MARKER=fw-dbtier-jest-start
if [[ "$LOG_STATEMENTS" == true ]]; then
  docker exec "$NAME" psql -U postgres -d ci -q -c "SELECT '$MARKER'" >/dev/null ||
    die "could not write the statement-log marker"
fi

# Each runner gets its own files and every option; `-t <name>` stays one option.
VITEST_FILES=()
JEST_FILES=()
OPTIONS=()
ARGS=("$@")
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    -t | --testNamePattern)
      OPTIONS+=("$1")
      if [[ "$#" -gt 1 ]]; then
        OPTIONS+=("$2")
        shift
      fi
      ;;
    -*) OPTIONS+=("$1") ;;
    *.db.vt.test.ts) VITEST_FILES+=("$1") ;;
    *) JEST_FILES+=("$1") ;;
  esac
  shift
done

JEST_RC=skipped
VITEST_RC=skipped
if [[ "${#VITEST_FILES[@]}" -eq 0 ]]; then
  # No Vitest file named: Jest takes the arguments as written.
  JEST_ARGS=("${ARGS[@]+"${ARGS[@]}"}")
  [[ "${#JEST_FILES[@]}" -gt 0 ]] || JEST_ARGS+=(--passWithNoTests)
else
  JEST_ARGS=("${OPTIONS[@]+"${OPTIONS[@]}"}" "${JEST_FILES[@]+"${JEST_FILES[@]}"}")
fi
if [[ "${#VITEST_FILES[@]}" -eq 0 || "${#JEST_FILES[@]}" -gt 0 ]]; then
  heavy db-jest 3072 "$BIN/jest" -c jest.db.config.ts --maxWorkers=1 --coverage=false \
    "${JEST_ARGS[@]+"${JEST_ARGS[@]}"}"
  JEST_RC=$?
fi
if [[ "${#VITEST_FILES[@]}" -gt 0 || "${#JEST_FILES[@]}" -eq 0 ]]; then
  VITEST_ARGS=("${OPTIONS[@]+"${OPTIONS[@]}"}" "${VITEST_FILES[@]+"${VITEST_FILES[@]}"}")
  [[ "${#VITEST_FILES[@]}" -gt 0 ]] || VITEST_ARGS+=(--passWithNoTests)
  heavy db-vitest 3072 env NO_COLOR=1 "$BIN/vitest" run -c vitest.db.config.mts \
    "${VITEST_ARGS[@]+"${VITEST_ARGS[@]}"}"
  VITEST_RC=$?
fi
# The first failing runner decides the exit status.
TEST_RC=0
for rc in "$JEST_RC" "$VITEST_RC"; do
  if [[ "$TEST_RC" -eq 0 && "$rc" != skipped ]]; then TEST_RC="$rc"; fi
done
CLIENT_SWAPPED=false
CLIENT_END="$(client_fingerprint)" || CLIENT_END=""
if [[ "$CLIENT_END" != "$CLIENT_START" ]]; then
  CLIENT_SWAPPED=true
  echo "CLIENT SWAPPED: $CLIENT was rewritten during the run; these results are void"
fi

# A measurement is a count read from the log after the marker; anything else is
# UNAVAILABLE, never zero.
STATEMENTS_NOTE=""
if [[ "$LOG_STATEMENTS" == true ]]; then
  rm -f "$STATEMENTS_FILE"
  if ! docker logs "$NAME" >"$WORK/postgres.log" 2>&1; then
    STATEMENTS_NOTE="UNAVAILABLE (docker logs failed)"
  elif ! grep -q "$MARKER" "$WORK/postgres.log"; then
    STATEMENTS_NOTE="UNAVAILABLE (start marker not in the log)"
  else
    # One line per statement after the marker; parameter DETAIL lines are dropped.
    sed -n "/$MARKER/,\$p" "$WORK/postgres.log" |
      grep -E 'LOG:  (statement|execute [^:]*): ' |
      grep -v "$MARKER" >"$STATEMENTS_FILE"
    COUNT="$(wc -l <"$STATEMENTS_FILE" | tr -d ' ')"
    if [[ "$COUNT" -gt 0 ]]; then
      STATEMENTS_NOTE="$COUNT in $STATEMENTS_FILE"
    else
      rm -f "$STATEMENTS_FILE"
      STATEMENTS_NOTE="UNAVAILABLE (no statements after the marker)"
    fi
  fi
  echo "statements: $STATEMENTS_NOTE"
fi

HEAD_END="$(git rev-parse --short HEAD)"
echo "jest rc: $JEST_RC"
echo "vitest rc: $VITEST_RC"
echo "wall seconds: $((SECONDS - START))"
echo "head end: $HEAD_END"

{
  echo "head start: $HEAD_START"
  grep -E '^(Test Suites|Tests):|^ +(Test Files|Tests) ' "$LOG_FILE"
  echo "jest rc: $JEST_RC"
  echo "vitest rc: $VITEST_RC"
  if [[ "$LOG_STATEMENTS" == true ]]; then echo "statements: $STATEMENTS_NOTE"; fi
  echo "head end: $HEAD_END"
  if [[ "$CLIENT_SWAPPED" == true ]]; then
    echo "CLIENT SWAPPED: the shared Prisma client was rewritten mid-run; rerun"
  fi
  echo "log: $LOG_FILE"
} >&3
if [[ "$CLIENT_SWAPPED" == true ]]; then exit 4; fi
# Exit 3: the tests passed but the statement measurement is unavailable.
if [[ "$TEST_RC" -eq 0 && "$STATEMENTS_NOTE" == UNAVAILABLE* ]]; then exit 3; fi
exit "$TEST_RC"
