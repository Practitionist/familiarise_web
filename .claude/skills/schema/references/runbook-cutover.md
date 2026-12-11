# Runbook: the cutover to versioned migrations

This is the ordered checklist for the day this repository stops using
`prisma db push` and starts using Prisma Migrate. It is **(planned)**: none of it
has been run against a real project, and the tooling it names is built but
inert. Steps marked **[O]** are owner-only; an agent never runs them,
because every one of them writes to or configures a database project
(root `AGENTS.md` section 2.3). The decision and the freeze table behind it are in
`docs/prisma/02-schema-freeze-and-migration-cutover.md`; this file is the
operational order.

## The checklist

The plan is a rebuild, not an in-place baseline (owner decision, 8 December 2026):
production is a **new company-owned Mumbai Pro Supabase project** built by
`migrate deploy`, and today's project is rebuilt from the same history and
reseeded as **dev and previews**. Nothing is marked applied by hand.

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
     `scripts/db/cutover-rehearsal-allowlist.json`; the two must be identical
     apart from the allowlist. Run them locally with
     `scripts/dev/cutover-rehearsal.sh /tmp/rehearsal.log`, which starts and
     removes a `postgres:17` container in UTC. The expected last line is
     `catalog diff: 0 unexpected, 0 allowed, 0 stale allowlist entries`, and
     the `cutover-rehearsal:` line gives the build time
     (`docs/prisma/07-sidecars-to-migrations-plan.md`, section 8). After the
     hand edits in step 5, add each intended difference (the `btree_gist` move)
     to the allowlist and re-run.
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
   `.github/workflows/db-migrate.yml` are on `dev` and inert until
   `prisma/migrations/migration_lock.toml` exists (`ci-migrations.md`). Re-run
   this rehearsal on every Prisma bump.
5. **Generate `0_baseline` plus `migration_lock.toml`, and fold the sidecars into
   idempotent migrations.** Baseline with `migrate diff --from-empty --to-schema`
   (`prisma-mechanics.md`), from the schema, which carries no rename `@map` or `@@map`.
   Then render the twelve `0_baseline_NN_*` domain migrations that follow it
   (decided 2026-12-08; one object per migration and one combined file were
   rejected) with
   `node_modules/.bin/tsx scripts/db/cutover-migration-plan.ts prisma/migrations`
   and make the five hand edits in
   `docs/prisma/07-sidecars-to-migrations-plan.md`, section 6. Each file is
   `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`, and every trigger function
   pins `search_path`; `check-migrations.ts` fails the pull request otherwise.
   The refund-cap trigger carries its tightened body from the first migration.
   `btree_gist` moves to the `extensions` schema only after rehearsal 9 on a
   throwaway Supabase project confirms both exclusion constraints still
   resolve (decided 2026-12-08; keeping it in `public` was rejected; the owner's
   steps are in "Rehearsal 9" below). The planner's unit test has kept every
   sidecar statement placed since the tooling pull request, so the render needs
   no inventory work on the day.
6. **Create the production project, empty, and set UTC. [O]** A new
   company-owned Mumbai Pro project. Nothing is marked applied with
   `resolve --applied` on a live database. Before any traffic, run
   `ALTER DATABASE postgres SET timezone TO 'UTC';`, then the three read-only
   checks: the database setting (`pg_db_role_setting` for the database), the
   connecting role's own setting (`ALTER ROLE … SET timezone`, which must be
   absent or UTC), and `SHOW timezone` on a fresh session through the pooler.
   Record the three readings. This stays an owner statement, not a migration
   (decided 2026-12-08): it needs database-owner rights and must hold before
   traffic. A migration with a gate exception was rejected. Which seed phases
   production needs as reference data is an owner decision recorded in the
   launch tracker.
7. **Rebuild today's project as dev and previews. [O]** Take a manual `pg_dump`
   first and prove it restores (the Free plan takes no automatic backups), then
   reset the schema, run `migrate deploy` and the guarded seed
   (`docs/deployment/db-split-plan.md`).
   - Empty `LEDGER_FINDINGS_BASELINE` in
     `scripts/reconcile/ledger-findings-baseline.ts` in the same change: its
     entries name payments of the database being replaced, none of which exists
     after the rebuild (`docs/decisions/2026-12-08-uuidv7-row-ids.md`).
   - Until this step, never apply the baseline's sidecars to the shared
     database: their functions take `uuid` ids, and its id columns are `text`.
8. **Regenerate the mobile backend's Prisma schema. [O]** The mobile repository
   declares the same database in its own `backend/prisma/schema.prisma`. In the
   same window, regenerate it from the baseline (`prisma db pull` against the dev
   project, or a copy of `prisma/schema.prisma`), signalled through #3156, the
   tracking issue `familiarise_mobile#231` and the old-to-new names in
   `docs/api/wire-change-ledger.md`. Until it is regenerated,
   the mobile backend's reads of any renamed or dropped column fail.
9. **Create the two environments, then deploy the history. [O]** In the
   repository settings, create `database-production` (deployment branch
   `prod`) and `database-dev` (deployment branch `dev`), each with the owner as
   required reviewer. Give each its own secrets `DIRECT_URL` (that project's
   session pooler, port 5432) and `NETLIFY_BUILD_HOOK_URL` (that branch's
   Netlify build hook), and the variable `DATABASE_PROJECT_REF` (that project's
   ref); never set the variable at repository level. Then dispatch
   `db-migrate.yml` from `prod` and approve it: it runs `migrate deploy` on the
   empty production project, `migrate status`, `check-db-sidecars.ts`, and the
   `prod` build hook (`ci-migrations.md`).
10. **The Netlify ordering is decided.** Once the lock file exists, the
    `production` and `branch-deploy` builds refuse to run while a migration is
    pending, and a `deploy-preview` warns and builds (`migrate-gate.ts --build`);
    `db-migrate.yml` fires the build hook after a deploy. `DIRECT_URL` must be
    set in every Netlify context's build environment: production at the
    production project, the others at the development project.
11. **Merge the integration branch and flip the environments. [O]** One reviewed
    pull request merges `feat/cutover-baseline` into `dev`, in the same window as
    steps 6 to 9. Point the production context at the new production project and
    previews, local and CI at the dev project, per the table in
    `docs/deployment/db-split-plan.md`.
12. **Remove `db:push` and rewrite the rules.** Delete the `db:push` scripts and
    the sidecar replay, rewrite root `AGENTS.md` section 2.3 and
    `prisma/AGENTS.md`, and rewrite `this-repo.md` in this skill, in the same
    pull request.
13. **Run the first contract rehearsal.** Use the Referral contract in
    `expand-contract.md` as the first real destructive change.

## Rehearsal 9: the throwaway Supabase project

Rehearsal 9 builds the baseline on a new, empty Supabase project and checks what
only Supabase has: its roles, the Data API lockdown, `btree_gist` in
`extensions`, the pinned `search_path`, UTC and the transaction pooler. An agent
prepared the script (`scripts/db/rehearsal-9-supabase.ts`); every step below
that touches Supabase is **[O]**. The script refuses the shared project and any
project that already holds a table. What it checks is in
`docs/prisma/07-sidecars-to-migrations-plan.md`, section 9.

1. **Make room for the project. [O]** The Free plan allows two active free
   projects across every organisation you own or administer; a paused project does
   not count. If two are already active, creating a third is refused, and which one
   to pause (or whether to use a new organisation on a paid plan) is your decision.
   The rehearsal never needs, and never touches, an existing project.
2. **Create the project. [O]** In the dashboard: New project, name
   `familiarise-rehearsal-9`, region **Mumbai (ap-south-1)**, PostgreSQL version
   **17**, a freshly generated database password that you keep for this run only,
   and every other option at its default (leave the Data API on: the lockdown is
   part of what is being tested). Enable nothing, create nothing, upload nothing.
3. **Copy the project ref. [O]** Project Settings, General, Reference ID: twenty
   lowercase letters, also in the dashboard URL. It must be the new project's
   ref, never the shared project's: the script refuses that one in any variable.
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
   refuses a second run on it: delete the project (step 8) and make another.

7. **Read the result.** The first line is `# Rehearsal 9: PASS` or `FAIL`; the
   exit status matches. A passing run reads, in shape (these are the expected
   lines, not yet measured):

   ```text
   # Rehearsal 9: PASS
   - Migrations applied: 13 (`0_baseline` plus 12 rendered), a few seconds
   - Hand edits applied: 0_baseline_02_extensions: btree_gist in the extensions schema; 0_baseline_01_data_api_lockdown: row-level security on OrgDataExportArtifact
   | server version | PASS | PostgreSQL 17.x |
   | roles | PASS | anon, authenticated, postgres, service_role |
   | Data API grants (catalog) | PASS | anon: 0 of 192 tables, 0 sequences, 0 function grants held; authenticated: ... |
   | anon reads Payment | PASS | permission denied (42501) |        (INFO "skipped" if postgres cannot SET ROLE)
   | Data API over HTTP with the anon key | PASS | GET /rest/v1/Payment answered 401 or 404 |   (INFO when the key is unset)
   | extensions and their schemas | PASS | btree_gist in extensions, ... |
   | exclusion constraints resolve their operators | PASS | ...gist_text_ops in extensions... |
   | occurrence_no_confirmed_overlap refuses an overlap | PASS | 5 inserts behaved ... |
   | program_assignment_no_active_overlap refuses an overlap | PASS | 5 inserts behaved ... |
   | functions pin search_path | PASS | 20 functions, all pinned to: search_path=public, pg_temp |
   | time zone: database setting | PASS | timezone=UTC |
   | pooler: ... (four rows) and Prisma query and $transaction | PASS | ... |
   0 unexpected, 4 allowed, 0 stale allowlist entries.
   ```

   One row is expected to read INFO: "Data API function execute (PUBLIC
   default)" lists public functions `anon` can still call, because the lockdown
   revokes from `anon` and `authenticated` but not from `PUBLIC`. Send the report
   back whole; do not edit it.

8. **Delete the project. [O]** Project Settings, General, Delete project, then
   `unset` the four variables. Nothing was written outside the project.
9. **After a PASS,** `btree_gist` in `extensions` is confirmed and the cutover
   pull request writes hand edits 2 and 3 into the generated migrations; add the
   `btree_gist` pair to `scripts/db/cutover-rehearsal-allowlist.json` in the same
   pull request. After a FAIL on the extension rows, decision 3 stays open and
   `btree_gist` stays in `public`.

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
