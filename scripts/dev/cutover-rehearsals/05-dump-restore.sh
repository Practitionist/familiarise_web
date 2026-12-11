#!/usr/bin/env bash
# Rehearsal 5: `pg_dump -Fc` of a seeded, migration-built database restored into a fresh server, then checked:
# row counts and a content hash per table, the full catalog (every schema, with grants), database settings,
# extensions, and `migrate status`. Three targets: a fresh server that has the Supabase roles, one that has
# not, and a restore with --create. The fresh servers default to Asia/Kolkata so a lost time zone shows.
# Runs the history in prisma/migrations and needs the generated client. Writes $REH_OUT/rehearsal-5.md.
# Usage: scripts/dev/cutover-rehearsals/05-dump-restore.sh
set -uo pipefail
source "$(dirname "$0")/lib.sh"
reh_assert_scratch_branch; reh_assert_history
T="$REH_OUT/rehearsal-5.md"; : >"$T"
say() { printf '%s\n' "$*" >>"$T"; }
now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }
took() { perl -e 'printf "%.2f s", $ARGV[1]-$ARGV[0]' "$1" "$(now)"; }
url() { echo "postgresql://postgres:postgres@localhost:$1/$2"; }
psqlp() { local port="$1" db="$2"; shift 2; "$REH_PG/psql" -h localhost -p "$port" -U postgres -d "$db" -v ON_ERROR_STOP=1 -At "$@"; }
PRISMA=node_modules/.bin/prisma
TSX=node_modules/.bin/tsx
WORK="$REH_OUT/rehearsal-5-work"; rm -rf "$WORK"; mkdir -p "$WORK"

# Source: migration-built, seeded, with a database setting, a role setting and one explicit grant.
reh_start_cluster; reh_backup
SRC=$REH_PORT
reh_createdb src; reh_prisma_env src
T0=$(now); reh_prisma migrate deploy >/dev/null 2>&1; BUILD="$(took "$T0")"
psqlp "$SRC" src -c "ALTER DATABASE src SET timezone TO 'UTC'; ALTER ROLE service_role SET statement_timeout TO '30s'; GRANT SELECT ON \"TdsRate\" TO authenticated" >/dev/null
T0=$(now); reh_seed src small >"$WORK/seed.log" 2>&1; SEED_RC=$?; SEEDT="$(took "$T0")"
reh_row_counts src "$SRC" >"$WORK/src.counts"
TABLES=$(wc -l <"$WORK/src.counts" | tr -d ' ')
ROWS=$(awk '{s+=$2} END{print s}' "$WORK/src.counts")
NONEMPTY=$(awk '$2>0' "$WORK/src.counts" | wc -l | tr -d ' ')
DBSIZE=$(psqlp "$SRC" src -c "SELECT pg_size_pretty(pg_database_size('src'))")

say "# Rehearsal 5: dump and restore"
say ""
say "- Source: PostgreSQL 17.11 (Homebrew), UTC, built by \`migrate deploy\` in $BUILD, seeded in $SEEDT (exit $SEED_RC). $TABLES tables, $NONEMPTY non-empty, $ROWS rows, $DBSIZE."

# The dump, and the globals a Supabase project would already hold.
T0=$(now); "$REH_PG/pg_dump" -h localhost -p "$SRC" -U postgres -Fc -f "$WORK/src.dump" src 2>"$WORK/dump.err"; DUMP_RC=$?; DUMPT="$(took "$T0")"
DUMPSZ=$(du -h "$WORK/src.dump" | cut -f1)
"$REH_PG/pg_dumpall" -h localhost -p "$SRC" -U postgres --globals-only >"$WORK/globals.sql" 2>/dev/null
"$REH_PG/pg_restore" -l "$WORK/src.dump" >"$WORK/toc.txt"
say "- \`pg_dump -Fc\`: exit $DUMP_RC, $DUMPT, $DUMPSZ. The archive lists $(grep -c . "$WORK/toc.txt") entries; ACL entries: $(grep -c ' ACL ' "$WORK/toc.txt"); database-level settings in the archive: $(grep -ci 'DATABASE PROPERTIES\|ALTER DATABASE' "$WORK/toc.txt")."
say "- \`pg_dumpall --globals-only\` (roles; separate from the archive): $(grep -c '^CREATE ROLE' "$WORK/globals.sql") roles, including: $(grep -o '^CREATE ROLE [a-z_]*' "$WORK/globals.sql" | sed 's/CREATE ROLE //' | grep -E 'anon|authenticated|service_role' | tr '\n' ' ')."
say ""

check_restore() { # check_restore <label> <port> <db>
  local label="$1" port="$2" db="$3" a b
  reh_row_counts "$db" "$port" >"$WORK/$label.counts"
  local diffs; diffs=$(diff "$WORK/src.counts" "$WORK/$label.counts" | grep -c '^[<>]' || true)
  local rowsum; rowsum=$(awk '{s+=$2} END{print s}' "$WORK/$label.counts")
  say "- Row counts and content hashes read in a UTC session: $(wc -l <"$WORK/$label.counts" | tr -d ' ') tables, $rowsum rows; $((diffs / 2)) tables differ from the source."
  REH_COUNT_TZ= reh_row_counts "$db" "$port" >"$WORK/$label.counts.raw"
  diffs=$(diff "$WORK/src.counts" "$WORK/$label.counts.raw" | grep -c '^[<>]' || true)
  say "- The same hashes read in the restored database's own default session: $((diffs / 2)) tables differ (a timestamptz renders in the session zone)."
  "$TSX" scripts/dev/cutover-rehearsals/catalog-diff.ts "$(url "$SRC" src)" "$(url "$port" "$db")" >"$WORK/$label.catalog" 2>&1
  say "- Catalog (every schema, grants included), source against restore: \`$(tail -1 "$WORK/$label.catalog")\`."
  if [[ "$(tail -1 "$WORK/$label.catalog")" != *" 0 differences" ]]; then
    say ""; say '```text'; grep -E '^\[' "$WORK/$label.catalog" | head -12 | cut -c1-240 >>"$T"; say '```'; say ""
  fi
  say "  (by category: $(grep -oE '^\[[a-z_]+\] [a-z-]+' "$WORK/$label.catalog" | sort | uniq -c | tr -s ' ' | tr '\n' ',' ))"
  say "- Time zone on a fresh session: source \`$(psqlp "$SRC" src -c 'SHOW timezone')\`, restore \`$(psqlp "$port" "$db" -c 'SHOW timezone')\`. Database-level settings: source \`$(psqlp "$SRC" src -c "SELECT coalesce(string_agg(setconfig::text, ';'), 'none') FROM pg_db_role_setting WHERE setdatabase=(SELECT oid FROM pg_database WHERE datname='src') AND setrole=0")\`, restore \`$(psqlp "$port" "$db" -c "SELECT coalesce(string_agg(setconfig::text, ';'), 'none') FROM pg_db_role_setting WHERE setdatabase=(SELECT oid FROM pg_database WHERE datname='$db') AND setrole=0")\`."
  say "- Extensions: source \`$(psqlp "$SRC" src -c "SELECT string_agg(extname || ' in ' || extnamespace::regnamespace::text, ', ' ORDER BY extname) FROM pg_extension")\`; restore \`$(psqlp "$port" "$db" -c "SELECT string_agg(extname || ' in ' || extnamespace::regnamespace::text, ', ' ORDER BY extname) FROM pg_extension")\`."
  say "- Role setting (\`service_role\` statement_timeout): restore \`$(psqlp "$port" "$db" -c "SELECT coalesce(string_agg(setconfig::text, ';'), 'none') FROM pg_db_role_setting WHERE setrole=(SELECT oid FROM pg_roles WHERE rolname='service_role')" 2>/dev/null || echo 'role absent')\`."
  say "- Explicit grant \`SELECT on TdsRate to authenticated\`: restore \`$(psqlp "$port" "$db" -c "SELECT coalesce(relacl::text,'none') FROM pg_class WHERE relname='TdsRate' AND relnamespace='public'::regnamespace")\`."
  a=$(DATABASE_URL="$(url "$port" "$db")" DIRECT_URL="$(url "$port" "$db")" $PRISMA migrate status 2>&1 | grep -E 'up to date|have not yet|Error' | head -1)
  say "- \`migrate status\` on the restore: ${a:-no verdict}."
}

# Target 1: a fresh server WITH the Supabase roles, plain restore.
reh_start_cluster "timezone=Asia/Kolkata"; P1=$REH_PORT
reh_createdb tgt
T0=$(now); "$REH_PG/pg_restore" -h localhost -p "$P1" -U postgres -d tgt "$WORK/src.dump" 2>"$WORK/r1.err"; RC1=$?; R1T="$(took "$T0")"
say "## R1. Fresh server with the roles, \`pg_restore -d tgt\`"
say ""
say "- exit $RC1, $R1T, $(grep -c 'error:' "$WORK/r1.err") error lines. $(grep 'error:' "$WORK/r1.err" | sort -u | head -3 | cut -c1-200 | tr '\n' ' ')"
check_restore r1 "$P1" tgt
say ""

# Target 1b: the same, parallel.
reh_createdb tgtj
T0=$(now); "$REH_PG/pg_restore" -h localhost -p "$P1" -U postgres -d tgtj -j 2 "$WORK/src.dump" 2>"$WORK/r1j.err"; RCJ=$?; RJT="$(took "$T0")"
say "- Parallel restore (\`-j 2\`) into a second database: exit $RCJ, $RJT."
say ""

# Target 2: a fresh server WITHOUT the roles.
REH_NO_ROLES=1 reh_start_cluster "timezone=Asia/Kolkata"; P2=$REH_PORT
reh_createdb tgt
T0=$(now); "$REH_PG/pg_restore" -h localhost -p "$P2" -U postgres -d tgt "$WORK/src.dump" 2>"$WORK/r2.err"; RC2=$?; R2T="$(took "$T0")"
say "## R2. Fresh server without the roles, \`pg_restore -d tgt\`"
say ""
say "- exit $RC2, $R2T, $(grep -c 'error:' "$WORK/r2.err") error lines. First distinct: $(grep 'error:' "$WORK/r2.err" | sed -E 's/Command was:.*//' | sort -u | head -3 | cut -c1-220 | tr '\n' ' ')"
check_restore r2 "$P2" tgt
T0=$(now); "$REH_PG/psql" -h localhost -p "$P2" -U postgres -d postgres -q -f "$WORK/globals.sql" >/dev/null 2>"$WORK/globals.err"; say "- Replaying \`pg_dumpall --globals-only\` on that server afterwards: $(grep -c 'ERROR' "$WORK/globals.err") errors (\`$(sort -u "$WORK/globals.err" | head -2 | cut -c1-120 | tr '\n' ' ')\`)."
say ""

# Target 3: --create on the server with roles, so the database-level settings travel.
T0=$(now); "$REH_PG/pg_restore" -h localhost -p "$P1" -U postgres -d postgres --create "$WORK/src.dump" 2>"$WORK/r3.err"; RC3=$?; R3T="$(took "$T0")"
say "## R3. \`pg_restore --create -d postgres\` on the server with the roles"
say ""
say "- exit $RC3, $R3T, $(grep -c 'error:' "$WORK/r3.err") error lines. The database comes back under its source name (\`src\`)."
check_restore r3 "$P1" src
echo "rehearsal 5 report: $T"
