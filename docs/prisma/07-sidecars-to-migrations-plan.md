# Plan: the SQL sidecars become the first migrations

> **Done, and kept as history (12 December 2026).** The cutover ran on 11 and 12 December 2026, and production went to a new project, `familiarise-prod`, rather than today's project wiped (`docs/deployment/database-environment-facts.md`, "Why two projects"). The push scripts, the sidecar replay, the history generator and the rehearsal 1, 2, 5, 6 and 9 scripts this page names were deleted afterwards; git history holds them. The current workflow is `.claude/skills/schema/references/this-repo.md`.

**Status: built, and not yet run on a hosted database.** `prisma/migrations`
holds the migrations that build the whole database from nothing, and
`prisma/migrations/migration_lock.toml` switches the migration tooling on
(`.claude/skills/schema/references/ci-migrations.md`). The baseline's
folders were generated, never edited: `cutover-history.ts` wrote them
from `prisma/schema.prisma` and `prisma/sql/`, and CI fails when the two differ.

## 1. The plan in four sentences

Today `prisma db push` builds the tables, and `npm run db:sidecars` replays the
SQL in `prisma/sql/` that Prisma cannot express: CHECK constraints, partial and
expression unique indexes, the two overlap exclusion constraints, the money-guard
triggers and their functions, the `demand` view and the Data API lockdown. At
the cutover, a database must be buildable from the migration history alone, so
every one of those statements has to live in exactly one migration. The plan in
`cutover-migration-plan.ts` names twelve migrations after
`0_baseline` and says which one owns each of the 491 statements in the eight
migrated files. A thirteenth turns on row-level security for every table. One
command generates all fourteen in the shape the DDL gate accepts.

## 2. The planned history

Folders apply in byte order. Each name starts `0_baseline_NN_`, so the set sorts
straight after `0_baseline` and before every timestamped migration that follows
the cutover (a `2027…` folder sorts after `0_…`).

| Folder                                 | What it holds                                                                                                                       | Statements from                                                                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0_baseline`                           | Every table (187), enum, key and schema-declared index, from `migrate diff --from-empty`.                                           | Generated; folds in `reconciliation-cursors.sql` and `support-auto-close-progress.sql` (19 statements), whose objects the schema already declares. |
| `0_baseline_01_data_api_lockdown`      | The `REVOKE` of every grant the Supabase Data API roles hold on `public`, and row-level security on `OrgDataExportArtifact`.        | `check-constraints.sql` (1), `org-data-export-artifacts.sql` (the RLS line only).                                                                  |
| `0_baseline_02_extensions`             | `btree_gist`, which the overlap exclusion constraints need, in the `extensions` schema.                                             | `check-constraints.sql` (1), with the edit in section 6.                                                                                           |
| `0_baseline_03_uuidv7`                 | `uuidv7()`, which raw-SQL inserts call to mint row ids.                                                                             | `uuidv7.sql` (1): one `LANGUAGE sql` function with `search_path` pinned, owned as `function:uuidv7` and rendered like the guards.                  |
| `0_baseline_04_booking_guards`         | Plans, availability, appointments, occurrences, seats, collaborators, recordings, trials, and the overlap exclusion.                | `check-constraints.sql` (116).                                                                                                                     |
| `0_baseline_05_payment_guards`         | Payments, legs, refunds, parked captures, rate cards, fees, discounts and referrals, with the leg-sum and refund-cap triggers.      | `check-constraints.sql` (69), `payment-legs-triggers.sql` (11).                                                                                    |
| `0_baseline_06_ledger_guards`          | The double-entry ledger: the balanced-transaction trigger and append-only entries.                                                  | `check-constraints.sql` (2), `ledger-triggers.sql` (9).                                                                                            |
| `0_baseline_07_earnings_tax_guards`    | Expert and organisation earnings and payouts, holds, TDS, invoices and credit notes.                                                | `check-constraints.sql` (81).                                                                                                                      |
| `0_baseline_08_organisation_guards`    | Organisations, members, billing accounts, contracts, seats, credit pools, usage, invitations, domain claims, SSO and the audit log. | `check-constraints.sql` (52).                                                                                                                      |
| `0_baseline_09_digital_product_guards` | Digital products, assets, price changes, purchases and reviews.                                                                     | `check-constraints.sql` (23).                                                                                                                      |
| `0_baseline_10_support_trust_guards`   | Support cases, decisions and chat access, moderation, expert reviews, feedback, erasure requests and incidents.                     | `check-constraints.sql` (64).                                                                                                                      |
| `0_baseline_11_platform_guards`        | Job runs, the outboxes, webhooks, admin runs, the ops log, uploads, onboarding drafts and announcements.                            | `check-constraints.sql` (39).                                                                                                                      |
| `0_baseline_12_analytics_views`        | The `demand` view, kept off the Data API.                                                                                           | `analytics-views.sql` (2).                                                                                                                         |
| `0_baseline_13_row_level_security`     | Row-level security, with no policy, on all 187 tables and on Prisma's `_prisma_migrations` (section 6).                             | Generated from the baseline's `CREATE TABLE` statements.                                                                                           |

`database-settings.sql` is not a migration. Setting the database time zone needs
`ALTER DATABASE`, which runs as the database owner and is dynamic SQL inside a
`DO` block, which the gate allows only in a `_contract` folder. It stays the
owner's cutover-day statement with its three read-only checks
(`.claude/skills/schema/references/runbook-cutover.md`, step 6). CI and
`scripts/dev/db-tier-local.sh` build their database with `migrate deploy` and
then run `ALTER DATABASE ci SET timezone TO 'UTC'` themselves.

The order is load-bearing in three places. `0_baseline_03_uuidv7` precedes every
guard migration, so the function exists before any statement that could insert a
row. `0_baseline_02_extensions` precedes the guard migrations because the exclusion constraints on `AppointmentOccurrence`
(booking) and `ProgramAssignment` (organisation) need `btree_gist`. Inside each guard migration, statements keep their file order, so
a function is created before the trigger that calls it.

## 3. How a statement finds its migration

The planner splits each file into statements the way the gate does: on a `;`
outside quotes and dollar-quoted bodies. It then names the object each statement
belongs to, using the first rule that matches:

1. `CREATE EXTENSION x` belongs to `extension:x`.
2. `CREATE FUNCTION f` belongs to `function:f`. Functions are listed by name,
   because a helper such as `assert_payment_legs_ok` has no table of its own.
3. A grant change `ON ALL TABLES IN SCHEMA s` belongs to `grants:s`.
4. A view, `ALTER TABLE`, an index or trigger `ON` a table, a `GRANT` or
   `REVOKE` on one relation, and an `UPDATE` all belong to `relation:<name>`.
5. `DROP INDEX x` belongs to the table that the same file's `CREATE INDEX x`
   builds, so each drop lands next to its re-create.

A migration claims statements by those keys, or claims a whole file with
`file:<name>`. A statement must be claimed by exactly one migration.

**Worked example.** In `check-constraints.sql`, one `-- SPLIT` chunk holds two
statements: `ALTER TABLE "Contract" ADD CONSTRAINT "contract_payment_terms_nonnegative"`
and `DROP INDEX IF EXISTS "appointment_doc_thread_version_unique"`. The applier
runs the pair in one call, which works because a parameterless call uses
Postgres's simple query protocol. Placed by chunk, both would land in the
organisation migration, while the index's `CREATE` lands in the booking
migration. The organisation migration would then drop an index without
re-creating it, and the gate refuses that as a destructive `DROP INDEX`. Placed
by statement, the constraint goes to `0_baseline_08_organisation_guards` (its
table is `Contract`) and the drop goes to `0_baseline_04_booking_guards` (the
same file creates the index `ON "AppointmentDocument"`). There the gate reads
the pair as a replacement.

## 4. The rules every planned migration meets

- **One transaction, fast lock failure.** Each rendered file is
  `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`. Prisma 7.10.1's
  `migrate deploy` commits statement by statement unless the file wraps itself,
  and an unwrapped drop-then-add leaves a window with no guard.
- **`CONCURRENTLY` alone.** No planned file uses it. The one concurrent build in
  `prisma/sql` is the support auto-close index, which the schema declares, so
  `0_baseline` creates it plainly on an empty database. After the cutover, a
  concurrent index is a migration file holding only that statement, unwrapped.
- **Pinned `search_path`.** Each of the 25 functions sets
  `search_path = public, pg_temp`. `__tests__/db/sidecar-search-path.db.test.ts`
  checks the live catalog, and the gate checks every trigger function in a
  migration.
- **Expand-only.** The guard migrations hold no destructive DDL. Each
  `DROP … IF EXISTS` is followed in the same file by the `CREATE` or `ADD` of
  the same name, which the gate reads as a replacement. On an empty database the
  drops are no-ops; they stay so a retried deploy is idempotent.
- **No ticket archaeology, bodies unchanged.** The renderer drops comments and
  blank lines outside dollar-quoted bodies and heads each file with the
  folder's one-line purpose. Every body is copied byte for byte, so a
  function's source in the history equals the sidecar's.

## 5. What enforces the plan

- **`cutover-migration-plan.test.ts`** (unit tier, every CI run)
  checks six things:
  - every statement of today's `prisma/sql` lands in exactly one planned
    migration;
  - a new sidecar file, or a statement on a table no migration claims, fails
    with the file, the statement index and its owner;
  - `uuidv7.sql`'s one statement is owned as `function:uuidv7`, lands in
    `0_baseline_03_uuidv7`, and renders with its pinned `search_path`;
  - `org-data-export-artifacts.sql` places only its row-level security
    statement, owned as `rls:OrgDataExportArtifact`: its `CREATE TABLE` and
    `CREATE INDEX` statements duplicate the schema models, so `0_baseline`
    generates them and the plan skips them (`SCHEMA_DECLARED`), and the plan
    refuses a skipped table that is not a model in `prisma/schema.prisma`;
  - every dollar-quoted body reaches its rendered migration byte for byte;
  - the rendered migrations pass `lintHistory`, the DDL gate, with no exception.
- **`cutover-rehearsal.ts`** (CI's database job) fails when
  `prisma/migrations` is not exactly what `cutover-history.ts` generates, so a
  change to the schema or a sidecar cannot merge without its history.
- **`__tests__/schema/row-level-security.test.ts`** (unit tier) fails when a
  table the history creates, or a table in `schema.prisma` (join tables
  included), has no `ENABLE ROW LEVEL SECURITY` in the history.
- **`cutover-migration-plan.db.test.ts`** (DB tier, Postgres 17 in
  CI) runs each rendered migration again on the CI database inside its own
  transaction, then rolls it back. This proves the SQL executes as rendered,
  against the schema the history built.

So a pull request that adds a sidecar before the cutover fails CI until it says
where the new SQL goes: add its table to a migration's `takes`, or its file to a
whole-file `takes`, or list it in `NOT_MIGRATED` with the reason.

## 6. Generating the history

One command rewrites everything in `prisma/migrations`, with no database:

```sh
node_modules/.bin/tsx scripts/db/cutover-history.ts
```

Run it after any change to `prisma/schema.prisma` or `prisma/sql/`, and commit
the result in the same pull request. `--check` compares without writing. It does
five things:

1. **Wraps `0_baseline`** in `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`.
2. **Moves `btree_gist` into the `extensions` schema:**
   `CREATE SCHEMA IF NOT EXISTS extensions;` then
   `CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;`. A default
   operator class is found by type and access method, not through the search
   path, so both exclusion constraints resolve unchanged. This is the only place
   the history differs from the sidecars, and the command fails if it matches
   nothing.
3. **Renders the twelve sidecar migrations**, and stops if the plan leaves a
   statement unplaced.
4. **Lists row-level security** for every table the baseline creates. The gate
   refuses dynamic SQL, so the list is explicit. There is no policy: a table's
   owner is not subject to its row-level security unless it is forced, and the
   application connects as `postgres`, which owns every table, so it reads and
   writes as before. Supabase's `anon` and `authenticated` roles own nothing and
   read no row, even if a grant is restored by mistake.
   `_prisma_migrations` is altered with `IF EXISTS`, because a shadow database
   has no such table. The `demand` view is `security_invoker`, so it runs with
   its caller's rights and opens no way round its tables;
   `__tests__/db/rehearsal-9-checks.db.test.ts` proves it by granting `anon` the
   view and counting no rows.
5. **Writes `migration_lock.toml`.**

**The baseline freezes at the first later migration.** Once `prisma/migrations`
holds a folder the command did not generate, it refuses to run. That is the
state now: `20261211180000_erasure_request_outlives_account` is the first. A
change is a new migration, and a new table's migration enables row-level
security itself. The rehearsals then build the committed folders instead of the
generated ones (`deployedHistory()`), and the catalog comparison with the
schema and the sidecars is what catches a change without its migration.

**Worked example.** A pull request adds a model `GiftCard` before the cutover.
The author runs the command. `0_baseline` gains the `CREATE TABLE`, and
`0_baseline_13_row_level_security` gains its `ENABLE` line. Without the command,
three checks fail: the row-level security test names `GiftCard`, the history gate
reports the missing `CREATE TABLE`, and the rehearsal step says the history is
out of date.

Two things are left as they are:

- **The `SystemJobExecution` clean-up** (`WITH ranked_running … UPDATE`) in
  `0_baseline_11_platform_guards` is a no-op on an empty database, and it
  guarantees that the unique index after it can build.
- **`known-drift.json` is not SQL** and is not planned. It is read
  by `scripts/ci/check-db-live-drift.ts` and the push preflight, so it goes
  with their rewrite when `db push` is removed.

The refund-cap body (`assert_payment_refunds_within_amount`) is the tightened
one: a lost, charge-refunded or closed dispute counts its recorded deduction, and
its whole amount while none is recorded.

## 7. Decided by the owner (2026-12-08)

1. **The time zone stays the owner's cutover-day statement.**
   `database-settings.sql` is not a migration (section 2). Rejected: a migration
   with a reviewed gate exception for its dynamic SQL. It would need database-owner
   rights in the deploy role, and it would run after traffic could already reach
   a new project.
2. **Twelve `0_baseline_NN_*` domain migrations.** Rejected: one object per
   migration (about 200 folders, a deploy round trip each, for objects already
   reviewed), and one file holding everything (one failure blocks every guard).
3. **`btree_gist` moves to the `extensions` schema after rehearsal 9.** The move
   happens once a throwaway Supabase project confirms that both exclusion
   constraints still resolve the default operator class. Rejected: leaving it in
   `public`, which Supabase's security advisor flags as an extension in the
   schema the Data API exposes.

## 8. Rehearsals 1 and 2: build from empty, then diff the catalogs

`cutover-rehearsal.ts` runs both on a throwaway Postgres 17 server
and refuses any host but `localhost`. It never runs `prisma db push`, and it
never reads `.env` URLs into Prisma.

1. **Build from empty (rehearsal 1).** It checks that `prisma/migrations` is what
   `cutover-history.ts` generates (until a later migration freezes it), then creates `rehearsal_history`, applies the
   fourteen migrations in folder order, and times the build.
2. **Build the old way and diff (rehearsal 2).** It creates `rehearsal_pushed`
   from the same schema SQL, then applies every replayed sidecar in
   `apply-sidecars.ts` order (`check-constraints`, `ledger-triggers`,
   `payment-legs-triggers`, `analytics-views`, `database-settings`, `uuidv7`),
   each in one transaction, as `db:sidecars` does. No sidecar carries row-level
   security, so the old-way build turns it on for the same tables, and the
   rehearsal checks separately that the history left no table without it. It then
   reads both catalogs and compares them line by line, in twelve categories:
   - extensions and their schema, and schemas with their grants;
   - tables, views and sequences with row-level security, grants and options;
   - columns with types, nullability, defaults, identity and collation;
   - every constraint, by its definition (`CHECK`, `EXCLUDE`, keys);
   - every index, by its definition (partial `WHERE` included), and whether it
     is valid;
   - triggers;
   - functions, with their `search_path` setting, grants and a hash of the body;
   - views, enums and domains, sequences, and default privileges.

   Every difference not listed in `cutover-rehearsal-allowlist.json`
   fails the run, and so does an allowlist entry that matches nothing. An entry
   names the category, the side (`history-only` or `push-only`), the exact line
   and a reason. The file holds three lines, all for the `btree_gist` move:
   `btree_gist in schema extensions` against `btree_gist in schema public`, and
   the `extensions` schema itself, which the old-way build does not create.

**Where it runs.** CI runs it in the database job, "Cutover rehearsal (history
versus the old-way build)", on every pull request that touches `prisma/`,
`scripts/db/` or the other database paths. Locally,
`scripts/dev/cutover-rehearsal.sh [<log-file>]` starts a `postgres:17`
container in UTC on a free port, runs the script, and removes the container.

**Expected output:**

```text
cutover-rehearsal: history build 0.41 s (14 migrations); old-way build 0.43 s (schema + 6 sidecars + row-level security)
catalog: extensions 2, schemas 2, relations 188, columns 2472, constraints 696, indexes 867, triggers 23, functions 25, views 1, types 164, sequences 0, default_privileges 0
catalog diff: 0 unexpected, 3 allowed, 0 stale allowlist entries
```

The times are from a local Postgres 17.11 on 2026-12-11. CI's log carries its
own. **What the first run found:** four function bodies differed by their hash
(`assert_collaborator_plan_caps`, `assert_collaborator_transition`,
`assert_payment_legs_ok`, `assert_payment_refunds_within_amount`). The renderer
removed blank lines inside dollar-quoted bodies. That changes no behaviour, but
the history's function source would not have matched the sidecar's. The
renderer now keeps bodies byte for byte, and a unit test pins it.

**What it cannot show.** CI's plain Postgres has no Supabase roles, so the Data
API `REVOKE` and the grants compare equal trivially there. The database time
zone is a database setting, not a catalog object, so it is not compared.

## 9. Rehearsal 9: the baseline on a throwaway Supabase project

Rehearsals 1 and 2 cannot show what Supabase adds: its roles, its default
privileges, its `extensions` schema and its poolers. Rehearsal 9 builds the
history on an empty throwaway project and checks those. It is the proof that
decision 3 waits on. the retired rehearsal 9 runner runs it, the checks
are in `scripts/db/rehearsal-9-checks.ts`, and the owner's steps are in the
runbook (`.claude/skills/schema/references/runbook-cutover.md`, "Rehearsal 9").

**The refusal guard.** The script reads `REHEARSAL_SUPABASE_URL` (the direct
connection, or the session pooler on a network without IPv6),
`REHEARSAL_SUPABASE_POOLER_URL` (the transaction pooler, port 6543) and
`REHEARSAL_SUPABASE_PROJECT_REF`. It refuses a missing variable, a host that is
not `db.<ref>.supabase.co` or `*.pooler.supabase.com`, a wrong port, two URLs
that name different projects, a ref the owner did not retype, and the shared
project's ref `pzmbxqdgibfkhjwzeprf` anywhere in any variable, however it is
cased or encoded. It also stops before writing anything if `public` already
holds a relation, so a project with data in it is never touched.

**What it does, in order.**

1. Builds the old-way reference on the local server (rehearsal 2's build).
2. On the project, through the direct connection: checks the server is
   PostgreSQL 17 and that `anon`, `authenticated`, `service_role` and `postgres`
   exist (the lockdown's role guard skips silently otherwise), then records the
   extensions that were there before.
3. Applies the fourteen migrations, each timed.
4. Checks what Supabase adds:
   - **Data API.** From the catalog, `anon` and `authenticated` hold no
     privilege on any table, sequence or function grant in `public`; a
     `SET ROLE` read of an app table is refused with `42501`; and, with
     `REHEARSAL_SUPABASE_ANON_KEY`, a `GET /rest/v1/Payment` over HTTP with the
     anon key is not answered with data. It also reports, without failing, the
     public functions `anon` can still call through the `PUBLIC` default, which
     the `REVOKE` does not name.
   - **Row-level security.** It is on for every table in `public`, is not forced
     on the owner, and no policy opens a table.
   - **Extensions.** `btree_gist` is in `extensions` and no extension is in
     `public`.
   - **Exclusion constraints.** Both exist, are valid, and their `gist_*`
     operator classes live in `extensions`. A temporary clone of each table
     carries the real constraint definition; overlapping rows raise `23P01`,
     back-to-back rows, other hosts or members, tentative holds and closed
     assignments are accepted. The clone avoids every foreign key and trigger.
   - **`search_path`.** Every function in `public` pins it.
   - **Time zone.** The three readings of runbook step 6: the database setting,
     the connecting role's setting and a session. A missing database setting
     fails the run with the owner's statement in the message; the script never
     runs it.
   - **Pooler (6543).** A simple query, a parameterised query (an unnamed
     statement; the script never names one, as the transaction pooler refuses
     them), `SHOW timezone` on a fresh session with no start-up option, a
     transaction that keeps one backend, and the app's own wiring: a
     `PrismaClient` over `@prisma/adapter-pg` running `payment.count()` and an
     interactive `$transaction`.
5. Diffs the project's `public` catalog against the local old-way build with
   `rehearsal-9-allowlist.json`. Grants are left out of the lines on both sides,
   because Supabase's default privileges differ from a plain server's, and the
   Data API checks above cover them.
6. Writes a markdown report with a PASS or FAIL verdict. It names the project
   ref and never a URL or password.

**The allowlist** holds two lines: `btree_gist in schema extensions` against
`public`.

**CI runs the part that needs no project.** `scripts/dev/cutover-rehearsal.sh
--dry-run-9` (the same code with `--local-dry-run`) builds the history on plain
Postgres, runs the row-level security, extension, exclusion and `search_path` checks there,
and diffs against the old-way build. It keeps the allowlist exact, so the one
Supabase run does not spend itself on a typo. The database tier also runs the
checks' SQL against real Postgres, with the three Data API roles created for
the test. That run found one defect in the checks' SQL before any project did:
the sequence privilege test needed a `CASE`, or the planner asked a sequence
question of a TOAST table.

**Not yet run.** Nobody has run it on a project; the expected output is in the
runbook. Until it runs, decision 3 is not confirmed.

## 10. Not yet proven

- **Rehearsal 9 on a real project.** The script and its checks are built and
  exercised on plain Postgres. Whether `btree_gist` in `extensions` resolves on
  Supabase, whether the `REVOKE` takes effect against Supabase's default
  privileges, and how the transaction pooler treats the checks are all open.

## Deprecated & Superseded Approaches

- **One `money_invariants` migration concatenating three files.** An earlier
  plan copied `check-constraints.sql`, `ledger-triggers.sql` and
  `payment-legs-triggers.sql` into one file. It would hold about 390 statements
  across every domain, so one failure blocks all of them. It also drops the
  analytics view, the Data API lockdown and the rollout files.
- **One object per migration for this set.** This is the rule for changes after
  the cutover (`sidecars-as-migrations.md`). For the cutover set it would mean
  about 200 folders, each paying a deploy round trip, with no review benefit,
  because every object already exists and is reviewed.
- **Placing by `-- SPLIT` chunk.** It split a drop from its re-create, as the
  worked example shows, so the unit is the statement.
- **Adding the missing `-- SPLIT` marker in `check-constraints.sql`.** That
  would change `prisma/sql`, which this inert tooling pull request leaves alone,
  and the statement-level planner makes it unnecessary.
- **Numbered folders `1_…` to `12_…`, or dated folders.** In byte order a
  timestamp such as `2027…` sorts before `2_…`, so a later migration would apply
  before part of the baseline set; and the cutover date is not known yet.
- **`database-settings.sql` as a migration.** It needs dynamic SQL in a `DO`
  block (contract-only in the gate) and database-owner rights. It also has to
  hold before any traffic, so it is the owner's step, not a deploy step.
- **An "arriving files" list for `uuidv7.sql`.** While the UUIDv7 pull request
  was open, the plan listed the file as arriving, and that entry failed CI once
  the file landed. The file is now placed by its owner, `function:uuidv7`, so the
  renderer writes `0_baseline_03_uuidv7` and the list is gone.
- **Renderer tidying inside function bodies.** The first renderer removed blank
  lines everywhere, which changed four function bodies. Rehearsal 2 caught it,
  and bodies are now copied unchanged.
- **Hand edits on cutover day.** The plan was one render command followed by four
  edits made by hand. `cutover-history.ts` makes them, so the history can be
  regenerated after any schema change and CI can compare it.
- **The deleted planning and rehearsal tooling.** `cutover-migration-plan.ts`, `cutover-history.ts`, `cutover-rehearsal.ts`, `cutover-rehearsal-allowlist.json`, `rehearsal-9-supabase.ts`, the two `cutover-migration-plan` test files and `known-drift.json` no longer exist; the baseline folders are committed under `prisma/migrations`, `.github/workflows/db-migrate.yml` builds a project from them, and `npm run db:check` asserts the sidecar objects. Sections 2 to 9 describe how the history was planned, generated and rehearsed, not tooling to run.
