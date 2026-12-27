---
title: Database backup and restore
type: how-to
audience: the owner or an operator taking a backup before a change that could lose data
status: live
last-reviewed: 2026-12-27
---

# Database backup and restore

This page answers one question: how do I take, prove and restore a manual backup? The **owner** runs every command here, or an operator the owner names. An agent never runs them against a hosted project. Take a backup before any step that could lose data, such as a wipe, a destructive migration or a bulk repair.

A backup counts only once it has been restored somewhere else and compared.

```mermaid
flowchart TB
  accTitle: Take a backup, prove it, then keep or restore it
  accDescr: The owner stops the writers, dumps the public schema, restores it into a throwaway Postgres 17 and compares. A failed comparison means the dump is not a backup. A proven one is kept, and restored only if the change goes wrong.
  S["Stop the writers"]
  D["pg_dump the<br/>public schema"]
  R["Restore into a<br/>throwaway Postgres 17"]
  C{"Checks and row<br/>counts pass?"}
  X["Not a backup:<br/>find the cause"]
  K["Keep the archive,<br/>then make the change"]
  Q{"Change went<br/>wrong?"}
  F["Restore, then redeploy<br/>the previous build"]
  S --> D --> R --> C
  C -->|"no"| X
  C -->|"yes"| K
  K --> Q
  Q -->|"yes"| F
```

| Outcome               | What to do                                                                    |
| --------------------- | ----------------------------------------------------------------------------- |
| A check fails         | Do not go on to the risky step                                                |
| The restore is proven | Keep the archive until the change is verified                                 |
| The change goes wrong | Restore into the same project and redeploy the build that matches that schema |
| Nothing goes wrong    | Delete the archive once nobody needs it: it holds every user's personal data  |

## 1. Stop the writers

The dump must hold the last write. For a backup that guards a destructive step:

1. Pause the site monitors, which would page on a password. Then close the site at the host: Netlify Password Protection on **Protect all deploys**, and confirm a request answers `401`.
2. Pause the job fleet with the [fleet switch](./README.md#3-the-ticker-and-the-fleet-switch), and stop the mobile backend, which has its own database connection.
3. Wait 15 minutes, the longest a background function already running can take.
4. Run this read-only query, before the dump and again after it. It must return no row.

```sql
SELECT pid, usename, application_name, client_addr, state, backend_start
FROM pg_stat_activity
WHERE datname = current_database()
  AND backend_type = 'client backend'
  AND pid <> pg_backend_pid()
  AND usename NOT LIKE 'supabase%'
ORDER BY backend_start;
```

A `postgres` row named `Supavisor` is the pooler holding an idle connection: wait, and if it stays, restart the project. Any other row is a program or a person to find first.

Keep the site closed only as long as needed, because vendor webhooks are refused meanwhile. Razorpay switches off an endpoint that fails for 24 hours, and Stream does not retry a `401`.

Before a **wipe**, also confirm that no row is a real obligation: trace each `WALLET`, `INVOICE`, `LICENSE` and `CREDITS` row to its funding, and settle anything real first.

## 2. Take the dump

Use a Postgres 17 client and the session-mode URL (`DIRECT_URL`, port 5432), not the transaction pooler. Check the project ref in that URL first ([telling the two projects apart](./database-environment-facts.md#11-telling-the-two-projects-apart)).

```bash
pg_dump -Fc --schema=public --file=backup.dump "$DIRECT_URL"
```

The `public` schema holds the application's tables and `_prisma_migrations`, so a restore keeps the migration history. Store the archive outside the repository.

## 3. Prove it restores

Restore into an empty database on a local Postgres 17. `$RESTORE_URL` names it. The overlap constraints need `btree_gist` in the `extensions` schema, where the migrations put it (`0_baseline_02_extensions`), and a `public`-schema dump does not carry it.

```bash
psql "$RESTORE_URL" -c 'CREATE SCHEMA IF NOT EXISTS extensions;' \
  -c 'CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;'
pg_restore --no-owner --no-privileges -d "$RESTORE_URL" backup.dump
```

Read every error `pg_restore` prints. `--no-owner --no-privileges` avoids errors about Supabase roles that a local server lacks. Then set the time zone, which the dump does not carry, and check:

```bash
psql "$RESTORE_URL" -c "ALTER DATABASE <restore database> SET timezone TO 'UTC';"
DATABASE_URL="$RESTORE_URL" npm run db:check
DIRECT_URL="$RESTORE_URL" npx prisma migrate status
```

`db:check` confirms that every named constraint, trigger, function and view is there. `migrate status` must say up to date. Then run this on the source and on the restore, and compare the output:

```sql
SELECT format('SELECT %L AS table_name, count(*) FROM public.%I', tablename, tablename)
FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename \gexec
```

The table lists must match, and so must the counts, `Payment`, `ExpertEarnings`, `ExpertPayout` and `Appointment` above all.

## 4. Restore for real

Run these steps once on a scratch Supabase project before you run them on one that holds data.

1. Keep the writers stopped.
2. Restore into the same Supabase project. First remove the application's tables, views, functions, sequences and enum types from `public` (not the schema itself), then run `pg_restore --no-owner -d "$DIRECT_URL" backup.dump`. The Supabase roles exist there, so leave out `--no-privileges` and keep the grants.
3. Set the database time zone to UTC and recycle the pooler's connections ([go-live checklist, new database](../finance/70-operations/07-go-live-checklist.md#part-7-a-new-database-or-supabase-project)).
4. Run the checks of step 3 against the project.
5. Redeploy the build that matches the restored schema. A build with a pending migration is refused.
6. Open the site, then start the jobs, the monitors and the mobile backend, and re-enable any webhook a vendor switched off.

A restore discards every write made after the dump. Once real money has moved through the database, prefer a forward fix.

## What a dump does not carry

| Not in the dump                                                           | What to do                                                                                                  |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Roles and their settings, such as an `ALTER ROLE … SET statement_timeout` | `pg_dumpall --globals-only` holds them                                                                      |
| The database time zone (`ALTER DATABASE … SET timezone`)                  | Run the UTC statement again. A restored database otherwise takes the server's default, and times read wrong |
| Grants to a role the target lacks                                         | Create the roles first, or accept the loss on a throwaway                                                   |
| Extensions, in a `public`-only dump                                       | Create `btree_gist` in `extensions` before restoring                                                        |
| Files in Supabase Storage and Cloudflare R2                               | Download them separately. Restored rows may otherwise point to files that are gone                          |

## Measured

- A seeded database (188 tables, about 12,000 rows, 31 MB) gave a 1.4 MB archive: the dump took 0.2 s and a restore under 1 s. With the three Supabase roles present, the row counts, a content hash per table and the whole catalog, grants included, matched (rehearsal, December 2026).
- A `public`-schema dump of the shared database of the time restored into local Postgres 17 in 3 seconds with every row (reported by the owner, December 2026).
- A dump of that database taken on 12 December 2026 restored with every row: 191 tables.

## Where in code

- `prisma/migrations/0_baseline_02_extensions/migration.sql`: `btree_gist` in `extensions`.
- `scripts/db/session-time-zone.ts`: reads the UTC setting back.
- `scripts/ci/check-db-sidecars.ts` (`npm run db:check`): the object and time-zone check.
- `scripts/ci/migrate-gate.ts`: refuses a build whose migrations are pending.

## Deprecated & Superseded Approaches

- **Editing the archive list to drop `pgjwt`** (`pg_restore -l`) so a Postgres 15 dump restores on 17. Both projects were created on 17.
