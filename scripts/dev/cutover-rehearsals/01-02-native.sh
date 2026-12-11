#!/usr/bin/env bash
# Rehearsals 1, 2 and the rehearsal 9 dry run (scripts/db/cutover-rehearsal.ts, rehearsal-9-supabase.ts --local-dry-run)
# on a throwaway native Postgres 17 cluster, for a machine without Docker. Unlike scripts/dev/cutover-rehearsal.sh it
# starts no container. These three build the planned history itself, not prisma/migrations, so no scratch history is needed.
# Usage: scripts/dev/cutover-rehearsals/01-02-native.sh
set -uo pipefail
source "$(dirname "$0")/lib.sh"
reh_start_cluster
cd "$REH_ROOT"
export REHEARSAL_SERVER_URL="postgresql://postgres:postgres@localhost:$REH_PORT/postgres"
reh_assert_local "$REHEARSAL_SERVER_URL"
export PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1
echo "== rehearsals 1 and 2"
node_modules/.bin/tsx scripts/db/cutover-rehearsal.ts
RC12=$?
echo "== rehearsal 9 dry run"
node_modules/.bin/tsx scripts/db/rehearsal-9-supabase.ts --local-dry-run --report "$REH_OUT/rehearsal-9-dry-run.md"
RC9=$?
echo "rehearsals 1 and 2: exit $RC12; rehearsal 9 dry run: exit $RC9"
[[ "$RC12" == 0 && "$RC9" == 0 ]]
