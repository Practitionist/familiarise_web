---
name: schema
description: How to evolve a live relational database schema without destroying customer data — what production teams actually do instead of resetting the database (expand and contract, dual writes, batched backfills, shadow reads, N-1 compatible deploys), which changes are free and which take an exclusive table lock, the Prisma Migrate mechanics that make or break it (migrate dev vs deploy vs db push, the shadow database, baselining an existing database, drift, recovering a failed migration, why CREATE INDEX CONCURRENTLY fails inside a migration), how to order the database change against the application deploy on any host, and this repository's own posture (every schema change a reviewed migration folder applied to the dev project and then production by an owner-approved workflow, a local-only migrate dev, and the record of the December 2026 cutover from db push), and a live-data playbook that sets each change this repository made against mock data next to how it must run against production data. Load when the user says "live data", "production data", "what if we had real data", "migration", "migrate", "db push", "schema change", "rename a column", "rename a table", "drop a column", "add a required field", "backfill", "zero downtime", "drift", "baseline", "expand and contract", "ALTER TABLE", "table lock", "supabase", "pooler", "migrate deploy in CI", "migration conflict", "cutover", "rehearsal", or is editing prisma/schema.prisma, prisma/sql/, prisma.config.ts, or anything under prisma/migrations/.
---

# Schema evolution

This is the index for changing a database schema that already holds data someone
cares about. The doctrine below is inline because every rule in it is the kind
that is only learned by breaking production once. The references carry the
detail for a specific concern.

| Reference                                   | Purpose                                                                                                                                                                                                                                                                                                                                                                 | Read it when                                                                                                                                                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `references/change-catalog.md`              | Every class of schema change, one row each — the lock it takes, whether it rewrites the table, what the ORM generates by default, and the safe recipe that replaces it.                                                                                                                                                                                                 | Before writing any DDL, to find out what the change you want actually costs.                                                                                                       |
| `references/expand-contract.md`             | The multi-deploy playbooks — renaming a column or table, changing a type, adding a required field, splitting a table, plus dual writes, batched backfills, shadow reads and the reverse cutover.                                                                                                                                                                        | The catalog told you the change is destructive and needs more than one deploy.                                                                                                     |
| `references/prisma-mechanics.md`            | Prisma-specific machinery — `migrate dev` vs `deploy` vs `db push`, the shadow database, baselining, drift, recovering a failed migration, editing generated SQL, enum and concurrent-index quirks.                                                                                                                                                                     | Running a Prisma command against a database you cannot afford to reset, or a migration has already gone wrong.                                                                     |
| `references/deployment.md`                  | Ordering the database change against the application deploy on any host — the N-1 compatibility rule, migrate-before-deploy, advisory locks, pooled versus direct connections, rollback, backups.                                                                                                                                                                       | Wiring migrations into CI/CD, or deciding whether the schema or the code ships first.                                                                                              |
| `references/supabase.md`                    | Supabase specifics — session versus transaction pooler, IPv4 for CI, timeouts, branching, free-plan limits, the dedicated role, why not to use MCP `apply_migration`.                                                                                                                                                                                                   | Choosing a connection string for a migration, or deciding anything about the Supabase plan or branching.                                                                           |
| `references/migration-tooling-framework.md` | The portable recipe for shipping migrations: expand versus contract and the `_contract` suffix (with a three-deploy rename), the history gate's rules, the build check and its preview policy, the dispatch workflow, approval environments versus dispatch only, how to adopt it in another repository, and how to convert hand-applied SQL into the first migrations. | Setting up migration CI in any repository, asking what `_contract` means, or planning where hand-applied SQL lands in a new history.                                               |
| `references/ci-migrations.md`               | This repository's wiring of that framework: the file paths, Netlify's `CONTEXT` and build hooks, the Supabase pooler, the `database-production` and `database-dev` environments, and the failure recovery.                                                                                                                                                              | Changing the migration tooling here, or running `db-migrate.yml`.                                                                                                                  |
| `references/conflicts.md`                   | Keeping the migration list linear across branches and worktrees — timestamps, rebasing, regenerating, the CI linear-history check.                                                                                                                                                                                                                                      | Two pull requests both add a migration, or a rebase touched `prisma/migrations`.                                                                                                   |
| `references/sidecars-as-migrations.md`      | How CHECKs, triggers, partial indexes and views change as migrations, and what Prisma can and cannot ignore.                                                                                                                                                                                                                                                            | Changing a CHECK, trigger, partial index, view or SQL function.                                                                                                                    |
| `references/runbook-cutover.md`             | The cutover checklist as run in December 2026 (done, kept as history), and the P3009/P3018 failure recovery.                                                                                                                                                                                                                                                            | Recovering a failed migration, or reading how the cutover ran. What the baseline created is in `docs/start-here/12-how-the-database-is-built-and-changed.md`, in sections 3 and 4. |
| `references/id-strategy.md`                 | Choosing and minting primary keys — `bigint` versus UUID versions, UUIDv7's layout and ordering, client-side versus database-side generation, why secrets stay random, and retyping `text` ids to `uuid`.                                                                                                                                                               | Choosing an id type, minting an id outside the ORM, or changing an id column's type.                                                                                               |
| `references/live-data-playbook.md`          | For each kind of change — renames, money types, timestamps, ids, drops, constraints, indexes, outboxes, sidecars, JSON enum values, cache keys, wire keys — how it ran here on mock data and how it must run on live data, with locks, rollback and a tested SQL example.                                                                                               | Asking "what if this table held real customers' rows?", or before any change to a database that cannot be reseeded.                                                                |
| `references/this-repo.md`                   | What this repository actually does — a migration folder per change, `db:migrate:dev` against a local database, `db-migrate.yml` to dev then production, the object check, the two Supabase projects — and the record of the cutover.                                                                                                                                    | Making a schema change **in this repository**, or planning the launch cutover.                                                                                                     |

Everything except `references/this-repo.md` and `references/ci-migrations.md` is deliberately portable. It assumes
PostgreSQL and Prisma because that is the common case, it notes where MySQL
differs, and it makes no assumption about the host: the same rules hold on
Vercel, Netlify, Fly, Render, Railway, a container on ECS, or a long-lived VM.
Anything specific to this repository's hosting or database provider lives in
`references/this-repo.md` and nowhere else.

## The short answer to "do they wipe the database?"

No. A company with live customers never resets a production database to apply a
schema change, and there is no tier of company at which that becomes acceptable.
Dropping and recreating is a development-environment move, and the reason it
feels like the only option is that the ORM presents it as one: Prisma cannot
detect a rename, so a renamed model or field is emitted as a `DROP` followed by
a `CREATE`, and the destructive plan is the default plan rather than a considered
one. The entire discipline below exists to replace that default.

What production teams do instead is refuse to make any single change that is
simultaneously destructive and irreversible. A change that would be destructive
in one step is decomposed into a sequence of individually safe steps, each of
which leaves the database readable and writable by both the currently deployed
application and the one about to be deployed. The sequence takes longer in
calendar time — a rename is three deploys, not one — and that is the price of
never having a moment where the running code and the live schema disagree.

## Doctrine

**The schema and the application are deployed separately, so they must be
compatible in both directions.** There is no instant at which the database and
every running application instance change together. During a rolling deploy, old
and new instances serve traffic at the same time; a queued job or a webhook
retry can execute yesterday's code against today's schema. Every intermediate
schema state must therefore work with the code on both sides of the deploy. This
is the single rule from which everything else follows, and it is why a rename
cannot be one step: at the moment the column is renamed, the still-running old
code selects a column that no longer exists.

**Additive changes are cheap; destructive changes are expensive; there is no
third category.** Adding a nullable column, adding a table, and building a
non-unique index concurrently are all safe to ship whenever you like, because no
deployed code depends on them. A concurrent **unique** index is the exception
that proves the rule: it fails outright if duplicates already exist, and it
rejects conflicting writes while it is still being built, so it belongs with the
ordered changes and follows the recipe in `references/change-catalog.md`. Dropping a column, renaming anything, tightening a type, and
adding a `NOT NULL` constraint to a populated table are all destructive, because
each of them can break code that is still running or reject rows that already
exist. Classify the change before writing the DDL, not after.

**Never let the ORM generate destructive SQL unreviewed.** Generate the
migration without applying it, read the SQL, and replace every `DROP`/`CREATE`
pair that was meant to be a rename with the corresponding `ALTER TABLE ... RENAME`.
`prisma migrate dev --create-only` exists exactly so that this review can happen
before anything touches a database. A migration that contains `DROP COLUMN` or
`DROP TABLE` and was not consciously intended to lose that data is a bug that
has already been written.

**A lock you did not plan for is an outage.** PostgreSQL grants locks in FIFO
order, so a DDL statement waiting for an `ACCESS EXCLUSIVE` lock queues every
subsequent query behind it, including reads it does not conflict with. A
statement that would have taken five milliseconds can therefore take the site
down for as long as the oldest open transaction runs. Always set `lock_timeout`
so the migration fails fast and retries instead of forming a queue, and know
which lock class each statement takes before you run it.

**Backfill in batches, never in one transaction.** A single `UPDATE` over
millions of rows holds locks and bloats the write-ahead log for the whole of its
runtime, and if it fails at the end, all of it is rolled back. Backfills are
therefore chunked, committed per chunk, restartable from where they stopped, and
run outside the migration that added the column.

**Roll forward, do not roll back.** Once a migration has partially applied
against live data, the recovery path is almost always another migration, not a
reversal — a down migration cannot restore data that a `DROP COLUMN` already
destroyed, and it usually has to run against a schema that no longer matches
what it was written for. Backups exist for the catastrophic case; forward fixes
are for every other case.

**The schema change is not done when the column exists.** It is done when the
old column is gone, the old code paths are deleted, and the contract step has
shipped. An expand step left permanently unfinished is worse than the original
schema, because now two columns exist and nobody knows which one is true.

**A trigger that rebuilds a summary must fire once per statement, not once per row.** Every trigger in the migration history today is a guard: an immutability check, a deferred constraint trigger such as `ledger_txn_balanced` or `payment_legs_sum_to_amount`, a state-machine guard that also stamps the columns it owns (`collaborator_transition_guard` stamps `acceptedAt` and `endedAt`, so no writer sets them), or a cap that counts one parent's live rows behind a row lock on that parent (`collaborator_plan_caps`). Constraint triggers can only be `FOR EACH ROW` in Postgres, so they stay row-level. Each row event runs the function again: `ledger_txn_balanced`, for example, re-sums one transaction's entries. Keep that per-row work small, scoped to one transaction or entity, and never re-aggregate a growing table on every event. A trigger that recomputes an aggregate, a cache or a summary table is different. Written `FOR EACH ROW`, it reruns the whole rebuild once for every row a bulk statement touches. Write it as `FOR EACH STATEMENT` with transition tables (`REFERENCING NEW TABLE AS ...`), or mark the affected rows dirty and let a sweep rebuild them in batches. Issue #2493 records why.

**A migration reaches a hosted database only through `db-migrate.yml`, and every run waits for one human approval per database.** Every merge into `dev`, and release into `prod`, starts the run; it asks for approval only when `prisma/migrations` changed since the last migrated commit, applies nothing until the owner approves it in that database's GitHub environment, and then applies every folder pending at its commit. A destructive `_contract` step is never automatic: while one added since the last migrated commit is pending, a merge-started run ends before approval is asked, and the owner starts the run by hand with every pending `_contract` name. Until a run has applied a merged folder the Netlify build check (`scripts/ci/migrate-gate.ts --build`) refuses a production or branch-deploy build and warns on a preview. Never `prisma db push`, never `migrate dev` against a Supabase project, and never a hand-applied statement: a change made outside the history is drift that `db-live-drift.yml` reports.

**A migration and the code that uses it are one unit, checked on a database built from that pull request's own migrations.** They merge together in one pull request or not at all. A pull request's migration is never applied to the dev project, or any shared database, before the merge, and "merge, test on dev, revert" is not a plan, because Prisma Migrate has no automatic undo and a reverted code change leaves the migration applied. Before merging, the owner builds a local Postgres 17 from the pull request's migrations (`npm run db:schema-pr-local`, which refuses any server that is not on this machine and never seeds or starts the app), seeds it and runs `next dev` against it: `docs/prisma/10-check-a-schema-pr-locally.md`. At the Supabase Pro upgrade a preview branch per schema pull request replaces the local database: `docs/prisma/02-how-a-migration-ships.md`, section 4.1 (planned). With several schema pull requests open, one merges at a time; the others merge `dev` in and `git mv` their folder to a later timestamp when it now sorts before `dev`'s newest, which the "Migration history gate" step of CI (`scripts/ci/check-migrations.ts`) fails on. Record: `docs/decisions/2026-12-12-schema-pr-is-one-unit-checked-on-its-own-database.md`.

**After `migrate deploy`, run `scripts/ci/check-db-sidecars.ts` with `DATABASE_URL` set to the URL you migrated; never trust "No pending migrations".** It checks every object the history declares. Run from a checkout without `prisma/migrations`, `migrate deploy` reports success on an empty database. Before you seed, check the Supabase project ref in `DATABASE_URL` yourself: `prisma/seed.ts` still confirms only the host, and every project in a region shares the pooler host. Detail: `docs/prisma/09-cutover-lessons.md`, lessons 3 to 5 and 13.

## Expand, contract and the `_contract` suffix

An **expand** migration only adds (a table, a nullable column, an index, a relaxed
rule such as `DROP NOT NULL`), so it is applied before the code that uses it. A
**contract** migration removes or narrows (`DROP`, `RENAME`, a type change,
`SET NOT NULL`), so it is applied only after every running copy of the code has
stopped using what it removes. Contract folders end in `_contract`. The history
gate refuses destructive DDL in any other folder, and the migration workflow
applies pending contracts only when the person running it names every one.
Because the build check holds production while any migration is pending, a
contract never ships in the same pull request as the code that makes it safe:
first stop using the column (Prisma: `@ignore`, after an earlier expand
migration has made a required column nullable) and deploy that everywhere, then
merge the `_contract` drop and start the run by hand with its name. While that folder is pending, every production and branch build on that database, and every run that does not name it, is refused, so merge a contract only when you are ready to start the named run. The three-deploy rename is worked
through in `references/migration-tooling-framework.md`, section 1.

## Where to start

If you are about to change a schema, read `references/change-catalog.md` first
and find the row matching your change; it will either tell you the change is
free or send you to `references/expand-contract.md` for a playbook. If a Prisma
command has already failed or a database is already inconsistent, go straight to
`references/prisma-mechanics.md`. If a change is about to run against rows you cannot recreate, or you are asking
what an earlier pre-launch change would have cost with live data, read
`references/live-data-playbook.md`. If you are working in this repository rather
than reasoning in general, read `references/this-repo.md` before anything else:
it names the two projects, the local-only `npm run db:migrate:dev`, and the
workflow that applies a merged migration.

## Find a rule fast

Each row names the place that holds the rule, so you do not have to read every reference.

| You need to know                                                                                                                                  | Read                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How a migration gets from a pull request to dev and to production, and what each gate does                                                        | `docs/start-here/12-how-the-database-is-built-and-changed.md`, section 5; the workflow wiring is `references/ci-migrations.md`                                                           |
| What the baseline created (tables, guards, the `demand` view, row-level security, the Data API revoke) and what each rehearsal proved             | `docs/start-here/12-how-the-database-is-built-and-changed.md`, sections 3 and 4; what each one of the guards protects is in the tables of `docs/prisma/03-what-the-database-enforces.md` |
| Which commands an agent may run: `db push`, `migrate dev` and `migrate resolve` are denied, `migrate deploy` asks, `db:migrate:dev` is local only | `prisma/AGENTS.md`, rules 3 and 7; `.claude/settings.json`; the table in section 5.1 of the start-here page                                                                              |
| What the Supabase SQL hook allows: reads anywhere, data writes on familiarise-dev, every other write asks and is refused in bypass mode           | `prisma/AGENTS.md`, rule 7; `.claude/hooks/supabase-sql-gate.ts`                                                                                                                         |
| Which database the CI release Build job reads, the steps to keep, and the command that checks the wiring                                          | `references/ci-migrations.md`, "The release build's database in CI"                                                                                                                      |
| Supabase plan limits, backups, the pooler-host trap, the harmless PostgREST and tick-claim log entries                                            | `docs/deployment/database-environment-facts.md`, section 1                                                                                                                               |
| Netlify per-context values, how `BETTER_AUTH_URL` is set per deploy, dotenv order, environment secrets, required reviewers, the site password     | `docs/deployment/database-environment-facts.md`, sections 2 and 3                                                                                                                        |
| The seed's refusals, the TOTP `invalid tag` failure and its repair script, hashed email codes, dev data writes through the MCP                    | `docs/deployment/database-environment-facts.md`, section 4; `docs/start-here/10-environment-split.md`                                                                                    |
| Whether a pull request can have its own preview database, what Supabase branching, Neon and a schema per pull request would cost and why          | `docs/deployment/preview-database-options.md`                                                                                                                                            |
| The traps the cutover met, told as events                                                                                                         | `docs/prisma/09-cutover-lessons.md`                                                                                                                                                      |
