# ADR: The migration history is generated, and every table has row-level security

- **Status**: Accepted. Not yet run on a hosted database.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: `docs/decisions/2026-12-08-migration-cutover-tooling.md`; `docs/prisma/07-sidecars-to-migrations-plan.md`; `docs/compliance/04-rls-design-memo.md`; tracker #3265

## Context

The cutover builds each database with `prisma migrate deploy` from an empty start. The schema and the sidecars still change until that day, so a history written once would go stale with the next pull request. Row-level security had been deferred so that it would be tested on the rebuilt database.

## Decisions

### 1. One command generates all of `prisma/migrations`

`scripts/db/cutover-history.ts` writes the baseline, the twelve guard migrations, the row-level security migration and the lock file. CI fails when the committed files differ from what it writes, and it refuses to run once a later migration exists. Rejected: one render command followed by edits made by hand, which nobody could repeat safely after the last pull request lands.

### 2. Row-level security is on for every table, with no policy

The list is explicit, because the migration gate refuses dynamic SQL. A unit test fails when a table lacks it. The application connects as the tables' owner, so nothing changes for it; `anon` and `authenticated` read no row even if a grant returns. Rejected: an event trigger that turns it on for each new table, because neither the migration nor the gate would show it.

### 3. CI builds its database with `migrate deploy`

So the database tier tests the history, which is what production will run. `db push`, `prisma/sql` and the sidecar replay stay until cutover day: the rehearsal compares the history with a database built the old way, and the live database is still managed that way.

### 4. The refund cap is the strict one from the first migration

A lost, charge-refunded or closed dispute counts its recorded deduction, and its whole amount while none is recorded. The looser rule for a closed dispute existed only for a release that stored no deduction.

### 5. `btree_gist` is in the `extensions` schema in the history

This is the one place where the history differs from the sidecars. Rehearsal 9 on a hosted project still has to confirm it.

## Consequences

- Until a later migration exists, a pull request that changes `prisma/schema.prisma` or `prisma/sql` runs the command and commits the result.
- A pull request that regenerates the history after it has merged to its base is refused by the gate's applied-history check, which reads the base's folders as applied. Such a pull request adds a new migration instead, which freezes the baseline: the rehearsals then build from the committed files.
