#!/usr/bin/env bash
# Rehearsal 3: the migration gate. Runs `prisma migrate status`, check-migrations.ts and migrate-gate.ts
# (deploy mode, and --build in each Netlify context) against an up-to-date, a pending, a failed, an
# unreachable, a never-migrated and a diverged database, then check-migrations against destructive and
# malformed migrations. Runs the history in prisma/migrations. Writes $REH_OUT/rehearsal-3.md.
# Usage: scripts/dev/cutover-rehearsals/03-gate.sh
set -uo pipefail
source "$(dirname "$0")/lib.sh"
reh_assert_scratch_branch; reh_assert_history
reh_start_cluster; reh_backup
T="$REH_OUT/rehearsal-3.md"; : >"$T"
MIG="$REH_ROOT/prisma/migrations"
BASE_REF="$(git -C "$REH_ROOT" rev-parse HEAD)"
PRISMA=node_modules/.bin/prisma
TSX=node_modules/.bin/tsx
CHECK=(node_modules/.bin/tsx scripts/ci/check-migrations.ts)
GATE=(node_modules/.bin/tsx scripts/ci/migrate-gate.ts)

gate_set() { # gate_set <db> <label>: status, check-migrations, and every gate mode
  reh_prisma_env "$1"
  reh_case "$T" "$2 / migrate status" $PRISMA migrate status
  reh_case "$T" "$2 / check-migrations" "${CHECK[@]}" "$BASE_REF"
  DISPATCH_MIGRATION= reh_case "$T" "$2 / gate (deploy mode)" "${GATE[@]}"
  local ctx
  for ctx in production branch-deploy deploy-preview; do
    CONTEXT=$ctx reh_case "$T" "$2 / gate --build ($ctx)" "${GATE[@]}" --build
  done
  CONTEXT= reh_case "$T" "$2 / gate --build (no context)" "${GATE[@]}" --build
}
new_migration() { # new_migration <folder> <sql>
  mkdir -p "$MIG/$1"; printf '%s\n' "$2" >"$MIG/$1/migration.sql"
}
WRAP_HEAD=$'BEGIN;\nSET LOCAL lock_timeout = \'3s\';\n'

echo "### State cases" >>"$T"; echo >>"$T"; reh_case_header "$T"

# 1. up to date
reh_createdb g1; reh_createdb migrations_shadow
reh_prisma_env g1; reh_prisma migrate deploy >/dev/null 2>&1
gate_set g1 "up to date"

# 2. pending only: one unapplied migration that schema.prisma does not know
new_migration 20991231000000_pending_demo "${WRAP_HEAD}CREATE TABLE \"RehearsalDemo\" (\"id\" TEXT NOT NULL);"$'\nCOMMIT;'
gate_set g1 "pending"
rm -rf "$MIG/20991231000000_pending_demo"
# 2b. a pending _contract folder, with and without the dispatch input
new_migration 20991231000001_demo_contract "${WRAP_HEAD}CREATE TABLE \"RehearsalContract\" (\"id\" TEXT NOT NULL);"$'\nCOMMIT;'
DISPATCH_MIGRATION= reh_case "$T" "pending _contract / gate deploy, no input" "${GATE[@]}"
DISPATCH_MIGRATION=20991231000001_demo_contract reh_case "$T" "pending _contract / gate deploy, named" "${GATE[@]}"
DISPATCH_MIGRATION=20991231000009_other_contract reh_case "$T" "pending _contract / gate deploy, wrong name" "${GATE[@]}"
rm -rf "$MIG/20991231000001_demo_contract"

# 3. failed: a wrapped migration whose second statement fails
new_migration 20991231000100_fails "${WRAP_HEAD}CREATE TABLE \"RehearsalFail\" (\"id\" TEXT NOT NULL);"$'\nSELECT 1/0;\nCOMMIT;'
reh_case "$T" "failed / migrate deploy" $PRISMA migrate deploy
gate_set g1 "failed"
reh_case "$T" "failed / migrate deploy again" $PRISMA migrate deploy
reh_prisma migrate resolve --rolled-back 20991231000100_fails >/dev/null 2>&1
rm -rf "$MIG/20991231000100_fails"

# 4. unreachable
export DATABASE_URL="postgresql://postgres:postgres@localhost:1/g1" DIRECT_URL="postgresql://postgres:postgres@localhost:1/g1"
reh_assert_local "$DATABASE_URL"
reh_case "$T" "unreachable / migrate status" $PRISMA migrate status
reh_case "$T" "unreachable / migrate deploy" $PRISMA migrate deploy
DISPATCH_MIGRATION= reh_case "$T" "unreachable / gate (deploy mode)" "${GATE[@]}"
CONTEXT=production reh_case "$T" "unreachable / gate --build (production)" "${GATE[@]}" --build
CONTEXT=deploy-preview reh_case "$T" "unreachable / gate --build (deploy-preview)" "${GATE[@]}" --build
reh_prisma_env no_such_db
reh_case "$T" "database does not exist / migrate status" $PRISMA migrate status
CONTEXT=production reh_case "$T" "database does not exist / gate --build (production)" "${GATE[@]}" --build

# 5. never migrated: empty, and non-empty without history (what a db-push database looks like)
reh_createdb g2
gate_set g2 "empty database"
reh_createdb g3
reh_psql g3 -q -c 'CREATE TABLE "Payment" (id text primary key);' >/dev/null
gate_set g3 "non-empty, no _prisma_migrations"
reh_prisma_env g3
reh_case "$T" "non-empty, no _prisma_migrations / migrate deploy" $PRISMA migrate deploy

# 6. diverged: an applied file edited after apply, and an applied folder deleted locally
echo "-- edited after apply" >>"$MIG/0_baseline_03_uuidv7/migration.sql"
gate_set g1 "applied migration edited locally"
reh_case "$T" "applied migration edited locally / migrate deploy" $PRISMA migrate deploy
cp "$REH_BACKUP/migrations/0_baseline_03_uuidv7/migration.sql" "$MIG/0_baseline_03_uuidv7/migration.sql"
rm -rf "$MIG/0_baseline_12_analytics_views"
gate_set g1 "applied migration folder deleted locally"
cp -R "$REH_BACKUP/migrations/0_baseline_12_analytics_views" "$MIG/"

# 7. history against the base ref, committed on a temporary branch
printf '\n### History against a base ref (committed on a temporary branch)\n\n' >>"$T"; reh_case_header "$T"
ORIG_BRANCH="$(git -C "$REH_ROOT" rev-parse --abbrev-ref HEAD)"
history_case() { # history_case <label> <setup command>
  git -C "$REH_ROOT" checkout -q -b wip/rehearsal-3-tmp "$BASE_REF"
  eval "$2"
  git -C "$REH_ROOT" add -A prisma/migrations
  git -C "$REH_ROOT" commit -q --allow-empty -m "tmp"
  reh_prisma_env g1
  reh_case "$T" "$1" "${CHECK[@]}" "$BASE_REF"
  git -C "$REH_ROOT" checkout -q "$ORIG_BRANCH"; git -C "$REH_ROOT" branch -D -q wip/rehearsal-3-tmp
}
history_case "applied folder edited" "echo '-- edit' >> '$MIG/0_baseline_03_uuidv7/migration.sql'"
history_case "applied folder deleted" "rm -rf '$MIG/0_baseline_12_analytics_views'"
history_case "new folder sorts before the newest" "mkdir -p '$MIG/0_baseline_00_early'; printf 'BEGIN;\nSET LOCAL lock_timeout = '\\''3s'\\'';\nSELECT 1;\nCOMMIT;\n' > '$MIG/0_baseline_00_early/migration.sql'"
history_case "no change since the base" ":"
reh_prisma_env g1
for what in "check-migrations" "gate (deploy mode)" "gate --build"; do
  case "$what" in
    check-migrations) cmd=("${CHECK[@]}") ;;
    "gate (deploy mode)") cmd=("${GATE[@]}") ;;
    *) cmd=("${GATE[@]}" --build) ;;
  esac
  mv "$MIG/migration_lock.toml" "$MIG/lock.off"
  reh_case "$T" "lock file removed / $what" "${cmd[@]}"
  mv "$MIG/lock.off" "$MIG/migration_lock.toml"
done

# 8. schema.prisma and the migrations disagree; the shadow database setting
printf '\n### Schema against history\n\n' >>"$T"; reh_case_header "$T"
printf '\nmodel RehearsalNewTable {\n  id String @id\n}\n' >>"$REH_ROOT/prisma/schema.prisma"
reh_case "$T" "schema.prisma gains a model, no migration" "${CHECK[@]}" "$BASE_REF"
cp "$REH_BACKUP/schema.prisma" "$REH_ROOT/prisma/schema.prisma"
reh_case "$T" "SHADOW_DATABASE_URL unset" env -u SHADOW_DATABASE_URL "${CHECK[@]}" "$BASE_REF"
reh_case "$T" "SHADOW_DATABASE_URL is the primary, by another loopback name" env SHADOW_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:$REH_PORT/g1" "${CHECK[@]}" "$BASE_REF"
DATABASE_URL="$(reh_url g2)" CONTEXT=production reh_case "$T" "DATABASE_URL and DIRECT_URL name different databases / gate --build" "${GATE[@]}" --build
reh_case "$T" "SHADOW_DATABASE_URL not local" env SHADOW_DATABASE_URL="postgresql://u:p@db.example.com:5432/x" "${CHECK[@]}" "$BASE_REF"

# 9. destructive and malformed migrations: one new folder each, on top of the history
printf '\n### Destructive and malformed migrations (check-migrations, one new folder on top of the history)\n\n' >>"$T"; reh_case_header "$T"
reh_prisma_env g1
bad() { # bad <label> <folder suffix> <full file>; the file is written as given
  local folder="20991231100000_$2"
  new_migration "$folder" "$3"
  reh_case "$T" "$1" "${CHECK[@]}"
  rm -rf "${MIG:?}/$folder"
}
wrapped() { bad "$1" "$2" "${WRAP_HEAD}$3"$'\nCOMMIT;'; }
wrapped "DROP COLUMN" drop_col 'ALTER TABLE "Payment" DROP COLUMN "description";'
wrapped "DROP TABLE" drop_table 'DROP TABLE "Payment";'
wrapped "DROP COLUMN in a _contract folder" drop_col_contract 'ALTER TABLE "Payment" DROP COLUMN "receiptUrl";'
wrapped "RENAME COLUMN" rename 'ALTER TABLE "Payment" RENAME COLUMN "description" TO "memo";'
wrapped "ALTER COLUMN TYPE" retype 'ALTER TABLE "Payment" ALTER COLUMN "description" TYPE varchar(10);'
wrapped "SET NOT NULL" setnn 'ALTER TABLE "Payment" ALTER COLUMN "description" SET NOT NULL;'
wrapped "ADD required column without default" addreq 'ALTER TABLE "Payment" ADD COLUMN "x" INTEGER NOT NULL;'
wrapped "TRUNCATE" trunc 'TRUNCATE "Payment" CASCADE;'
wrapped "DROP in a DO block" dodrop $'DO $$ BEGIN ALTER TABLE "Payment" DROP COLUMN "description"; END $$;'
wrapped "dynamic SQL in a DO block" doexec $'DO $$ BEGIN EXECUTE \'DROP TABLE "Payment"\'; END $$;'
wrapped "DROP SCHEMA" dropschema 'DROP SCHEMA public CASCADE;'
wrapped "DROP TYPE" droptype 'DROP TYPE "PaymentStatus";'
wrapped "ALTER TYPE RENAME VALUE" renval $'ALTER TYPE "PaymentStatus" RENAME VALUE \'SUCCEEDED\' TO \'DONE\';'
wrapped "DELETE FROM, no WHERE" delete 'DELETE FROM "Payment";'
wrapped "UPDATE, no WHERE" update $'UPDATE "Payment" SET "description" = \'x\';'
wrapped "GRANT ALL to anon" grant 'GRANT ALL ON ALL TABLES IN SCHEMA public TO anon;'
wrapped "DISABLE TRIGGER ALL" distrig 'ALTER TABLE "Payment" DISABLE TRIGGER ALL;'
wrapped "DROP FUNCTION of a ledger guard" dropfn 'DROP FUNCTION assert_payment_legs_ok() CASCADE;'
wrapped "ADD CHECK (scans the table under lock)" addcheck 'ALTER TABLE "Payment" ADD CONSTRAINT "rehearsal_chk" CHECK ("amount" >= 0);'
wrapped "CREATE INDEX, not concurrent" idx 'CREATE INDEX "rehearsal_idx" ON "Payment" ("createdAt");'
wrapped "COMMENT ON TABLE (harmless control)" comment $'COMMENT ON TABLE "Payment" IS \'x\';'
wrapped "DROP OWNED BY" dropowned 'DROP OWNED BY anon;'
wrapped "trigger function without search_path" trigfn $'CREATE FUNCTION rehearsal_trg() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;'
bad "no BEGIN/COMMIT, SELECT" nowrap $'SELECT 1;'
bad "no BEGIN/COMMIT, CREATE TABLE" nowrap2 $'CREATE TABLE "RehearsalNoWrap" ("id" TEXT NOT NULL);'
bad "session-level SET" sess "${WRAP_HEAD}SET statement_timeout = 0;"$'\nCOMMIT;'
bad "CONCURRENTLY inside BEGIN/COMMIT" conc "${WRAP_HEAD}CREATE INDEX CONCURRENTLY \"rehearsal_c\" ON \"Payment\" (\"createdAt\");"$'\nCOMMIT;'
bad "CONCURRENTLY alone, unwrapped" conc2 'CREATE INDEX CONCURRENTLY "rehearsal_c2" ON "Payment" ("createdAt");'
bad "lock_timeout 60s instead of 3s" lock60 $'BEGIN;\nSET LOCAL lock_timeout = \'60s\';\nSELECT 1;\nCOMMIT;'
bad "empty file" empty ''

echo "rehearsal 3 table: $T"
