#!/usr/bin/env bash
# Rehearsal 7: one booking from capture to a full refund, and one payout from batch to a settled transfer
# (RazorpayX stubbed), on a database built by `migrate deploy`; then the whole ledger is checked for balance
# with SQL, independent of the scenario's own assertions. Needs the migration history and the generated client.
# Queues in heavy.sh for the test run. Writes $REH_OUT/rehearsal-7.md and the vitest log.
# Usage: scripts/dev/cutover-rehearsals/07-money-path.sh
set -uo pipefail
source "$(dirname "$0")/lib.sh"
if [[ -z "${REH_LOCKED:-}" ]]; then
  exec "$REH_ROOT/scripts/dev/heavy.sh" --mem 3072 --label rehearsal-7 -- env REH_LOCKED=1 "$0" "$@"
fi
reh_assert_scratch_branch; reh_assert_history
R="$REH_OUT/rehearsal-7.md"; VLOG="$REH_OUT/rehearsal-7.vitest.log"; : >"$R"
say() { printf '%s\n' "$*" >>"$R"; }
reh_start_cluster; reh_backup
reh_createdb ci
URL="$(reh_url ci)"; reh_assert_local "$URL"
CLEAN=(env -i PATH="$PATH" HOME="$HOME" TZ=UTC CI=true BETTER_AUTH_SECRET=dummy-secret-for-local-db-tier-0123456789abcdef
  DATABASE_URL="$URL" DIRECT_URL="$URL" PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1)
cd "$REH_ROOT"
"${CLEAN[@]}" node_modules/.bin/prisma migrate deploy >/dev/null 2>&1 || { echo "migrate deploy failed" >&2; exit 4; }

"${CLEAN[@]}" NO_COLOR=1 node_modules/.bin/vitest run -c scripts/dev/cutover-rehearsals/vitest.config.mts \
  --reporter=verbose rehearsal-7.scenario.ts >"$VLOG" 2>&1
RC=$?
say "# Rehearsal 7"; say ""
say "- Database \`ci\` built by \`migrate deploy\` (the migration history), vitest exit $RC."
say "- $(grep -E '^ +Tests ' "$VLOG" | tail -1 | xargs)"
say ""; say '```text'
grep -E '^\s+(✓|×)' "$VLOG" >>"$R"
grep -o 'REHEARSAL7 .*' "$VLOG" | cut -c1-900 >>"$R"
say '```'; say ""
refusal() { local out; out="$("$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d ci -At -c "$1" 2>&1)"; grep -m1 -o "$2" <<<"$out" || echo 'NOT REFUSED'; }
PSQL=("$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d ci -At)
say "Whole-database ledger checks (SQL, after both scenarios):"; say ""
say "- ledger transactions: $("${PSQL[@]}" -c 'SELECT count(*) FROM "LedgerTransaction"'); entries: $("${PSQL[@]}" -c 'SELECT count(*) FROM "LedgerEntry"')"
say "- transactions whose debits differ from credits: $("${PSQL[@]}" -c "SELECT count(*) FROM (SELECT 1 FROM \"LedgerEntry\" GROUP BY \"transactionId\" HAVING SUM(CASE WHEN direction='DEBIT' THEN \"amountPaise\" ELSE -\"amountPaise\" END) <> 0) q")"
say "- total debits minus total credits, paise: $("${PSQL[@]}" -c "SELECT coalesce(SUM(CASE WHEN direction='DEBIT' THEN \"amountPaise\" ELSE -\"amountPaise\" END),0) FROM \"LedgerEntry\"")"
say "- the balance trigger refuses an unbalanced posting: $(refusal "WITH t AS (INSERT INTO \"LedgerTransaction\"(id, \"idempotencyKey\", kind) VALUES (uuidv7(), 'reh7', 'BOOKING') RETURNING id) INSERT INTO \"LedgerEntry\"(id, \"transactionId\", \"accountId\", direction, \"amountPaise\") SELECT uuidv7(), t.id, a.id, 'DEBIT', 100 FROM t, (SELECT id FROM \"LedgerAccount\" LIMIT 1) a" 'unbalanced by [0-9-]* paise')"
say "- the ledger is append-only (an UPDATE is refused): $(refusal "UPDATE \"LedgerEntry\" SET \"amountPaise\" = \"amountPaise\"" 'is immutable')"
echo "rehearsal 7: vitest exit $RC; $R"
exit "$RC"
