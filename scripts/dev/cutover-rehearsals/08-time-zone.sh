#!/usr/bin/env bash
# Rehearsal 8: the same reads and writes in a session set to Asia/Kolkata and one in UTC, on a migration-built,
# seeded database; plus where a zone-sensitive expression could hide (the catalog and the source), and whether
# the application can open a non-UTC session at all (a third run with the database and the role defaulting to
# Asia/Kolkata). Needs the migration history and the generated client. Takes the heavy lock for the jest runs.
# Writes $REH_OUT/rehearsal-8.md and rehearsal-8-<zone>.json.
# Usage: scripts/dev/cutover-rehearsals/08-time-zone.sh
set -uo pipefail
source "$(dirname "$0")/lib.sh"
if [[ -z "${REH_LOCKED:-}" ]]; then
  exec /usr/bin/lockf -t 7200 "$REH_HEAVY_LOCK" env REH_LOCKED=1 "$0" "$@"
fi
reh_assert_scratch_branch; reh_assert_history
R="$REH_OUT/rehearsal-8.md"; : >"$R"
say() { printf '%s\n' "$*" >>"$R"; }
reh_start_cluster; reh_backup
reh_createdb ci
URL="$(reh_url ci)"; reh_assert_local "$URL"
cd "$REH_ROOT"
reh_prisma_env ci
reh_prisma migrate deploy >/dev/null 2>&1 || { echo "migrate deploy failed" >&2; exit 4; }
reh_seed ci small >"$REH_OUT/rehearsal-8-seed.log" 2>&1 || { echo "seed failed" >&2; exit 4; }

run_scenario() { # run_scenario <label> <zone or empty for the real pool>
  local zone="$2"
  env -i PATH="$PATH" HOME="$HOME" TZ=UTC CI=true BETTER_AUTH_SECRET=dummy-secret-for-local-db-tier-0123456789abcdef \
    DATABASE_URL="$URL" DIRECT_URL="$URL" PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1 \
    REH_RESULT="$REH_OUT/rehearsal-8-$1.json" ${zone:+REH_ZONE="$zone"} \
    node_modules/.bin/jest -c jest.db.config.ts --maxWorkers=1 --coverage=false \
    --testMatch "<rootDir>/scripts/dev/cutover-rehearsals/rehearsal-8.scenario.ts" >"$REH_OUT/rehearsal-8-$1.jest.log" 2>&1
  echo $?
}
RC_U=$(run_scenario utc UTC)
RC_K=$(run_scenario kolkata Asia/Kolkata)
# The application's own pool, with the database and the role both defaulting to Kolkata.
reh_psql ci -q -c "ALTER DATABASE ci SET timezone TO 'Asia/Kolkata'; ALTER ROLE postgres SET timezone TO 'Asia/Kolkata';" >/dev/null
RC_R=$(run_scenario real "")

say "# Rehearsal 8"; say ""
say "- UTC session run: jest exit $RC_U. Asia/Kolkata session run: exit $RC_K. Application pool with the database and role defaulting to Asia/Kolkata: exit $RC_R."
say ""
node -e '
const fs = require("fs");
const out = process.argv[1];
const read = (n) => JSON.parse(fs.readFileSync(`${out}/rehearsal-8-${n}.json`, "utf8"));
const [u, k, r] = ["utc", "kolkata", "real"].map(read);
const lines = [];
const short = (v) => { const s = JSON.stringify(v); return s.length > 260 ? s.slice(0, 260) + "..." : s; };
lines.push("| answer | UTC session | Asia/Kolkata session | same |", "|---|---|---|---|");
for (const key of Object.keys(u)) {
  const same = JSON.stringify(u[key]) === JSON.stringify(k[key]);
  lines.push(`| ${key} | \`${short(u[key])}\` | \`${short(k[key])}\` | ${same ? "yes" : "**NO**"} |`);
}
lines.push("", `The application pool left to itself (database and role defaulting to Asia/Kolkata) reports \`SHOW timezone\` = \`${r.session}\`; the database default it saw was \`${r.serverDefaultForThisDatabase}\`; a URL option asking for Kolkata is \`${r.urlOptionKolkata}\`.`);
console.log(lines.join("\n"));
' "$REH_OUT" >>"$R"
say ""

say "## Where a zone-sensitive expression could hide"; say ""
PSQL=("$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d ci -At -F '|')
PATTERN='date_trunc|::date|current_date|to_char|extract *\(|at time zone|::time\b|::timestamp\b|localtimestamp|timezone *\(|date_part'
CATALOG_SQL="
  SELECT 'view' AS kind, c.relname AS name, pg_get_viewdef(c.oid) AS def FROM pg_class c WHERE c.relkind IN ('v','m') AND c.relnamespace='public'::regnamespace
  UNION ALL SELECT 'function', p.proname, pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.prokind='f'
  UNION ALL SELECT 'constraint', conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace
  UNION ALL SELECT 'default', a.attrelid::regclass::text || '.' || a.attname, pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum WHERE a.attrelid IN (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace)
  UNION ALL SELECT 'index', indexrelid::regclass::text, pg_get_indexdef(indexrelid) FROM pg_index WHERE indrelid IN (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace)"
HITS=$("${PSQL[@]}" -c "SELECT kind || ' ' || name FROM ($CATALOG_SQL) q WHERE def ~* '$PATTERN' ORDER BY 1")
TOTAL=$("${PSQL[@]}" -c "SELECT count(*) FROM ($CATALOG_SQL) q")
say "- Of $TOTAL catalog objects in \`public\` (views, functions, constraints, column defaults, indexes) those whose definition matches \`$PATTERN\`: $(printf '%s' "$HITS" | grep -c . || true)."
[[ -n "$HITS" ]] && { say ""; say '```text'; printf '%s\n' "$HITS" >>"$R"; say '```'; say ""; }
SRC=$(grep -rnEi "$PATTERN" lib scripts app prisma/sql utils --include='*.ts' --include='*.sql' 2>/dev/null | grep -v 'scripts/dev/cutover-rehearsals\|scripts/db/cutover-rehearsal\|scripts/db/rehearsal-9' | grep -Ei "queryRaw|executeRaw|Prisma\.sql|SELECT|FROM|CREATE|WHERE|sql\`" || true)
say "- Source lines in lib, scripts, app, utils and prisma/sql that match the same pattern inside SQL ($(printf '%s' "$SRC" | grep -c . || true)):"
say ""; say '```text'; printf '%s\n' "$SRC" | cut -c1-200 >>"$R"; say '```'
echo "rehearsal 8: $R"
[[ "$RC_U" == 0 && "$RC_K" == 0 && "$RC_R" == 0 ]]
