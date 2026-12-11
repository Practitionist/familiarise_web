#!/usr/bin/env bash
# Rehearsal 7: one booking from capture to a full refund, and one payout from batch to a settled transfer
# (RazorpayX stubbed), on a database built by `migrate deploy`; then the whole ledger is checked for balance
# with SQL, independent of the scenario's own assertions. Needs the scratch history and the generated client.
# Takes the heavy lock for the jest run. Writes $REH_OUT/rehearsal-7.md and the jest log.
# Usage: scripts/dev/cutover-rehearsals/07-money-path.sh
set -uo pipefail
source "$(dirname "$0")/lib.sh"
if [[ -z "${REH_LOCKED:-}" ]]; then
  exec /usr/bin/lockf -t 7200 "$REH_HEAVY_LOCK" env REH_LOCKED=1 "$0" "$@"
fi
reh_assert_scratch_branch; reh_assert_history
R="$REH_OUT/rehearsal-7.md"; JLOG="$REH_OUT/rehearsal-7.jest.log"; : >"$R"
say() { printf '%s\n' "$*" >>"$R"; }
reh_start_cluster; reh_backup
reh_createdb ci
URL="$(reh_url ci)"; reh_assert_local "$URL"
CLEAN=(env -i PATH="$PATH" HOME="$HOME" TZ=UTC CI=true BETTER_AUTH_SECRET=dummy-secret-for-local-db-tier-0123456789abcdef
  DATABASE_URL="$URL" DIRECT_URL="$URL" PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1)
cd "$REH_ROOT"
"${CLEAN[@]}" node_modules/.bin/prisma migrate deploy >/dev/null 2>&1 || { echo "migrate deploy failed" >&2; exit 4; }

"${CLEAN[@]}" node_modules/.bin/jest -c jest.db.config.ts --maxWorkers=1 --coverage=false \
  --testMatch "<rootDir>/scripts/dev/cutover-rehearsals/rehearsal-7.scenario.ts" --verbose >"$JLOG" 2>&1
RC=$?
say "# Rehearsal 7"; say ""
say "- Database \`ci\` built by \`migrate deploy\` (scratch history), jest exit $RC."
say "- $(grep -E '^Tests:' "$JLOG" | tail -1)"
say ""; say '```text'
grep -E '^\s+(✓|✕)' "$JLOG" >>"$R"
grep -o 'REHEARSAL7 .*' "$JLOG" | cut -c1-900 >>"$R"
say '```'; say ""
PSQL=("$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d ci -At)
say "Whole-database ledger checks (SQL, after both scenarios):"; say ""
say "- ledger transactions: $("${PSQL[@]}" -c 'SELECT count(*) FROM "LedgerTransaction"'); entries: $("${PSQL[@]}" -c 'SELECT count(*) FROM "LedgerEntry"')"
say "- transactions whose debits differ from credits: $("${PSQL[@]}" -c "SELECT count(*) FROM (SELECT 1 FROM \"LedgerEntry\" GROUP BY \"transactionId\" HAVING SUM(CASE WHEN direction='DEBIT' THEN \"amountPaise\" ELSE -\"amountPaise\" END) <> 0) q")"
say "- total debits minus total credits, paise: $("${PSQL[@]}" -c "SELECT coalesce(SUM(CASE WHEN direction='DEBIT' THEN \"amountPaise\" ELSE -\"amountPaise\" END),0) FROM \"LedgerEntry\"")"
say "- the balance trigger refuses an unbalanced posting: $("$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d ci -At -c "BEGIN; INSERT INTO \"LedgerTransaction\"(id, \"idempotencyKey\", kind) VALUES ('reh7', 'reh7', 'BOOKING'); INSERT INTO \"LedgerEntry\"(id, \"transactionId\", \"accountId\", direction, \"amountPaise\") SELECT 'reh7e', 'reh7', id, 'DEBIT', 100 FROM \"LedgerAccount\" LIMIT 1; COMMIT;" 2>&1 | grep -m1 -o 'unbalanced by [0-9-]* paise' || echo 'NOT REFUSED')"
say "- the ledger is append-only (an UPDATE is refused): $("$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d ci -At -c "UPDATE \"LedgerEntry\" SET \"amountPaise\" = \"amountPaise\"" 2>&1 | grep -m1 -o 'is immutable' || echo 'NOT REFUSED')"
echo "rehearsal 7: jest exit $RC; $R"
exit "$RC"
