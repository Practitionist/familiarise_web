# Runbook: the cutover to versioned migrations

This is the ordered checklist this repository followed to stop using
`prisma db push` and start using Prisma Migrate. **It is done, and kept as
history**: dev moved on 11 and 12 December 2026, production on 12 December, and
step 12 removed the push tooling the same day. The one part still in use is
"When a migration fails" at the end. The cutover-only scripts it names (the
history generator, the rehearsal 1, 2 and 9 runners) were deleted after it ran;
git history holds them. Steps marked **[O]** were owner-only, because every one
of them writes to or configures a database project (root `AGENTS.md`
section 2.3).

**What changed from the plan.** Production did not keep today's project. After
the proven backup and the wipe, the owner had the old `familiarise` project
deleted, and a new project, `familiarise-prod` (Postgres 17.12, Mumbai, UTC),
was built by `db-migrate.yml` from `prod` (16 migrations). No site-password fence
was used: there were no real users, and payments were in test mode. The
reference data loaded was the TDS rates, the cancellation policy and the first
admin (`scripts/bootstrap-admin.ts`). Supabase Pro waits for go-live, and the
Data API is off on both projects. A new project has a new ref, keys and pooler
host, so every setting that named the old one moved: lesson 13 in
`docs/prisma/09-cutover-lessons.md`. The record is the "What actually happened"
section of `docs/decisions/2026-12-11-production-is-todays-project.md`. The decision and the freeze table behind it are in
`docs/prisma/02-schema-freeze-and-migration-cutover.md`; this file is the
operational order.

## The checklist

The plan is a rebuild, not an in-place baseline (owner decision, 11 December
2026, which replaced the decisions of 7 and 8 December): today's project,
`familiarise`, becomes **production**, wiped, upgraded from Postgres 15 to 17
while empty and built by `migrate deploy`; `familiarise-e2e` (already Postgres
17, test data only) is reset, built from the same history and seeded as **dev
and previews**, renamed `familiarise-dev`. Dev goes first, and production is not
touched until dev is healthy and the owner says go. Nothing is marked applied by
hand. The reasons and the rejected alternatives are in
`docs/decisions/2026-12-11-production-is-todays-project.md`; the full steps,
the environment table and the verification are in
`docs/deployment/db-split-plan.md`.

1. **Sign the baseline calls. [O]** The owner accepts or rejects each drop, add,
   rename and type change in `docs/prisma/03-baseline-changes-overview.md` to
   `docs/prisma/06-baseline-accepted-items.md` (they supersede the freeze table in
   section 9 of `docs/prisma/02-schema-freeze-and-migration-cutover.md` where they
   differ).
2. **Land the shape changes on the integration branch.** Every baseline pull
   request squash-merges, after review and CI, into the long-lived
   `feat/cutover-baseline` branch (the sub-pull-request pattern of
   `feature/enterprise`). Its previews and tests point at a throwaway or local
   Postgres 17, never at a shared project. There is no `db push` window.
3. **Rehearse in a scratch container.** Never against a project.
   - Rehearsals 1 and 2 are scripted, and CI runs them on every database pull
     request: build the history from empty (timed), build the old way (schema
     SQL plus every sidecar, no `db push`), and diff the two catalogs against
     the cutover rehearsal allowlist; the two must be identical
     apart from the allowlist. They ran locally from a script that started and
     removed a `postgres:17` container in UTC (deleted after the cutover). The expected last line is
     `catalog diff: 0 unexpected, 3 allowed, 0 stale allowlist entries`, and
     the `cutover-rehearsal:` line gives the build time
     (`docs/prisma/07-sidecars-to-migrations-plan.md`, section 8).
   - Atomicity test (done, rehearsal 4 in `docs/prisma/08-cutover-rehearsals.md`):
     an unwrapped file commits each statement on its own, and the same file
     wrapped in `BEGIN;` and `COMMIT;` commits nothing when any statement fails.
     Re-run it on every Prisma bump with
     `scripts/dev/cutover-rehearsals/04-failed-migration.sh`.
   - `SET` versus `SET LOCAL` test: apply a migration that sets `lock_timeout`
     each way and read the setting from a second statement in the same file.
   - Partial-index test: declare one partial unique index in the schema and see
     whether `migrate diff` stays clean (`sidecars-as-migrations.md`).
   - `@ignore` test: see how Migrate treats an `@ignore`d column
     (`expand-contract.md`).
   - CI gate test: record the `migrate status` output for a pending-only history,
     a failed one and an unreachable database, and run `check-migrations.ts` and
     `migrate-gate.ts` (both modes) against them (`ci-migrations.md`). The
     2026-12-08 run is recorded in
     `docs/decisions/2026-12-08-migration-cutover-tooling.md`.
4. **Pin the Prisma version; the guards are already built.** `prisma` and every
   `@prisma/*` package are pinned exactly to 7.10.1 in `package.json`.
   `scripts/ci/check-migrations.ts`, `scripts/ci/migrate-gate.ts` and
   `.github/workflows/db-migrate.yml` are on `dev`; the gate and the workflow
   refuse a checkout without `prisma/migrations/migration_lock.toml` (`ci-migrations.md`). Re-run
   this rehearsal on every Prisma bump.
5. **Generate `0_baseline` plus `migration_lock.toml`, and fold the sidecars into
   idempotent migrations.** One command writes all fourteen migrations and the
   lock file from `prisma/schema.prisma` and `prisma/sql/`
   (`docs/prisma/07-sidecars-to-migrations-plan.md`, section 6). It was run,
   its output is frozen, and the generator was deleted after the cutover: a schema-bearing pull request adds its own migration. Twelve
   `0_baseline_NN_*` domain migrations follow the baseline (decided 2026-12-08;
   one object per migration and one combined file were rejected), and
   `0_baseline_13_row_level_security` turns on row-level security, with no
   policy, on every table. Each file is
   `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`, and every trigger function
   pins `search_path`; `check-migrations.ts` fails the pull request otherwise.
   The refund-cap trigger carries its tightened body from the first migration.
   `btree_gist` is in the `extensions` schema; rehearsal 9 on the reset
   `familiarise-e2e` project must confirm that both exclusion constraints still
   resolve (decided 2026-12-08; keeping it in `public` was rejected; the owner's
   steps are in "Rehearsal 9" below).
6. **Set UTC on a project before any traffic. [O]** It runs once per project, at
   that project's turn: dev in step 7, production in step 9. Run
   `ALTER DATABASE postgres SET timezone TO 'UTC';`, then the three read-only
   checks: the database setting (`pg_db_role_setting` for the database), the
   connecting role's own setting (`ALTER ROLE … SET timezone`, which must be
   absent or UTC), and `SHOW timezone` on a fresh session through the pooler.
   Record the three readings. This stays an owner statement, not a migration
   (decided 2026-12-08): it needs database-owner rights and must hold before
   traffic. A migration with a gate exception was rejected. Which seed phases
   production needs as reference data is an owner decision recorded in the
   launch tracker.
7. **Dev first. [O]** Production is untouched throughout.
   1. Switch every local `.env`, the repository-level CI secrets and the Supabase
      MCP configuration to `familiarise-dev`, first of all, because today's
      strings are production's. Nobody runs a seed, a push or a data script
      until that is done.
   2. Reset `familiarise-e2e` (every table and every storage file), run
      rehearsal 9 on it ("Rehearsal 9" below) and read a `PASS`.
   3. Reset it again. A pass leaves the tables built but no `_prisma_migrations`
      row, so `migrate deploy` would fail on tables that already exist.
   4. Rename it `familiarise-dev`, switch its Data API off, create its buckets,
      and point the Netlify deploy-preview and branch-deploy contexts at it.
   5. Set UTC (step 6).
   6. Create the two GitHub environments (step 9 lists their contents), merge
      `feat/cutover-baseline` into `dev`, dispatch `db-migrate.yml` from `dev`
      and approve it, then seed with `npm run db:seed` and `SEED_TARGET_CONFIRM`
      set to the dev host (`docs/deployment/db-split-plan.md`, phase 1).
      Dev is healthy when `migrate status` is up to date, `check-db-sidecars.ts`
      passes, UTC reads on both connection strings and a preview books a session.
   7. Empty `LEDGER_FINDINGS_BASELINE` in
      `scripts/reconcile/ledger-findings-baseline.ts` in the cutover merge: its
      entries name payments of the old database, none of which exists after the
      rebuild (`docs/decisions/2026-12-08-uuidv7-row-ids.md`).

   Until a project is rebuilt, never apply the baseline's sidecars to it: their
   functions take `uuid` ids, and its id columns are `text`.

8. **Regenerate the mobile backend's Prisma schema. [O]** The mobile repository
   declares the same database in its own `backend/prisma/schema.prisma`. In the
   same window, regenerate it from the baseline (`prisma db pull` against the dev
   project, or a copy of `prisma/schema.prisma`), signalled through #3156, the
   tracking issue `familiarise_mobile#231` and the old-to-new names in
   `docs/api/wire-change-ledger.md`. Until it is regenerated,
   the mobile backend's reads of any renamed or dropped column fail.
9. **Production, only when dev is healthy and the owner says go. [O]** (Run on
   12 December 2026 with the changes listed at the top: a new project instead
   of the wiped one, no fence, Pro deferred.) The
   steps are in `docs/deployment/db-split-plan.md`, phase 2. In order:
   upgrade the Supabase organisation to the Pro plan; **fence the whole site**
   ("The production fence" below), because a sign-up after the backup would be
   lost and one after the rebuild would be a row nobody expects; check that no
   other session is connected, back up `familiarise` with `pg_dump` and prove the
   backup restores; wipe the
   database and the test files in storage (**the point of no return**: before
   it nothing in production has changed, after it the way back is restoring the
   proven backup and redeploying the previous build); remove the `pgjwt`
   extension and upgrade 15 to 17 in place while the project is empty; set UTC
   (step 6); check that the Data API is still off; merge `dev` into `prod` and dispatch
   `db-migrate.yml` from `prod`; load the reference data the owner picked, with
   the first `ADMIN` account; publish maintenance again (the wipe deleted its
   `MaintenanceWindow` row, and the fence is what holds the site until then);
   release, with the mobile backend's schema (step 8) in the same window; run
   Gate 1 behind the fence; **only then** take the fence down and switch
   maintenance off. The `database-production` environment
   (deployment branch `prod`) and `database-dev` (deployment branch `dev`) each
   have the owner as required reviewer and their own secrets `DIRECT_URL` (that
   project's session pooler, port 5432) and `NETLIFY_BUILD_HOOK_URL` (that
   branch's Netlify build hook), and the variable `DATABASE_PROJECT_REF` (that
   project's ref); never set the variable at repository level. The workflow runs
   `migrate deploy`, `migrate status`, `check-db-sidecars.ts` and the `prod`
   build hook (`ci-migrations.md`). Gate 1's queries are in
   `docs/finance/70-operations/07-go-live-checklist.md`: production held the
   test rows, so each must return nothing.
10. **The Netlify ordering is decided.** Once the lock file exists, the
    `production` and `branch-deploy` builds refuse to run while a migration is
    pending, and a `deploy-preview` warns and builds (`migrate-gate.ts --build`);
    `db-migrate.yml` fires the build hook after a deploy. `DIRECT_URL` must be
    set in every Netlify context's build environment: production at
    `familiarise-prod`, the others at `familiarise-dev`.
11. **Merge the integration branch, then flip the environments. [O]** One
    reviewed pull request merges `feat/cutover-baseline` into `dev` (step 7), and
    `dev` is merged into `prod` for the release (step 9). Production moved to the
    new project `familiarise-prod`, so its Netlify context, keys and buckets
    changed too (lesson 13 in `docs/prisma/09-cutover-lessons.md`). Previews,
    local and CI move to the dev project in step 7, per the table in
    `docs/deployment/db-split-plan.md`.
12. **Remove `db:push` and rewrite the rules. (Done, 12 December 2026.)** The
    push scripts, the sidecar replay, the push preflight, the cutover-only
    tooling and the two push-era gates were deleted; the object check now reads
    the migration history; `npm run db:migrate:dev` runs `migrate dev` against a
    local database only; root `AGENTS.md` section 2.3, `prisma/AGENTS.md` and
    `this-repo.md` describe the new normal.
13. **Run the first contract rehearsal.** Use the Referral contract in
    `expand-contract.md` as the first real destructive change.

## The production fence

The fence keeps every public writer out of production from before the final
backup until Gate 1 has passed. It is **(planned)** and every step is **[O]**.
Production has only test traffic today (Razorpay test keys, no customers), so a
fenced hour costs nobody a booking.

It is built at the host because nothing in the application can hold:

- `lib/maintenance-edge.ts` lets `/api/auth/` and the webhooks through even when
  OFFLINE, so a sign-up still writes.
- The maintenance window is a database row, and the wipe deletes it.
- Every old production deploy keeps a permanent URL whose functions still reach
  production's database, and only the host can close those.

### Put the fence up (before the backup)

1. **Check that the job fleet is paused.** The Redis key
   `ops:active_cron_platform` must read `paused-prelaunch`. The ticker runs when
   it cannot read the key, so this is not enough by itself; the password also
   refuses the ticker's calls.
2. **Pause the site monitors.** In Better Stack pause the two HTTP monitors
   (`familiarisenow.com` and `familiarisenow.com/api/health`), and in Sentry the
   uptime monitor. Each would page on the password.
3. **Set the password.** In the Netlify project's Password Protection settings,
   set a basic password and choose **Protect all deploys**. Never choose the
   non-production option: it leaves production open. A basic password for the
   whole site is included in every Netlify Pro plan. Keep the password in the
   owner's password manager and give it only to the operators.
4. **Close the two doors Netlify does not guard.** Switch `familiarise`'s Data
   API off in Supabase, and stop the mobile backend, which opens its own
   connection to the database.
5. **Prove it, without the password.** Every line must start with `401`. Netlify's
   page does not say whether the password covers functions, so anything else
   means stop.

   ```sh
   SITE=https://familiarisenow.com
   OLD=https://<previous production deploy id>--<site name>.netlify.app
   code() { curl -s -o /dev/null -w "%{http_code} $*\n" "$@"; }
   code "$SITE/"
   code "$SITE/api/health"
   code -X POST -H 'content-type: application/json' -d '{}' "$SITE/api/auth/sign-up/email"
   code -X POST "$SITE/api/webhooks/razorpay"
   code "$SITE/.netlify/functions/recording-transfer-background"
   code "$OLD/api/health"
   code https://dev.familiarisenow.com/
   ```

   Then open the site in a browser, type the password, and check that it loads:
   that is the operators' way in. `db-migrate.yml`, the Netlify build hook and
   the builds do not go through the site, so they keep working.

6. **Wait 15 minutes**, the longest a background function that was already
   running can take.
7. **Check that no other session is connected.** Read-only, over the direct
   connection, before the dump and again after it. It must return no row:

   ```sql
   SELECT pid, usename, application_name, client_addr, state, backend_start
   FROM pg_stat_activity
   WHERE datname = current_database()
     AND backend_type = 'client backend'
     AND pid <> pg_backend_pid()
     AND usename NOT LIKE 'supabase%'
   ORDER BY backend_start;
   ```

   `supabase%` is Supabase's own services. A `postgres` row named `Supavisor`
   is the pooler holding one of the app's connections idle: wait, and if it
   stays, restart the project in the dashboard and run the query again. An
   `authenticator` row means that the Data API is still on. Any other row is a
   person or a program to find first.

Rehearse steps 3 and 5 once on an ordinary day before the cutover. The password
covers the whole site, production included, so take it off again afterwards.

### What fails while the fence is up

| Caller              | Route                         | What it sees | Does it retry?                                                                                                                                       | After the fence                                                                                  |
| ------------------- | ----------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Razorpay, RazorpayX | `POST /api/webhooks/razorpay` | 401          | Yes, with growing gaps for 24 hours from the event. A webhook that fails for 24 hours is switched off, and Razorpay emails the alert address.        | If it was switched off, enable it in the Razorpay dashboard. Keep the fence under 24 hours.      |
| Resend              | `POST /api/webhooks/resend`   | 401          | Yes: after 5 seconds, 5 minutes, 30 minutes, 2 hours, 5 hours, 10 hours and 10 hours. An endpoint that keeps failing is switched off, with an email. | If it was switched off, enable it in the Resend dashboard, where a message can also be replayed. |
| Stream              | `POST /api/stream/webhooks`   | 401          | **No.** Stream retries only 408, 429, 5xx and network errors. The event is lost.                                                                     | Nothing: a lost event is about a test call whose rows the wipe removed.                          |
| Site monitors       | `/`, `/api/health`            | 401          | They page, so step 2 pauses them.                                                                                                                    | Unpause them.                                                                                    |

Novu sends this site no webhook, the repository has no Stripe receiver, and a
visitor who signs in with a social account meets the password prompt. A
Razorpay or Resend retry that lands after the fence comes down may name a row the
wipe removed. It is test traffic, and it is why Gate 1's queries run once more
immediately before the live keys.

### Open the site again (after Gate 1)

1. Gate 1's queries have passed on the rebuilt database, and the rest of
   "Verification, phase 2" in `docs/deployment/db-split-plan.md` that runs behind
   the fence has too.
2. Turn the Netlify password protection off. Run step 5's commands again: the
   first two now answer 200, or the maintenance page while maintenance is on.
   Leave the Data API off for good.
3. Enable any webhook a vendor switched off, and unpause the monitors.
4. Switch maintenance off.

Sources, read on 11 December 2026:
[Netlify password protection](https://docs.netlify.com/manage/security/secure-access-to-sites/site-protection/),
[Razorpay webhooks](https://razorpay.com/docs/webhooks/best-practices.md),
[Stream webhooks](https://getstream.io/video/docs/api/webhooks/overview/),
[Resend retries](https://resend.com/docs/webhooks/retries-and-replays).

## Rehearsal 9: the reset `familiarise-e2e` project

Rehearsal 9 builds the baseline on an empty Supabase project and checks what
only Supabase has: its roles, the Data API lockdown, `btree_gist` in
`extensions`, the pinned `search_path`, UTC and the transaction pooler. Its
target is `familiarise-e2e`, reset to empty, which becomes the dev project
(step 7); it is no longer a throwaway project. An agent prepared the script
(deleted after the cutover); every step below that touches Supabase
is **[O]**. The script refuses today's project, which becomes production
(`DENIED_PROJECT_REFS`), and any project that already holds a relation. What it
checks is in `docs/prisma/07-sidecars-to-migrations-plan.md`, section 9.

1. **Reset the project. [O]** Remove every object the application created in
   `public` in `familiarise-e2e` (tables, views, sequences, functions and enum
   types, not the schema itself) and every file in its storage buckets, so that
   `public` holds no relation and no leftover enum type blocks the build. Nothing
   else in the project is touched, and nothing in today's project, which becomes
   production, is touched at all.
2. **Check the project. [O]** In the dashboard, PostgreSQL version **17**
   (the project reports 17.12), region **Mumbai (ap-south-1)**, and leave the
   Data API **on**: the lockdown is part of what is being tested. It is
   switched off after a pass (step 8 below).
3. **Copy the project ref. [O]** Project Settings, General, Reference ID: twenty
   lowercase letters, also in the dashboard URL. It must be the dev project's
   ref, never production's: the script refuses that one in any variable.
4. **Run the UTC statement. [O]** In the SQL editor, once:
   `ALTER DATABASE postgres SET timezone TO 'UTC';` The script reads it back
   and never runs it (step 6 of the checklist).
5. **Copy the connection strings. [O]** Click Connect. You need two:
   - the **Direct connection**
     (`postgresql://postgres:[PASSWORD]@db.<ref>.supabase.co:5432/postgres`).
     Free projects answer it over IPv6 only; on a network without IPv6 use the
     **Session pooler** string instead (`postgres.<ref>@aws-...pooler.supabase.com:5432`).
   - the **Transaction pooler**
     (`postgres.<ref>@aws-...pooler.supabase.com:6543`).
     Put the password into both. Use a password of letters and digits, or
     percent-encode it. Optionally copy the project's `anon` or publishable key
     (Project Settings, API Keys) to add the over-HTTP Data API check.
6. **Run the script. [O]** From the cutover-tooling branch, with Docker running
   (a local `postgres:17` is the old-way reference). Set the variables in this
   shell only, never in `.env`:

   ```sh
   export REHEARSAL_SUPABASE_PROJECT_REF='<ref>'
   export REHEARSAL_SUPABASE_URL='postgresql://postgres:<password>@db.<ref>.supabase.co:5432/postgres'
   export REHEARSAL_SUPABASE_POOLER_URL='postgresql://postgres.<ref>:<password>@aws-0-ap-south-1.pooler.supabase.com:6543/postgres'
   export REHEARSAL_SUPABASE_ANON_KEY='<optional>'
   scripts/dev/cutover-rehearsal.sh --supabase /tmp/rehearsal-9.log
   ```

   The local rehearsal builds the 13 files in under a second, so the network
   dominates the time. The report is `/tmp/rehearsal-9-report.md`
   (`REHEARSAL_REPORT` overrides it); it holds the project ref and no password.
   If the build fails partway, the project is no longer empty and the script
   refuses a second run on it: reset the project again (step 1) and re-run.

7. **Read the result.** The first line is `# Rehearsal 9: PASS` or `FAIL`; the
   exit status matches. A passing run reads, in shape (these are the expected
   lines, not yet measured):

   ```text
   # Rehearsal 9: PASS
   - Migrations applied: 14 (`0_baseline` plus 13 rendered), a few seconds
   - Hand edits applied: 0_baseline_02_extensions: btree_gist in the extensions schema
   | server version | PASS | PostgreSQL 17.x |
   | roles | PASS | anon, authenticated, postgres, service_role |
   | Data API grants (catalog) | PASS | anon: 0 of 188 tables, 0 sequences, 0 function grants held; authenticated: ... |
   | anon reads Payment | PASS | permission denied (42501) |        (INFO "skipped" if postgres cannot SET ROLE)
   | Data API over HTTP with the anon key | PASS | GET /rest/v1/Payment answered 401 or 404 |   (INFO when the key is unset)
   | row-level security | PASS | on for all 187 tables, with no policy |
   | extensions and their schemas | PASS | btree_gist in extensions, ... |
   | exclusion constraints resolve their operators | PASS | ...gist_uuid_ops in extensions... |
   | occurrence_no_confirmed_overlap refuses an overlap | PASS | 5 inserts behaved ... |
   | program_assignment_no_active_overlap refuses an overlap | PASS | 5 inserts behaved ... |
   | functions pin search_path | PASS | 25 functions, all pinned to: search_path=public, pg_temp |
   | time zone: database setting | PASS | timezone=UTC |
   | pooler: ... (four rows) and Prisma query and $transaction | PASS | ... |
   0 unexpected, 2 allowed, 0 stale allowlist entries.
   ```

   One row is expected to read INFO: "Data API function execute (PUBLIC
   default)" lists public functions `anon` can still call, because the lockdown
   revokes from `anon` and `authenticated` but not from `PUBLIC`. Send the report
   back whole; do not edit it.

8. **Reset again, then keep the project. [O]** A pass leaves the tables built and
   no `_prisma_migrations` row (the script applies the rendered SQL with plain
   queries), so `migrate deploy` on it would fail on tables that already exist.
   Reset the project once more, the same way (step 1), rename it `familiarise-dev`, switch its Data
   API off, and `unset` the four variables. Nothing was written outside the
   project. Step 7 builds it through `db-migrate.yml`.
9. **After a PASS,** `btree_gist` in `extensions` is confirmed. After a FAIL on the
   extension rows, the history would have gone back to `public`. It passed on
   11 December 2026 on the new `familiarise-dev`.

## When a migration fails

Rehearsed on 11 December 2026 (`docs/prisma/08-cutover-rehearsals.md`, rehearsal
4). `migrate deploy` stops on the first failure, records the migration as failed
(a `_prisma_migrations` row with no `finished_at`), and every later
`migrate deploy` then refuses with `P3009`. Do not re-run `migrate deploy`
hoping it passes.

1. Run `npx prisma migrate status` and note the failed migration's name.
2. Find the cause. A file in the gate's shape (`BEGIN; … COMMIT;`) does **not**
   report it: Prisma prints only
   `Error: ERROR: current transaction is aborted, commands ignored until end of transaction block`,
   with no `P3018` and no failing statement. Read the cause in the database's own
   log (Supabase: Logs, Postgres). Replaying the file with
   `psql "$DIRECT_URL" -v ON_ERROR_STOP=1 -f prisma/migrations/<name>/migration.sql`
   also shows it, but a replay that now succeeds commits the migration; if it
   does, finish with `migrate resolve --applied` (step 3).
3. See what committed.
   - A file in the gate's shape commits **nothing** when any statement fails,
     whatever the cause (a lock timeout included): rolled back whole.
   - An unwrapped file (a `CONCURRENTLY` index, or one the gate never saw)
     commits statement by statement: every statement before the failing one stays
     committed. A failed `CREATE INDEX CONCURRENTLY` also leaves an `INVALID`
     index (`indisvalid = false` in `pg_index`); `DROP INDEX` it first.
4. Choose the direction.
   - Nothing committed: `npx prisma migrate resolve --rolled-back <name>`. Then
     edit the file if the cause was in it (Prisma accepted the edit after the
     rollback), or leave it unchanged when the cause was transient, such as a lock
     timeout, and run `migrate deploy`.
   - Part committed, and most of it applied: finish the rest by hand with
     `psql "$DIRECT_URL"`, then `npx prisma migrate resolve --applied <name>`.
   - Part committed, and little of it applied: undo the committed part by hand
     first, then `migrate resolve --rolled-back <name>`, fix the file and deploy.
     Rolling back **without** the undo fails the next deploy with
     `relation … already exists` and records a second failed row.
5. Run `npx prisma migrate status`, then `scripts/ci/check-db-sidecars.ts`.
   `_prisma_migrations` keeps one row per attempt; the rolled-back rows stay.

A migration written idempotently with one object per file (`sidecars-as-migrations.md`)
usually needs only the rolled-back path followed by a plain re-run. The CI job
does not retry on its own (`ci-migrations.md`). Source:
[patching and hotfixing](https://www.prisma.io/docs/orm/v7/prisma-migrate/workflows/patching-and-hotfixing).
