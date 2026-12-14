# ADR: The migration cutover tooling lands first, inert, and the baseline comes last

- **Status**: Accepted (owner decisions 2026-12-07; the open questions decided 2026-12-08). The tooling is built and live; the build gate and the migrate workflow refuse a checkout without `prisma/migrations/migration_lock.toml`.
- **Date**: 2026-12-08; rules 8 and 9 added 2026-12-11
- **Author**: Platform engineering
- **Related**: issue #3265 (the infrastructure tracker, Phase 4); issue #3257 (the infrastructure brief); pull request #2721 (the first cutover draft, whose tooling this rebuilds); `docs/prisma/02-schema-freeze-and-migration-cutover.md`; `.claude/skills/schema/references/migration-tooling-framework.md` (the portable recipe); `.claude/skills/schema/references/ci-migrations.md` (this repository's wiring); `.claude/skills/schema/references/runbook-cutover.md`
- **Supersedes**: the folder-name-only contract gate and the push-triggered `db-migrate.yml` of #2721.

## Context

The schema is still managed by `prisma db push` and the hand-applied SQL in `prisma/sql/`. At the cutover, today's shared project in Mumbai is wiped, upgraded to Postgres 17 and built with `prisma migrate deploy` from a versioned history as production, and `familiarise-e2e` becomes development (owner decision of 2026-12-11, `docs/decisions/2026-12-11-production-is-todays-project.md`; the first decision of 2026-12-07 made production a new project). The history cannot be written yet, because renames C and D change table names first. The checks that keep the history safe can be written now. They are reviewed on their own, and rehearsed on a throwaway database, so the cutover pull request only adds SQL.

The first draft of the cutover enforced "expand only on an automatic run" through a folder name alone. A wrapped `ALTER TABLE "User" DROP COLUMN "email"` in an ordinary folder passed every check and would have deployed. The tooling below closes that gap by reading the SQL.

## Decided rules

### 1. The DDL gate reads the SQL, not the folder name

`scripts/ci/check-migrations.ts` runs in CI's database job. It classifies every statement of every migration. These classes run only in a folder whose name ends `_contract`:

| Class                             | Examples                                                                                                                                       | Why it is contract-only                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `DROP`                            | `DROP TABLE`, `DROP COLUMN`, `DROP TYPE`, `DROP DEFAULT`, a `DROP CONSTRAINT` or `DROP INDEX` whose object the same file does not create again | Code that is still running reads or relies on what is dropped.                         |
| `RENAME`                          | `RENAME COLUMN`, `RENAME TO`, `RENAME CONSTRAINT`, `ALTER TYPE … RENAME VALUE`                                                                 | The old name disappears while the previous release still uses it.                      |
| Type change                       | `ALTER COLUMN … TYPE`, `SET DATA TYPE`                                                                                                         | Narrowing cannot be told from the text, and many changes rewrite the table.            |
| `SET NOT NULL`                    | `ALTER COLUMN … SET NOT NULL`                                                                                                                  | The previous release may still write a null.                                           |
| Required column without a default | `ADD COLUMN … NOT NULL` with no `DEFAULT` or `GENERATED`                                                                                       | The previous release inserts without the column. The test treats it as `SET NOT NULL`. |
| `TRUNCATE`                        | `TRUNCATE "t"`                                                                                                                                 | It removes data.                                                                       |
| Dynamic SQL in a `DO` block       | `DO $$ … EXECUTE '…' … $$`                                                                                                                     | The gate cannot read what it runs.                                                     |
| Unbounded row change              | `DELETE FROM "t"`, `UPDATE "t" SET …`, or either in a CTE, with no `WHERE` of its own; any `MERGE` with a `DELETE` or `UPDATE` action          | It removes or overwrites every row.                                                    |
| Data API grant                    | `GRANT … TO anon`, `authenticated` or `PUBLIC`, in `ALTER DEFAULT PRIVILEGES` too                                                              | It undoes the Data API lockdown.                                                       |
| Disabled guard                    | `DISABLE TRIGGER`, `DISABLE ROW LEVEL SECURITY`, `ENABLE REPLICA TRIGGER` or `RULE`, `SET session_replication_role`                            | It switches off the ledger and refund guards, or row-level security.                   |

Four interpretations are deliberate, and the owner confirmed them on 2026-12-08:

- **`DROP NOT NULL` is allowed.** It relaxes a rule, and it is the expand step of every column removal.
- **A same-file replacement is allowed.** A file that drops a constraint, index, trigger, view, function or policy and creates the same name again is replacing it. This is the idempotent shape of every guard migration, for example `DROP CONSTRAINT IF EXISTS "c", ADD CONSTRAINT "c" CHECK (…)`.
- **Function bodies are not classified.** A body runs only when it is called. A `DO` block's body runs at once, so it is read.
- **Literals and comments are blanked before matching, inside a `DO` body too.** A comment such as `'we DROP this later'` is not DDL, and neither is the `RAISE EXCEPTION '… drop the invalid index concurrently …'` in `prisma/sql/support-auto-close-progress.sql`'s index-validity check, which the first version of the gate refused. `E''` escapes and nested dollar strings are blanked too, and quoted identifiers are kept, because they name real objects.

**Reviewed exceptions.** `scripts/ci/migration-ddl-exceptions.json` lists the exceptions as objects with three fields: `migration` (the folder), `statement` (the statement as written; whitespace is collapsed before comparing) and `reason` (at least 20 characters). Its schema is a zod parse in the script. An exception that matches no destructive statement fails the check, so the list cannot go stale. A provable widening, such as `varchar(40)` to `text`, belongs here.

**What the gate cannot see.** It cannot see a tightened `CHECK` predicate or a tightened guard function body, because both are a re-creation under the same name. It cannot see a `WHERE` that is always true. Review reads those.

**Proof.** `__tests__/db/migration-gates.test.ts` was written first and run against the salvaged gate: the unsuffixed `DROP COLUMN` and all 15 other new cases failed, and the 10 salvaged cases passed. The same test is green on the finished gate. The `DO`-body literal cases (the verbatim index check, a `RAISE` naming rename, truncate and execute, comments, an `E''` string and a nested dollar string) failed 4 of 4 before the fix; the pin that a real `DROP COLUMN` beside such a literal is still refused passed before and after.

### 2. Ordering: migrate first, then build, and the build refuses to run ahead

- **The build.** Once the lock file exists, the Netlify build command runs `scripts/ci/migrate-gate.ts --build` before `npm run build`. It runs a read-only `prisma migrate status`, which needs `DIRECT_URL` in the build environment of every Netlify context, and reads Netlify's `CONTEXT` (owner decision of 2026-12-08):

  | `CONTEXT`        | Pending or failed migration      |
  | ---------------- | -------------------------------- |
  | `production`     | refuse the build                 |
  | `branch-deploy`  | refuse the build (this is `dev`) |
  | `deploy-preview` | log a loud warning, then build   |
  | missing or other | refuse the build                 |

  Previews warn because a pull request's own migration is applied only after it merges: refusing would mean no migration pull request could ever be previewed. Expand migrations only add, so on such a preview only the pages that read the new schema fail. Production and `dev` refuse because they serve users and the team, and must match their databases.

- **The migration.** `.github/workflows/db-migrate.yml` runs by `workflow_dispatch` only. It has two jobs:
  - A preflight job with no environment. It refuses a checkout with no migration history (no lock file), and picks the environment by ref: `prod` is `database-production`, `dev` is `database-dev`, and any other branch is refused.
  - A migrate job in that environment. It checks that the project in `DIRECT_URL` equals the environment's `DATABASE_PROJECT_REF` variable (rule 9), because an environment secret falls back to the repository secret of the same name. Then it runs the gate, `migrate deploy`, `migrate status`, `check-db-sidecars.ts`, and the environment's `NETLIFY_BUILD_HOOK_URL`, so the refused build starts again.

- **Expand and contract.** An empty dispatch input applies expand migrations only. Pending `_contract` folders apply only when the input names every one of them, because `migrate deploy` applies everything pending (owner-confirmed 2026-12-08). The DDL gate guarantees that an ordinary folder is expand-only. The meaning of the suffix, and a rename worked through three deploys, are in `migration-tooling-framework.md`, section 1.

- **No history, no build.** The Netlify command always runs the gate, which refuses a checkout without the lock file. `db-migrate.yml`'s preflight job refuses before anything is installed, and has no environment, so GitHub creates none for a refused run.

- **Approval environments (owner decision of 2026-12-08).** There are two, each with the owner as required reviewer. The repository is public, and GitHub offers required reviewers on public repositories on every plan, including Free.

  | Environment           | Deploys from | Secrets and variable                                                                                                  |
  | --------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------- |
  | `database-production` | `prod`       | `DIRECT_URL` (production session pooler), `NETLIFY_BUILD_HOOK_URL` (the `prod` hook), variable `DATABASE_PROJECT_REF` |
  | `database-dev`        | `dev`        | `DIRECT_URL` (development session pooler), `NETLIFY_BUILD_HOOK_URL` (the `dev` hook), variable `DATABASE_PROJECT_REF` |

  The owner creates them on cutover day (`runbook-cutover.md`). A production migration then rebuilds production, every run waits for approval, and every run is recorded against its environment.

  **The documented alternative** is dispatch only, with no environments: the secrets stay at repository level, one pair per database, chosen by branch. A team picks it when one person would only be approving their own runs (a solo founder), or when required reviewers are not available (a private repository on GitHub Free). Its trade-off is that there is no approval step and no audit trail beyond the run log. The details are in `migration-tooling-framework.md`, section 5.

### 3. Atomicity: every file is one transaction

Prisma 7.10.1 `migrate deploy` commits each statement separately. So every migration file is `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`:

- Without `BEGIN` and `COMMIT`, a `SET LOCAL` does nothing.
- A plain `SET` leaks into later migrations in the same run.

The gate refuses a file in any of these cases:

- it is unwrapped;
- it lacks that exact lock timeout straight after `BEGIN`;
- it opens a second transaction;
- it sets a session-level value (`SET`, `RESET`, `set_config(…, false)`).

A file holding `CREATE INDEX CONCURRENTLY`, which cannot run in a transaction, must hold only that statement, unwrapped.

The re-run of 2026-12-08 on PostgreSQL 17.12 confirmed the 2026-11-09 rehearsal. A wrapped file whose second statement fails left nothing behind. Prisma printed "current transaction is aborted" instead of the real error, recorded the migration as failed, and the next deploy refused with `P3009` until `migrate resolve --rolled-back`.

### 4. Trigger functions pin `search_path`

The gate refuses a `CREATE FUNCTION … RETURNS trigger` whose header has no `SET search_path`. This clears Supabase's `function_search_path_mutable` advisor, and a trigger cannot resolve a name through a caller's path.

### 5. Region and zone

- **Production is Mumbai.** The database zone is UTC everywhere: `@prisma/adapter-pg` drops each timestamp's offset, so any other session zone shifts every instant.
- **CI `db-guards`**, when this was written, pulled the floating tag `postgres:17` from three mirrors. The container's zone is `Etc/UTC` (the image default). The schema is built with `prisma db push` plus `npm run db:sidecars`, which also applies `prisma/sql/database-settings.sql` (`ALTER DATABASE … SET timezone TO 'UTC'`).
- **`scripts/dev/db-tier-local.sh`** runs the same floating `postgres:17`. It loads `migrate diff --from-empty` and the five sidecar files with `psql`.
- **The rehearsal container** read `PostgreSQL 17.12` and `Etc/UTC`.
- **The switch to a migration-built database is a later PR**, not this one. Both places will:
  - build with `prisma migrate deploy` from the history;
  - pin the exact 17 minor of the production project (today's project after its upgrade to 17);
  - pass `-c timezone=UTC` explicitly rather than rely on the image;
  - keep `check-db-sidecars.ts`, which already fails when the session, database or role zone is not UTC.
- **The UTC step stays owner-run on each project, at its turn.** The step is `ALTER DATABASE … SET timezone TO 'UTC'`, followed by three read-only checks: the database setting, the connecting role's own setting, and `SHOW timezone` on a fresh pooled session. Its place in the order is in `runbook-cutover.md`.

### 6. Every sidecar statement has a planned migration

`scripts/db/cutover-migration-plan.ts` assigns each `prisma/sql` statement to one of twelve migrations after `0_baseline`, folds the schema-declared rollout files into the baseline, and keeps `database-settings.sql` as the owner's step. A unit test fails an unplaced statement or a new file, so a sidecar added before the cutover arrives with its place; the DB tier runs each rendered file on Postgres 17 and rolls it back. Nothing is written to `prisma/migrations`. The table and hand edits: `docs/prisma/07-sidecars-to-migrations-plan.md`.

The owner decided three points of the plan on 2026-12-08:

- **`database-settings.sql` stays the owner's cutover-day statement**, not a migration. It needs database-owner rights and must hold before traffic. Rejected: a migration carrying a reviewed gate exception for its dynamic SQL.
- **The sidecars become twelve `0_baseline_NN_*` domain migrations.** Each name sorts after `0_baseline` and before any timestamped folder. Rejected: one object per migration (about 200 folders, each a deploy round trip, for objects already reviewed), and one combined file, where one failure blocks every guard.
- **`btree_gist` moves to the `extensions` schema after rehearsal 9** confirms, on the reset `familiarise-e2e` project, that both exclusion constraints still resolve their default operator class. Rejected: leaving it in `public`, which Supabase's security advisor flags.

`prisma/sql/uuidv7.sql` is placed by the same rule as every other function: it is owned as `function:uuidv7`, so the renderer writes `0_baseline_03_uuidv7`, with its pinned `search_path`, ahead of the guards.

**Rehearsals 1 and 2 run in CI.** `scripts/db/cutover-rehearsal.ts` builds the history from empty and the old way (schema SQL plus the replayed sidecars, never `db push`) on two scratch databases in CI's Postgres container. It times the first build and fails on any catalog difference not in `scripts/db/cutover-rehearsal-allowlist.json`; an allowlist entry that matches nothing also fails. On 2026-12-08 the first run found four function bodies whose source differed, because the renderer removed blank lines inside them. Bodies are now copied unchanged, and the diff is empty.

**Rehearsal 9 is scripted, and only the project is the owner's.** `scripts/db/rehearsal-9-supabase.ts` takes the reset `familiarise-e2e` project (which becomes dev) through `REHEARSAL_SUPABASE_URL`, `REHEARSAL_SUPABASE_POOLER_URL` and `REHEARSAL_SUPABASE_PROJECT_REF`, refuses the shared project's ref (today's project, which becomes production) and any project that already holds a table, applies the history with `btree_gist` in `extensions`, checks the roles, the Data API lockdown, both exclusion constraints, the pinned `search_path`, UTC and the transaction pooler, and diffs the project's `public` catalog against the local old-way build. Rejected: a script that creates and deletes the project itself, because nothing in the repository may create or delete a Supabase project. CI runs the build, the diff and the checks that need no Supabase role on plain Postgres, so the one real run is not spent on a typo.

### 7. The refund cap

The baseline's refund-cap trigger, `assert_payment_refunds_within_amount`, carries the tightened body from day one. The baseline carries it in `prisma/sql/payment-legs-triggers.sql` and `0_baseline_05_payment_guards`.

### 8. The gate after the rehearsals: lock risk, row changes and an always-present base

Rehearsal 3 found states the gate let through. The owner approved closing them on 2026-12-11.

- **Squawk lints for lock risk.** It is the tool for statements that scan or rewrite a table under a lock: a plain `CREATE INDEX`, a `CHECK` or foreign key without `NOT VALID`, `SET NOT NULL`. It accepts our `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;` shape and a lone `CONCURRENTLY` file. It runs only on pull requests, only on the migration files they touch, and never in the job that holds the database secret. `.squawk.toml` exempts the baseline, and excludes each rule `check-migrations.ts` already owns, with a reason.
- **`squawk-cli` is a pinned development dependency.** Version 2.75.0 ships its binary as a per-platform npm package, so it installs under `npm ci --ignore-scripts` and the lockfile's checksum covers it.
- **Row changes, grants and disabled guards are our own rules** (the last three rows of the table in rule 1), because they follow the `_contract` suffix and read `DO` bodies, and Squawk does neither.
- **A `DO` body keeps its line breaks until it is read.** The gate collapsed a statement to one line first, so the first `--` comment in a `DO` body hid every statement after it, including a `DROP COLUMN`.
- **A base ref is required in CI.** `check-migrations.ts` fails when migrations exist and it gets none. `db-migrate.yml` passes the head of its last successful run on the branch, so an edit made since the last migration is refused before `migrate deploy` ignores it.
- **The deploy gate refuses a database that holds tables but no migration history.** `migrate status` describes it like an empty one, and `migrate deploy` then stops with `P3005`.

### 9. The tooling proves which database it is about to touch

An external review on 2026-12-11 found three ways the tooling could act on the wrong database or pass a destructive change. Each was reproduced first.

- **The shadow database has one fixed name.** `migrate diff --from-migrations` wipes its shadow database. With the primary at `127.0.0.1` and the shadow at `localhost`, one database under two names, the check erased a populated table and reported success. `check-migrations.ts` now accepts only a database named `migrations_shadow` on a loopback host, and refuses when `DATABASE_URL` or `DIRECT_URL` has that name. CI and `scripts/dev/db-tier-local.sh` create it.
- **One parser says which database a URL names.** `scripts/ci/database-target.ts` uses the driver's own parser (`pg-connection-string`), reads the project from a Supabase host or a `postgres.<ref>` user, and reads nothing from a URL whose query moves the target. `db-migrate.yml` refuses unless that project equals `DATABASE_PROJECT_REF`, and the Netlify build refuses when `DATABASE_URL` and `DIRECT_URL` differ.
- **A `MERGE` that deletes or updates is contract-only.** Its `ON` clause can match every row, and `WHEN NOT MATCHED BY SOURCE THEN DELETE` removes whatever the source lacks, so no reading of its conditions makes it safe.

## What is deliberately not here

These items belong to later cutover pull requests:

- `0_baseline`, generated last, after renames C and D;
- the `REVOKE` of the Data API grants;
- `btree_gist` in the `extensions` schema;
- the domain guard migrations as files (their placement and renderer are rule 6);
- the deletion of `db push`, the `db:*` push scripts and `prisma/sql`;
- the history-replaying `scripts/db/sidecar-objects.ts`, which lands with that deletion, when its callers switch;
- the rewrite of root `AGENTS.md` section 2.3 and `prisma/AGENTS.md`;
- the switch of CI `db-guards` and `db-tier-local.sh` to `migrate deploy`.

The history itself, its generator, the `extensions` move and the CI switch landed with `docs/decisions/2026-12-11-generated-migration-history.md`.

## Consequences

- The cutover pull request adds SQL to a history whose checks already run in CI. A file that breaks a rule fails there before anyone rehearses it.
- A deploy preview builds with a warning while its pull request's migration is pending, and the pages that read the new schema fail on it until the migration is applied.
- Every merged migration waits for the owner to dispatch and approve `db-migrate.yml`; until then the `dev` or `prod` build is refused, and the build hook rebuilds it afterwards.
- A contract never ships with the code that makes it safe. A required column is first made nullable by an expand migration (`DROP NOT NULL`), the code that stops using it (Prisma `@ignore`) is deployed everywhere next, and the `_contract` drop follows in its own pull request.
- The recipe is portable. `migration-tooling-framework.md` holds the generic part, so another repository can adopt it; `ci-migrations.md` holds this repository's wiring.
- The Docker image and any other host get no build check; only Netlify runs one. A second host that serves traffic needs the same check before the cutover.

## Deprecated & Superseded Approaches

- **Inert until the lock file exists.** The first build command skipped the gate with a shell test for `migration_lock.toml`, and `migrate-gate.ts --build` passed without it. Superseded after the cutover: a deleted lock file would have switched the gate off, so both now refuse.
- **pgfence as the risk gate.** The design in `ci-migrations.md` proposed `npx @flvmnt/pgfence analyze` on the pending folders. The repository's own classification replaces it for compatibility, and Squawk for lock risk (rule 8). The classification is pinned by tests, needs no third-party binary in the job that holds the database secret, and its exceptions live in a reviewed file instead of inline ignores.
- **pgfence as the lock linter, when it was compared again on 2026-12-11.** Rejected: it is young, with one maintainer, and Squawk accepted our file shape on the first run.
- **Squawk for the row-change, grant and disabled-guard rules.** Rejected: it has no rule for the first two, its opt-in `ban-disable-trigger` knows neither `_contract` folders nor `DO` bodies, and it would not run on a push.
- **The `squawk-action` GitHub Action, and a pinned binary download.** Rejected: the npm package needs no extra action and no hand-kept checksum.
- **Squawk over the whole history on every run.** Rejected: an applied file cannot be edited, so a new rule in a later Squawk version would fail files nobody may fix.
- **A hard-coded base such as `origin/prod` in `db-migrate.yml`.** Rejected: it would treat every migration already on `dev` as new, so an edit to one would pass.
- **Matching `DATABASE_PROJECT_REF` anywhere in the URL.** Superseded by rule 9: a URL of another project with the ref in its password passed.
- **Comparing the shadow's host and port with the primary's.** Rejected in favour of a fixed name: a forwarded port or a host alias hides that two servers are one.
- **An optional base ref in CI.** Superseded by rule 8: the script skipped the check silently.
- **The folder name as the only contract gate (#2721).** Superseded by rule 1.
- **A push-triggered `db-migrate.yml` with one database secret (#2721).** Superseded by `workflow_dispatch` per database environment with the owner's approval, so a production migration rebuilds production.
- **Refusing every build while a migration is pending (the first draft of this tooling).** Superseded for previews, which now warn, because a pull request's migration is applied only after it merges.
