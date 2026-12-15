# Sidecars become migrations

Until the cutover the CHECK constraints, triggers, partial indexes and views
lived in `prisma/sql/*.sql` and were replayed after every `db push`. Since
12 December 2026 `db push` is gone, and these objects live in and change only
through Prisma migrations (`this-repo.md`). This reference says how. The migration mechanics are in `prisma-mechanics.md`.

## Rules

1. **Every change is a new, idempotent migration, and a replacement is atomic.**
   Never edit an applied one. Because Prisma 7.10.1 is reported to commit each
   statement on its own (`prisma-mechanics.md`, concurrent index section), a
   `DROP` followed by its replacement must sit inside an explicit `BEGIN;` and
   `COMMIT;` in the migration file. Otherwise a failed `ADD CONSTRAINT` or
   `CREATE TRIGGER` leaves the guard absent, and concurrent writes can pass in the
   gap between the two statements. Prisma's 2022 Migrate announcement describes
   the explicit `BEGIN;` and `COMMIT;` opt-in for PostgreSQL
   ([Migrate DX primitives](https://www.prisma.io/blog/prisma-migrate-dx-primitives)),
   and the rehearsal in `runbook-cutover.md` must confirm it on the pinned
   version.
   - Constraint: `ALTER TABLE ... DROP CONSTRAINT IF EXISTS "<name>"`, then
     `ADD CONSTRAINT`, both inside the transaction. For a constraint that must
     validate existing rows, add it `NOT VALID` inside the transaction, then
     `VALIDATE CONSTRAINT` after `COMMIT` (the repo already does this for
     `occurrence_confirmed_requires_consultant_chk`).
   - Constraint trigger (`ledger_txn_balanced`, `payment_legs_sum_to_amount` and
     the other money backstops): `DROP TRIGGER IF EXISTS`, then
     `CREATE CONSTRAINT TRIGGER`, inside the transaction, because PostgreSQL does
     not support `OR REPLACE` for constraint triggers.
   - Ordinary trigger: `CREATE OR REPLACE TRIGGER`, which replaces it in one
     statement with no gap
     ([CREATE TRIGGER](https://www.postgresql.org/docs/current/sql-createtrigger.html)).
   - Function: `CREATE OR REPLACE FUNCTION ... SET search_path = public, pg_temp`.
     Every sidecar function already carries it, and the DB tier fails without it
     (`this-repo.md`, "The sidecars"). The migration DDL gate planned with the
     cutover tooling will refuse a trigger function without it too.
2. **One object per file.** The reported per-statement commit
   (`prisma-mechanics.md`, concurrent index section) means a failed multi-object
   file can leave some objects applied. One object per migration makes a failure
   cheap to resolve.
3. **Views that pin columns are dropped and recreated in the same migration as any
   change to a column they read.** The `demand` view in
   `prisma/sql/analytics-views.sql` reads waitlist and slot-interest columns, and
   its header notes that a retyped column fails until `DROP VIEW "demand"`. A
   migration that retypes such a column must `DROP VIEW IF EXISTS "demand"`, change
   the column, then recreate the view and its `REVOKE`.
4. **Views need hand-written SQL.** Prisma Migrate does not create views, so
   generate the migration with `--create-only` and write the SQL by hand
   ([views](https://www.prisma.io/docs/orm/v7/prisma-schema/data-model/views)).
5. **Unsupported features go through customised migrations**
   ([unsupported database features](https://www.prisma.io/docs/orm/v7/prisma-migrate/workflows/unsupported-database-features)).
   That covers triggers, exclusion constraints and CHECKs.

## A once-only rule with many entry points

A money rule that must hold once, whatever entry point acts (one return per class session, one reversal per earning share), belongs in one database constraint written by one function, not in a check each entry point repeats. Model the thing that may happen once as a row keyed by what it is about. Store its limit and running total on that row with a `CHECK` between them, so the database refuses whatever would take the total past the limit, whichever code path sends it. Record each change as an append-only entry that names its source and carries the row's total after it: a `BEFORE INSERT` trigger chains the entry to the row, and a deferred constraint trigger proves at commit that the row's total is the sum of its entries, so an undo is exact and no change goes unrecorded. Make every entry point declare in a required, typed field which kind of change it makes, and keep writes in one module, with a lint rule as a partial guard that review backs up. A fact the outside world already made (a refund the bank paid) is recorded, never refused: what does not fit becomes one item for a person.

In this repository: `SessionReturn` and `SessionReturnEntry` (migration `20261215100000_session_return_ledger`, writer `lib/booking/session-returns.ts`; the older key-based checks in each door still run until the returns made before the table are covered) and `ExpertEarningsReversal` (migration `20261214100000_expert_earnings_reversal`). A table created in the migration that adds these guards needs no `NOT VALID` step: it holds no rows.

## What Prisma can and cannot ignore

- `prisma.config.ts` has `tables.external` and `enums.external` for objects Prisma
  should leave alone, but nothing equivalent for CHECK constraints or triggers.
  Both are therefore invisible to `migrate diff`, and only `check-db-sidecars.ts`
  sees them.
- Partial indexes can be declared with `where` in the schema, but the schema
  comment near the unique-index notes in `prisma/schema.prisma` records that the
  `partialIndexes` preview was buggy at 7.7.0. The pinned version is 7.10.1, so
  rehearse before adopting it, and until then keep partial indexes in migrations.

## Keep the assertion

`scripts/ci/check-db-sidecars.ts` reads object names from the SQL files using
`scripts/db/sidecar-objects.ts` and asserts each exists in the live catalog. After
the cutover the SQL files stop being replayed, but the assertion stays as the
post-deploy check (`ci-migrations.md`). Its input then needs a decision, because
migration folders are not the same shape as `prisma/sql/*.sql`: either keep the
files as the declared inventory and make each migration update them, or teach the
parser to read migrations. That decision is open and is part of the cutover work.

## Sources

- [Views](https://www.prisma.io/docs/orm/v7/prisma-schema/data-model/views) and [unsupported database features](https://www.prisma.io/docs/orm/v7/prisma-migrate/workflows/unsupported-database-features).
- [Migrate DX primitives](https://www.prisma.io/blog/prisma-migrate-dx-primitives) — explicit `BEGIN;` and `COMMIT;` on PostgreSQL, and [CREATE TRIGGER](https://www.postgresql.org/docs/current/sql-createtrigger.html) — `OR REPLACE` and its constraint-trigger limit.
- [Prisma config reference](https://www.prisma.io/docs/orm/reference/prisma-config-reference) — `tables.external`, `enums.external`.
