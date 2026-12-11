#!/usr/bin/env bash
# Rehearsal 6: the whole database tier (jest.db.config.ts) on a database built by the migration history,
# against a control built the old way (schema SQL plus every sidecar), on the same head.
# Long (the tier is ~215 suites): run it detached. It takes the heavy lock itself for the whole run.
# Usage: scripts/dev/cutover-rehearsals/06-db-tier.sh history|oldway [jest args...]
#   history  migrate deploy of prisma/migrations (baseline.sh first), then scripts/ci/check-db-sidecars.ts
#   oldway   migrate diff --from-empty plus the six replayed sidecars, as the CI job builds it
# Writes $REH_OUT/rehearsal-6-<mode>.md and the full jest log $REH_OUT/rehearsal-6-<mode>.log.
set -uo pipefail
MODE="${1:-}"; shift || true
[[ "$MODE" == history || "$MODE" == oldway ]] || { echo "usage: $0 history|oldway [jest args...]" >&2; exit 2; }
source "$(dirname "$0")/lib.sh"
if [[ -z "${REH_LOCKED:-}" ]]; then
  exec /usr/bin/lockf -t 7200 "$REH_HEAVY_LOCK" env REH_LOCKED=1 "$0" "$MODE" "$@"
fi
reh_assert_scratch_branch
[[ "$MODE" == oldway ]] || reh_assert_history
LOG="$REH_OUT/rehearsal-6-$MODE.log"; R="$REH_OUT/rehearsal-6-$MODE.md"; : >"$LOG"; : >"$R"
say() { printf '%s\n' "$*" >>"$R"; }
now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }

reh_start_cluster; reh_backup
reh_createdb ci
URL="$(reh_url ci)"; reh_assert_local "$URL"
CLEAN=(env -i PATH="$PATH" HOME="$HOME" TZ=UTC CI=true BETTER_AUTH_SECRET=dummy-secret-for-local-db-tier-0123456789abcdef
  DATABASE_URL="$URL" DIRECT_URL="$URL" PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1)
cd "$REH_ROOT"

T0=$(now)
if [[ "$MODE" == history ]]; then
  "${CLEAN[@]}" node_modules/.bin/prisma migrate deploy >>"$LOG" 2>&1 || { echo "migrate deploy failed" >&2; exit 4; }
else
  "${CLEAN[@]}" node_modules/.bin/prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script >"$REH_DIR/schema.sql" 2>>"$LOG" || exit 4
  reh_psql ci -q -f "$REH_DIR/schema.sql" >/dev/null || exit 4
  for s in check-constraints ledger-triggers payment-legs-triggers analytics-views database-settings uuidv7; do
    reh_psql ci -q -f "prisma/sql/$s.sql" >/dev/null 2>>"$LOG" || { echo "sidecar $s failed" >&2; exit 4; }
  done
fi
BUILD=$(perl -e 'printf "%.2f", $ARGV[1]-$ARGV[0]' "$T0" "$(now)")
say "# Rehearsal 6 ($MODE)"; say ""
say "- Database \`ci\` on a throwaway PostgreSQL 17.11 cluster (server time zone UTC), built in $BUILD s."

"${CLEAN[@]}" node_modules/.bin/tsx scripts/ci/check-db-sidecars.ts >>"$LOG" 2>&1; GUARD=$?
say "- \`scripts/ci/check-db-sidecars.ts\` against it: exit $GUARD."

T0=$(now)
"${CLEAN[@]}" node_modules/.bin/jest -c jest.db.config.ts --maxWorkers=1 --coverage=false "$@" >"$REH_OUT/rehearsal-6-$MODE.jest.log" 2>&1
JEST=$?
ELAPSED=$(perl -e 'printf "%.0f", $ARGV[1]-$ARGV[0]' "$T0" "$(now)")
say "- \`jest -c jest.db.config.ts --maxWorkers=1 --coverage=false\` (TZ=UTC, CI=true): exit $JEST, ${ELAPSED} s."
say "- $(grep -E '^Test Suites:' "$REH_OUT/rehearsal-6-$MODE.jest.log" | tail -1)"
say "- $(grep -E '^Tests:' "$REH_OUT/rehearsal-6-$MODE.jest.log" | tail -1)"
FAILED=$(grep -E '^FAIL ' "$REH_OUT/rehearsal-6-$MODE.jest.log" | sort -u)
if [[ -n "$FAILED" ]]; then say ""; say "Failing suites:"; say ""; say '```text'; printf '%s\n' "$FAILED" >>"$R"; say '```'; fi
echo "rehearsal 6 ($MODE): exit $JEST; $R"
exit "$JEST"
