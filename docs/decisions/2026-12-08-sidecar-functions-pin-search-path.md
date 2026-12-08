# ADR: Every sidecar function pins its `search_path`

- **Status**: Proposed on 8 December 2026 for tracker issue #3265; needs the owner's `prisma/` go-ahead, and takes effect when the owner re-applies the sidecars.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: `prisma/AGENTS.md`; `.claude/skills/schema/references/this-repo.md` ("The sidecars"); `.claude/skills/schema/references/sidecars-as-migrations.md`; `docs/prisma/02-schema-freeze-and-migration-cutover.md` step 5; the migration DDL gate in `scripts/ci/check-migrations.ts` (pull request #3287, "feat(migrations): cutover tooling").

## Context

The SQL sidecars declare 19 PL/pgSQL functions: 17 trigger functions and 2 helpers that trigger functions call (`assert_payment_legs_ok` and `assert_payment_refunds_within_amount`, both in `prisma/sql/payment-legs-triggers.sql`). On 8 December none of them pinned `search_path`. A read-only catalog query on the shared project (PostgreSQL 15.8) and the e2e project (17.12) showed all 19 with an empty `proconfig` and none `SECURITY DEFINER`.

A function without its own `search_path` resolves its bare names (`"Payment"`, `"LedgerEntry"`) through the caller's session path, and PostgreSQL searches the session's temporary schema first by default. Any role that can connect can create a temporary table, and on the shared project every role (`anon`, `authenticated`, `service_role`, `postgres`) holds `TEMP` on the database, while only `postgres` may create objects in `public`. So a session that creates `TEMP TABLE "Payment"` changes what the money backstops read. The local reproduction showed it: with a temporary `"Payment"` claiming 5 paise and no legs, `SELECT assert_payment_legs_ok('shadow')` raised `legs sum to 0 but Payment.amount is 5`, a check against a row that does not exist in `public`.

Two outside rules point the same way:

- The PostgreSQL manual, "Writing `SECURITY DEFINER` Functions Safely" in [CREATE FUNCTION](https://www.postgresql.org/docs/17/sql-createfunction.html): set `search_path` to exclude schemas untrusted users can write, and "write `pg_temp` as the last entry", because the temporary schema "is searched first by default, and is normally writable by anyone". The same page defines the `SET` clause: the value is set on entry and restored on exit. Name resolution itself is in [Schemas, the search path](https://www.postgresql.org/docs/17/ddl-schemas.html#DDL-SCHEMAS-PATH).
- Supabase's database linter, rule [0011 `function_search_path_mutable`](https://supabase.com/docs/guides/database/database-linter?lint=0011_function_search_path_mutable), flags every function with a mutable path.

The migration DDL gate in pull request #3287 refuses a trigger function without `SET search_path`. Run over today's sidecars it reported the 17 trigger functions (its "19" count also took in the 2 helpers) and 3 drops of objects that no longer exist anywhere.

## Options

### A. `SET search_path = ''` and schema-qualify every name

Supabase's own recommendation. Every table, type and function in 19 bodies becomes `public."Payment"` and so on. Rejected for now: it rewrites every body for no extra protection here, because only `postgres` can write to `public`, and the rename of table names before the cutover would churn the same lines again.

### B. `SET search_path = public, pg_temp` (chosen)

The manual's pattern: the trusted schema, then the temporary schema last. The bodies stay as written, a temporary table can no longer stand in for a table, and the gate and the Supabase linter both pass. The functions call only `pg_catalog` built-ins and read only `public` tables, so no name needs the `extensions` schema. `btree_gist` is installed in `public` on both live projects and serves the exclusion constraint, not any function.

### C. Leave the sidecars and pin only in the cutover migration

Rejected: the live database would keep mutable paths until launch, and the cutover migration would differ from the sidecars it is folded from.

## Decisions

1. **Every function in `prisma/sql` ends `$$ LANGUAGE plpgsql SET search_path = public, pg_temp;`**, helpers included, not only trigger functions. Each sidecar file that defines functions says so in its header.
2. **The DB tier pins it.** `__tests__/db/sidecar-search-path.db.test.ts` fails when any PL/pgSQL function in `public` lacks `search_path=public, pg_temp`, and checks that a temporary `"Payment"` no longer reaches `assert_payment_legs_ok`. A new sidecar function without the pin fails CI's `db-guards` job.
3. **Tests use real rows, never temporary stand-ins, for a sidecar function.** `__tests__/db/refund-cap-trigger.db.test.ts` used temporary `"Payment"`, `"Refund"` and `"Dispute"` tables; under the pin they are invisible and 5 of its refusal cases passed vacuously. It now writes real rows in a transaction it rolls back after calling the installed function.
4. **The three drops of retired objects are deleted.** Each was a no-op on both live projects (read-only catalog queries, 8 December), and nothing that builds a database can recreate the object:

   | Statement removed from `check-constraints.sql`                                                        | Why it is redundant                                                                                                                                                                   |
   | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `ALTER TABLE "AppointmentDocument" DROP CONSTRAINT IF EXISTS "appointment_doc_thread_version_unique"` | No commit ever created a constraint of that name; the object is the partial unique index of the same name, which the next two statements still drop and recreate.                     |
   | `DROP INDEX IF EXISTS "OverageEvent_bookingUtilizationId_key"`                                        | The index Prisma made for the old `@unique` on `bookingUtilizationId`. The schema has carried no such `@unique` since October, so a push cannot recreate it; absent on both projects. |
   | `ALTER TABLE "DigitalProduct" DROP CONSTRAINT IF EXISTS "digital_product_price_nonnegative"`          | No commit ever added it (only this drop exists in history); its rule is `digital_product_price_free_or_min_paid`; absent on both projects.                                            |

Worked example: the owner runs the sidecar replay against the shared database. `CREATE OR REPLACE FUNCTION` replaces each function's attributes as well as its body, so the 19 functions gain `proconfig = {"search_path=public, pg_temp"}` while their triggers stay attached. A later session that creates `TEMP TABLE "Payment"` and then writes a `PaymentLeg` is checked at `COMMIT` against `public."Payment"`, not against its own table.

## Verification

- Throwaway `postgres:17` (17.12, zone UTC) with the schema from `prisma migrate diff --from-empty` (the DDL `db push` issues on an empty database) and the five replayed sidecars applied twice: `check-db-sidecars` reports 193 objects present, and all 19 functions read `search_path=public, pg_temp`. The same with dev's sidecars applied first, then these (the owner's path), also passes.
- Before the change, on the same container, the new suite failed on both tests (19 unpinned functions; the temporary `"Payment"` was read). After it, 14 sidecar-related DB suites pass, 139 tests.
- The gate's classifier over the edited `prisma/sql` reports 0 unpinned trigger functions and 0 drops of retired objects; every one of the 19 function headers carries the pin.

## Consequences

- The live database changes only when the owner re-applies the sidecars. Until then the live functions keep mutable paths; the application is unaffected either way, because it never creates temporary tables with those names.
- Each function call saves and restores one setting. The other documented cost of a `SET` clause, that it stops a SQL-language function from being inlined, does not apply to PL/pgSQL functions, which are never inlined.
- A test or script that wants to run a sidecar function against stand-in data must use real rows in a rolled-back transaction.
