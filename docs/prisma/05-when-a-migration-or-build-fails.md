---
title: When a migration or build fails
type: how-to
audience: the owner and engineers recovering a refused build or a failed migration
status: live
last-reviewed: 2026-12-29
---

# When a migration or build fails

The run or the build refused. What now? While you work, the site keeps serving its last build. The words folder, contract and run are defined in [writing a schema change](01-migrations-guide.md#1-four-words), and the normal path is [how a migration ships](02-how-a-migration-ships.md).

**Three rules.** Never start the same failed deploy again hoping that it passes. Never edit the gate to get past it. `prisma migrate resolve`, and every correction typed into a hosted database, are the owner's: an agent prepares the exact statement and stops.

## 1. Find your case

Look for who refused, then for the step in the run's log.

```mermaid
flowchart TD
  accTitle: From a refused build or run to its fix
  accDescr: A build that lacks a folder needs a run, named by hand for a contract. A run that failed while applying is recovered by what stayed committed. A run stopped before that step by an earlier failed folder is recovered the same way. Any other failure before it applied nothing, and one after it left the folders applied.
  A{"Who refused?"} -->|"Netlify build"| B{"What does it say?"}
  B -->|"the database lacks ..."| C{"Is one a<br/>_contract?"}
  C -->|no| D["Approve the waiting run,<br/>or start one"]
  C -->|yes| E["Owner starts a run<br/>and names each contract"]
  B -->|"recorded as failed"| F{"How was the<br/>file written?"}
  A -->|"run, at<br/>Apply migrations"| F
  F -->|"BEGIN ... COMMIT"| G["Nothing stayed:<br/>find the cause, mark<br/>it rolled back"]
  F -->|"lone CONCURRENTLY"| H["Drop the invalid index,<br/>remove the cause, mark<br/>it rolled back"]
  G --> I["Start a run by hand"]
  H --> I
  A -->|"run, before that step"| L{"Recorded as<br/>failed?"}
  L -->|yes| F
  L -->|no| J["Nothing was applied:<br/>section 3"]
  A -->|"run, after that step"| K["The folders are applied:<br/>section 3"]
```

A build that refuses straight after a merge with a new folder is the system working: code never goes live before its schema. Approve the run, and its build hook starts the next build. A refused build that names no pending folder needs reading.

## 2. A folder failed while it was applied

`migrate deploy` stops at the first failure and records it: a row in `_prisma_migrations` with no `finished_at`. Every later deploy then refuses with `P3009`, and the gate says "a migration is recorded as failed". The owner does the following, in a checkout that holds the folder, with `DIRECT_URL` set in the shell to the failing project's session-mode URL (port 5432).

1. **Name it.** `npx prisma migrate status` prints "Following migration have failed:" and the folder.
2. **Find the cause.** For a wrapped file Prisma prints only `current transaction is aborted, commands ignored until end of transaction block`, with no `P3018` and no failing statement. The real error is in the database's own log (Supabase: Logs, Postgres). You can also replay the file:

   ```sh
   psql "$DIRECT_URL" -v ON_ERROR_STOP=1 -f prisma/migrations/<name>/migration.sql
   ```

   A replay that succeeds has applied the folder. Then use `--applied` in step 4.

3. **See what stayed,** and correct it.

   | File                           | What stayed                                                                                         | What to do                                                                                                                          |
   | ------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
   | Wrapped, any cause             | Nothing                                                                                             | If it was the 3-second lock timeout, change nothing. If rows break a new rule, repair the rows                                      |
   | A lone concurrent index        | An index with that name and `indisvalid = false` in `pg_index`. The error is `P3018` with its cause | `DROP INDEX CONCURRENTLY "<index>"`, and remove duplicates if it is unique. Without the drop, the retry fails with `already exists` |
   | Any other file with no wrapper | Every statement before the failing one. The error is `P3018` with its cause                         | Undo those statements by hand, or finish the rest by hand and use `--applied`. The history gate lets no such file through           |

4. **Tell Prisma,** with one of these two. The command runs no SQL; it only changes the record.

   ```sh
   npx prisma migrate resolve --rolled-back <name>   # nothing of it is in the database
   npx prisma migrate resolve --applied <name>       # all of it is in the database
   ```

   `--rolled-back` before the undo makes the next deploy fail with `relation ... already exists` and record a second failure.

5. **Start a run by hand** on that branch, for example from `prod` when production failed. Name every pending `_contract` folder in the `migration` input.
6. **Confirm** with `npx prisma migrate status` and `npm run db:check`, both pointed at that project. The table keeps one row for each attempt, so rolled-back rows stay.

**If the file itself is wrong,** Prisma accepts an edit after `--rolled-back`, but the history gate refuses to change a folder that the base branch already has. When another database has applied the folder, its file must stay as it is: repair the rows on the failing database. Otherwise the change to the file is the owner's decision.

**Example.** A folder validates a new `CHECK` on `PayoutAccount`. It passes on dev, and on production one old row breaks it. The run fails at "Apply migrations" and nothing stays. The log names the constraint, and a read-only query finds the row. The owner corrects it, marks the folder rolled back and starts a run from `prod`. The same file applies, the hook rebuilds the site, and `migrate status` says "up to date".

**If the folder applied but was a mistake,** write another folder. Prisma has no undo, and reverting the code leaves the folder applied.

## 3. Other messages

### 3.1 From a build or a run

| Message or sign                                                                  | Meaning                                                                             | Fix                                                                                                                                                |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| The run ends green with the notice `A _contract folder is waiting to be applied` | Nothing was applied and no approval was asked. Builds stay refused until it applies | Start a run by hand on that branch and paste the names from the notice                                                                             |
| `apply only when the run's input names every pending _contract folder`           | The gate refused before applying anything                                           | The same                                                                                                                                           |
| `is not a _contract folder`, or `is not a pending migration`                     | The input names something else                                                      | Name exactly the pending `_contract` folders, or leave it empty when none is pending                                                               |
| `holds tables but no migration history` (`P3005`)                                | The wrong database, or one whose tables were not made by the folders                | Check `DIRECT_URL` first. A project built by other means is emptied or recreated by the owner, then built by a run. Do not mark folders as applied |
| `DIRECT_URL names another project than DATABASE_PROJECT_REF`                     | The environment's secret and variable disagree                                      | Correct them on the GitHub environment (section 5)                                                                                                 |
| `DATABASE_URL and DIRECT_URL name different projects or servers`                 | One Netlify context reads two databases                                             | Correct that context, then build again                                                                                                             |
| `this checkout has no migration history`                                         | `prisma/migrations/migration_lock.toml` is missing                                  | Build or run from a commit that has the folders                                                                                                    |
| `is applied on <commit> and was edited` or `deleted`                             | A folder changed after it was applied, so its checksum no longer matches            | Restore the file from git and write a new folder. Never change the checksum in the table                                                           |
| `P1001`, `P1003`                                                                 | The server does not answer, or the database name does not exist                     | Check that the project is running, and the URL                                                                                                     |
| `unrecognised migrate status output`                                             | Prisma changed its wording after an upgrade                                         | Update the strings in `judgeStatus()` with their test                                                                                              |
| `N of M declared objects are missing`, after the deploy                          | The folders ran, but something was dropped outside them                             | Restore it with a new folder                                                                                                                       |
| The object check fails on the time zone                                          | The database or the role is not in UTC                                              | The owner runs the `ALTER DATABASE` or `ALTER ROLE` statement that the message prints                                                              |
| The build hook step fails                                                        | The schema is applied, the site is still the old build                              | Correct `NETLIFY_BUILD_HOOK_URL` and start a run by hand. It finds nothing pending and calls the hook                                              |
| The approval was rejected                                                        | Nothing was applied. Runs queued behind it ask again                                | Cancel the ones you will not approve. Start one by hand when ready                                                                                 |

A deploy preview only warns, "built ahead of its schema", and its new screens fail until the merge. [Check them on a local database](01-migrations-guide.md#6-check-a-schema-pull-requests-screens).

### 3.2 On your own machine

| Code or message                                                          | Meaning                                                                                          | Fix                                                                    |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `P3006`                                                                  | A folder does not apply to the empty shadow database                                             | Correct the SQL of your own folder. It must build from nothing         |
| `P3014`                                                                  | Your role may not create the shadow database                                                     | Use a role that may create databases                                   |
| `P3009`, "Drift detected", or a folder was modified after it was applied | Your database does not match the folders, often because it remembers an earlier version of yours | Drop the local database and apply again. Never do this to a hosted one |

## 4. What a success message does not prove

| Message                          | What it leaves open                                                                                       | Look at                                                            |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| "No pending migrations to apply" | Prisma compares with the folders it finds. From a checkout with none, it says this over an empty database | `npm run db:check` with `DATABASE_URL` set to the URL you migrated |
| "Database schema is up to date!" | It says which folders ran, not that their objects are still there, nor that an applied file is unchanged  | `npm run db:check`, and the history gate for the files             |
| `db:check` exits 0               | With no `DATABASE_URL` it skips the check, warns and exits 0                                              | The line `check-db-sidecars: ok`, with its counts                  |
| `db:check` prints ok             | Every declared object is present, which says nothing about the rows                                       | A read-only query; `pg_get_constraintdef` for one definition       |
| A green run                      | It may have ended for a pending contract or because nothing changed. The build it starts can still fail   | The run's summary and notices, then the Netlify deploy             |
| A local rehearsal                | Prisma's messages come from a plain server. Supabase's pooler and roles were not part of it               | The first run on dev                                               |

## 5. When data is gone, or a project is recreated

### 5.1 Dump and restore

Before any step that could lose data, take a dump and prove that it restores. A restore over a hosted database is the owner's decision.

```sh
pg_dump -Fc --schema=public "$DIRECT_URL" -f before.dump
createdb -h localhost restored
psql -h localhost -d restored -c 'CREATE SCHEMA extensions; CREATE EXTENSION btree_gist WITH SCHEMA extensions'
pg_restore --no-owner --no-privileges -h localhost -d restored before.dump
psql -h localhost -d restored -c "ALTER DATABASE restored SET timezone TO 'UTC'"
```

- **`btree_gist` comes first,** because the exclusion constraints need it and a dump of one schema does not carry it. `0_baseline_02_extensions` puts it in the schema `extensions`, so the restore needs that schema too. The measured restore had it in `public`.
- **`--no-owner --no-privileges`** avoids errors for Supabase roles that a local server lacks. A full dump restored without those roles gave one error, and lost the grant.
- **A dump carries no roles, no role settings and no database settings.** Roles need `pg_dumpall --globals-only`. The time zone returns with `pg_restore --create`, or by setting UTC again. Without it, a session reads times in the server's own zone: 80 of 188 tables read differently in the rehearsal.
- **Prove it:** `npx prisma migrate status` and `npm run db:check` on the copy, then compare the row counts of each table.

In December 2026 a full dump of a seeded database (188 tables, about 12,000 rows, 31 MB) took 0.2 seconds, and its restore under one second, with every table equal by count and content. The shared database of that time restored in 3 seconds, as the owner reported. Neither shows the time for a larger database or a restore into Supabase.

### 5.2 A recreated Supabase project

A new project has a new ref, and with it a new direct host, pooler user, API address and storage address, new API keys and a new password. Its pooler host can differ too. Renaming a project keeps the ref. Before the old project is deleted, move everything that names it:

- [ ] **Netlify,** in each context that uses it: `DATABASE_URL`, `DIRECT_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `NEXT_PUBLIC_SUPABASE_URL`, which is fixed at build time, so build again.
- [ ] **GitHub environment** (`database-production` or `database-dev`): the secret `DIRECT_URL` and the variable `DATABASE_PROJECT_REF`. For dev, also the repository secrets `DATABASE_URL` and `DIRECT_URL`, which the daily drift check reads.
- [ ] **Code:** `PRODUCTION_PROJECT_REF` in `prisma/seedFiles/seed-target.ts`, `.mcp.json.example` and its test, and for dev `FAMILIARISE_DEV_PROJECT_REF` in `.claude/hooks/supabase-sql-gate.ts`.
- [ ] **The mobile backend's** database URL and keys, and each developer's `.env`.
- [ ] **Storage:** create the buckets again and move the files.
- [ ] **The database:** UTC set by its owner before the first run, the Data API off, then a run on the empty project. Look at its tables first: a project's creation time does not prove that it is empty.
- [ ] **Read it back:** the ref in the pooler user of every Netlify context, `/api/health` on the site, and one successful run.

`wrongProject()` and `differentDatabases()` in `scripts/ci/database-target.ts` refuse a run or a build whose URLs disagree.

## Where in code

- `scripts/ci/migrate-gate.ts` (`judgeStatus`, `contractRefusal`, `unmigratedRefusal`, `buildAction`), `scripts/ci/pending-contracts.ts`, `scripts/ci/database-target.ts`.
- `scripts/ci/check-db-sidecars.ts`, `scripts/db/session-time-zone.ts`, `.github/workflows/db-migrate.yml`, `netlify.toml`.
- `scripts/dev/cutover-rehearsals/`: repeat `03-gate.sh` (messages and exit codes) and `04-failed-migration.sh` (every recovery in section 2) after a Prisma upgrade. Repeat `07-money-path.sh` (one booking from capture to refund and one payout, with the real refund code, which most database tests replace with a stand-in) after a change to the money guards, and `08-time-zone.sh` (the same reads in two session zones) after a change to the driver, the pool or a time column. All use a throwaway local server and run only on a `wip/` branch.
- Tests: `__tests__/db/migration-gates.test.ts`, `__tests__/db/pending-contracts.test.ts`.

## Deprecated & Superseded Approaches

- **Assuming that part of a wrapped file stayed.** It is all or nothing; only a file without the wrapper commits statement by statement.
- **Marking the first folder as applied to get past `P3005`.** Both projects are built from the folders, so tables without history mean the wrong database or a spent one.
- **Installing `btree_gist` in `public` before a restore.** It lives in `extensions`.
