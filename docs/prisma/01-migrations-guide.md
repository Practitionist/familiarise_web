---
title: Writing a schema change
type: how-to
audience: engineers changing the database schema, and the owner checking the pull request
status: live
last-reviewed: 2026-12-27
---

# Writing a schema change

How do you write a change to the database schema, and check it before it merges? What happens after the merge is [how a migration ships](02-how-a-migration-ships.md), and a refusal or a failure is [when a migration or build fails](05-when-a-migration-or-build-fails.md). The overview is [how the database is built and changed](../start-here/12-how-the-database-is-built-and-changed.md).

## 1. Four words

- **Folder:** one migration, `prisma/migrations/<yyyymmddhhmmss>_<what>/migration.sql`. Folders apply in the order of their names.
- **Expand:** a folder that only adds or relaxes something, so the code already running ignores it.
- **Contract:** a folder that removes, renames or narrows something, so code still using the old shape breaks. Its name ends in `_contract`.
- **Run:** one execution of `.github/workflows/db-migrate.yml`, the only way a folder reaches `familiarise-dev` or `familiarise-prod`.

## 2. Write it against a local database

`npm run db:migrate:dev` is `prisma migrate dev` behind a guard. That command writes to the database it reaches, and asks for a reset when it finds drift, so `localMigrateRefusal()` in `scripts/ci/database-target.ts` refuses unless `DIRECT_URL` names a database on this machine, and `DATABASE_URL` and `SHADOW_DATABASE_URL` do too when they are set. It also refuses the arguments `--url` and `--config`, which would pick another database. The URLs in `.env` name the dev project, so export both; a shell value wins over the file.

```sh
createdb -h localhost -U postgres fw
psql -h localhost -U postgres -d fw -c "ALTER DATABASE fw SET timezone TO 'UTC'"
export DIRECT_URL=postgresql://postgres:postgres@localhost:5432/fw
export DATABASE_URL=$DIRECT_URL
npm run db:migrate:dev -- --create-only --name add_invoice_due_date
# read and edit the new migration.sql, then apply it to your local database
npm run db:migrate:dev # if it asks for another name, press Ctrl+C (section 3, point 3)
npx prisma generate
```

Use Postgres 17 and a role that may create databases, because Prisma builds a temporary shadow database to work out the SQL. `migrate dev` does not rebuild the client in Prisma 7, so `prisma generate` is a step of its own. After you pull or merge `dev`, run the last two commands again: your database gets the folders that others merged, and your client the new fields.

The pull request holds `prisma/schema.prisma`, the folder and the code that uses it. An edit that changes no SQL, such as a comment, the order of fields or a relation's name, needs only `npx prisma generate`. A field that stands for a database column keeps the column's name: a rename changes the column, never adds an `@map` (`prisma/AGENTS.md`).

## 3. Read the SQL and correct it

Prisma writes what differs between two schemas, not what you meant. Look for five things.

1. **A rename appears as a drop and a create.** The drop would delete every value. Replace the pair with `ALTER TABLE ... RENAME COLUMN` or `ALTER TABLE ... RENAME TO`, which makes the folder a contract.
2. **Constraints, triggers and functions are missing.** `prisma/schema.prisma` does not hold `CHECK` and exclusion constraints, partial indexes, triggers, views or SQL functions, so `prisma migrate diff` cannot see them either. Write them by hand in the folder. `npm run db:check` confirms that every one the history declares is present, and to compare a definition, read it with `pg_get_constraintdef` on a freshly built database.
3. **Unique indexes with `NULLS NOT DISTINCT` appear as drops.** The schema cannot declare them, for example `organization_earnings_split_key`, so Prisma proposes to remove them. Delete those `DROP INDEX` statements. After it applies your folder, `migrate dev` asks for the name of another migration that would drop them. Press Ctrl+C: your folder is applied. If you gave a name, delete that folder and rebuild the local database, which has lost the indexes.
4. **A new table needs row-level security.** Add `ALTER TABLE ... ENABLE ROW LEVEL SECURITY`, with no policy (`__tests__/schema/row-level-security.test.ts`). A relation that is a list on both sides creates a table too, such as `_TopicToClassPlan`, and needs the same. Renaming a model can rename that table, so turn its drop and create into a `RENAME` as well.
5. **Every function pins its search path** with `SET search_path = public, pg_temp`. The history gate refuses a trigger function without it, and `__tests__/db/sidecar-search-path.db.test.ts` covers every SQL and PL/pgSQL function.

What each constraint protects is in [what the database enforces](03-what-the-database-enforces.md); types, ids and names are in [columns, ids, time and names](04-columns-ids-time-and-names.md).

## 4. Choose the shape

Find the branch that matches your change. A change on two branches needs a folder for each.

```mermaid
flowchart TD
  accTitle: Choosing the shape of a migration
  accDescr: An added table or column is one wrapped folder. A constraint on a table with rows is added not valid and validated in a second folder. An index on a table with rows is a lone concurrent statement. A removal waits until no code uses it and goes in a contract folder.
  A{"What does the<br/>change do?"} -->|"adds a table, column<br/>or enum value"| B["One wrapped folder"]
  A -->|"adds a CHECK or foreign key<br/>to a table with rows"| C["Folder 1:<br/>ADD CONSTRAINT<br/>NOT VALID"]
  C --> D["Folder 2:<br/>VALIDATE CONSTRAINT"]
  A -->|"adds an index to<br/>a table with rows"| E["A folder with only<br/>CREATE INDEX CONCURRENTLY"]
  A -->|"removes, renames<br/>or narrows"| F{"Does running code<br/>still use it?"}
  F -->|yes| G["Expand, move the code,<br/>deploy it everywhere"]
  G --> H["_contract folder"]
  F -->|no| H
```

| Shape                   | Why it has this shape                                                                                                                                                                                       | Real folder                                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Additive                | A nullable column or a constant default changes only the catalogue, so no row is rewritten. A required column without a default would refuse the inserts of the code still running                          | `20261226183001_class_room_lock`                                                                       |
| Constraint in two steps | `NOT VALID` checks new writes at once without reading the table. `VALIDATE` reads the old rows under a lock that lets reads and writes continue                                                             | `20261211180000_erasure_request_outlives_account`, then `20261211180100_erasure_request_fkey_validate` |
| Concurrent index        | A plain build blocks writes to the table until it ends. `CONCURRENTLY` does not, but cannot run inside a transaction                                                                                        | `20261218100100_expert_published_rating_index`                                                         |
| Contract                | The previous build is still serving while the change applies. No run started by a merge applies a contract: the owner starts the run by hand and names it ([contract folders](02-how-a-migration-ships.md)) | `20261224040000_rename_retired_words_contract`                                                         |

### 4.1 The wrapper

Every file except a concurrent index has this form:

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Meeting" ADD COLUMN "isRoomLocked" BOOLEAN;
COMMIT;
```

- **`BEGIN` and `COMMIT`**, because `prisma migrate deploy` otherwise commits each statement on its own, and a file that fails halfway leaves its first half behind.
- **`lock_timeout`**, because a statement waiting for an exclusive lock makes every later query on that table wait behind it. After three seconds it gives up and the file rolls back.

Do not open a second transaction, and do not use `SET`, `RESET` or `set_config(..., false)`, which leak into the next folder.

### 4.2 Constraints and enum values

- **An ordinary folder must accept every row the live code still writes.** The database has the new rule before the new build is live.
- **Look at the existing rows first.** Count the rows that break a new rule, or the duplicates that would stop a unique index, with a read-only query. An empty local database hides both.
- **To replace a constraint, drop and add it in the same file.** The gate accepts the drop only when the same name returns on the same table.
- **To make a column required,** first add a `CHECK ("column" IS NOT NULL)` as `NOT VALID`, fill the empty rows and validate it. `SET NOT NULL` is a contract, and with that check in place it does not scan the table.
- **A new enum value goes in an earlier folder than its first use,** because Postgres refuses to use it until the transaction that added it commits.

### 4.3 Concurrent indexes

The file holds the one statement, with no `BEGIN` and no `IF NOT EXISTS`. A concurrent build that fails leaves an invalid index with that name, and `IF NOT EXISTS` would then skip it and report success. Use the name Prisma gives the `@@index` in the schema, so the two agree. A unique index also fails when duplicates exist, and it can refuse conflicting writes while it builds.

An index on a table created in the same file needs no `CONCURRENTLY`: nothing uses the table yet.

### 4.4 Contracts and backfills

Outside a `_contract` folder the history gate refuses, among others, a dropped table, column or type, any other drop with no replacement in the file, `RENAME`, a type change, `SET NOT NULL`, `TRUNCATE`, an `UPDATE` or `DELETE` without `WHERE`, a grant to `anon`, `authenticated` or `PUBLIC`, a disabled trigger or row-level security, and dynamic SQL in a `DO` block. A reviewed exception goes in `scripts/ci/migration-ddl-exceptions.json` with the folder, the exact statement and a reason of at least 20 characters; the list is empty, and an entry that matches nothing fails the gate.

A contract never ships in the release that moves the code off the old shape. Queued jobs, webhook retries and the previous build still run yesterday's code.

**Example.** A column `price` should become `pricePaise`. A plan listed at ₹2,500.00 holds 250000.

1. Release 1 adds a nullable `pricePaise`. The code writes both columns and still reads `price`. A backfill copies 250000 into the new column of the old row.
2. Release 2 reads `pricePaise` and still writes both, so it can go back.
3. Release 3 stops writing `price`. After it is live everywhere, a `_contract` folder drops the column.

A backfill runs in batches, can restart where it stopped, and stays out of the folder that adds the column: one `UPDATE` over a whole table holds its locks until it ends. Each kind of change has a recipe in `.claude/skills/schema/references/change-catalog.md` and `expand-contract.md`. Add a column in the pull request that first uses it, never "for later".

### 4.5 A worked example

A free extra session on a class or a mentorship needed a link from one booking to another. It took four folders:

| Folder                                         | Statement                                                                     | Why it stands alone                                 |
| ---------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------- |
| `20261223110000_extra_session_type`            | Adds the enum value `EXTRA_SESSION`                                           | The next folder's `CHECK` uses the value            |
| `20261223110100_extra_session_parent`          | Adds the nullable `extraOfAppointmentId`, its foreign key and a wider `CHECK` | Both constraints are `NOT VALID`, so no row is read |
| `20261223110200_extra_session_parent_validate` | Validates both                                                                | Reads every booking while bookings continue         |
| `20261223110300_extra_session_parent_index`    | `CREATE INDEX CONCURRENTLY`                                                   | Cannot share a file                                 |

**What if** an existing booking broke the wider `CHECK`? The third folder would fail and roll back, and the run would stop there, so the fourth waits too. Every later deploy refuses until the owner marks the failed folder as rolled back ([recovery](05-when-a-migration-or-build-fails.md#2-a-folder-failed-while-it-was-applied)). The rule already holds for new rows, so repair the old row and validate again.

## 5. Check it before you push

| Check                                                                                                            | Where CI runs it                                                  | By hand                                                                     |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **History gate:** the wrapper, contracts, folder order, applied folders untouched                                | "Migration history gate" in the `db-tests` job of `ci.yaml`       | `npx tsx scripts/ci/check-migrations.ts origin/dev --files-only`            |
| **History equals schema:** all folders together produce `prisma/schema.prisma`                                   | The same step, on a shadow database                               | `scripts/dev/db-tier-local.sh <log-file>` (Docker), with the database tests |
| **Locks:** a statement that scans or rewrites a table under a lock                                               | "Migration lock-risk lint (Squawk)", on the files you add or edit | `node_modules/.bin/squawk --config .squawk.toml <file>`                     |
| **Objects:** every declared constraint, index, trigger, view and function is present, and the database is in UTC | "Declared database objects present"                               | `npm run db:check`, which reads `DATABASE_URL`                              |

Commit your folder and run `git fetch` before the history gate, because it compares your last commit with `origin/dev`. Export `DATABASE_URL` before `db:check`: with the usual `.env` it checks the dev project, not your local database.

One statement may leave a Squawk rule with `-- squawk-ignore <rule>` above it and a line that says why, as `20261223090100_email_outbox_stored_request` does. The shadow database is wiped by the comparison, so `shadowRefusal()` accepts only one named `migrations_shadow` on this machine.

### 5.1 Two schema pull requests open at once

One merges at a time. The others then merge `dev` in, and rename each folder that now sorts before `dev`'s newest:

```sh
git mv prisma/migrations/20261110090000_add_plan_sort_order prisma/migrations/20261110110000_add_plan_sort_order
```

`outOfOrder()` in the history gate refuses a folder in the wrong place. Settle the conflict in `schema.prisma` first. If the other change touched the same table, generate your folder again; never join two SQL files by hand, because each was computed from a different start. Then rebuild your local database, which remembers the old name.

Never edit, rename or delete a folder that `dev` already has. Correct it with another folder.

### 5.2 If the mobile backend reads it

The mobile backend reads the same database through its own copy of `prisma/schema.prisma`. When you rename, drop or retype something it reads, its copy must follow in the same window, and the old and new names go in [the wire change ledger](../api/wire-change-ledger.md) in your pull request.

## 6. Check a schema pull request's screens

A deploy preview reads the dev project, which gets the folder only after the merge. So the owner checks the changed screens on a local database built from the pull request's own folders. This proves that the folders build a database from nothing and that the screens work on seed data. It says nothing about live data, the connection pooler, Supabase's roles or money. Make no payment or payout here.

1. **Start Postgres 17** and see that it answers: `psql -h localhost -d postgres -c 'select 1'`. With Homebrew, for example, start it with `brew services start postgresql@17`; its tools are in `$(brew --prefix postgresql@17)/bin`, which is not on the path.
2. **Check the pull request out beside your main checkout,** with `dev` merged in so that you test what will merge. The script makes the folder `fw-check-<number>`; copy your `.env` into it.

   ```sh
   scripts/dev/worktree.sh add check-<number> origin/dev
   cd ../fw-check-<number>
   gh pr checkout <number> --detach
   git merge origin/dev
   npx prisma generate
   ```

   If the pull request changes `package.json` or the lockfile, or the script says to, run `rm -rf node_modules && npm ci` before the last command.

3. **Build the database.** Change the user, password and port to match your server.

   ```sh
   export DIRECT_URL="postgresql://$(whoami)@localhost:5432/postgres"
   npm run db:schema-pr-local -- fw_pr_<number>
   ```

   `scripts/dev/schema-pr-local-db.ts` creates the database, sets it to UTC, applies every folder and runs the object check. It refuses a server that is not on this machine and a name that is taken, and it never seeds or starts the app. Without a name it uses `fw_pr_` and the branch, which on a detached checkout is always `fw_pr_head`.

4. **Seed it and start the app** with the lines the script printed, in the same shell:

   ```sh
   export DIRECT_URL='postgresql://<you>@localhost:5432/fw_pr_<number>'
   export DATABASE_URL="$DIRECT_URL"
   SEED_TARGET_CONFIRM=localhost npm run db:seed:small
   npm run dev
   ```

   The seed refuses unless `SEED_TARGET_CONFIRM` names the target: the host for a local database, the project ref for a Supabase one, because Supabase projects share a pooler host. It never writes to production (`seedTargetRefusal()`).

5. **Open the screens the pull request changes,** and write one line for each in a comment on it.
6. **Merge it, or send it back.** Nothing reached a shared database, so there is nothing to undo.
7. **Clean up.** Stop the app first, because a database in use cannot be dropped. The detached checkout drops the local merge commit, which would otherwise stop the removal.

   ```sh
   dropdb -h localhost fw_pr_<number>
   unset DIRECT_URL DATABASE_URL
   git checkout --detach origin/dev
   cd <main checkout> && scripts/dev/worktree.sh remove fw-check-<number>
   git branch -D check-<number>
   ```

| What you see                                | What to do                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `DIRECT_URL is not a database on localhost` | The variable still names a Supabase project. Export the local URL of step 3                 |
| `database ... already exists`               | Drop it, or pass another name                                                               |
| `migrate deploy failed`                     | Drop the database and correct the folder. Applying again to the same database does not help |
| The object check fails on the time zone     | Your role sets its own zone: `ALTER ROLE <role> RESET timezone`                             |

### 6.1 A preview branch for each schema pull request (planned)

Not built. A pull request that changes `prisma/migrations` would get its own Supabase branch, built from its folders and the seed and read only by its deploy preview. Other previews keep reading the dev project.

- **The parent is always the dev project,** never production, so a branch cannot reach production data. Long-lived branches stay rejected.
- **At most 5 at once.** A build that needs a sixth fails and names the five. This limit and the 7 days exist because Supabase's Spend Cap does not cover branches.
- **Deleted when the pull request closes, and after 7 days in any case.** A daily job in `lib/cron/cleanup-registry.ts` catches what the close missed, such as a pull request from a fork, whose workflow holds no secrets. The next build of an open pull request makes the branch again.
- **A later push applies the new folders and does not seed again,** so the rows on the screen stay. If a push edits a folder the branch already applied, the branch is deleted and made again.
- **The preview is built twice the first time.** A Netlify build cannot set a variable for the functions it deploys, so it stores the branch's URLs for that Git branch, starts a second build and stops with an error on purpose. No preview is then published against the dev project.
- The daily ops digest lists the open branches with their age.

One branch made by hand comes first, to learn what the vendors' documentation leaves open: whether a branch made through the API starts empty, its pooler address, whether it pauses or disappears by itself, which permissions the token needs, and whether a build started through Netlify's API stays that pull request's deploy preview.

## 7. Decisions

### Why a migration and its code are one unit

**Decided** 12 December 2026 by the owner. **Enforced by** `db-migrate.yml`, which runs only from `dev` and `prod`, `localMigrateRefusal()`, and the history gate for the order.

A folder and the code that uses it merge in one pull request or not at all, and the folder reaches no shared database before the merge. Every open preview and the `dev` site read one database, so it can hold only what is on `dev`. A pull request that fails the check in section 6 needs no undo.

| Considered                                             | Why not                                                                                                                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Apply it to dev first, so the preview shows the screen | One database cannot carry every open pull request's change, and a folder that never merges stays applied                                                    |
| Merge, test on dev, revert                             | Prisma has no automatic undo. Reverting the code leaves the folder applied, so code and database disagree until someone writes another folder to correct it |

### Why `prisma db push` is banned

**Enforced by** the deny rules in `.claude/settings.json` for Claude Code and by the daily comparison of the dev project in `.github/workflows/db-live-drift.yml`.

`db push` makes the database match only the schema file. It would drop the indexes that the schema cannot declare, which protect money. And because the dev project is shared, a push from a checkout that is behind proposes to drop the newest columns. Prisma's own warning does not catch that: it counts values, and a new column that is empty in every row raises none. A push also leaves no folder, so production could never receive the change.

SQL typed into a hosted database is the same problem, called drift. An emergency change the owner approves is also written as a folder.

## Where in code

- `scripts/dev/migrate-dev.ts`, `scripts/dev/schema-pr-local-db.ts`, `scripts/dev/db-tier-local.sh`, `scripts/dev/worktree.sh`.
- `scripts/ci/database-target.ts` (`localMigrateRefusal`, `shadowRefusal`), `prisma/seedFiles/seed-target.ts`, `prisma.config.ts`, which gives the Prisma commands `DIRECT_URL`.
- `scripts/ci/check-migrations.ts`, `scripts/ci/migration-ddl-exceptions.json`, `.squawk.toml`, `scripts/ci/check-db-sidecars.ts`.
- Tests: `__tests__/db/database-target.test.ts`, `__tests__/scripts/schema-pr-local-db.test.ts`.
- Rules for agents: `prisma/AGENTS.md`, `.claude/skills/schema/SKILL.md`.

## Deprecated & Superseded Approaches

- **`migrate dev` against the dev project.** It writes to the database it reaches and asks for a reset on drift, so it is local only.
- **`CREATE INDEX IF NOT EXISTS` in the folder, after building the index by hand on production.** The folder now holds the concurrent statement itself.
- **`migrate deploy` in the site's build or at container start.** Only a run applies folders; the build only reads the status.
- **SQL files in `prisma/sql/` replayed after `db push`.** They are frozen, and a change is a folder.
- **A `rollback.sql` beside each migration, or `@map` to avoid a rename.** Neither is used here.
