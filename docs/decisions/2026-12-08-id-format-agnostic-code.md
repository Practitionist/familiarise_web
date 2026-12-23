# ADR: The code accepts cuid and uuid ids alike, ahead of the UUIDv7 cutover

- **Status**: Accepted, for issue #3184 (the uuid(7) spike), tracker issue #3265.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: [Schema freeze and migration cutover](../prisma/02-schema-freeze-and-migration-cutover.md) section 3.1; the skill note in `.claude/skills/schema/references/this-repo.md`, section "Ids are format-agnostic until the UUIDv7 cutover".
- **Supersedes**: the `.cuid()` checks in the webhook metadata schema, the separate uuid-or-cuid regexes in `schemas/slotAllocation/validationSchemas.ts`, and substring search on id columns.

## Context

At the launch cutover every primary key and foreign key moves to UUIDv7: `@default(uuid(7))`, Better Auth `generateId: "uuid"`, a reseed, then a `text` to `uuid` column retype. The spike found code that would break at one of those two steps, and live data that shows some of it is already wrong today.

1. **The webhook metadata rejected uuid ids.** `schemas/webhooks/metadata.ts` checked `planId`, `eventId` and `trialId` with `z.string().cuid()`. On 8 December the live database already held uuid ids next to cuids: 4 of 152 webinars, 4 of 131 classes and 1 of 110 consultation plans. A capture for one of those would fail validation and land in manual recovery with the money taken.
2. **Search boxes filtered id columns by substring.** Six back-office lists (learner and organisation invoices, referral credits, fee waivers, moderation reports, staff appointments) used `id: { contains: q, mode: "insensitive" }`, and three of them did the same on foreign-key columns. PostgreSQL has no `ILIKE` for `uuid`, so each search errors after the retype. The spike listed three; the sweep found the other three.
3. **A malformed id stops matching no row.** On a `text` column `where: { id: "junk" }` returns nothing; on a `uuid` column the database refuses the value (Prisma `P2023`, Postgres `22P02`). Every route that passes a caller's id straight to Prisma then answers 500 instead of 404.
4. **Raw SQL cast id parameters to `text`.** `= ANY(${ids}::text[])`, `unnest(${ids}::text[])` joined on `p."id"`, a row comparison with `${id}::text`, `gen_random_uuid()::text` and `SELECT ${randomUUID()}` in an `INSERT ... SELECT` all resolve to `text` and fail against a `uuid` column ("operator does not exist: uuid = text").

## Decisions

1. **One id rule.** `isId` and `idSchema` in `schemas/common/id.ts` accept a uuid of any version in either case (what a Postgres `uuid` column parses) or a Prisma cuid (`^[a-z][a-z0-9]{23,24}$`). The webhook metadata uses `idSchema`, and `isEventIdFormat` delegates to `isId`, so there is one definition. Better Auth's own 32-character user ids are outside it, because no route in this pass takes a user id; only the user-id search below accepts them.
2. **Searches match a whole id.** `searchId(q)` returns the id a term names in its stored form (a uuid lowercased, a cuid as typed) or null; a non-null result adds `{ <idField>: id }` clauses, and any other term never touches an id column. `searchUserId(q)` also takes a Better Auth user id, for the `userId` columns of the learner-invoice and referral-credit searches. Partial matches stay on the human-readable fields (invoice number, buyer name and email, GSTIN, organisation and legal name, user name and email, plan titles, report text).
3. **Public routes answer 400 to a malformed id before any read.** `malformedIdResponse` in `lib/api/parse.ts` returns `{ code: "INVALID_ID" }` with status 400. It guards the invitation preview (with its own uniform message), the consultant profile, a review, the weekly and custom availability windows, the availability grid's consultant and the product reviews page (whose cursor id must also be an id). The class and webinar plan pages already return 404 through `isEventIdFormat` in `lib/data/plan-details.ts`.
4. **Raw SQL leaves id parameters uncast.** `@prisma/adapter-pg` sends parameters without type OIDs, so Postgres types an uncast parameter from the column it meets: `= ANY(${ids})` is `text[]` today and `uuid[]` after the retype. Where a statement must cast (the `unnest` that carries per-row values), it matches with `p."id"::text = v.id` and keeps `p."id" = ANY(${ids})` for the index. New ids minted in SQL use `uuidv7()` uncast (the sidecar `prisma/sql/uuidv7.sql` on Postgres 17), which assigns into a `text` or a `uuid` column alike.
5. **Sidecars are not edited here.** The four PL/pgSQL spots with `text` id parameters belong to the sidecar owner and need an owner-run apply; they are listed below for the cutover baseline.

Worked example: a visitor opens `/api/user/reviews/not-an-id`. Before this change the route asked Postgres for that id and returned 404, and after the retype the same request would raise `P2023` and return 500. Now it returns 400 `INVALID_ID` before reading. `/api/user/reviews/0193a8b2-5c4e-7abc-8def-0123456789ab` still reads and returns 404 when no such review exists.

Enforced by `__tests__/schemas/id-format.vt.test.ts`, `__tests__/schemas/webhook-metadata.vt.test.ts`, `__tests__/backoffice/id-search-exact-match.test.ts`, `__tests__/security/public-id-params.test.ts` and `__tests__/db/id-format-raw-sql.db.test.ts`. The database test captures each changed statement from its real function and runs it on the public tables and on session temp tables whose id columns are `uuid`.

## In the cutover baseline

The baseline retypes every id column to `uuid` ([every application row id is a UUIDv7](./2026-12-08-uuidv7-row-ids.md), section "The cutover baseline"), and with it:

- **The id rule is uuid-only.** `CUID_RE`, `BETTER_AUTH_ID_RE` and `searchUserId` are gone from `schemas/common/id.ts`; `searchId` serves the `userId` columns too. A cuid-shaped value is now refused at the gate instead of reaching a `uuid` column.
- **The four sidecar spots take `uuid`:** `assert_payment_legs_ok` and `assert_payment_refunds_within_amount` (`prisma/sql/payment-legs-triggers.sql`), `txn_id` (`prisma/sql/ledger-triggers.sql`) and `capture_id` (`prisma/sql/check-constraints.sql`). The `demand` view needs no edit, because the database is built from the schema and both sides of its join are `uuid`.
- **`ParkedCapture.paymentId` is `uuid`,** and `materialiseParkedCaptures` casts the finding's JSON value with `::uuid`.
- **The `system-` and `recording-egress-` filter is gone** from `actions/stream/chat/user.action.ts`: those users exist only in Stream, and a `uuid` column has no `startsWith`.
- **Routes outside this pass answer 400, once, in the shared error path.** A malformed id that reaches a `uuid` column raises SQLSTATE `22P02`; `apiError` and `refusalJson` answer it 400 `INVALID_ID` without a Sentry capture, and `beforeSend` re-levels one that escapes from a caller's request to an expected warning; in a job, a webhook or an erasure it stays an error. Routes that parse their id with `schemas/common/id.ts` keep their own message. Record: [every application row id is a UUIDv7](./2026-12-08-uuidv7-row-ids.md), section "The cutover baseline".

## Consequences

- An admin who pastes part of an id no longer finds the row; a whole id still matches exactly, a uuid in capitals included.
- Personal Stream DM channels for any pair that includes a uuid id already use the hashed `dmh-` form, so after the reseed every personal DM is `dmh-`; `__tests__/security/dm-channel-org-precedence.test.ts` pins a UUIDv7 pair and a UUIDv7 and cuid pair.
