# This repository

Everything else in this skill is portable. This file is not: it records what
this repository actually does, which differs from the generic advice in ways
that matter, and it is the file to read before touching `prisma/schema.prisma`.

## The posture, stated plainly

The live database is managed with `prisma db push`, which reconciles the database to the schema file and writes no
migration history, and it therefore has no `_prisma_migrations` table.
`prisma/migrations` holds the history that builds the cutover databases from
nothing; CI and `scripts/dev/db-tier-local.sh` build their throwaway databases
with it, and no hosted database has run it. It is generated, never edited: after
any change to `prisma/schema.prisma` or `prisma/sql/`, run
`node_modules/.bin/tsx scripts/db/cutover-history.ts` and commit the result. This is a deliberate
pre-launch choice rather than an oversight: the shape is still being finalised,
at the cutover the history is built for real (today's project, wiped and
rebuilt, becomes production, and `familiarise-e2e`, reset and seeded, becomes
dev), and versioned migrations before
the shape settles would be maintenance with no payoff.

Three consequences follow, and they are the reason this file exists.

The first is that **`npm run db:push` is a production operation**. One Postgres
project serves both development and production, and every `fw-*` worktree's
environment points at it. A push, a seed and the data scripts all write
rows that production reads. Pushes happen once per merged pull request, run by
the orchestrator, never for two schema-bearing pull requests at once, and never
to make a local test pass. DDL reaches the database through the human-run push above. Supabase MCP reads run freely; every MCP write or DDL needs the owner's approval in the session, and MCP DDL is only for an owner-approved emergency (rules in `prisma/AGENTS.md`). In Claude Code only, the `.claude/hooks/supabase-sql-gate.ts` hook enforces this for `execute_sql`, and `permissions.ask` rules in `.claude/settings.json` cover the migration, branch, project and edge-function tools; other agents follow the prose.

The second is that **`db push` drops whatever the schema file does not mention**.
It has already removed capture tables that were created to survive it. Anything
that must outlive a push has to be either in the schema file or in the sidecars
described below.

The third is that **the schema is frozen**. The banner at the top of
`prisma/schema.prisma` records the freeze from #705: additive changes are
allowed, so new nullable columns and new models are fine, while renames, drops
of live columns and type changes are not. A change that needs one of those is a
freeze-table decision for the owner, not a pull request.

## The sidecars

`prisma db push` only knows about objects the Prisma schema can express, so
every trigger, `CHECK` constraint and partial index in this database is applied
separately and would otherwise be silently dropped by the next push. Those
objects live in checked-in SQL and are applied and asserted by scripts.

| File                                   | Contents                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prisma/sql/check-constraints.sql`     | Every `CHECK` constraint and partial index, including `occurrence_no_confirmed_overlap` and the money invariants. Its final section mixes applied statements with commented-out staged ones; a staged statement needs review and is never applied by `db push` or the sidecar replay.         |
| `prisma/sql/ledger-triggers.sql`       | The double-entry ledger constraint triggers.                                                                                                                                                                                                                                                  |
| `prisma/sql/payment-legs-triggers.sql` | The trigger asserting that payment legs sum to the payment amount.                                                                                                                                                                                                                            |
| `prisma/sql/known-drift.json`          | The reviewed allowlist of divergences the drift guard tolerates. Every entry carries an owner, a reason and an expiry.                                                                                                                                                                        |
| `prisma/sql/database-settings.sql`     | The database's own settings: its time zone is UTC (see "Session time zone" below).                                                                                                                                                                                                            |
| `prisma/sql/uuidv7.sql`                | `public.uuidv7()`, the RFC 9562 version-7 uuid that raw SQL inserts mint row ids with on Postgres 17 (see "Row ids" below). Postgres 18's built-in takes over and the file is dropped. `check-db-sidecars` checks each sidecar function by its exact arguments and return type, not its name. |

Every function in the sidecars ends `SET search_path = public, pg_temp`, helpers
as well as trigger functions. A function without it resolves bare names through
the caller's path, where the session's temporary schema comes first, so any
connection could shadow `"Payment"` with a temporary table; `pg_temp` last is the
PostgreSQL manual's pattern. `__tests__/db/sidecar-search-path.db.test.ts` fails the
DB tier on an unpinned function, and a test that exercises a sidecar function
writes real rows in a rolled-back transaction, never temporary stand-ins. A
`DROP ... IF EXISTS` stays only while the same file recreates the object or the
live database may still hold it. Record:
`docs/decisions/2026-12-08-sidecar-functions-pin-search-path.md`.

A sidecar predicate on an enum column names that enum's labels, so a value
rename has to change the sidecar in the same commit: Postgres refuses
`WHERE "status" <> 'SUCCEEDED'` on an `OutboxStatus` column with "invalid input
value for enum", and a `CREATE ... IF NOT EXISTS` never rewrites an existing
object's predicate. The six outbox tables also carry a
`*_retry_has_due_time` CHECK, so a `RETRY` row always has a `nextRetryAt`.
Record: `docs/decisions/2026-12-08-outbox-status-unification.md`.

The push command chains all of this together, so the schema and the sidecars can
no longer separate:

```sh
npm run db:push
# = preflight, prisma db push, npm run db:sidecars, then scripts/ci/check-db-sidecars.ts
```

`npm run db:sidecars` applies the SQL files above. `scripts/ci/check-db-sidecars.ts`
reads the object names out of those files with the shared parser in
`scripts/db/sidecar-objects.ts` and asserts each one exists in the database, so
the assertion cannot drift from the files it checks. The script that pushed
without the sidecars has been removed, so the push-then-sidecars-then-assert
chain is the only supported path. "The Prisma schema is up to date" says nothing
at all about whether the sidecars are present.

Seeding is guarded the same way. `prisma/seed.ts` exits non-zero unless
`SEED_TARGET_CONFIRM` equals the `DATABASE_URL` host (it does not print the host), because one
shared Postgres database serves both dev and prod and a seed run against the wrong
`DATABASE_URL` would write test data into production.

CI's `db-guards` job runs `scripts/ci/check-db-sidecars.ts` on every pull request,
against a throwaway Postgres built by `prisma migrate deploy`.
`db-live-drift.yml` runs `scripts/ci/check-db-live-drift.ts` and
`scripts/ci/check-db-sidecars.ts` against the live database daily and on manual
trigger.

## Delete rules

A relation that holds evidence (an audit trail, a refund obligation, an invoice
line) is `onDelete: Restrict`, so deleting its parent fails instead of erasing the
record: `InvoiceLineItem.invoice`, `IncidentRemedy.incident`,
`IncidentRemedy.occurrence`, `SupportCaseEvent.supportCase` and
`ModerationAction.report`. Before restricting a relation, list every code path that
deletes the parent or any ancestor that cascades to it, and make each one refuse
or clear the children first; a user's hard delete is the usual ancestor, and
`supportRetainedHistoryCount()` sends such an account to the scrub path.

`AppointmentOccurrence.appointment` and `AppointmentParticipant.appointment` stay
`Cascade`: a re-plan hard-deletes an appointment left with no session and no
payment (`lib/booking/allocation/commit/release-tentative.ts`), and the seat rows
go with it. The `payment: { none: {} }` guard on that delete is the protection, not
the foreign key. A Restrict violation is SQLSTATE 23001, which Prisma reports as
P2003. Record: `docs/decisions/2026-12-08-delete-rules-and-plan-faq-check.md`.

Money and booking history are `Restrict` too: a payment's legs, referral credit
usages, first-payment relationship and its three organisation keys; a booking's plan
and requesting learner profile; a referral's referred user and fee waiver. Each
parent's delete path counts those children first (`evaluateUserDeletionEligibility`,
the learner and expert profile deletes, the organisation hard delete) and takes the
scrub or soft-delete path instead of reaching the foreign key. A column that names
another table's row is a foreign key unless it is a vendor or client id, an actor
stamp, polymorphic, must outlive erasure, or names a row not yet created. A vendor
id never goes in a foreign-key column: the invoice-direct gateway refund keys its
credit note on `CreditNote.gatewayRefundId`, not `refundId`. Record:
`docs/decisions/2026-12-09-baseline-accepted-foreign-keys.md`.

## Names on the baseline

A list relation is plural (`Appointment.payments`, `Organization.trials`), a foreign key
ends in `Id` (`cancelledById`), an instant ends in `At` (`suppliedAt`, `nextInvoiceAt`),
and the expertise taxonomy is `ExpertiseDomain`, `ExpertiseSubDomain` and `ExpertiseTag`
so that "domain" stays free for email and web domains. The baseline database is rebuilt,
so a rename carries no `@map`, and the implicit join tables are renamed with their models.
Enums sit just after the first model that uses them, and an enum's values are upper
snake case; a vendor tag that predates them (`NOVU_CATEGORY`) is mapped in one table, not
renamed. A Prisma field built as a string, a hand-typed client row, a shorthand property
and a test's mock row are invisible to the compiler. After the compiler is clean, search
each old name as a string before you push: `git grep -n -P '\bOLD\b' -- . ':(exclude)docs'`
(the `-P` is required, BSD `-E` ignores `\b`), read every hit that is a mock row, a
`select`/`include`/`where` key, a hand-typed response type or a raw SQL string, and
fix it; then run the jest directories of the models you touched. Record: `docs/decisions/2026-12-11-baseline-accepted-names.md`.

## Audit guards

Five tables that read like audit logs carry a column-limited guard trigger in
`check-constraints.sql`: `ops_action_logs`, `OrgAuditLog`, `SupportCaseEvent`,
`ModerationAction` and `TdsRate`. Each refuses a change to the audit facts and allows
only the columns its writers change, so a new writer that updates another column is
refused by the database until the trigger names it. Three rules follow from how
Postgres runs them. A foreign key that is `ON DELETE SET NULL` runs as an `UPDATE` of
that column, so the guards let such a column become NULL. Retention deletes pass by
age: the shortest window (2 years) is the floor, so no session flag is needed. The one
recent-row delete, the hard delete of a money-untouched shell organization, sets the
transaction-local flag `familiarise.org_audit_purge` with `set_config(..., true)`, which
cannot leak through the transaction pooler. The table of what each trigger allows is in
`docs/decisions/2026-12-08-delete-rules-and-plan-faq-check.md`; its test is
`__tests__/db/audit-guard-triggers.db.test.ts`.

## Connections

`prisma.config.ts` gives the CLI `process.env.DIRECT_URL`, falling back to a
placeholder so that `prisma generate` works in CI with no database. The runtime
uses the pooled string in `DATABASE_URL`.

Worth knowing precisely: `DIRECT_URL` here is the provider's **session-mode**
pooler on port 5432, not an unmediated connection to the database host. Session
mode is sufficient for DDL, which transaction mode is not, so the arrangement is
correct — but it is a pooler, and a long-running single session such as a
whole-column `\copy` is exactly what it is worst at. Use
`psql "$DIRECT_URL"` for that reason.

The runtime also runs with `PG_POOL_MAX=1` in the deployed environment, which
serialises Prisma queries. That has no bearing on DDL, but it does mean a
migration-adjacent script that assumes concurrency will not get it.

## Session time zone

Every session must run in UTC, because `@prisma/adapter-pg` carries no offset in
either direction. It writes a `Date` as its UTC wall-clock time with no offset,
which Postgres reads in the session's zone, and it reads a `timestamptz` by
replacing the offset Postgres prints with `+00:00`. On a UTC session both are
exact. On an `Asia/Kolkata` session a webinar stored as 10:00 UTC prints as
`15:30+05:30` and comes back as 15:30 UTC, so its sales cutoff and refund clock
run 5.5 hours late; a `Date` the application writes, including a
`@default(now())` that Prisma fills in, is stored 5.5 hours early; and
`SELECT now()` reads 5.5 hours late. The application reads its own writes back
unchanged, so nothing looks wrong until a value meets the database's own clock
or a row another session wrote. Every time column is a `timestamptz(3)` or a
`date`, so every instant column is exposed this way. Join loading
(`relationLoadStrategy: "join"`) reads nested rows from JSON that keeps the
offset, so on a non-UTC session it disagrees with query loading for the same
column. `__tests__/db/session-time-zone.db.test.ts` asserts each of these on a
private connection to the disposable database.

Raw SQL that names a calendar day goes through the epoch, as `istDayOf` in
`lib/db/sql-instants.ts` does, so it gives the same day for any expression type
and on any session zone. The shape
`(col AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata'` is 11 hours early on a
`timestamptz`.

Three pieces set and check it.

1. **The database default.** `prisma/sql/database-settings.sql` runs
   `ALTER DATABASE <current database> SET timezone TO 'UTC'` from a `DO` block,
   so the file names no database and serves the CI database `ci`, a local one
   and Supabase's `postgres` alike. `npm run db:sidecars` applies it inside the
   applier's transaction, which Postgres allows for `ALTER DATABASE … SET`, and
   applying it again changes nothing. It takes effect for new sessions only: a
   backend that is already open, including a pooler's server connection, keeps
   its zone until the pooler recycles it; restarting the application does not
   retire it, so restart the pooler or apply the sidecar before any traffic on a
   new database. A check that passes through the pooler samples one backend and
   does not prove the others recycled; that is verified apart from it, by
   finding no client backend in `pg_stat_activity` whose `backend_start` is
   older than a cutoff taken after the sidecar committed, read by a role that
   sees every backend's details (`docs/prisma/README.md`). It is the one setting every new backend sees,
   whatever the pooler does with the client's start-up packet.
2. **The start-up option.** `lib/prisma.ts` asks for `-c timezone=UTC` in the
   pool's start-up options, and `PrismaPg` hands its config to `pg.Pool`
   unchanged. Postgres honours it on a direct connection: local Postgres and CI.
   `pg` lets a URL's own `options` replace the configured one, and a repeated
   key resolves to its last value. So `utcPoolConfig` (`lib/db/utc-session.ts`)
   parses `DATABASE_URL` with `pg-connection-string`, the parser `pg` itself
   uses, and merges it as `pg` does. It then puts UTC last in the resulting
   options and gives the pool a fixed allowlist of the parsed fields (host,
   port, user, password, database, the SSL fields, `application_name`,
   `options`), never the raw URL, so a nested `connectionString` or a
   client-only key cannot reach `pg`. It throws at start-up when the options
   name another zone or any of those fields holds a NUL byte. `DATABASE_URL` is
   the owner's configuration: a deliberately malformed value is a follow-up,
   while a documented Supabase URL that opens a non-UTC session is blocking.
   Supabase's transaction pooler (Supavisor, port 6543) drops start-up options
   other than `search_path`: that is read from Supavisor's source and matches
   this repository's note that it ignores `statement_timeout`, and it is not yet
   observed for `options` on a deploy. Either way the database default is what
   production relies on. A session-level `SET TIME ZONE` is
   never the answer: through the transaction pooler it stays on the shared
   server connection and changes the zone of the next client to get it. No
   code issues one; tests do so only on a private connection to the disposable
   database.
3. **The check.** `scripts/ci/check-db-sidecars.ts` reads
   `scripts/db/session-time-zone.ts` and fails unless the session's zone is
   `UTC` or `Etc/UTC`, the database's own setting in `pg_db_role_setting` is
   UTC, and the connecting role sets no other zone of its own, for every
   database or for this one (`ALTER ROLE … SET timezone`). Either overrides the
   database's setting; the role's setting for this database also overrides its
   every-database one here, but the check reports both, since the every-database
   one still reaches the role's other databases. Each failure names its
   fix: `npm run db:sidecars` for the database, and for a role
   `ALTER ROLE … RESET timezone`, which the sidecars cannot clear. A non-UTC
   session is blamed on where `pg_settings.source` says its zone came from (a
   start-up option, a `SET`, a role or the database), never on a default the
   live value did not come from. On a direct
   connection the start-up option makes the session UTC whatever the database
   and the role say, so the catalog halves are what prove the setting there
   (CI's `db-guards`). Through the pooled `DATABASE_URL` (the owner's
   `db:push` and the daily `db-live-drift.yml`) the session half sees what
   production sees.

A new database or Supabase project gets the setting from `npm run db:push`,
which runs `db:sidecars` and then the check. See the check pass before any
traffic reaches it.

## Calendar days and instants

Every `DateTime` is an instant, `@db.Timestamptz(3)`, or one of nine calendar
days, `@db.Date`. `__tests__/schema/datetime-columns.test.ts` fails on any other
native type and on a `@db.Date` outside the nine, so a new field picks one on
purpose. An instant holds milliseconds, as a `Date` does, so a cursor carries
the exact key and a plain `(timestamp, id)` comparison pages without a gap; a
value Postgres stamps itself (`now()`) is rounded to the millisecond. The
decision records are
`docs/decisions/2026-12-08-instants-timestamptz-3-calendar-days-date.md` (the
types and the in-place conversion recipe) and
`docs/decisions/2026-12-08-time-readers-before-the-timestamptz-cutover.md` (the
readers and writers).

- **Instants in raw SQL are compared as epoch seconds.** Use `epochOf(col)` and
  `epochParam(now)` from `lib/db/sql-instants.ts`. Never write
  `col AT TIME ZONE 'UTC'`, which yields an instant from a plain column but a
  plain timestamp from a timestamptz, and never bind a `Date` to compare with a
  timestamp, because the adapter sends it without its offset. `readPendingAges`
  (`lib/cron/pending-ages.ts`) is the worked example: a webhook received two
  hours ago reads 7200 seconds on either column type and on any session zone.
- **A calendar day is UTC midnight of that day.** The nine calendar fields are
  `User.dateOfBirth`, `WorkExperience.startDate`/`endDate`,
  `Certification.issueDate`/`expiryDate`, `PurchaseOrder.poDate`/`validUntil`,
  `TDSRecord.form26QFilingDate` and `OrganizationInvoiceReceipt.receivedOn`.
  Prisma writes a `Date` to them as its UTC date and reads them back as UTC
  midnight. API bodies parse them with
  `CalendarDaySchema` (`schemas/calendar-day.ts`); "today in India" is
  `istCalendarDay(now)` (`lib/compliance/ist-period.ts`); screens read them with
  `utils/calendar-day.ts`, which formats in UTC; seeds write them with
  `calendarDay` (`prisma/seedFiles/utils.ts`). Never read one with local
  components (`getFullYear`, date-fns `format`), which shows the day before
  west of UTC, and never compare one with `now`.
- **A last day is inclusive through its IST day.** `unexpiredPurchaseOrder(now)`
  keeps a PO whose `validUntil` is on or after `istCalendarDay(now)`, and
  `isPastCalendarDay` does the same for a certification's expiry: valid until
  31 December draws at 17:30 IST that day and lapses at 00:00 IST on 1 January.
- **"Today" is the IST date** wherever a person or a form sees it: the 18+
  gate (`ageInYears`), the default dates of the PO and contract dialogs
  (`istDateKey()`). A plan's weeks are cut in its own `schedulingTimezone`
  (`countWeeks`), which defaults to `Asia/Kolkata`.
- **A contract term day is an instant at 00:00 IST** (`istDayStartOfKey`), not
  UTC midnight, because checkout compares `effectiveFrom` with now: a term
  started "today" at 01:30 IST must already be in force. Read it back as its
  IST day (`timeZone: "Asia/Kolkata"`).
- **Reporting months are IST months** (`istMonthKey`, `istMonthKeys`,
  `istMonthStart`), never `setUTCDate(1)` or date-fns `startOfMonth` on the
  server.
- **Prove a raw-SQL reader on a non-UTC session in the database tier**: write
  the fixtures on the UTC session inside `inRolledBackTransaction`
  (`__tests__/db/rollback-harness.ts`), then `SET LOCAL TIME ZONE` and read
  (`__tests__/db/cron/pending-ages-session-zone.db.test.ts`).

## Row ids

Every id column is a native `uuid`, and every application row id is a UUIDv7.
The schema gives every primary key `@default(uuid(7)) @db.Uuid`, and every
foreign key and soft reference that holds a row id `@db.Uuid`; an id-named
column that stays `text` (a vendor id, a client key, a label, the deterministic
`LedgerAccount.id`) is listed with its reason in
`__tests__/schema/uuid-row-ids.test.ts`, which fails on any other. Better Auth
runs with `advanced.database.generateId: "uuid"`, so it omits ids and Prisma's
default fills them. TypeScript that must know an id before the insert mints it
with `newId()` from `lib/ids/new-id.ts`; a raw SQL insert calls `uuidv7()`
uncast. `crypto.randomUUID()` stays only where the value is a secret, token,
nonce or idempotency key, each with a one-line reason, and
`scripts/ci/check-uuid-v4-mints.ts` (the CI "Row-id guard") counts every
random-v4 call per file against its list. A link token is its own column, never
the row id (`Invitation.token`). Portable background: `id-strategy.md`. Record:
`docs/decisions/2026-12-08-uuidv7-row-ids.md`.

## Indexes and uniques

An `@@index` is declared only when no key already serves it. A plain `@@index`
whose columns are the whole of an `@unique`, `@id`, `@@unique` or `@@id`, or a
leading prefix of another `@@index` or key on the same model, is dead weight on
every write: `__tests__/schema/no-redundant-indexes.test.ts` fails the build on
it. A unique that Prisma cannot express (a partial unique, `NULLS NOT DISTINCT`)
lives in `prisma/sql/check-constraints.sql`; when the schema declares the same
columns plain, keep the sidecar form only if it enforces more, and delete the
other. A nullable unique allows many NULLs, which is why a vendor id that a
handler clears (an order id after a credit note) can be `@unique`. A write that
reads "is there a default yet" and then inserts races; the partial unique is the
arbiter and the route handles its refusal. Record:
`docs/decisions/2026-12-09-baseline-accepted-integrity.md`.

## Making a schema change today

The procedure until the cutover is short, and the ordering is what matters.

Edit `prisma/schema.prisma`, keeping to the freeze: additive only, money columns
as `BigInt` paise named with a `Paise` suffix (`*Minor` only where the currency varies; a field has no `@map`, so the column carries the field name, and a rename that changes a JSON key, query parameter or enum value adds its rows to `docs/api/wire-change-ledger.md` in the same pull request), and enums declared below the models that use them. Add any
constraint or trigger the change needs to the appropriate file in `prisma/sql/`
rather than assuming `db push` will carry it. Update the seed suite so it
populates the new shape from the first day, because new tables are written from every code path rather than backfilled. Run the type-check and the affected
jest suites locally. Then let the orchestrator run `npm run db:push` once, at
merge. That script runs the preflight, `prisma db push`, `npm run db:sidecars`
and finally `scripts/ci/check-db-sidecars.ts`, which fails when a sidecar object
is missing.

**Drops on the cutover baseline.** A column the baseline drops goes in one pull
request with every reader, writer, seed and test that named it, into
`feat/cutover-baseline`, never `dev`; the per-column list and live counts are in
`docs/prisma/04-baseline-drops.md`. A tax fact lives on the encrypted tax-info row
(`ExpertTaxInfo`, `OrganizationTaxInfo`), never on a profile: the TDS engine reads
only whether a PAN is on file. No row stores a currency, a display currency or
an FX rate: every money column is INR paise by its `…Paise` name. Outgoing payloads
(API JSON, webhooks, emails, Novu, gateway calls) still carry `currency: "INR"`
from `SETTLEMENT_CURRENCY` (`lib/payments/settlement-currency.ts`), as Razorpay,
Google `Money`, Square and PayPal pair every amount with an ISO 4217 code; a type
that mirrors a row drops `currency`, a type that describes a payload keeps it.
Record: `docs/decisions/2026-12-09-settlement-currency-on-the-wire.md`.

**When the sidecar step times out.** `prisma db push` drops the sidecar-owned
uniques `appointment_feedback_level_key`, `consultant_earnings_occurrence_key`
and `organization_earnings_split_key`, and `db:sidecars` re-creates them. On the
shared Supabase pooler, `check-constraints.sql` is one atomic transaction of
about 292 statements and can exceed the client query timeout
`PG_QUERY_TIMEOUT_MS` (6000 ms by default, `lib/prisma.ts`). The step then fails
with "Query read timeout" and leaves those three uniques missing. Rerun with
`PG_QUERY_TIMEOUT_MS=60000 npx tsx -r dotenv/config scripts/db/apply-sidecars.ts --all && npx tsx -r dotenv/config scripts/ci/check-db-sidecars.ts`.
That is safe because every sidecar file is one transaction written with
`IF EXISTS` and `IF NOT EXISTS`. Then confirm the three indexes exist.

A column that holds a fixed vocabulary is a Prisma enum, and code derives its Zod
schema from that enum (`z.nativeEnum`), never from a second hand-written list:
`Payment.paymentMethod` is `PaymentMethod` and `SystemJobExecution.outcome` is
`RunOutcome`. One column holds one fact. The rail an organisation's money paid on
is `PaymentLeg.source`, never the payment's instrument; the record is
`docs/decisions/2026-12-09-baseline-types-enums.md`.

Until the cutover, do not write a data migration for existing rows. Do not push from a worktree to
prove a test passes. If a change genuinely requires a rename, a drop or a type
change, say so and stop; that is a freeze-table decision.

## Live-database drift (2026-10-02)

On 2026-10-02 the Subscriptions tab of the Requests inbox returned 500 on production and on previews, because the live enum `RescheduleRequestStatus` lacked the value `COUNTERED`, which has been in the schema since #1060. It was fixed with `ALTER TYPE "RescheduleRequestStatus" ADD VALUE IF NOT EXISTS 'COUNTERED' AFTER 'PENDING_REVIEW'`. The additive auth columns from #1878 were applied the same day: `twoFactor` `failedVerificationCount`, `lockedUntil` and `verified`, `ssoProvider` `createdAt`, `domainVerified` and `updatedAt`, and the unique index `twoFactor_userId_key`. The rest of the drift waits for the freeze-table push in the cutover plan, and `check-db-drift` has been non-required since `ed876981e`, so CI will not flag it.

A read-only drift check with Prisma 7 is `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`, because `--from-url` no longer exists. That diff proposes dropping the three hand-applied sidecar unique indexes `appointment_feedback_level_key`, `consultant_earnings_occurrence_key` and `organization_earnings_split_key`, so never fix drift with a plain `db push`, and run `npm run db:sidecars` after any push.

To reproduce a `lib/data` reader locally and see the real Prisma error, run `NODE_OPTIONS="--conditions=react-server" npx tsx --env-file=.env --tsconfig tsconfig.json <script>`. Without `--env-file`, Prisma silently connects to localhost.

## The deploy preview runs the branch's code (2026-10-22)

The Netlify deploy preview for a pull request serves that branch's code from the
shared Postgres, so a branch's schema is not a proposal for the database — it is
a claim about what the database already contains. A column the branch declares
and the database lacks is a 500 on every read of that model, and the preview
BUILD still passes, because the build only runs `prisma generate` and the file-only `npm run cron:coverage` (`checkJobCoverage`), which reads no database.

This has now happened three times: the #1997 columns (#2027), the
`RescheduleRequestStatus.COUNTERED` enum value (2026-10-02), and
`ConsultationPlan.sortOrder` (#2229, Sentry `FAMILIARISE_WEB-7A`).

So the rule from `docs/prisma/README.md` — _push before, or together with, the
deploy that reads the column_ — has a precedent rather than a procedure: the
2026-10-02 enum value and the #1878 columns were applied directly with
`ALTER TYPE … ADD VALUE` and `ALTER TABLE … ADD COLUMN` rather than through a
push. An additive change is safe to apply before the deploy that reads it,
because the running code ignores a column it does not know about.

`scripts/ci/check-db-schema-required.ts` enforces it on pull requests, from
`.github/workflows/schema-required.yml` — a workflow of its own, because
`ci.yaml` is disabled while the Actions minutes are exhausted and a gate in a
disabled workflow never appears. It diffs the branch's MERGE BASE schema
against the branch's own schema — schema to schema, so a branch behind its base
is not judged on objects it never touched — and then asks the live catalog
whether each of those objects is there. Only objects whose absence makes a
query fail are checked: a column, a table, an enum type, an enum value. A
recreated enum is checked label by label, because the plan that replaces an
enum carries no `ADD VALUE` of its own. A created table is checked column by
column, because an earlier push of the same branch may have created the table
without a column added since. The plan is split into statements on `;` only
outside quoted literals, identifiers and comments, so a default such as
`'alpha;beta'` cannot cut a `CREATE TABLE` short and hide its later columns.

Two things it deliberately does NOT do. It does not read the other direction of
the drift (the database carrying objects the schema does not want): that is the
reconcile push's business, and reading it is what made the earlier
`check-db-drift.ts` block every schema-bearing pull request until it was
removed from PR CI. And it does not run on pushes, because a push to `dev`
legitimately leads the live database until the orchestrator pushes the merge;
`db-live-drift.yml` covers the merged state.

Release gate: `npx --no-install tsx scripts/ci/check-db-schema-required.ts --live` diffs the whole schema against the live database (`prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`; `DIRECT_URL` for both the diff and the catalog read) and fails when the schema declares a table, column, enum type or enum value the database lacks. It is read-only and ignores database-ahead objects and the sidecar objects. It is the "Release schema gate" job in `.github/workflows/db-live-drift.yml` on pull requests into `prod` from branches of this repository (a fork's pull request gets no run). The release cutter runs it locally before opening the `prod` pull request and pastes the output into the body (GitHub Free has no branch protection, so it cannot be required); once Actions runs, the job is the record. If it fails by listing missing objects the human runs the preflight and push, never an agent; if it could not compare (a missing URL, a failed diff or catalog read), fix that cause and re-run.

Database ahead of the schema on 2026-10-31 (ignored by the gate, so do not "fix" it with a push): tables `DigitalProduct`, `DigitalProductAsset`, `DigitalProductDownload`, `DigitalProductPurchase`, `DigitalProductReport`; enums `DigitalProductStatus`, `DigitalProductPurchaseStatus`, `DigitalProductCategory`, `DigitalProductAssetStatus`; the column `RecordingPurchase.reconciledAt` (with `RecordingPurchase_status_reconciledAt_idx`); and the sidecar-owned indexes `organization_earnings_split_key`, `consultant_earnings_occurrence_key` and `appointment_feedback_level_key`.

The live drift carried today is in `prisma/sql/known-drift.json`, in two
lists. `destructiveStatementsAllowed` is what a push MAY run, and
`knownDivergences` is what the daily drift check tolerates but a push must NOT
remove yet — tolerating a divergence and permitting its removal are not the
same decision. The legacy support-ticket tables are in the second list: NOT
dead, because `origin/prod` does not carry #2257 yet and still queries them,
so they are re-created empty as a stop-gap and the reconcile push waits for
`dev` to be promoted to `prod`. The pre-#2041 recording-storage columns and the
six orphan indexes ARE dead, and a push may remove them.

## A schema change merged to `dev` reaches production immediately

One Postgres project serves `dev`, previews and production today (after the split, `dev` and previews use `familiarise-dev`), so a schema change
is live for production the moment the owner pushes it, and under the planned
migration workflow the moment a migration merges (`ci-migrations.md`). Only
additive (expand) changes are acceptable at that point; anything destructive waits
for the release that stopped using the object. Treat "merged to `dev`" and "live
in production" as the same event for the database.

## Ids in code

Every id is a uuid in a `uuid` column, so code must never treat one as free text:

- Check an id with `isId` or `idSchema` from `schemas/common/id.ts` (uuid only). Never add `.cuid()`, `.uuid()` or another id regex.
- A search box never runs `contains`, `startsWith` or `endsWith` on an id column: a `uuid` column has no `LIKE`. Take `const qId = searchId(q)`, add `...(qId ? [{ id: qId }] : [])`, and keep partial matches on readable fields. The compiler refuses this only for a filter written in place: one shared through a variable (`const contains = { contains: q, mode }`, then `{ id: contains }`) compiles and fails on Postgres.
- A route that reads by a caller's path or query id calls `malformedIdResponse(id)` from `lib/api/parse.ts` first: a `uuid` column raises SQLSTATE `22P02` on a malformed value instead of matching no row. One that still reaches the database answers 400 `INVALID_ID` through `apiError` or `refusalJson` (`isInvalidUuidInput` in `lib/db/pg-errors.ts`), and `beforeSend` keeps it out of Sentry's errors in a caller's request only: a job, a webhook or an erasure reports it as an error. Never catch `P2007` per route. A new machine door (a webhook, a job route) goes on the list in `lib/observability/caller-request.ts`.
- A filter that must match nothing uses `NO_ROW_ID` from `schemas/common/id.ts`, never `""` or a string sentinel. An id from a `text` column, a Stream user list, a gateway reference or a storage path passes `isId` before it reaches a filter, because one non-uuid value fails the whole statement.
- Raw SQL never casts an id parameter to `text` (`= ANY(${ids}::text[])`, `${id}::text`); write `= ANY(${ids})` and let Postgres type it from the column. A value read from JSON (`->>`) is `text` and needs `::uuid` before it is compared with or assigned to an id column. Mint ids in SQL with `uuidv7()` uncast.
- An `unnest` that carries per-row values needs a typed array; `stampRefundsOwed` in `lib/payments/operations/refund-owed.ts` matches with `p."id"::text = v.id` and keeps `p."id" = ANY(${ids})` for the index.
- A sidecar function that takes or holds an id declares it `uuid`.

The rules and the evidence: `docs/decisions/2026-12-08-id-format-agnostic-code.md`.

## The cutover to versioned migrations

The current posture has an expiry date: it is coherent only while the data is
disposable. The moment real customer data lands, `db push` stops being
acceptable, because it has no history, no review surface for generated SQL, and
no way to apply a change to one environment and not another.

The cutover is a rebuild from the baseline (`migrate deploy` on an empty
project; `prisma-mechanics.md` covers baselining a database that already holds
data, which this repository does not do), with one addition specific to this
repository: the sidecars are not in the Prisma schema,
so a baseline generated by `migrate diff --from-empty` will not contain them,
and a database rebuilt from that baseline would come up without the money
invariants or the overlap constraints. They become twelve domain migrations
straight after it (`0_baseline_01_data_api_lockdown` to
`0_baseline_12_analytics_views`), and a thirteenth turns on row-level security
for every table. `scripts/db/cutover-migration-plan.ts` says which one owns each
`prisma/sql` statement; its unit test fails
any new sidecar statement the plan does not place, so adding a sidecar before the
cutover means adding its table or file to the plan in the same pull request. The
table, the command that writes the history and what is unproven are in
`docs/prisma/07-sidecars-to-migrations-plan.md`.

The renames made before launch ran against mock data as `@map` and `@@map` with no DDL; the cutover baseline removes those maps (`docs/decisions/2026-12-11-baseline-drops-maps.md`), so every table, column and enum type carries its Prisma name and only an enum value with stored text such as `call_ended` keeps a `@map`. The type changes and the id change to UUIDv7 are planned for the cutover baseline and have not run; they will use a reseed. `references/live-data-playbook.md` shows how each would run on production data, and section 18 there lists the shortcuts not to copy after launch.

The baseline pull requests land on the `feat/cutover-baseline` branch, never on
`dev`, because an add, a rename or a CHECK cannot reach a database that lacks it
while previews read the shared one. A column added there is born with its final
name (no `@map`), and a CHECK it needs goes in `prisma/sql/check-constraints.sql`
with a database-tier test that inserts the violating row. One repository rule
from the adds: an organisation invoice prints the parties it copied at issue
(`lib/payments/billing/invoice-parties.ts`), never the live organisation; the
record is `docs/decisions/2026-12-09-baseline-adds.md`.

The full ordered plan, including the freeze table it depends on, is
`docs/prisma/02-schema-freeze-and-migration-cutover.md`. The operational
checklist, with the owner-only steps and the rehearsal, is
`references/runbook-cutover.md`. Those are the files to open on launch day, not
this one.

### Product drops already made on `feat/cutover-baseline`

The baseline schema has no replay-sale model or columns, no `RegularTime`, `PlanEndChoice` or `MeetingAttendance`, no rating column on `SupportFlowOutcome`, and none of the other dead product columns and enum values listed under DR-01, DR-07 and DR-09 to DR-14 in `docs/prisma/04-baseline-drops.md`. Their sidecar CHECKs went with them, and `Recording_storage_check` replaces `Recording_storage_and_publish_check`. `__tests__/schema/baseline-drops-product-absent.test.ts` fails when any of them returns. A column with a reader is dropped in the same pull request as the reader, and a seed that writes it changes in that pull request too.

## Related skills and documents

`/jobs` covers keeping the seed suite in sync with the schema, and the
serverless failure modes that a schema change can trigger. `/booking` carries the
standing prohibition on pushing against the shared project and the verification
recipes to use instead. `/finance` covers the money invariants that the sidecars
enforce, which is the reason those invariants are not expressible in the Prisma
schema in the first place.

Under `docs/prisma/`, the general reference is `01-migrations-guide.md`, the
freeze and cutover plan is `02-schema-freeze-and-migration-cutover.md`, and the
model-by-model diagrams are in `00-schema-map.md`. The per-change specification of the schema-audit changes that land in the baseline (what is dropped, added, retyped or constrained, with live counts) is `03-baseline-changes-overview.md` to `06-baseline-accepted-items.md`: open the entry before dropping or retyping a column, and use the live table and column names in SQL until the baseline removes the `@@map`s.
