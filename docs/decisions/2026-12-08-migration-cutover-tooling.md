# ADR: The migration cutover tooling lands first, inert, and the baseline comes last

- **Status**: Accepted (owner decisions 2026-12-07). The tooling is built; it does nothing until `prisma/migrations/migration_lock.toml` exists.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: issue #3265 (the infrastructure tracker, Phase 4); issue #3257 (the infrastructure brief); pull request #2721 (the first cutover draft, whose tooling this rebuilds); `docs/prisma/02-schema-freeze-and-migration-cutover.md`; `.claude/skills/schema/references/ci-migrations.md`; `.claude/skills/schema/references/runbook-cutover.md`
- **Supersedes**: the folder-name-only contract gate and the push-triggered `db-migrate.yml` of #2721.

## Context

The schema is still managed by `prisma db push` and the hand-applied SQL in `prisma/sql/`. At the cutover, a new production project in Mumbai is built empty with `prisma migrate deploy` from a versioned history, and today's shared project becomes development. The history cannot be written yet, because renames C and D change table names first. The checks that keep the history safe can be written now. They are reviewed on their own, and rehearsed on a throwaway database, so the cutover pull request only adds SQL.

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

Four interpretations are deliberate:

- **`DROP NOT NULL` is allowed.** It relaxes a rule, and it is the expand step of every column removal.
- **A same-file replacement is allowed.** A file that drops a constraint, index, trigger, view, function or policy and creates the same name again is replacing it. This is the idempotent shape of every guard migration, for example `DROP CONSTRAINT IF EXISTS "c", ADD CONSTRAINT "c" CHECK (…)`.
- **Function bodies are not classified.** A body runs only when it is called. A `DO` block's body runs at once, so it is read.
- **Literals are blanked before matching.** A comment such as `'we DROP this later'` is not DDL.

**Reviewed exceptions.** `scripts/ci/migration-ddl-exceptions.json` lists the exceptions as objects with three fields: `migration` (the folder), `statement` (the statement as written; whitespace is collapsed before comparing) and `reason` (at least 20 characters). Its schema is a zod parse in the script. An exception that matches no destructive statement fails the check, so the list cannot go stale. A provable widening, such as `varchar(40)` to `text`, belongs here.

**What the gate cannot see.** It cannot see a tightened `CHECK` predicate or a tightened guard function body, because both are a re-creation under the same name. Review reads those.

**Proof.** `__tests__/db/migration-gates.test.ts` was written first and run against the salvaged gate: the unsuffixed `DROP COLUMN` and all 15 other new cases failed, and the 10 salvaged cases passed. The same test is green on the finished gate.

### 2. Ordering: migrate first, then build, and the build refuses to run ahead

- **The build.** Once the lock file exists, the Netlify build command runs `scripts/ci/migrate-gate.ts --build` before `npm run build`. It runs a read-only `prisma migrate status`, which needs `DIRECT_URL` in the build environment of every Netlify context. It refuses the build while any migration is pending or failed, or while the database cannot be reached.
- **The migration.** `.github/workflows/db-migrate.yml` runs `migrate deploy` and checks `migrate status` again. It then runs `check-db-sidecars.ts` and fires `NETLIFY_BUILD_HOOK_URL`, so a build that was refused is started again against the migrated database.
- **Expand and contract.** An empty dispatch input applies expand migrations only. Pending `_contract` folders apply only when the `workflow_dispatch` input names every one of them, because `migrate deploy` applies everything pending. The DDL gate guarantees that an ordinary folder is expand-only.
- **Inert today.** The Netlify command tests for the lock file in shell before it runs anything. `db-migrate.yml` is `workflow_dispatch` only, runs only on `refs/heads/dev`, and refuses before installing anything while the lock file is absent.
- **Approval environments, one per database.** The repository became public, and GitHub offers required reviewers on public repositories on every plan, including Free. The recommendation is two environments, created by the owner before the cutover PR. Each has the owner as required reviewer and the same two secret names, `DIRECT_URL` and `NETLIFY_BUILD_HOOK_URL`:

  - `database-dev` deploys only from `dev`. It holds the development project's pooler URL and the build hook of `dev`.
  - `database-production` deploys only from `prod`. It holds the production project's pooler URL and the build hook of `prod`.

  So a production migration rebuilds the production site, not `dev`. A dispatch from any other branch gets no secret, and every run, including a contract run, waits for approval. The cutover PR names the environment in `db-migrate.yml` and widens the job's branch rule, which allows only `dev` today. Nothing references them yet, because GitHub creates an unprotected environment on first use.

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
- **CI `db-guards`** pulls the floating tag `postgres:17` from three mirrors. The container's zone is `Etc/UTC` (the image default). The schema is built with `prisma db push` plus `npm run db:sidecars`, which also applies `prisma/sql/database-settings.sql` (`ALTER DATABASE … SET timezone TO 'UTC'`).
- **`scripts/dev/db-tier-local.sh`** runs the same floating `postgres:17`. It loads `migrate diff --from-empty` and the five sidecar files with `psql`.
- **The rehearsal container** read `PostgreSQL 17.12` and `Etc/UTC`.
- **The switch to a migration-built database is a later PR**, not this one. Both places will:
  - build with `prisma migrate deploy` from the history;
  - pin the exact 17 minor of the production project;
  - pass `-c timezone=UTC` explicitly rather than rely on the image;
  - keep `check-db-sidecars.ts`, which already fails when the session, database or role zone is not UTC.
- **The UTC step stays owner-run on the new project.** The step is `ALTER DATABASE … SET timezone TO 'UTC'`, followed by three read-only checks: the database setting, the connecting role's own setting, and `SHOW timezone` on a fresh pooled session. Its place in the order is in `runbook-cutover.md`.

### 6. The refund cap

The baseline's refund-cap trigger, `assert_payment_refunds_within_amount`, carries the tightened body from day one. That is an item for the baseline pull request, not this one.

## What is deliberately not here

These items belong to later cutover pull requests:

- `0_baseline`, generated last, after renames C and D;
- the `REVOKE` of the Data API grants;
- `btree_gist` in the `extensions` schema;
- the domain guard migrations;
- the deletion of `db push`, the `db:*` push scripts and `prisma/sql`;
- the history-replaying `scripts/db/sidecar-objects.ts`, which lands with that deletion, when its callers switch;
- the rewrite of root `AGENTS.md` section 2.3 and `prisma/AGENTS.md`;
- the switch of CI `db-guards` and `db-tier-local.sh` to `migrate deploy`.

## Consequences

- The cutover pull request adds SQL to a history whose checks already run in CI. A file that breaks a rule fails there before anyone rehearses it.
- A deploy preview is refused by the build check while its pull request's migration is pending. Whether previews should only warn is an open owner question.
- The Docker image and any other host get no build check; only Netlify runs one. A second host that serves traffic needs the same check before the cutover.

## Deprecated & Superseded Approaches

- **pgfence as the risk gate.** The design in `ci-migrations.md` proposed `npx @flvmnt/pgfence analyze` on the pending folders. The repository's own classification replaces it. It is pinned by tests, needs no third-party binary in the job that holds the database secret, and its exceptions live in a reviewed file instead of inline ignores.
- **The folder name as the only contract gate (#2721).** Superseded by rule 1.
- **A push-triggered `db-migrate.yml` (#2721).** Superseded by `workflow_dispatch` only until the cutover PR decides the trigger.
