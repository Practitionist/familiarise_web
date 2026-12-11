# Cutover rehearsals 3 to 8: what was run, what it showed, what is still unproven

**Status: rehearsed once, on 11 December 2026, on the cutover baseline branch
with a scratch history; to be repeated on the final migrations.** Production will
be a new, empty Supabase project built by `prisma migrate deploy`
(`.claude/skills/schema/references/runbook-cutover.md`). Rehearsals 1 and 2
(the history against the old way of building) and 9 (a throwaway Supabase
project) are described in `07-sidecars-to-migrations-plan.md`, sections 8 and 9.
This page covers the other six, which need no hosted project. Each has a script
under `scripts/dev/cutover-rehearsals/` that can be run again.

## 1. How to run them again

Everything runs on a throwaway native PostgreSQL 17 cluster on `localhost`, in
UTC, started by the script and removed when it exits. Docker is not used. No
script reads a `.env` file or opens a connection to a hosted database; every
Prisma URL is set to the throwaway server by the script, and each script refuses a
URL whose host is not `localhost` or `127.0.0.1`.

1. **A scratch worktree.** Make it on a branch named `wip/…` from the integration
   branch, merge the tooling branch into it, and link `node_modules` (a copy of
   `@prisma` and `.prisma` is needed, because `prisma generate` rewrites them).
   Run `prisma generate` inside the heavy lock.
2. **A scratch history.** `scripts/dev/cutover-rehearsals/baseline.sh` writes
   `prisma/migrations`: the `migrate diff --from-empty` baseline wrapped in
   `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`, the rendered
   `0_baseline_NN_*` files, the `btree_gist` hand edit and
   `migration_lock.toml`, and commits it. It refuses to run on any branch that is
   not `wip/*`, because this history is disposable: more schema changes are still
   to come, and it must never reach a pull request.
3. **Then any of the scripts**, from the scratch worktree:

| Rehearsal                              | Command                                                 | Time                                                          | Heavy lock      |
| -------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------- | --------------- |
| 1, 2 and the 9 dry run, without Docker | `scripts/dev/cutover-rehearsals/01-02-native.sh`        | seconds                                                       | no              |
| 3, the migration gate                  | `scripts/dev/cutover-rehearsals/03-gate.sh`             | 2 minutes                                                     | no              |
| 4, a migration that fails halfway      | `scripts/dev/cutover-rehearsals/04-failed-migration.sh` | 1 minute                                                      | no              |
| 5, dump and restore                    | `scripts/dev/cutover-rehearsals/05-dump-restore.sh`     | 30 seconds                                                    | no              |
| 6, the database tier on the history    | `scripts/dev/cutover-rehearsals/06-db-tier.sh history`  | the tier, about 30 minutes; run on GitHub instead (section 6) | takes it itself |
| 7, booking to refund and a payout      | `scripts/dev/cutover-rehearsals/07-money-path.sh`       | 1 minute                                                      | takes it itself |
| 8, Asia/Kolkata against UTC            | `scripts/dev/cutover-rehearsals/08-time-zone.sh`        | 3 minutes                                                     | takes it itself |

Each writes a result file to `/tmp/fw-rehearsals` (`REH_OUT` overrides it), and
the full logs beside it. The shared helpers are in `lib.sh`; the two scenario
files (`rehearsal-7.scenario.ts`, `rehearsal-8.scenario.ts`) are run by jest
under the database tier's own guard, and are not named `*.test.ts` so the normal
test run does not pick them up.

## 2. The scratch history and the first finding

`render-scratch.ts` renders the planned migrations and then puts every sidecar
statement the plan has not placed into one extra folder,
`0_baseline_03a_unplaced`, which sorts before the guard migrations because the
append-only triggers need their functions.

**The plan lags the baseline branch.** On `feat/cutover-baseline` merged with the
tooling branch, `scripts/db/cutover-migration-plan.ts` reports 54 problems: 50
sidecar statements that land in no migration, and 4 `takes` keys that no
statement owns (`Meeting`, `PlanEndChoice`, `RegularTime`, `PlatformVideoConfig`).
All 50 are in `check-constraints.sql`: the baseline pull requests' new CHECKs and
the five append-only guards. The recommended home of each owner, by the folder that
already holds its neighbours:

| Migration                            | Owners to add to its `takes`                                                                                                                              | Statements |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `0_baseline_04_booking_guards`       | `relation:` `AvailabilityWindowCustom`, `AvailabilityWindowWeekly`, `RescheduleProposedTime`, `WindowBackupInterest`, `CancellationPolicyTier`, `PlanFaq` | 13         |
| `0_baseline_05_payment_guards`       | `relation:` `Referral`, `ReferralCode`                                                                                                                    | 4          |
| `0_baseline_07_earnings_tax_guards`  | `relation:` `OrganizationInvoiceReceipt`, `PayoutAccount`; `function:` `assert_tds_rate_append_only`                                                      | 5          |
| `0_baseline_08_organisation_guards`  | `relation:` `BillingSubscription`, `BookingUtilization`, `Membership`, `OrgAuditLog`; `function:` `assert_org_audit_log_append_only`                      | 15         |
| `0_baseline_10_support_trust_guards` | `relation:` `PlatformFeedback`, `SupportCaseEvent`; `function:` `assert_support_case_event_append_only`, `assert_moderation_action_append_only`           | 6          |
| `0_baseline_11_platform_guards`      | `relation:` `MaintenanceRemediation`, `announcements`, `ops_action_logs`; `function:` `assert_ops_action_log_append_only`                                 | 7          |

The assignments are judgment calls made from the folders' purposes, not decisions;
`BillingSubscription`, `MaintenanceRemediation` and `announcements` are the
least certain. A function must sit in the same folder as the trigger that uses it:
the `TdsRate` trigger is already placed in 07, so its function goes there too.

The effect is real, not cosmetic. Rehearsals 1, 2 and the rehearsal 9 dry run all
fail on that tree with `0_baseline_07_earnings_tax_guards failed: function
assert_tds_rate_append_only() does not exist`: the `TdsRate` trigger is placed in
migration 07, and its function is placed nowhere. The plan's own check (`planProblems`, which its unit test asserts is empty)
fails the same way. This cannot be fixed on the tooling branch, whose sidecars are
`dev`'s: a `takes` key for a table that `dev` does not have fails the plan's own
"takes a key no statement owns" test. It is fixed where the sidecars change, which
is the integration branch or the cutover pull request: place each owner above in
one of the twelve folders (the guards go with their domain), delete the four
stale keys, and the three rehearsals pass again.

## 3. Rehearsal 3: the migration gate

**What it proves.** What `prisma migrate status`, `scripts/ci/check-migrations.ts`
and `scripts/ci/migrate-gate.ts` (deploy mode and `--build`) say, and whether the
exit code is enough to act on, for each state the history can be in, and whether
`check-migrations.ts` refuses the destructive and malformed migrations it claims to.

**Result.** The full table, with every exit code and message, is produced by the
script. In summary (exit codes in brackets):

| State                                                     | `migrate status`                                     | `check-migrations.ts`                          | `migrate-gate.ts` deploy                                                                           | `--build` in `production` and `branch-deploy` | `--build` in `deploy-preview` |
| --------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------- |
| Up to date                                                | `Database schema is up to date!` (0)                 | ok (0)                                         | ok, nothing pending (0)                                                                            | builds (0)                                    | builds (0)                    |
| One migration pending                                     | `Following migration have not yet been applied:` (1) | fails only if `schema.prisma` lacks it (1)     | ok, will apply it (0)                                                                              | refuses, names it (1)                         | warns and builds (0)          |
| A pending `_contract` folder                              | as above                                             | as above                                       | refuses without the dispatch input (1); ok when it names that folder (0); refuses a wrong name (1) | refuses (1)                                   | warns (0)                     |
| A failed migration                                        | `Following migration have failed:` (1)               | fails: the shadow database cannot apply it (1) | refuses, "recorded as failed" (1)                                                                  | refuses (1)                                   | warns and builds (0)          |
| Database unreachable                                      | `P1001: Can't reach database server` (1)             | not applicable                                 | refuses with the `P1001` text (1)                                                                  | refuses (1)                                   | warns and builds (0)          |
| Database name does not exist                              | `P1003` (1)                                          | not applicable                                 | refuses (1)                                                                                        | refuses (1)                                   | warns and builds (0)          |
| Empty database, 14 pending                                | lists all pending (1)                                | ok (0)                                         | ok, will apply all (0)                                                                             | refuses (1)                                   | warns and builds (0)          |
| Non-empty, no `_prisma_migrations` (a `db push` database) | lists all pending (1)                                | ok (0)                                         | **ok, will apply all (0)**, though `migrate deploy` then fails with `P3005`                        | refuses (1)                                   | warns and builds (0)          |

A build with no `CONTEXT` refuses everywhere, as designed. With no lock file, the
deploy gate and `check-migrations.ts` fail and `--build` passes as inert.

**The history against a base ref** (the checks run on a pull request, committed on
a temporary branch): an applied folder edited fails (`was edited; add a new
migration instead`), an applied folder deleted fails (`was deleted`), and a new
folder that sorts before the newest fails. `schema.prisma` gaining a model with no
migration fails with the statement that is missing. `SHADOW_DATABASE_URL` unset
fails, and one that is not `localhost` is refused.

**What the gate refuses.** Every one of these exits 1 with its own message: `DROP
COLUMN`, `DROP TABLE`, `DROP SCHEMA`, `DROP TYPE`, `DROP FUNCTION` of a ledger
guard, `DROP OWNED`, `RENAME` (a column and an enum value), a column type change,
`SET NOT NULL`, a required column without a default, `TRUNCATE`, a `DROP` inside a
`DO` block, dynamic SQL in a `DO` block; and, for the file's shape, a file
without `BEGIN;`/`COMMIT;`, a session-level `SET`, a `CONCURRENTLY` statement beside
others, a `lock_timeout` other than 3 s, an empty file, and a trigger function
without a pinned `search_path`. The same `DROP COLUMN` in a folder whose name ends
`_contract` passes the lint. A lone `CREATE INDEX CONCURRENTLY` unwrapped passes,
as designed.

**Bad states that could slip through** (each is exit 0 or a pass):

1. `DELETE FROM "Payment";` and `UPDATE "Payment" SET …` with no `WHERE` pass
   `check-migrations.ts`. Data loss that is not DDL is invisible to it.
2. `GRANT ALL ON ALL TABLES IN SCHEMA public TO anon;` passes, which undoes the Data
   API lockdown in `0_baseline_01_data_api_lockdown`.
3. `ALTER TABLE … DISABLE TRIGGER ALL` passes, which switches off the ledger and
   refund-cap guards.
4. `ADD CONSTRAINT … CHECK` (it scans the table under the lock) and a plain
   `CREATE INDEX` pass. Both are fast on an empty database and matter later.
5. An applied migration edited on disk is invisible to `migrate status`,
   `migrate deploy` and `migrate-gate.ts`: all report up to date and exit 0. An
   applied folder deleted from disk is the same. Only the base-ref comparison in
   `check-migrations.ts` catches either, so the gate depends on CI passing a base
   (`.github/workflows/ci.yaml` does, on every event).
6. On a database built by `db push`, deploy mode of `migrate-gate.ts` says it will
   apply every migration, and `migrate deploy` then stops at `P3005` without
   writing anything. Safe, but the gate's "ok" is not a promise.
7. `migrate-gate.ts --build` in a `deploy-preview` context builds when the
   database is unreachable or failed, with a warning. This is the decided
   behaviour; a reader of a preview should know it.

None of these is fixed here. Items 1 to 4 widen what the gate calls destructive,
which changes its contract and its decision record, so they are the owner's call;
a `GRANT … TO anon` refusal and a `DELETE`/`UPDATE` without `WHERE` refusal are the
two this page recommends.

**What it cannot show.** The pooler (6543) and `DIRECT_URL` (5432) behave
differently on Supabase, and the exit codes and messages here are from Prisma
7.10.1 on a plain server.

## 4. Rehearsal 4: a migration that fails halfway

**What it proves.** What stays committed when a migration fails, with and without
the transaction wrapper the gate requires, and the exact recovery steps with
`migrate resolve`, each run.

**Result.** Four cases, each on a database that already carries the whole
history. The wording of the rows is in the script's output.

| Case                                                                                   | The failure                                                                                                               | What stayed committed                                  | Recovery that worked                                                                                                                                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A. Unwrapped: `CREATE TABLE a; CREATE TABLE b; SELECT 1/0; CREATE TABLE c`             | `P3018`, with `division by zero`                                                                                          | **`a` and `b`**: each statement committed on its own   | Undo by hand (`DROP TABLE a, b`), `migrate resolve --rolled-back`, deploy: up to date. Or finish by hand (`CREATE TABLE c`) and `migrate resolve --applied`: up to date. |
| A, the wrong move                                                                      | resolve `--rolled-back` and deploy the fixed file without undoing                                                         | `relation "rh4_a" already exists`; a second failed row | Undo by hand first.                                                                                                                                                      |
| B. The same four statements inside `BEGIN; SET LOCAL lock_timeout…; … COMMIT;`         | `Error: ERROR: current transaction is aborted, commands ignored until end of transaction block`, **no `P3018`, no cause** | **nothing**                                            | `migrate resolve --rolled-back`, fix the file, deploy: up to date.                                                                                                       |
| C. A wrapped `ALTER TABLE` while another session holds `ACCESS EXCLUSIVE` on the table | the same generic error after 3 s                                                                                          | nothing                                                | `migrate resolve --rolled-back` and deploy **the same file**: it applied once the lock was released.                                                                     |
| D. `CREATE UNIQUE INDEX CONCURRENTLY` over duplicate rows                              | `P3018`, `could not create unique index`                                                                                  | an **`INVALID` index** (`indisvalid = false`)          | Drop the index and the duplicate, `--rolled-back`, deploy. Without the drop the retry fails with `relation … already exists`.                                            |

Every case leaves one `_prisma_migrations` row per attempt: a failed row has
`finished_at` null and `applied_steps_count` 0, a rolled-back row has
`rolled_back_at` set, and the success is a new row. After a failure, `migrate
status` prints `Following migration have failed:`, `migrate deploy` prints `P3009`,
and Prisma accepts an edit to the failed file after `--rolled-back`.

**Findings.**

- The runbook said to assume statements committed "until the rehearsal proves
  otherwise". It does now: a wrapped file, the only shape the gate lets through,
  commits nothing; an unwrapped file commits statement by statement, which settles
  the reported per-statement commit.
- **A wrapped migration hides its own error.** Prisma records the failure on the
  connection the failed transaction left aborted, so it prints the generic message
  instead of the failing statement's. The runbook's "the error is `P3018`" is true
  only of an unwrapped file. The cause is in the database's own log, or in a
  `psql -v ON_ERROR_STOP=1 -f` replay of the file. The runbook's section "When a
  migration fails" is rewritten from this rehearsal.
- `check-migrations.ts` refuses the unwrapped file of case A.

**What it cannot show.** A failure on Supabase's pooler or direct connection (the
messages above are from a plain server), and a failure that kills the connection
mid-transaction.

## 5. Rehearsal 5: dump and restore

**What it proves.** That `pg_dump -Fc` of a seeded database restores into a fresh
server with the same rows and the same catalog, and what a dump does not carry. This
is the manual backup step 9 of the runbook takes of today's project, before it is wiped to become production.

**Result.** The source was built by `migrate deploy` (about 1 s) and seeded with
the repository's own seed in small mode (about 6 s): 188 tables, 89 non-empty,
about 12,000 rows, 31 MB. The dump took 0.2 s and the archive is 1.4 MB, 1,816
entries. Restores took under 1 s.

| Target                                                       | Result                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh server with `anon`, `authenticated` and `service_role` | exit 0, 0 errors. Row counts and a content hash per table equal on all 188 tables. The full catalog (every schema, grants included) has 0 differences, `btree_gist` is back in `extensions`, and `migrate status` on the restore says up to date. A parallel restore (`-j 2`) is as good. |
| Fresh server **without** the roles                           | exit 1, 1 error: `role "authenticated" does not exist`. Everything else restores, but the explicit grant is lost.                                                                                                                                                                         |
| `pg_restore --create`                                        | The database-level setting (the UTC time zone) comes back.                                                                                                                                                                                                                                |

**Lost by the dump, in every case** (so the restore step must do each):

- **Roles and their settings.** The archive holds no role. `pg_dumpall
--globals-only` does, and an `ALTER ROLE … SET` (here `statement_timeout`) is
  lost without it.
- **Database-level settings.** `ALTER DATABASE … SET timezone TO 'UTC'` is not in
  a plain `pg_dump -Fc`: the restored database read `Asia/Kolkata`, the default
  of the server it was restored into, and 80 of 188 tables then hash differently
  in a session that uses that default, because a `timestamptz` renders in the
  session's zone. Restoring with `--create` carried the setting. So either
  restore with `--create` or run the UTC statement again (runbook step 6).
- **Grants to a role the target lacks.** Lost silently apart from the one error.
- **Owner-only ACLs.** A table whose ACL was an explicit owner entry (after a
  `REVOKE` from `anon`) is restored with the default ACL. Semantically equal; the
  comparison treats the two as the same.

**What it cannot show.** The restore into a Supabase project (its default
privileges, the extensions available, `pg_restore` over the pooler), the size and
time of the real database, and `pg_dump` run against Supabase from outside it.

## 6. Rehearsal 6: the database tier on the history

**What it proves.** That the tier's tests pass on a database built by
`migrate deploy`, with the same tests CI runs on the `db push` plus sidecars build.

**Result: run on GitHub, 11 December 2026, not locally.** The run is long (about
15 minutes on GitHub, more than 25 on a laptop) and holds the local heavy lock for its
whole length, so the local script was stopped twice, and the run was done on GitHub
instead (below). The history build passed all but two tests, and both failures are
differences the migrations are expected to make:

|        | Integration branch, built with `db push` and the sidecars | Scratch branch, built with `migrate deploy` |
| ------ | --------------------------------------------------------- | ------------------------------------------- |
| Suites | 222 of 222 passed                                         | 222 of 224 passed                           |
| Tests  | 1,568 of 1,568 passed                                     | 1,585 of 1,587 passed                       |

The scratch branch has two more suites and 19 more tests because it carries the
tooling branch's own database tests, which the integration branch does not yet have.

The two failures:

1. **`session-time-zone.db.test.ts`, "runs in UTC on a database whose own setting is
   UTC".** The database-level UTC setting is `database-settings.sql`, which the plan
   deliberately leaves out of the migrations (the owner's step, runbook step 6), so
   the migration-built database has none. After the cutover, the CI job that builds
   the tier's database from the migrations needs one more step,
   `ALTER DATABASE ci SET timezone TO 'UTC'`, or the test must read the server
   default instead.
2. **`rehearsal-9-checks.db.test.ts`, "reads btree_gist in public as not yet
   moved".** The test builds the old way and expects the extension in `public`;
   the history already carries the hand edit that puts it in `extensions`. It is
   rewritten when the hand edit lands (runbook step 5).

Alongside, on the same scratch branch the plan's own unit test
(`cutover-migration-plan.test.ts`) fails, which is problem 1 in section 9, and the
three guarded steps (sidecar guard and rehearsals 1, 2 and 9's dry run) were
allowed to fail so that the tier could run.

**How to run it.** Two ways, the second preferred:

- **Locally**, `06-db-tier.sh history` builds database `ci` on a throwaway cluster
  with `migrate deploy`, runs `scripts/ci/check-db-sidecars.ts` against it, then
  runs `jest -c jest.db.config.ts --maxWorkers=1 --coverage=false` with a clean
  environment (`TZ=UTC`, `CI=true`, a dummy auth secret and only the two database
  URLs), under the heavy lock.
- **On GitHub, without the local lock (what was done).** On the scratch branch, `ci.yaml` is
  edited in three places: the step "Push schema + sidecars" runs
  `prisma migrate deploy` instead of `db push` and the sidecars, and the sidecar
  guard and the two cutover-rehearsal steps get `continue-on-error: true` so a
  known failure (section 2) does not stop the job before the tier. Dispatch it by
  hand with `gh workflow run ci.yaml --ref <the wip branch>`. The comparison is a
  dispatch of the same workflow on the integration branch itself, which builds with
  `db push` and the sidecars. Neither branch is ever a pull request.

## 7. Rehearsal 7: a booking to a refund, and a payout

**What it proves.** That the money path runs on a database the migrations built,
and the ledger balances.

**Result** (2 of 2 tests passed; the two scenarios are in
`rehearsal-7.scenario.ts`). The vendors are stubbed at their edges: the gateway's
refund call, RazorpayX's payout call, the Redis booking lock (granted at once;
Redis is not part of the migration) and chat channels.

- **Booking to refund.** A consultation of ₹1,000 (100,000 paise) with a pending
  payment is captured through `handlePaymentSuccess`. The capture posts one
  `BOOKING` ledger transaction: debits 100,000 (`GATEWAY_CLEARING`), credits
  100,000 (`EXPERT_PAYABLE` and `PLATFORM_FEE`). The learner then cancels through
  the real route, with six days' notice: 200, `refundPct` 100, the real
  `refundBookingPayment` and `refundPayment` run, one gateway call, one `Refund` row
  `SUCCEEDED` for 100,000, and a `REFUND` ledger transaction of 100,000 each way
  that reverses the booking. The expert's earning ends `REFUNDED`.
- **Payout.** A second captured booking: its earning (₹800 share) is set `READY`
  past its hold, which is a shortcut: the hold is a product wait, not a database
  fact. `createPayoutBatch` mints the payout, `processPayoutById` sends it
  (one stubbed bank call; net 75,000 after TDS), and the webhook handler with
  `COMPLETED` settles it. The payout ends `COMPLETED`, the earning `PAID`, and a
  `PAYOUT` ledger transaction of 80,000 each way moves `EXPERT_PAYABLE` to `CASH`
  and `TDS_PAYABLE`.
- **The ledger.** After both: 3 transactions and 9 entries; no transaction with
  debits different from credits; total debits minus total credits 0. The balance
  trigger refuses an unbalanced posting (`unbalanced by 100 paise`), and an `UPDATE`
  on a ledger entry is refused (`is immutable`), so the sidecar triggers work on the
  migration-built database.

**Which path ran.** The database tier mocks the refund front door in its setup
(`__tests__/db/setup.ts`) and its helper writes `Refund` rows with no ledger posting,
so no existing database test covers capture, refund and ledger together. This
rehearsal un-mocks it for its own file.

**What it cannot show.** The real gateway and bank: signatures, the idempotency
keys' behaviour at the vendor, and webhook ordering. The Redis locks.

## 8. Rehearsal 8: Asia/Kolkata against UTC

**What it proves.** Which answers change when the session zone is
`Asia/Kolkata` rather than UTC, and whether the application can ever open such a
session.

**How.** On a migration-built, seeded database, `rehearsal-8.scenario.ts` runs the
same reads and writes through the application's own Prisma client, three times: the
pool's start-up zone swapped to UTC, swapped to `Asia/Kolkata` (the only way to reach
that zone, since the pool refuses it), and the real pool with the database and the
role both defaulting to `Asia/Kolkata`.

**Result.** The answers that differ, UTC against Asia/Kolkata:

| Answer                                                                                              | UTC                                   | Asia/Kolkata                                                                               |
| --------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------ |
| `now()`-free SQL on a fixed instant: `::date`, `date_trunc('day', …)`, `to_char`, the rendered text | `2026-12-02`, `…00:00:00+00`, `20:00` | `2026-12-03`, `…00:00:00+05:30`, `01:30`                                                   |
| A `Date` bound as a parameter, read back as epoch seconds minus the instant                         | 0                                     | **−19,800**                                                                                |
| A row written through Prisma with a `Date`: its stored epoch minus the instant                      | 0                                     | **−19,800** (read back through Prisma in the same session it looks correct)                |
| The `createdAt` of seeded rows, read through Prisma                                                 | `02:41`                               | `08:11`: five and a half hours late, because the adapter relabels every offset as `+00:00` |

The answers that do **not** differ: `readPendingAges`, `readJobRunMetrics`,
`getConsultantMonthlyEarnings`, `getOrgAnalytics` and the `demand` view all return
identical results in both sessions. They are the readers rewritten to compare epoch
seconds (`lib/db/sql-instants.ts`).

**Can the code reach it?** No, by one function. With the database and the role both
defaulting to `Asia/Kolkata`, the application's pool still opens a UTC session,
because `utcPoolConfig` adds `-c timezone=UTC` as the last start-up option; and a
`DATABASE_URL` that asks for another zone in its `options` is refused. The shared
client is the only connection to the database in application code: the other
`new Pool` and `new Client` uses are the rehearsal and schema-check tools, which
read the catalog, not instants. The setting that matters is therefore not the
application's, it is every other way in: the Supabase SQL editor, `psql`, a dump
restored without `--create` (rehearsal 5) and any future scheduled SQL job. Those
read `timestamptz` in the database default, which is why the UTC statement of
runbook step 6 stays.

**Where a zone-sensitive expression could hide.** In the migration-built catalog,
one object of 2,150 in `public` (views, functions, constraints, defaults, indexes)
matches `date_trunc`, `::date`, `current_date`, `to_char`, `extract(`, `at time
zone`, `::time`, `::timestamp`, `localtimestamp` or `timezone(`, and it is
`uuidv7()`, which reads the epoch, which does not depend on the zone. In the
source, the only SQL with those constructs is `lib/db/sql-instants.ts` (epoch
reads and a fixed `Asia/Kolkata` conversion) and `prisma/sql/uuidv7.sql`.

**What it cannot show.** The Supabase pooler's own time zone handling and the
project's default zone.

## 9. Problems found

1. **The sidecar plan lags the baseline branch** (section 2): 50 unplaced
   statements and 4 stale keys. Rehearsals 1, 2, 9 (dry run) and the plan's tests
   fail on the integration branch until placed. Fix in the cutover pull request.
2. **A wrapped migration's failure hides its cause** (section 4). The runbook is
   fixed in this pull request.
3. **The gate lets a set of risky statements pass** (section 3, items 1 to 4), and
   a disk edit or deletion of an applied migration is invisible to Prisma itself
   (item 5). Not changed here: they widen the gate's contract.
4. **The gate's deploy mode says "ok" on a `db push` database** (item 6).
5. **The database tier mocks the refund door**, so no existing test runs capture,
   refund and ledger together (section 7). The scenario here is the only one.
6. **A dump does not carry roles, role settings or the database time zone**
   (section 5).
7. **The scenario for rehearsal 8 has to evict the shared client** from
   `globalThis.prisma`, because `lib/prisma.ts` reuses it outside production and the
   tier's setup builds it first. Anyone writing another test of a non-UTC pool needs
   the same step.

## 10. What cannot be rehearsed on this machine, and what to repeat

Not rehearsable here: anything on a Supabase project (rehearsal 9, the pooler, the
Data API grants, the extensions the project offers, the default time zone, `pg_dump`
and `pg_restore` over the network, IPv6 and the session pooler), the real
Razorpay and RazorpayX (signatures, idempotency, ordering), Redis, Stream, Netlify
and `db-migrate.yml` end to end (the environments, the approval gate and the build
hook), and any measure of the real data's size and timing.

To repeat on the final migrations, after the plan places every sidecar statement
and the baseline pull requests have all landed:

1. `baseline.sh` on a fresh scratch worktree, then rehearsals 1 and 2
   (`01-02-native.sh`), which must be clean again.
2. Rehearsal 3 in full, in particular the state table; and rehearsal 4, on every
   Prisma bump.
3. Rehearsal 5 with the real seed size.
4. Rehearsal 6 on the final head, against a CI run of the same head.
5. Rehearsals 7 and 8 whenever the money path, the ledger, the pool or a time
   reader changes.

## Deprecated & Superseded Approaches

- **Docker for the throwaway server.** `scripts/dev/cutover-rehearsal.sh` still
  starts a `postgres:17` container for rehearsals 1, 2 and 9. The scripts here use
  a native cluster because the machine that ran them has no Docker running.
- **A second, old-way run of the whole tier as the control for rehearsal 6.** It
  was dropped: CI runs that build on every pull request, so a CI run of the same
  head is the comparison, and a second local run would hold the heavy lock for no
  new information.
- **Running the scratch history on a real branch.** A migrations folder generated
  now would go stale with every schema change that is still to land, so the
  scripts regenerate it, refuse to do so outside `wip/*`, and nothing is committed
  to a pull request.
