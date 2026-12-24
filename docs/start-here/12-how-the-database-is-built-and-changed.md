---
type: explanation
audience: engineer
status: live
last-reviewed: 2026-12-12
---

# How the database is built and changed

This page is for a new engineer or agent who has to change the database schema and wants to understand the whole path from a file in a pull request to a table in Supabase, without opening the code. It explains what the database is made of, how it was rebuilt from versioned migrations in December 2026, how a migration reaches each of the two databases, who is allowed to run which command, and what to do when something goes wrong. The step-by-step rules for authoring a change are in `.claude/skills/schema/SKILL.md` and `prisma/AGENTS.md`; this page is the picture those rules sit in. Allow twenty minutes.

## 1. The short version

There are two Supabase databases and no third one. `familiarise-prod` serves the production site. `familiarise-dev` serves everything else that needs a hosted database: local checkouts, Netlify deploy previews and the `dev` branch deploy at `dev.familiarisenow.com`. Each was built from nothing by one command, `prisma migrate deploy`, reading the folders under `prisma/migrations`, and each changes only when that same command applies a new folder. The exceptions are settings that are not migrations and that the owner applies by hand once per project, such as setting the database time zone to UTC. The command runs inside one GitHub workflow, `.github/workflows/db-migrate.yml`, which a merge into the matching branch starts and which waits for the owner's approval in a GitHub environment.

Before 11 December 2026 it was different. One shared project served development and production alike, the schema file was pushed straight at it with `prisma db push`, and a second set of SQL files (the "sidecars" under `prisma/sql`) was applied by hand to add everything Prisma's schema cannot express. That arrangement is retired. `prisma/sql` is frozen, nothing applies it, and the section "Deprecated & Superseded Approaches" below records what the old way got wrong so that nobody rebuilds it.

## 2. What lives where

| Place                                                      | Reads which database                                                                                   | How its schema changes                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Netlify production context (`familiarisenow.com`)          | `familiarise-prod`                                                                                     | `db-migrate.yml` dispatched from `prod`, approved by the owner          |
| Netlify `dev` branch deploy, deploy previews, local `.env` | `familiarise-dev`                                                                                      | `db-migrate.yml` dispatched from `dev`, approved by the owner           |
| CI's `checks` and `build` jobs                             | A throwaway Postgres 17 container, built from the pull request's migrations and discarded with the job | `prisma migrate deploy` inside each job (`.github/actions/postgres-17`) |

The record of how production came to be a new project rather than the old one wiped is in `docs/deployment/db-split-plan.md`, section "What actually happened". The per-context settings are in the same file, section "Environment changes by place". Why the release Build job reads a throwaway database and not `familiarise-dev` is in `docs/decisions/2026-12-12-ci-build-on-a-throwaway-database.md`; Netlify's own builds still read the project of their context.

## 3. What the first migrations build

A fresh database starts empty, so the history has to create everything. It does so in fourteen folders that sort in a fixed order, because Prisma applies folders in byte order of their names and `0_baseline` sorts before `0_baseline_01`, which sorts before `0_baseline_02`, and so on. Two later folders (`20261211180000_erasure_request_outlives_account` and `20261211180100_erasure_request_fkey_validate`) bring the total to sixteen, which is what production was built from. A seventeenth, which renames the `Membership` table to `OrgMembership`, is in an open pull request and is **planned**, not on `dev`.

```mermaid
flowchart TD
  A["0_baseline: 187 tables, 164 enum types, keys, indexes, foreign keys"] --> B["01 data API lockdown: revoke every grant held by anon and authenticated"]
  B --> C["02 extensions: btree_gist in the extensions schema"]
  C --> D["03 uuidv7: the uuidv7() function"]
  D --> E["04 to 11 guards: CHECKs, exclusion constraints, functions and triggers"]
  E --> F["12 analytics views: the demand view"]
  F --> G["13 row-level security: on for every table, with no policy"]
  G --> H["Later folders: one folder per change, named yyyymmddhhmmss_what"]
```

Each part has a plain job.

- **Tables, keys, indexes and enums (`0_baseline`).** The shape Prisma generates from `prisma/schema.prisma`: 187 tables, 164 enum types, the primary and foreign keys, and the ordinary and unique indexes.
- **The data API lockdown (`0_baseline_01_data_api_lockdown`).** Supabase can expose every table in `public` over HTTP to anyone holding the publishable key. This migration revokes everything the two public roles, `anon` and `authenticated`, hold, including the default grants for tables created later, so that door opens onto nothing. It does the revoke only when both roles exist, which is why a plain local Postgres, which lacks them, takes the "no roles" branch and still passes.
- **Extensions and `uuidv7()` (`0_baseline_02_extensions`, `0_baseline_03_uuidv7`).** The exclusion constraints below need the `btree_gist` extension, which is created in a schema named `extensions`. Row ids are UUIDv7, and `uuidv7()` is the database-side function that mints one (code mints them with `newId()`, `lib/ids/new-id.ts`).
- **Guards (`0_baseline_04_booking_guards` to `0_baseline_11_platform_guards`).** The rules that must hold even if the application has a bug. There are two exclusion constraints: `occurrence_no_confirmed_overlap` (one expert cannot have two confirmed sessions that overlap in time) and `program_assignment_no_active_overlap`. There are six constraint triggers that run at commit, among them `ledger_txn_balanced` (a ledger transaction's debit entries and credit entries add up to the same number of paise) and `payment_legs_sum_to_amount` (a payment's funding legs add up to its amount), and further triggers that make ledger rows and booking history append-only. Every function pins `search_path` to `public, pg_temp`.
- **The demand view (`0_baseline_12_analytics_views`).** One view, `demand`, that unions the appointment waitlist with the window backup interest, created with `security_invoker = true` so it runs with the permissions of whoever reads it.
- **Row-level security (`0_baseline_13_row_level_security`).** Every table has row-level security switched on and **no policy**. With no policy, `anon` and `authenticated` can read and write nothing, and the application's own role, `postgres`, bypasses row-level security, so the app is unaffected. This is the second lock on the data API. The enforcer is `__tests__/schema/row-level-security.vt.test.ts`, and the reasoning is in `docs/compliance/04-rls-design-memo.md`.

Constraints and triggers cannot be seen by Prisma's own drift tool, which compares only what the schema file can describe. `npm run db:check` (`scripts/ci/check-db-sidecars.ts`) is the tool that reads the migration history and confirms that every named object it leaves in place exists in the database.

## 4. The rehearsals and what each proved

The rebuild was practised before it was done. Rehearsals 1 to 8 ran on a throwaway local Postgres 17 with no hosted database involved; rehearsal 9 ran on a real Supabase project. Their scripts have mostly been deleted after the cutover (rehearsals 3, 4, 7 and 8 remain under `scripts/dev/cutover-rehearsals/`), and `docs/prisma/08-cutover-rehearsals.md` has the details of each.

| Rehearsal | What it did                                                                             | What it proved                                                                                                                                                                                                                                                                                                                      |
| --------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 and 2   | Built a database from the history and one the old way, then compared catalogs           | The history creates the same objects as the old build. It also caught a renderer that had changed four function bodies.                                                                                                                                                                                                             |
| 3         | Ran the migration gate and the history checks against every state the history can be in | What `migrate status`, `check-migrations.ts` and `migrate-gate.ts` say in each state, and that an exit code alone is not enough to act on.                                                                                                                                                                                          |
| 4         | Made a migration fail halfway, with and without the transaction wrapper                 | What stays committed when a migration fails, and the recovery steps with `migrate resolve`. This is why every migration is wrapped in `BEGIN; … COMMIT;`.                                                                                                                                                                           |
| 5         | `pg_dump` of a seeded database, restored into a fresh server                            | A dump restores with the same rows and catalog, and a dump does not carry roles, role settings or the database time zone.                                                                                                                                                                                                           |
| 6         | The whole database test tier on a database the history built                            | The tier's tests pass on a history-built database, as they do on the old build. It ran on GitHub, because it takes about 15 minutes there.                                                                                                                                                                                          |
| 7         | A booking, a payment, a refund and a payout end to end                                  | The money path runs on a history-built database and the ledger balances.                                                                                                                                                                                                                                                            |
| 8         | The same answers with the session time zone set to Asia/Kolkata and to UTC              | Which answers change with the zone: a date or an instant written in a Kolkata session reads back 19,800 seconds (five and a half hours) wrong. The application's pool always opens a UTC session (`utcPoolConfig`), so only other ways in, such as the SQL editor or `psql`, can show it. This is why every database is set to UTC. |
| 9         | The history applied to a real Supabase project through the session pooler               | On a real project: 14 folders applied in 3.36 seconds, row-level security on all 187 tables with no policy, `anon` and `authenticated` holding no grant and refused with error 42501 over HTTP, both exclusion constraints refusing an overlap with error 23P01, and every function pinned to `search_path`.                        |

Rehearsal 9 also left something behind that matters later: it builds tables with plain queries and writes no `_prisma_migrations` row, so a project it has touched cannot be built again with `migrate deploy`. The project was recreated empty instead. That is recorded as lesson 5 in `docs/prisma/09-cutover-lessons.md`.

## 5. How a migration reaches each database

```mermaid
sequenceDiagram
  participant Dev as Engineer
  participant CI as CI on the pull request
  participant Owner as Owner
  participant GH as db-migrate.yml
  participant DB as familiarise-dev
  participant NL as Netlify build
  Dev->>Dev: npm run db:migrate:dev -- --create-only (local database only)
  Dev->>CI: pull request with the folder and the code that uses it
  CI->>CI: history gate, Squawk lock lint, throwaway Postgres built from the history
  Owner->>Owner: check the screen on a database built from the PR's own migrations
  Owner->>CI: merge into dev
  CI->>GH: the push to dev starts the run, which waits in database-dev
  NL->>NL: the dev build asks migrate-gate, finds a pending migration, refuses
  Owner->>GH: approve the waiting run
  GH->>DB: migrate deploy, migrate status, db:check object check
  GH->>NL: fire the build hook
  NL->>NL: the build asks again, nothing pending, passes
```

The same sequence runs for production, with these differences: the release pull request's merge into `prod` starts the run, the environment is `database-production`, and the target is `familiarise-prod`.

One approved run applies every folder pending at its commit, so several merges before an approval need at most two approvals: the run already waiting, then the newest one queued behind it, which applies the folders of any run that GitHub cancelled while it queued. That newest run checks for a pending `_contract` folder from the last migrated commit, so a contract in a cancelled run still stops it before approval is asked. While a run waits, the site keeps serving its previous build, because the build the merge started was refused; the run's build hook publishes the new one. An ordinary folder that adds a constraint can make the database refuse a write from that previous build in the minutes between the run and the rebuild, so such a folder must accept every row the live code writes.

The pieces, and what enforces each:

- **The history gate** (`scripts/ci/check-migrations.ts`, the "Migration history gate" step of `.github/workflows/ci.yaml`) fails a pull request whose folder sorts before the newest folder on the base branch, whose folder edits or deletes an applied one, whose SQL lacks the `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;` shape, or that contains destructive SQL outside a folder ending `_contract`. Squawk lints the new file for lock risk.
- **The `_contract` input.** A folder ending `_contract` drops or renames something, and it is never applied by a run a merge started. `db-migrate.yml` has one input, `migration`, which only a hand-started run (Actions, DB Migrate, Run workflow, on the branch) can fill. Left empty, as on every merge-started run, it applies expand folders only. A pending contract folder runs only when the input names every pending contract folder exactly, comma-separated. While one added since the last migrated commit is pending, a merge-started run ends before approval is asked, with a notice naming the input to use (`scripts/ci/pending-contracts.ts`); this also catches a contract an earlier push added whose own run did not apply it. If the last migrated commit cannot be found, a contract the check misses is refused by `migrate-gate.ts` after approval with the same advice. `migrate-gate.ts` (deploy mode) enforces this and refuses a database that holds tables but no migration history. While a contract is pending, every production or branch build on that database and every run that does not name it is refused, so a contract pull request merges only when the owner is ready to start the named run.
- **A hand-started run** is also how a failed or rejected run is retried once its cause is fixed, and how a merge is migrated when its push started no run: a push made with a workflow's own token starts none. Every other push to `dev` or `prod` starts one, which asks for approval only when `prisma/migrations` changed since the last migrated commit, or when that cannot be told.
- **The build check** (`migrate-gate.ts --build`, run from the `[build]` command in `netlify.toml` on every build; a checkout without `prisma/migrations/migration_lock.toml` is refused in every context). In the production context and in a branch deploy, a pending migration refuses the build, so code never goes live ahead of its schema. In a deploy preview it only warns, with a banner saying the preview was built ahead of its schema, because a pull request's own migration cannot be applied before it merges. Any other or missing Netlify context refuses.
- **The object check** (`npm run db:check`). `db-migrate.yml` runs it after `migrate status`. By hand, `DATABASE_URL=<url> npm run db:check` reads the catalog and the time zone, writes nothing, and exits 0 with a warning when `DATABASE_URL` is unset. Run it after any `migrate deploy` rather than trusting "No pending migrations", which Prisma also prints when it was run from a checkout with no `prisma/migrations` folder at all.
- **A failure is never retried automatically.** A half-applied migration is recovered by a person, using "When a migration fails" in `.claude/skills/schema/references/runbook-cutover.md`.

### 5.1 Who may run which command

`.claude/settings.json` holds the permission rules for Claude Code, and `.claude/hooks/supabase-sql-gate.ts` holds the rule for the Supabase MCP. They are guards for agents, not a boundary: the rules match command text, so another spelling of a forbidden command is still forbidden.

| Command or tool                                                                              | Rule                                                                                                                                               |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prisma db push`, `migrate dev`, `migrate reset`                                             | Denied.                                                                                                                                            |
| `prisma migrate resolve`                                                                     | Denied. Marking a migration applied or rolled back rewrites history, so the owner does it by hand.                                                 |
| `prisma migrate deploy`                                                                      | Asks. A local rehearsal against a throwaway database may need it; a hosted database never gets it by hand.                                         |
| `npm run db:migrate:dev`                                                                     | Allowed, and refuses any database that is not on this machine (`localMigrateRefusal` in `scripts/ci/database-target.ts`).                          |
| `npm run db:seed*`                                                                           | Denied for agents. The seed refuses the production project and demands a confirmation of the project ref (section 7).                              |
| Supabase MCP `execute_sql`, a read                                                           | Runs without a prompt on any project.                                                                                                              |
| Supabase MCP `execute_sql`, `INSERT`, `UPDATE`, `DELETE`, `MERGE`                            | On `familiarise-dev`, runs without a prompt. On any other project, or with no `project_id`, it asks, and in bypass-permissions mode it is refused. |
| Supabase MCP `execute_sql`, DDL, `SET`, `DO`                                                 | Asks on every project and is refused in bypass-permissions mode.                                                                                   |
| Supabase MCP `apply_migration`, `create_branch`, `merge_branch`, and the other project tools | Ask.                                                                                                                                               |

## 6. The rule for a schema pull request

A migration and the code that uses it are one unit: they merge together in one pull request or not at all, and the migration is never applied to `familiarise-dev` or any shared database before the merge. The owner checks the screen the change is for on a database built from that pull request's own migrations before merging. One schema pull request merges at a time, and a folder that now sorts before `dev`'s newest is renamed to a later timestamp with `git mv`. The decision, the local procedure and the planned Supabase preview branches are written up in the open pull request "docs(schema): a schema PR is one unit and its UI is checked on a database built from its own migrations", which adds a decision record dated 12 December 2026 and a how-to for the local check to `docs/decisions/` and `docs/prisma/`. Read them there once that pull request is on `dev`; this page does not repeat them. In short, until the Supabase Pro upgrade the owner builds a local Postgres 17 database from the pull request's own migrations with `prisma migrate deploy`, confirms it with `npm run db:check`, seeds it, runs the app against it and looks at the screens the change touches. That database is never a hosted one, so nothing needs undoing if the pull request is sent back. The research behind the planned preview branches is `docs/deployment/preview-database-options.md`.

Two reasons for the rule are worth stating here because they explain the history.

First, "merge, test on `dev`, revert" cannot work. Prisma Migrate has no automatic down migration. Reverting the code leaves the migration applied, so the database and the code then disagree until someone writes a forward migration, and a `DROP COLUMN` cannot be undone at all, because the data is gone.

Second, `db push` hid the problem. With one shared database and a push straight from a worktree, the database often ran ahead of the code on `dev`: a column existed before the code that used it had merged, or a pushed schema from an older worktree proposed to drop the newest columns. Everything seemed to work, which is how the past incidents arose. Versioned migrations remove that: the database can only be ahead of the code by a folder that is on `dev`, and the build check refuses to publish code that is behind its schema.

## 7. A worked example

The two folders that followed the baseline show the shape of a careful change. On 11 December 2026 the erasure-request table had to outlive the account it describes, so that the record of a deletion survives the deletion.

1. **Folder `20261211180000_erasure_request_outlives_account`** adds a value `ACCOUNT` to the `ErasureVendor` enum, drops `NOT NULL` from `ErasureRequest.userId`, and replaces the foreign key to `User` with one that sets the column to null on delete. The new key is added `NOT VALID`, which tells Postgres to enforce it for new rows without scanning the existing ones, so the lock is brief.
2. **Folder `20261211180100_erasure_request_fkey_validate`** runs `ALTER TABLE "ErasureRequest" VALIDATE CONSTRAINT "ErasureRequest_userId_fkey"` on its own. Validation takes a weaker lock and can run alongside normal writes.

Each file opens with `BEGIN; SET LOCAL lock_timeout = '3s';`, so a statement that cannot get its lock within three seconds fails and the whole file rolls back, instead of queueing every other query behind it.

Now suppose the folder merges into `dev` at 14:00 IST on a Monday. The `dev` branch deploy starts building at 14:02 IST, `migrate-gate.ts --build` finds the folder pending, and the build refuses with a message naming `db-migrate.yml`. That refusal is the system working, not a fault. The merge also started `db-migrate.yml`, which waits in `database-dev`; at 14:10 IST the owner approves it. It applies the two folders, `migrate status` reports nothing pending, `db:check` reports every declared object present, and the workflow fires the build hook. The rebuild at 14:14 IST finds nothing pending and goes live. Between 14:00 and 14:14 IST `dev.familiarisenow.com` kept serving its previous deploy, which still matched the database because the folders only relaxed a constraint. The times are illustrative; the sequence is how it runs.

## 8. When something goes wrong

| Symptom                                                              | Likely cause                                                                                                 | What to do                                                                                                                                                                       |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `dev` or production build refuses and names `db-migrate.yml`     | A merged migration is pending.                                                                               | Approve the waiting DB Migrate run; if none waits (a `_contract` folder, or a push that started none), start it by hand on that branch. Do not retry the build or edit the gate. |
| A deploy preview warns "built ahead of its schema" and a page throws | The pull request's migration is not on `familiarise-dev` until it merges.                                    | Check the screen on a local database built from the pull request's migrations.                                                                                                   |
| `migrate deploy` says "No pending migrations" on an empty database   | It ran from a checkout with no `prisma/migrations` folder.                                                   | Run `npm run db:check` against the database. An empty one fails it.                                                                                                              |
| The workflow refuses with P3005 or a project mismatch                | The database holds tables but no history, or `DIRECT_URL` names another project than `DATABASE_PROJECT_REF`. | Read `scripts/ci/migrate-gate.ts` and `scripts/ci/database-target.ts`, then ask the owner. Never run `migrate resolve` yourself.                                                 |
| A migration failed halfway                                           | The wrapper rolled it back, or part of it committed without one.                                             | Follow "When a migration fails" in `runbook-cutover.md`.                                                                                                                         |
| The CI history gate says a folder sorts before `dev`'s newest        | Another schema pull request merged first.                                                                    | Merge `dev` in and `git mv` the folder to a later timestamp.                                                                                                                     |

## 9. Where in code

- `prisma/migrations/` and `prisma/schema.prisma`: the history and the schema it must reproduce. `prisma/sql/` is frozen.
- `.github/workflows/db-migrate.yml`: the only way a hosted database changes.
- `scripts/ci/migrate-gate.ts`, `scripts/ci/check-migrations.ts`, `scripts/ci/check-db-sidecars.ts`, `scripts/ci/database-target.ts`: the gate, the history checks, the object check and the project identity check.
- `scripts/dev/migrate-dev.ts`: the local-only `npm run db:migrate:dev`.
- `.claude/settings.json` and `.claude/hooks/supabase-sql-gate.ts`: the permission rules and the Supabase SQL hook.
- Depth: `docs/prisma/` (the migrations guide, the baseline specification, the rehearsals and the cutover lessons), `.claude/skills/schema/` (the playbook), and `docs/deployment/db-split-plan.md` (the two projects).

## 10. Glossary

- **Baseline.** The first fourteen folders, which build every table and rule from nothing.
- **Expand and contract.** An expand migration only adds and ships before the code that uses it. A contract migration removes or narrows and ships only after no running code uses what it removes; its folder ends `_contract`.
- **Sidecar.** The old name for a CHECK, trigger, partial index, view or function that Prisma's schema cannot hold. They are now ordinary migrations.
- **CAS.** Compare-and-set: an `UPDATE` whose `WHERE` names the expected previous status.
- **Constraint trigger.** A trigger that runs at commit, so a transaction may pass through an invalid state as long as it ends valid.
- **Pooler.** Supabase's connection multiplexer. Every project in a region shares one pooler host, so the project is named only in the connecting user, never the host.

## Deprecated & Superseded Approaches

These are the old ways and the scars from retiring them. Do not rebuild any of them.

- **`prisma db push` plus hand-applied sidecars.** It dropped the partial unique indexes Prisma cannot describe, and with one shared database a push from a stale worktree proposed to drop the newest columns. Replaced by migration folders. The scripts (`db:push`, `db:sidecars`, `db:triggers`, `db:constraints`, the preflight and the sidecar replay) were deleted; `prisma/sql` stays only as frozen source text.
- **One project for development and production.** A preview was new code pointed at live data, and a seed or repair script was a production write. Replaced by the two projects of section 2.
- **Production keeps its project.** The plan was to wipe and rebuild today's project in place. The old project was deleted and a new one created, so the project ref, API keys, database password and pooler host all changed (lesson 13 in `docs/prisma/09-cutover-lessons.md`).
- **Confirming a seed target by host.** A pooler host is shared by every project in a region, so a host confirms nothing. The seed now confirms the project ref and refuses the production project.
- **Trusting `migrate deploy`'s exit code.** It exits successfully from a checkout with no migrations folder. The object check is the proof.
- **Merging chained pull requests with a merge commit.** A merge commit marks every contained pull request merged, including ones still under review (lessons 1 and 2).
- **Merge, test on `dev`, revert.** There is no automatic down migration.
- **Starting every migration run by hand.** Until 14 December 2026 the owner opened Actions after each merge, picked the branch, started DB Migrate and then approved it. A merge now starts the run and the approval is the only step; a hand start remains for `_contract` folders and retries.
