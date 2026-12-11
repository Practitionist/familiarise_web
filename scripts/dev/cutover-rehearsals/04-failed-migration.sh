#!/usr/bin/env bash
# Rehearsal 4: a migration that fails halfway (P3018, then P3009 on every later deploy), with and without
# BEGIN/COMMIT, what stayed committed, and the recovery steps with `migrate resolve`. Four cases:
#   A  unwrapped file, three statements and the second-to-last fails; recovered by hand (rolled-back and --applied)
#   B  wrapped file with the same failure; recovered with rolled-back and a fixed file
#   C  wrapped file that hits lock_timeout against a held lock; recovered with rolled-back and the SAME file
#   D  unwrapped CREATE UNIQUE INDEX CONCURRENTLY over duplicate rows, which leaves an INVALID index
# Runs the history in prisma/migrations. Writes $REH_OUT/rehearsal-4.md.
# Usage: scripts/dev/cutover-rehearsals/04-failed-migration.sh
set -uo pipefail
source "$(dirname "$0")/lib.sh"
reh_assert_scratch_branch; reh_assert_history
reh_start_cluster; reh_backup
T="$REH_OUT/rehearsal-4.md"; : >"$T"
MIG="$REH_ROOT/prisma/migrations"
PRISMA=node_modules/.bin/prisma

# note <label> <text>: a row that records an observation, not a command.
note() { printf '| %s | (psql probe) | - | %s |\n' "$1" "$2" >>"$T"; }
probe() { # probe <db> <label>: the rh4_ objects, whether each index is valid, and the migration rows
  local objs rows
  objs="$(reh_psql "$1" -At -c "SELECT coalesce(string_agg(c.relname || CASE WHEN c.relkind='i' THEN '(index valid=' || i.indisvalid || ')' ELSE '' END, ', ' ORDER BY c.relname), 'none') FROM pg_class c LEFT JOIN pg_index i ON i.indexrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND c.relname LIKE 'rh4\_%'")"
  rows="$(reh_psql "$1" -At -F' ' -c "SELECT migration_name || ' [finished=' || (finished_at IS NOT NULL) || ' rolled_back=' || (rolled_back_at IS NOT NULL) || ' steps=' || applied_steps_count || ']' FROM _prisma_migrations WHERE migration_name LIKE '2099%' ORDER BY started_at" | tr '\n' ';')"
  note "$2" "objects: ${objs}; _prisma_migrations: ${rows:-none}"
}
fresh() { # fresh <db>: a database carrying the whole migration history
  reh_createdb "$1"; reh_prisma_env "$1"; reh_prisma migrate deploy >/dev/null 2>&1
}
section() { printf '\n### %s\n\n' "$1" >>"$T"; reh_case_header "$T"; }
new_migration() { mkdir -p "$MIG/$1"; printf '%s\n' "$2" >"$MIG/$1/migration.sql"; }

# A. unwrapped
section "A. Unwrapped file: CREATE TABLE rh4_a; CREATE TABLE rh4_b; SELECT 1/0; CREATE TABLE rh4_c"
fresh a1
NAME=20991231000100_unwrapped
new_migration $NAME $'CREATE TABLE rh4_a (id int);\nCREATE TABLE rh4_b (id int);\nSELECT 1/0;\nCREATE TABLE rh4_c (id int);'
reh_case "$T" "A1 deploy" $PRISMA migrate deploy
probe a1 "A2 what committed"
reh_case "$T" "A3 status" $PRISMA migrate status
reh_case "$T" "A4 deploy again" $PRISMA migrate deploy
reh_case "$T" "A5 wrong move: resolve --rolled-back, file fixed, deploy" bash -c "$PRISMA migrate resolve --rolled-back $NAME >/dev/null && sed -i '' 's#SELECT 1/0;#SELECT 1;#' prisma/migrations/$NAME/migration.sql && $PRISMA migrate deploy"
probe a1 "A6 after the wrong move"
# Recovery 1: undo the committed part by hand, mark rolled back, fix, deploy.
reh_psql a1 -q -c "DROP TABLE IF EXISTS rh4_a, rh4_b, rh4_c" >/dev/null
reh_case "$T" "A7 DROP TABLE rh4_a, rh4_b by hand, resolve --rolled-back" $PRISMA migrate resolve --rolled-back $NAME
reh_case "$T" "A8 deploy after the hand undo" $PRISMA migrate deploy
reh_case "$T" "A9 status" $PRISMA migrate status
probe a1 "A10 final state, recovery by undo"
# Recovery 2: finish the rest by hand and mark applied.
rm -rf "${MIG:?}/$NAME"; fresh a2
new_migration $NAME $'CREATE TABLE rh4_a (id int);\nCREATE TABLE rh4_b (id int);\nSELECT 1/0;\nCREATE TABLE rh4_c (id int);'
reh_case "$T" "A11 (fresh db) deploy fails again" $PRISMA migrate deploy
reh_psql a2 -q -c "CREATE TABLE rh4_c (id int)" >/dev/null
reh_case "$T" "A12 finished by hand, resolve --applied" $PRISMA migrate resolve --applied $NAME
reh_case "$T" "A13 status" $PRISMA migrate status
reh_case "$T" "A14 check-migrations (file is unwrapped)" node_modules/.bin/tsx scripts/ci/check-migrations.ts
probe a2 "A15 final state, recovery by finishing"
rm -rf "${MIG:?}/$NAME"

# B. wrapped
section "B. Wrapped file (BEGIN, SET LOCAL lock_timeout, the same four statements, COMMIT)"
fresh b1
new_migration $NAME $'BEGIN;\nSET LOCAL lock_timeout = \'3s\';\nCREATE TABLE rh4_a (id int);\nCREATE TABLE rh4_b (id int);\nSELECT 1/0;\nCREATE TABLE rh4_c (id int);\nCOMMIT;'
reh_case "$T" "B1 deploy" $PRISMA migrate deploy
probe b1 "B2 what committed"
reh_case "$T" "B3 status" $PRISMA migrate status
reh_case "$T" "B4 deploy again" $PRISMA migrate deploy
reh_case "$T" "B4b replay the file with psql to learn the real cause" "$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d b1 -v ON_ERROR_STOP=1 -f "prisma/migrations/$NAME/migration.sql"
reh_case "$T" "B5 resolve --rolled-back" $PRISMA migrate resolve --rolled-back $NAME
reh_case "$T" "B6 status after rolled-back (file unchanged)" $PRISMA migrate status
sed -i '' 's#SELECT 1/0;#SELECT 1;#' "$MIG/$NAME/migration.sql"
reh_case "$T" "B7 deploy with the fixed file" $PRISMA migrate deploy
reh_case "$T" "B8 status" $PRISMA migrate status
probe b1 "B9 final state"
rm -rf "${MIG:?}/$NAME"

# C. lock_timeout against a held lock
section "C. Wrapped ALTER TABLE hits lock_timeout (3 s) while another session holds ACCESS EXCLUSIVE on Payment"
fresh c1
new_migration $NAME $'BEGIN;\nSET LOCAL lock_timeout = \'3s\';\nALTER TABLE "Payment" ADD COLUMN rh4_col int;\nCOMMIT;'
"$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d c1 -q -c 'BEGIN; LOCK TABLE "Payment" IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(20);' >/dev/null 2>&1 &
HOLDER=$!; sleep 2
reh_case "$T" "C1 deploy while the lock is held" $PRISMA migrate deploy
wait "$HOLDER" 2>/dev/null
probe c1 "C2 state"
reh_case "$T" "C3 deploy again" $PRISMA migrate deploy
reh_case "$T" "C4 resolve --rolled-back" $PRISMA migrate resolve --rolled-back $NAME
reh_case "$T" "C5 deploy the SAME file, lock released" $PRISMA migrate deploy
reh_case "$T" "C6 status" $PRISMA migrate status
note "C7 column exists" "$(reh_psql c1 -At -c "SELECT count(*) FROM information_schema.columns WHERE table_name='Payment' AND column_name='rh4_col'")"
rm -rf "${MIG:?}/$NAME"

# D. CREATE UNIQUE INDEX CONCURRENTLY over duplicates
section "D. CREATE UNIQUE INDEX CONCURRENTLY over duplicate rows (the only statement in its file)"
fresh d1
reh_psql d1 -q -c "CREATE TABLE rh4_dup (v int); INSERT INTO rh4_dup VALUES (1),(1)" >/dev/null
new_migration $NAME 'CREATE UNIQUE INDEX CONCURRENTLY rh4_dup_v ON rh4_dup (v);'
reh_case "$T" "D1 deploy" $PRISMA migrate deploy
probe d1 "D2 what remained"
reh_case "$T" "D3 resolve --rolled-back, deploy without cleanup" bash -c "$PRISMA migrate resolve --rolled-back $NAME >/dev/null; $PRISMA migrate deploy"
reh_psql d1 -q -c "DROP INDEX IF EXISTS rh4_dup_v; DELETE FROM rh4_dup WHERE ctid = (SELECT max(ctid) FROM rh4_dup)" >/dev/null
reh_case "$T" "D4 invalid index dropped, duplicate removed, resolve --rolled-back" $PRISMA migrate resolve --rolled-back $NAME
reh_case "$T" "D5 deploy" $PRISMA migrate deploy
probe d1 "D6 final state"
rm -rf "${MIG:?}/$NAME"

echo "rehearsal 4 table: $T"
