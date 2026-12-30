---
type: explanation
audience: engineer
status: live
last-reviewed: 2026-12-24
---

# How the database is built and changed

This page is for anyone who has to change the database schema. It follows a change from a folder in a pull request to a table in Supabase, without the code. The rules for writing a change are in `prisma/AGENTS.md` and `.claude/skills/schema/SKILL.md`.

## 1. The short version

There are two Supabase databases and no third one. `familiarise-prod` serves the production site. `familiarise-dev` serves everything else that needs a hosted database: local checkouts, Netlify deploy previews and the `dev` branch deploy at `dev.familiarisenow.com`. Each was built from nothing by `prisma migrate deploy` reading the folders under `prisma/migrations`, and each changes only when that command applies a new folder. The one exception is a database setting that is not a migration, the UTC time zone, which the owner sets once per project. The command runs in `.github/workflows/db-migrate.yml`, which a merge into the matching branch starts and which waits for the owner's approval.

## 2. What lives where

| Place                                                      | Database                                                             | How its schema changes                              |
| ---------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------- |
| Netlify production                                         | `familiarise-prod`                                                   | `db-migrate.yml` from `prod`, approved by the owner |
| Netlify `dev` branch deploy, deploy previews, local `.env` | `familiarise-dev`                                                    | `db-migrate.yml` from `dev`, approved by the owner  |
| CI's database tests and release Build job                  | A throwaway Postgres 17 built from the pull request's own migrations | `prisma migrate deploy` inside the job              |

The story of the two projects is in [why two projects](../deployment/database-environment-facts.md#why-two-projects-and-not-one-or-a-branch), and why CI's Build reads a throwaway database is in [its decision](../decisions/2026-12-12-ci-build-on-a-throwaway-database.md).

## 3. What the first migrations build

A fresh database starts empty, so the history creates everything. Fourteen `0_baseline` folders apply in byte order of their names, and every later change is one folder named `yyyymmddhhmmss_what`.

```mermaid
flowchart TB
  accTitle: How the baseline builds a database
  accDescr: Tables first, then the Data API lockdown, extensions and uuidv7, the guards, the demand view and row-level security, then one folder per later change.
  A["0_baseline:<br/>tables, enums, keys"] --> B["01: revoke the<br/>Data API roles"]
  B --> C["02, 03: btree_gist,<br/>uuidv7()"]
  C --> D["04 to 11: CHECKs,<br/>exclusions, triggers"]
  D --> E["12: demand view"]
  E --> F["13: row-level<br/>security"]
  F --> G["One folder<br/>per later change"]
```

- **Tables (`0_baseline`)** are what Prisma generates from `prisma/schema.prisma`: 187 tables and 164 enum types at the baseline, with their keys and indexes.
- **The Data API lockdown (`01`).** Supabase can expose every `public` table over HTTP to anyone holding the publishable key. This folder revokes everything the roles `anon` and `authenticated` hold, default grants included. It does so only where both roles exist, so a plain local Postgres passes it unchanged.
- **Extensions and ids (`02`, `03`).** `btree_gist`, in the `extensions` schema, serves the exclusion constraints. `uuidv7()` mints row ids in the database, and `newId()` in code.
- **Guards (`04` to `11`)** are the rules that hold even if the application has a bug. Two exclusion constraints stop overlapping confirmed sessions (`occurrence_no_confirmed_overlap`) and overlapping programme assignments (`program_assignment_no_active_overlap`). Six constraint triggers run at `COMMIT`, among them `ledger_txn_balanced` and `payment_legs_sum_to_amount`. Others make ledger rows and booking history append-only. Every function pins `search_path`.
- **The `demand` view (`12`)** joins the event waitlist with window backup interest, run with the reader's own permissions.
- **Row-level security (`13`)** is on for every table with **no policy**, so `anon` and `authenticated` can read nothing while the app's `postgres` role bypasses it. A test (`__tests__/schema/row-level-security.test.ts`) requires a new table to enable it ([RLS design](../compliance/04-rls-design-memo.md)).

Prisma's drift tool sees only what the schema file can describe, so `npm run db:check` (`scripts/ci/check-db-sidecars.ts`) reads the whole history and confirms that every object it leaves in place exists. It also fails a database or session that is not UTC, because the driver drops each timestamp's offset: a Kolkata session reads a time back 19,800 seconds wrong.

## 4. The rehearsals and what each proved

The rebuild of December 2026 was rehearsed before it was done. Rehearsals 1 and 2 showed that the history creates the same objects as the old hand-built database (and caught four function bodies a renderer had changed). Rehearsals 3 to 8 proved the migration gate, recovery from a half-failed migration (which is why every file is wrapped in `BEGIN; … COMMIT;`), a dump and restore, the database tests, a booking-to-payout run and the effect of the session time zone; their details are in [the rehearsal notes](../prisma/08-cutover-rehearsals.md). Rehearsal 9 built the history on a real Supabase project: 14 folders in 3.36 seconds, row-level security on all 187 tables, the public roles refused, and both exclusion constraints refusing an overlap ([plan](../prisma/07-sidecars-to-migrations-plan.md)). It builds with plain queries and writes no history row, so that project had to be recreated before `migrate deploy` could run on it ([lesson 5](../prisma/09-cutover-lessons.md)).

## 5. How a migration reaches each database

Look for the two places the path stops: the build refuses while a folder is pending, and the workflow waits for the owner.

```mermaid
sequenceDiagram
  accTitle: From pull request to database
  accDescr: A merge starts the workflow and the build. The build refuses while the folder is pending. The owner approves, the workflow applies it and fires the build hook. A failure is recovered by a person.
  participant Dev as Engineer
  participant CI as CI
  participant O as Owner
  participant GH as db-migrate.yml
  participant DB as Database
  participant NL as Netlify build
  Dev->>Dev: db:migrate:dev (local only)
  Dev->>CI: pull request: folder and code
  CI->>CI: history gate, lock lint, database tests
  O->>CI: merge
  CI->>GH: the push starts a run
  NL->>NL: build refused, folder pending
  O->>GH: approve
  GH->>DB: deploy, status, object check
  alt applied
    GH->>NL: fire the build hook
    NL->>NL: build passes
  else failed
    GH-->>O: notify, no automatic retry
  end
```

Production is the same, with the release merge into `prod`, the `database-production` environment and `familiarise-prod`. One approved run applies every folder pending at its commit, so several merges need at most two approvals. While a run waits, the site keeps serving its last build. An ordinary folder that adds a constraint must therefore accept every row the live code still writes.

- **The history gate** (`scripts/ci/check-migrations.ts`, CI) fails a folder that sorts before the base branch's newest, edits or deletes an applied one, lacks the `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;` shape, or holds destructive SQL outside a folder ending `_contract`. Squawk lints the new file for lock risk.
- **A `_contract` folder** drops or renames something, and no merge-started run applies it. The owner starts `db-migrate.yml` by hand and types every pending contract folder into the `migration` input. While one added since the last migrated commit is pending, a merge-started run ends before approval is asked (`scripts/ci/pending-contracts.ts`), and every build on that database is refused, so a contract pull request merges only when the owner is ready to run it.
- **A hand-started run** also retries a failed or rejected one, and migrates a merge whose push started no run (a push made with a workflow's own token starts none). A push asks for approval only when `prisma/migrations` changed since the last migrated commit, or when that cannot be told.
- **The build check** (`migrate-gate.ts --build`, in `netlify.toml`) refuses a production or branch build with a pending migration, so code never goes live ahead of its schema. A deploy preview only warns. A checkout without `migration_lock.toml`, or an unknown context, is refused.
- **The object check** runs after `migrate status`. Run it after any deploy by hand too, because "No pending migrations" is also what Prisma prints from a checkout with no migrations at all.
- **A failure is never retried automatically.** A person recovers it with "When a migration fails" in `.claude/skills/schema/references/runbook-cutover.md`.

### 5.1 Who may run which command

`db push`, `migrate dev` and `migrate reset` are never run against a hosted database. `npm run db:migrate:dev` refuses any database that is not on your machine, and the owner runs the seed. Claude Code's rules for each command and for Supabase SQL are in `.claude/settings.json`, `.claude/hooks/supabase-sql-gate.ts` and `prisma/AGENTS.md`; they match command text, so they are a guard and not a boundary.

## 6. The rule for a schema pull request

A migration and the code that uses it are one unit: they merge in one pull request or not at all, and the migration is never applied to a shared database before the merge. The owner checks the changed screens on a local database built from that pull request's migrations ([how-to](../prisma/10-check-a-schema-pr-locally.md)). One schema pull request merges at a time; a folder that now sorts before `dev`'s newest is renamed to a later timestamp with `git mv`. Supabase preview branches are designed but **planned**, for the Supabase Pro upgrade ([design](../prisma/11-preview-branches-design.md), [decision](../decisions/2026-12-12-schema-pr-is-one-unit-checked-on-its-own-database.md)).

Two reasons explain the rule. "Merge, test on `dev`, revert" cannot work, because Prisma has no down migration and a dropped column is gone. And the old `db push` against one shared database let the database run ahead of the code, so a stale worktree proposed to drop the newest columns.

## 7. A worked example

The erasure record had to outlive the account it describes. `20261211180000_erasure_request_outlives_account` makes `userId` nullable and replaces the foreign key with one that sets it to null on delete, added `NOT VALID` so the lock is brief. `20261211180100_erasure_request_fkey_validate` then validates it under a weaker lock that lets writes continue. Each opens with a three-second `lock_timeout`, so a statement that cannot get its lock rolls the file back instead of queueing every query behind it.

Suppose such a change merges into `dev` at 14:00 IST. The dev build starts at 14:02, finds the folder pending and refuses, which is the system working. The merge also started `db-migrate.yml`; the owner approves it at 14:10. It applies the folders, checks the objects and fires the build hook, and the rebuild at 14:14 goes live. Until then `dev` served its previous build, which still matched. The times are illustrative.

## 8. When something goes wrong

| Symptom                                               | Cause                                                         | What to do                                                                                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| A build refuses and names `db-migrate.yml`            | A merged migration is pending                                 | Approve the waiting run; if none waits (a `_contract` folder, or a push that started none), start it by hand. Do not edit the gate |
| A preview warns "built ahead of its schema" and fails | The pull request's migration is not applied until it merges   | Check the screen on a local database                                                                                               |
| The gate reports P3005 or a project mismatch          | Tables without history, or `DIRECT_URL` names another project | Read `scripts/ci/migrate-gate.ts` and `database-target.ts`, then ask the owner; never run `migrate resolve` yourself               |
| A migration failed halfway                            | The wrapper rolled it back, or part committed without one     | Follow the runbook's "When a migration fails"                                                                                      |
| The history gate says a folder sorts before `dev`     | Another schema pull request merged first                      | Merge `dev` in and `git mv` the folder                                                                                             |

The `dev` project is also checked daily by `db-live-drift.yml` for drift from `dev`'s schema and history.

## 9. Where in code

- `prisma/migrations/`, `prisma/schema.prisma`; `prisma/sql/` is frozen and nothing applies it.
- `.github/workflows/db-migrate.yml`, `db-live-drift.yml`, and the database jobs in `ci.yaml`.
- `scripts/ci/migrate-gate.ts`, `check-migrations.ts`, `check-db-sidecars.ts`, `database-target.ts`, `pending-contracts.ts`.
- `scripts/dev/migrate-dev.ts`, `scripts/dev/schema-pr-local-db.ts`.
- Depth: `docs/prisma/` and `.claude/skills/schema/`.

## 10. Glossary

- **Baseline.** The first fourteen folders.
- **Expand and contract.** An expand migration only adds and ships before the code that uses it; a contract one removes, after nothing uses it.
- **Constraint trigger.** A trigger that runs at `COMMIT`, so a transaction may be briefly invalid while it writes.

## Deprecated & Superseded Approaches

Delete anything that shows `prisma db push` with hand-applied SQL sidecars (it dropped the partial unique indexes Prisma cannot describe; the `db:push`, `db:sidecars`, `db:triggers` and `db:constraints` scripts were removed), one project for development and production, a seed target confirmed by host (every project in a region shares a pooler host, so the seed confirms the project ref and refuses production), trust in `migrate deploy`'s exit code, chained pull requests merged with a merge commit ([lessons 1 and 2](../prisma/09-cutover-lessons.md)), or every migration run started by hand.
