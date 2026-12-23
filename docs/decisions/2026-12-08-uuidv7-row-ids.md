# ADR: Every application row id is a UUIDv7; random v4 stays only for secrets

- **Status**: Proposed on 8 December 2026 for tracker issue #3265, from the owner decisions recorded on issue #3184 (the `uuid(7)` spike). Needs the owner's `prisma/` go-ahead; the SQL half takes effect when the owner applies the sidecars.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: `lib/ids/new-id.ts`; `prisma/sql/uuidv7.sql`; `scripts/ci/check-uuid-v4-mints.ts`; [Schema freeze and migration cutover](../prisma/02-schema-freeze-and-migration-cutover.md), step 4 and section 3; the schema skill's id strategy (`.claude/skills/schema/references/id-strategy.md`); [sidecar functions pin `search_path`](./2026-12-08-sidecar-functions-pin-search-path.md); [the code accepts cuid and uuid ids alike](./2026-12-08-id-format-agnostic-code.md) (pull request #3312).

## Context

At the launch cutover every primary key becomes `String @id @default(uuid(7)) @db.Uuid` on a new Supabase project running Postgres 17.12, the newest major Supabase creates today. That change lands in the cutover baseline. Before it, the application already mints many ids itself: a route that must know an id before the insert (a storage key, an audit row another row points at, a Stream channel), and three raw SQL inserts that Prisma's client-side default never sees. On 8 December those sites wrote random version-4 ids from `crypto.randomUUID()` or `gen_random_uuid()`, so even after the baseline they would keep writing v4 next to Prisma's v7.

### The UUID versions

A UUID is 128 bits. RFC 9562 (May 2024, replacing RFC 4122) reserves 4 bits for the version and 2 for the variant, and defines what the rest mean:

| Version | What the bits hold                                                   | Sorts by creation     | Guessable                                    |
| ------- | -------------------------------------------------------------------- | --------------------- | -------------------------------------------- |
| 1       | 60-bit timestamp from 1582, clock sequence, the host's node id (MAC) | No (fields reordered) | Partly; also leaks the host                  |
| 3, 5    | MD5 or SHA-1 of a namespace and a name                               | No                    | Deterministic: same name, same id            |
| 4       | 122 random bits                                                      | No                    | No                                           |
| 6       | Version 1 with the timestamp fields reordered                        | Yes                   | Partly                                       |
| 7       | 48-bit Unix milliseconds, then 74 bits of counter and random         | Yes                   | The time is visible; neighbours are narrower |
| 8       | Vendor-defined                                                       | Depends               | Depends                                      |

The RFC says to prefer version 7 over 1 and 6 (section 5.7). Better Auth's single-use reservation ids are version 5 by construction and are not ours to change.

### Why version 7 for row ids

- **Index locality.** A v4 key lands at a random leaf of the primary-key B-tree, so inserts split pages across the whole index. A v7 key sorts after every earlier one, so inserts append at the right edge, like a sequence.
- **Order you can read.** Ids from one process sort in the order they were minted, so a keyset page ordered by id follows creation order.
- **One standard on every layer.** Prisma's `uuid(7)` (client-side), Postgres 18's `uuidv7()`, this repo's `newId()` and the PG17 shim all write the same RFC 9562 layout into the 16-byte native `uuid` type.

### Why secrets stay version 4

A v7 id shows the millisecond it was made in its first 48 bits, and two ids minted by one process in the same millisecond differ only in a counter step and the random tail. The RFC says implementations "SHOULD NOT assume that UUIDs are hard to guess" (section 8). So anything that grants access or proves possession keeps 122 random bits: bearer secrets, tokens, nonces and idempotency keys stay `crypto.randomUUID()`.

## Decisions

1. **`newId()` mints every application row id.** `lib/ids/new-id.ts` implements RFC 9562 version 7 directly: the 48-bit `Date.now()` timestamp, version `7`, variant `10`, then a 32-bit counter (section 6.2, Method 1) seeded with 31 random bits each new millisecond and stepped by one within it, then 42 random bits. When the clock steps back it keeps the last timestamp and steps the counter; when the counter is exhausted it advances the timestamp by one millisecond. It draws randomness from `globalThis.crypto.getRandomValues`, so it runs in Node, the edge runtime and the browser. It is in the repository because no installed package exports a v7: the `uuid` package is not a dependency, Node 22 (the runtime on Netlify and in CI) has no `randomUUIDv7`, and Prisma's generator is internal.
2. **Raw SQL inserts call `uuidv7()`, uncast.** `prisma/sql/uuidv7.sql` defines `public.uuidv7()` on Postgres 17 from the tested seven-line body: the bytes of a `gen_random_uuid()` with the first 48 bits overwritten by the clock and the version nibble set to 7. It pins `SET search_path = public, pg_temp` like every sidecar function. Postgres 18 ships `pg_catalog.uuidv7()`, and name lookup searches `pg_catalog` before `public`, so on 18 the same calls reach the built-in and the sidecar is dropped. The shim is not monotonic within one millisecond; none of its three callers needs that. The value is not cast to `text`: an `INSERT` assigns a `uuid` to a `text` column through the I/O conversion cast, and assigns it to a `uuid` column directly, so the statements work before and after the retype unchanged. Accepted on 8 December: an inserted value carries no cast, the column's type decides, and a `uuid` value assigned to a `text` column converts automatically. `scripts/ci/check-db-sidecars.ts` checks every sidecar function by its declared arguments and return type (`to_regprocedure('public.uuidv7()')` and `prorettype`), so an overload such as `uuidv7(integer)` or a different return type counts as missing; `__tests__/db/sidecar-function-signature.db.test.ts` pins both cases.
3. **Every random v4 left in application code is a secret, token, nonce or idempotency key, and says so.** Each one carries a one-line `// Random v4, not newId(): <why>.` comment, and the guard lists it with its reason (table below).
4. **`scripts/ci/check-uuid-v4-mints.ts` refuses any other v4 mint.** It counts `randomUUID(`, `gen_random_uuid(` and `uuidv4(` in the code (not the comments) of every tracked `.ts`, `.tsx`, `.js`, `.mjs`, `.mts`, `.sql` and `.prisma` file outside tests, docs and prompts, and compares each file's count with its allowlist entry. A new mint in an unlisted file, an extra mint in a listed file and a stale entry all fail. It runs as the "Row-id guard" step of the CI `checks` job; `__tests__/agents/check-uuid-v4-mints.test.ts` holds the red cases and runs the guard over the repository.
5. **The invitation link carries a token, never the id.** `Invitation.token` is its own column, `@unique @default(uuid(4)) @db.Uuid`: 122 random bits that Prisma mints with `crypto.randomUUID()`. The accept link (`/organizations/invite/<token>`), `GET /api/invitations/preview?token=<token>` and `POST /api/organizations/invitations/accept` (body `{ token }`, parsed by `InvitationAcceptBodySchema` in `schemas/organizations.ts`) all look the invitation up by `token`; `Invitation.id` is a v7 like every other row id. The members panel's copy-link action builds the URL from the `token` the invitation list returns to managers.

### What each site became

Row ids moved to `newId()` (TypeScript) or `uuidv7()` (SQL):

| Site                                                   | Row                                            |
| ------------------------------------------------------ | ---------------------------------------------- |
| `app/api/admin/system-jobs/fleet-switch/route.ts`      | `OpsActionLog` intent row                      |
| `app/api/admin/system-jobs/run/route.ts` (2)           | `AdminRunRequest`, its `OpsActionLog` row      |
| `app/api/contact/route.ts`                             | `SupportCase` (grievance)                      |
| `app/api/digital-products/[productId]/claim/route.ts`  | `DigitalProductPurchase` (free claim)          |
| `app/api/meetings/[meetingId]/qa/route.ts` (2)         | Stage question and stage chat message ids      |
| `app/api/organizations/[orgId]/sso/providers/route.ts` | `SsoProvider`                                  |
| `app/api/organizations/route.ts`                       | `Organization`                                 |
| `app/api/plans/shared/materials-handler.ts`            | `PlanMaterial`                                 |
| `app/api/stream/channels/create/route.ts`              | Stream custom channel id                       |
| `app/api/support/cases/[caseId]/attachments/route.ts`  | `SupportCaseAttachment` (private bucket)       |
| `lib/backoffice/ops-action-log.ts` (2)                 | `OpsActionLog`                                 |
| `lib/cron/with-cron-lock.ts`                           | `SystemJobExecution` lease row                 |
| `lib/digital-products/creator.ts`                      | `DigitalProductAsset` (private R2 key)         |
| `lib/documents/upload-pipeline.ts`                     | `AppointmentDocument`                          |
| `lib/stream/recording-upload.ts` (2)                   | `MultipartUpload` session and its recording id |
| `lib/auth/session-access-log.ts`                       | `session_access_logs` (SQL `uuidv7()`)         |
| `lib/digital-products/reviews.ts`                      | `DigitalProductReview` (SQL `uuidv7()`)        |
| `lib/payments/webhooks/unapplied-capture.ts`           | `ParkedCapture` (SQL `uuidv7()`)               |

What stays random v4, by reason (the guard's allowlist has the per-file counts):

| Reason                                                          | Sites                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Idempotency key                                                 | Checkout, wallet top-up, payment row, org payout, overage and approval checkouts, admin job runs, refund and referral-credit dialogs, the support composers and intake forms, scheduling and rebooking clicks |
| Bearer secret or token                                          | Maintenance bypass secret, the invitation token (a schema default, decision 5), Redis and appointment lock tokens, the cron tick claim token, the wallet top-up claim nonce, the newsletter test-send nonce   |
| Unguessable object name                                         | `lib/supabase-storage-core.ts` (public buckets), `lib/storage/upload-staging.ts`                                                                                                                              |
| Unique placeholder for a gateway reference                      | Pre-mint payment intents, the overage accrual intent, internal and pending refund ids                                                                                                                         |
| 8 random hex digits in a label (a v7 would put the clock there) | Razorpay order receipt, payout batch label                                                                                                                                                                    |
| Other                                                           | The perf probe's log tag (imports Node built-ins only), and the shim's own random bits in `prisma/sql/uuidv7.sql`                                                                                             |

Worked example: a support agent attaches two files to one case in the same millisecond, 10:00:00.000 UTC on 8 December 2026 (`1796724000000`, hex `01a255188500`). The first `newId()` seeds the counter with a random 31-bit value, say `0x1234abcd`; the second steps it to `0x1234abce`. The ids are `01a25518-8500-7123-92af-34…` and `01a25518-8500-7123-92af-38…`: the same time prefix, then the counter, so the second sorts after the first and both rows append at the right edge of the `SupportCaseAttachment` primary-key index.

## Rolling this out against live data

The function goes in first and the code second, the expand-first order every live-data change follows here.

1. **Function first, then code.** The owner applies the sidecar to the live database; after the owner's review, the orchestrator merges the code. Code from before this change never calls `uuidv7()`: it mints with `crypto.randomUUID()` and `gen_random_uuid()`, so a database that has the function serves it unchanged. `CREATE OR REPLACE FUNCTION` creates a catalog entry only; it takes no table lock and holds no data.
2. **The owner's command**, run from a checkout of this pull request's branch, because `dev` has no `prisma/sql/uuidv7.sql` until the merge:

   ```sh
   npm run db:sidecars
   ```

   It replays every sidecar in one transaction per file, this one included, then `npx tsx -r dotenv/config scripts/ci/check-db-sidecars.ts` must report every object present, `uuidv7` among the functions. If a sidecar file stops on the 6-second statement limit, rerun it as `PG_QUERY_TIMEOUT_MS=60000 npm run db:sidecars`; the replay is idempotent.

3. **Read-only verification** on the live database, before the merge:

   ```sql
   SELECT u AS id, substr(u::text, 15, 1) AS version_nibble
   FROM (SELECT uuidv7() AS u) g;
   -- version_nibble = '7'

   SELECT p.proname, p.proconfig, p.provolatile
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'uuidv7';
   -- proconfig = {"search_path=public, pg_temp"}, provolatile = 'v'
   ```

   Neither statement writes anything. The version is read from the text form, because `uuid_extract_version()` does not exist before Postgres 17 and the shared project runs 15.

4. **If the order is reversed**, the three inserts fail on that database with `42883 function uuidv7() does not exist` until the function is applied:
   - the parked-capture insert (`materialiseParkedCaptures`) runs inside the Razorpay webhook's transaction when a delivery reaches an order marked as a parked non-INR capture, so that delivery fails and Razorpay retries it;
   - the review insert (`insertReviewForOpenedPurchaseTx`) fails, so a buyer's first review of a product does not save;
   - the session-end stamp (`recordSessionEnds`) is caught by its own guard, which logs, reports once per process to Sentry and lets the sign-out or revocation finish, so those sessions' end rows are missing from the CERT-In access log.
5. **Rollback** is a revert of the merged code. The function can stay: nothing else calls it, it holds no data, and dropping it is never needed for a rollback.
6. **At the cutover** the same function body becomes part of the sidecar migration (step 4 of the cutover plan), ahead of any statement that could insert a row, so a database built from the migrations has it from the start. After a move to Postgres 18 it is dropped.

**Rehearsal.** The order and the verification were rehearsed on throwaway Docker databases, never the shared one:

- `postgres:17` with the schema from `prisma migrate diff --from-empty` and the real runner: `scripts/db/apply-sidecars.ts --all` applied every sidecar twice without error, and `scripts/ci/check-db-sidecars.ts` reported 213 objects present, `uuidv7` among 20 functions.
- `postgres:15`, the shared project's major version: `prisma/sql/uuidv7.sql` applied twice, and the two verification statements above returned version nibble `7`, `proconfig = {"search_path=public, pg_temp"}` and `provolatile = 'v'`.
- On both, 100,000 values were distinct with version `7` and variant `10`, and the uncast `uuidv7()` inserted into a `text` id column and a `uuid` id column alike, through `INSERT … SELECT` and a multi-row `INSERT … VALUES`.

## The cutover baseline: every id column is a native `uuid`

The baseline schema retypes every id at once; the database is rebuilt from it, so no data is converted.

- **Primary keys.** Every `String @id` is `@default(uuid(7)) @db.Uuid`: 170 keys, including `SsoProvider.id`, which had no default because Better Auth used to mint it, and the six keys that are also foreign keys. Five keys stay `text`, because they are not row ids: `LedgerAccount.id` (the deterministic `kind|orgId|membershipId|currency` key, with `LedgerEntry.accountId`), the three `"singleton"` config rows and `EmailSuppression.email`.
- **Foreign keys.** All 325 foreign-key columns that reference a uuid are `@db.Uuid`.
- **Soft references.** 60 columns that hold this application's row ids without a foreign key are `@db.Uuid` too, five of them `uuid[]` arrays (`SupportCaseChatAccess.scopeUserIds` and `organizationIds`, `BookingUtilization.appointmentIds`, `DataBreach.affectedUserIds`, `RescheduleRequest.releasedOccurrenceIds`). A column that any writer fills with something other than a row id stays `text`: vendor ids (`pay_…`, Stream session and call ids, Resend and Svix ids), client keys, digests, and labels that can name a job, a sentinel or `webinar:<id>`. `OrgAuditLog.actorMembershipId` stays `text` because admin writes carry `__admin_stub_<userId>`, `StreamRevocationOutbox.planId` because an erasure stores `principal:<userId>` and a direct-message removal stores its channel id, and the recording consent and meeting presence `userId` columns stay `text` because Stream's own users (recording egress, system users) reach them through webhooks. `__tests__/schema/uuid-row-ids.vt.test.ts` fails on any id-named column that is neither a uuid nor listed with its reason.
- **`DigitalProductAsset.lineageId`** is `@default(uuid(7)) @db.Uuid`, so the schema mints no v4 except the invitation token.
- **Better Auth.** `advanced.database.generateId: "uuid"` in `lib/auth.ts`: Better Auth omits every id and Prisma fills it with a v7. It is the only setting whose single-use reservation ids (`reserveVerificationValue`) are formatted as uuids, which the `uuid` `verifications.id` column requires; a custom function or `false` writes a 43-character base64url id there. `__tests__/db/better-auth-uuid-ids.db.test.ts` pins both.
- **The sign-up decoy** in `lib/auth/core-policy.ts` is a `newId()`, so a duplicate sign-up cannot be told from a new one by its id's version digit.
- **The invoice healer** starts its scan at `firstIdAt(<a random instant of the 90-day lookback>)`, the smallest v7 of that millisecond, so the pivot lands among the cohort's ids instead of past the newest one.
- **Sidecars.** `assert_payment_legs_ok` and `assert_payment_refunds_within_amount` take a `uuid`; the ledger trigger's `txn_id` and the parked-capture trigger's `capture_id` are `uuid`. The parked-capture insert casts the finding's JSON `paymentId` with `::uuid`, because a `text` value has no assignment cast to `uuid`; the minted id itself stays an uncast `uuidv7()`.
- **One id rule.** `isId`, `idSchema` and `searchId` in `schemas/common/id.ts` accept a uuid only; the cuid and Better Auth shapes are gone, and the webhook metadata's `userId` is an `idSchema` too.
- **A value that may not be a uuid never reaches an id filter.** A `text` column matched no row on a label, another system's id or an empty string; a `uuid` column fails the whole statement, and the transaction with it. A filter that must match nothing uses `NO_ROW_ID` (`schemas/common/id.ts`, the nil uuid) instead of a string sentinel. Ids read from a `text` column, a Stream user list, a gateway reference or a storage path pass `isId` first, because an audit row can name an admin stub, a Stream channel holds the support user, and a payout made by hand carries any reference. `__tests__/db/non-uuid-id-values.db.test.ts` runs five of those readers.
- **A malformed id that reaches the database is the caller's 400.** Postgres refuses it with SQLSTATE `22P02` ("invalid input syntax for type uuid"), which the `pg` adapter surfaces as `P2007` (a model read) or `P2010` (raw SQL) with the code in `meta.driverAdapterError.cause.originalCode`. `isInvalidUuidInput` in `lib/db/pg-errors.ts` recognises only that uuid form, and the shared error path answers it once: `apiError` and `refusalJson` return 400 `{ error: "Invalid id", code: "INVALID_ID" }`, the same as `malformedIdResponse`, without a Sentry capture. A route that already parses its id with `schemas/common/id.ts` answers first, with its own message. An error that a page, a server action or a route captures itself, or lets escape to Next's `onRequestError`, is re-levelled to an expected warning in `beforeSend` and skips the fault log. **Outside a caller's request it stays an error:** in a job, a webhook, an erasure or anything Sentry cannot name as a request, the malformed value is ours, and a warning would let that job fail on every run unseen. `isCallersMalformedId` in `lib/observability/caller-request.ts` decides, from the request name Sentry's Next.js wrappers set and the `job_run_id` tag `withCronLock` sets. Any other `22P02` (an enum value, a number) stays a 500 fault. `__tests__/errors/invalid-id-mapping.test.ts`, the `beforeSend` cases in `__tests__/auth/expected-marker-relabels.test.ts` and `__tests__/db/invalid-id-error.db.test.ts` (the real column's error) pin it.

### Owner decisions, 9 December 2026

1. **Soft references.** Every column that holds one of this application's row ids becomes `uuid` (80 when decided; the schema test lists each id-named column that stays `text`). The recording consent and meeting presence `userId` columns, `OrgAuditLog.actorMembershipId` and the `*By` actor columns with their sentinels stay `text`.
2. **The invitation token** is a random v4 schema default, `@default(uuid(4))`.
3. **Malformed ids** map to 400 `INVALID_ID` once, in the shared error path, and are never a Sentry error in a caller's request; in a job, a webhook or an erasure they are (above).
4. **The fixed cancellation-policy id** (`PLATFORM_CANCELLATION_POLICY_ID`, `00000000-0000-4000-8000-00000c471499`) stays: it is a valid uuid and a well-known constant, not a mint.
5. **`scripts/reconcile/ledger-findings-baseline.ts` is emptied at the cutover.** Its entries name payments of the database being replaced, so none of them exists after the rebuild, and the `qa2188_*` ids could not exist in a `uuid` column. The runbook step that seeds the new database carries it.
6. **No drops for the old `text`-signature functions.** The database is rebuilt from the schema, so only the `uuid` signatures ever exist on it.
7. **The new sidecar functions are never applied to the shared database before the cutover.** Its id columns are still `text`, so `assert_payment_legs_ok(uuid)` called with a `text` column fails every payment-leg write with "function does not exist".

- **After Postgres 18.** Drop `prisma/sql/uuidv7.sql`, its `scripts/db/apply-sidecars.ts` and `scripts/db/sidecar-objects.ts` entries and its guard entry, then `DROP FUNCTION public.uuidv7()`. Until it is dropped, the shim is shadowed by `pg_catalog.uuidv7()` (standard search-path rule; not yet tested on an upgraded project).

## Verification

- `__tests__/lib/new-id.vt.test.ts`: version and variant bits on 1,000 ids, the RFC 9562 appendix A.6 timestamp vector (`017f22e2-79b0-7…`), 10,000 ids in one frozen millisecond sorting in mint order, and a clock step back keeping the order. Breaking the counter or the version bits fails three of the four.
- `__tests__/agents/check-uuid-v4-mints.test.ts`: the red cases, and the guard clean over the repository. Run over the tree before this change, the guard reports 20 violations: every swept file.
- Throwaway `postgres:17` (17.x in Docker, never the shared database): `scripts/db/apply-sidecars.ts --all` twice, then `scripts/ci/check-db-sidecars.ts` reports every sidecar object present, `uuidv7` among 20 functions. `uuidv7()` returns version 7 and variant `10` on 100,000 distinct values; uncast, it inserts into a `text` and a `uuid` id column alike, and `uuidv7()::text` into a `uuid` column fails. Postgres 17's `uuid_extract_timestamp()` reads only version 1, so the tests decode the timestamp from the hex.
- The database tier: `__tests__/db/uuidv7.db.test.ts` (the function and the session-end insert), and the review and parked-capture suites pin version 7 on the rows their inserts write.

## Consequences

- The three raw inserts depend on a database function. Until the owner applies the sidecars on a database, those inserts fail there with "function uuidv7() does not exist" (`42883`), so the sidecar is applied before the code that calls it serves traffic.
- A row id now shows when its row was made, to anyone who sees the id. Creation times of these rows are already shown in the product or are internal.
- Adding a random v4 means adding a guard entry with a reason, which a reviewer sees in one file.

## Deprecated & Superseded Approaches

- `crypto.randomUUID()` and `gen_random_uuid()` for row ids: superseded by `newId()` and `uuidv7()`.
- Casting a minted SQL id to `text` (`gen_random_uuid()::text`): superseded by the uncast `uuidv7()`, which fits a `text` or a `uuid` column.
- `uuidv7()::text` in the raw inserts, considered while the id columns are `text`: rejected, because a `text` value cannot be assigned to a `uuid` column, so every insert would fail after the retype.
- The invitation id as the accept link's token: superseded by `Invitation.token`.
- A random v4 starting point for the invoice healer: superseded by `firstIdAt`, because a random first hex digit lands past every v7 id most of the time.
- A Better Auth-shaped decoy id (`ctx.context.generateId()`): superseded by `newId()`, because under `generateId: "uuid"` that call returns a v4 while real user ids are v7.
