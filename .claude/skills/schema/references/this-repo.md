# This repository

Everything else in this skill is portable. This file is not: it records what
this repository actually does, which differs from the generic advice in ways
that matter, and it is the file to read before touching `prisma/schema.prisma`.

## The posture, stated plainly

Every schema change is a migration. `prisma/migrations` holds the whole history,
from the generated `0_baseline` and its twelve domain migrations and the
row-level security migration to every folder added since. A pull request that
changes `prisma/schema.prisma` adds a folder named `<yyyymmddhhmmss>_<what>`
whose SQL is reviewed with the code. The merge into `dev` starts
`.github/workflows/db-migrate.yml`, and when the owner approves the waiting run
it applies the migration to the dev project; the release into `prod` starts it
again, and a second approval applies it to production. A `_contract` folder is
the exception: its run is started by hand and names it. Nobody runs
`prisma db push`, and nothing replays hand-kept SQL: the npm scripts that did so
were deleted on 12 December 2026, the day after the cutover.

There are two Supabase projects, both Postgres 17 in Mumbai, both UTC, and both
with the Data API switched off:

| Project            | Serves                                                                                      | Migrated by                                                             |
| ------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `familiarise-dev`  | Local `.env`, deploy previews, the `dev` branch deploy, and the repository-level CI secrets | `db-migrate.yml` from `dev` (GitHub environment `database-dev`)         |
| `familiarise-prod` | The production site only                                                                    | `db-migrate.yml` from `prod` (GitHub environment `database-production`) |

Three consequences follow, and they are the reason this file exists.

The first is that **the database leads the code that reads it**. A preview and
the `dev` branch deploy read `familiarise-dev`, which does not have a pull
request's migration until it merges and the owner applies it. The Netlify build
check (`scripts/ci/migrate-gate.ts --build`) therefore refuses a production or
branch-deploy build while a migration is pending, and only warns on a deploy
preview. A migration that ships with code is an expand migration: it only adds,
so the code already running ignores it. A contract migration (a folder ending
`_contract`) removes or narrows, and ships only after every running copy of the
code has stopped using what it removes (`references/ci-migrations.md`).

The second is that **a write to production, and any DDL, waits for the owner**.
Supabase MCP reads run freely on both projects, and data writes (`INSERT`,
`UPDATE`, `DELETE`, `MERGE`) run freely on familiarise-dev. Every write on
familiarise-prod and every DDL statement needs the owner's approval in the
session, and MCP DDL is only for an owner-approved emergency, written as a
migration in the same pull request (rules in `prisma/AGENTS.md`). In Claude Code
only, the `.claude/hooks/supabase-sql-gate.ts` hook enforces this for
`execute_sql` by the call's `project_id`, and `permissions.ask` rules in `.claude/settings.json` cover the
migration, branch, project and edge-function tools; other agents follow the
prose. The seed is for the dev project only: `seedTargetRefusal()`
(`prisma/seedFiles/seed-target.ts`) refuses the production project, and on a
Supabase URL it demands that `SEED_TARGET_CONFIRM` equals the project ref, because
every project in a region shares the pooler host.

The third is that **a migration is written against a local database**.
`npm run db:migrate:dev` runs `prisma migrate dev` through
`scripts/dev/migrate-dev.ts`, which refuses unless `DIRECT_URL`, and
`DATABASE_URL` and `SHADOW_DATABASE_URL` when they are set, all name a database
on this machine, because `migrate dev` resets the database it reaches when it
finds drift. The shell value wins over `.env`, whose URLs name the dev project:

```sh
export DIRECT_URL=postgresql://postgres:postgres@localhost:5432/fw
export DATABASE_URL=$DIRECT_URL
npm run db:migrate:dev -- --create-only --name add_invoice_due_date
# read and edit prisma/migrations/<timestamp>_add_invoice_due_date/migration.sql, then
npm run db:migrate:dev
```

`migrate dev` never runs against either Supabase project, and `migrate deploy`
runs against them only from `db-migrate.yml`.

A fourth rule follows from the first: **a migration and the code that uses it are
one unit.** They merge in one pull request, and the migration reaches neither
project before the merge, so a preview of a schema pull request cannot show its
new screen on `familiarise-dev`. The owner checks that screen on a local Postgres
17 built from the pull request's migrations: `npm run db:schema-pr-local`
(`scripts/dev/schema-pr-local-db.ts`) creates the database, runs `migrate deploy`
and the object check, and prints the seed and `npm run dev` commands for the
owner to run. It refuses any server that is not on this machine, as
`db:migrate:dev` does. Steps: `docs/prisma/10-check-a-schema-pr-locally.md`; at
Pro, a preview branch per schema pull request replaces it
(`docs/prisma/11-preview-branches-design.md`, design only); record:
`docs/decisions/2026-12-12-schema-pr-is-one-unit-checked-on-its-own-database.md`.

## The objects Prisma's schema cannot hold

Every trigger, `CHECK` constraint, exclusion constraint, `NULLS NOT DISTINCT`
unique, view and SQL function lives in the migration history, in the migration
that created it or in a later one that changed it. The
`0_baseline_NN_*` migrations hold everything that existed at the cutover, one
domain each:

| Migration                                   | Holds                                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `0_baseline_01_data_api_lockdown`           | Revokes every grant `anon` and `authenticated` hold in `public`, so the Data API reaches no table.     |
| `0_baseline_02_extensions`                  | `btree_gist`, in the `extensions` schema.                                                              |
| `0_baseline_03_uuidv7`                      | `public.uuidv7()`, the version-7 uuid raw SQL mints row ids with on Postgres 17.                       |
| `0_baseline_04_booking_guards`              | `occurrence_no_confirmed_overlap` and the other booking constraints.                                   |
| `0_baseline_05_payment_guards`              | `payment_legs_sum_to_amount` and the payment, refund and checkout constraints.                         |
| `0_baseline_06_ledger_guards`               | The double-entry ledger constraint triggers, `ledger_txn_balanced` among them.                         |
| `0_baseline_07_earnings_tax_guards` to `11` | Earnings and tax, organisations, digital products, support and trust, and the platform tables.         |
| `0_baseline_12_analytics_views`             | The analytics view.                                                                                    |
| `0_baseline_13_row_level_security`          | Row-level security, with no policy, on every table (`__tests__/schema/row-level-security.vt.test.ts`). |

`prisma/sql/` holds the SQL those domain migrations were generated from. It is
frozen: nothing applies it, no check reads it, and editing it changes no
database. It is kept only until a follow-up pull request deletes it and points
the documents and tests that still cite it at the migrations. A change to one of
these objects is a new migration, never an edit of `prisma/sql/` or of an
applied migration.

Every function ends `SET search_path = public, pg_temp`, helpers as well as
trigger functions, and `check-migrations.ts` fails a migration that creates one
without it. A function without it resolves bare names through the caller's path,
where the session's temporary schema comes first, so any connection could
shadow `"Payment"` with a temporary table; `pg_temp` last is the PostgreSQL
manual's pattern. `__tests__/db/sidecar-search-path.db.test.ts` fails the
database tier on an unpinned function, and a test that exercises one writes real
rows in a rolled-back transaction, never temporary stand-ins. Record:
`docs/decisions/2026-12-08-sidecar-functions-pin-search-path.md`.

A constraint or index predicate on an enum column names that enum's labels, so a
value rename changes the predicate in the same migration: Postgres refuses
`WHERE "status" <> 'SUCCEEDED'` on an `OutboxStatus` column with "invalid input
value for enum", and a `CREATE ... IF NOT EXISTS` never rewrites an existing
object's predicate. The six outbox tables also carry a
`*_retry_has_due_time` CHECK, so a `RETRY` row always has a `nextRetryAt`.
Record: `docs/decisions/2026-12-08-outbox-status-unification.md`.

`prisma migrate status` proves which migrations ran, not what they left.
`scripts/ci/check-db-sidecars.ts` proves the second half: it reads every
migration in the order `migrate deploy` applies them, collects each named
constraint, index, trigger, view and function, applies later drops and renames
(a dropped table takes its constraints, indexes and triggers with it), and fails
when the database lacks any of them, or when its session or database time zone
is not UTC. On today's history that is 1,223 objects. CI runs it on the database
it builds from the history; `db-migrate.yml` runs it after every
`migrate deploy`; `db-live-drift.yml` runs it daily against the dev project.
A missing object on a fully migrated database means someone changed the
database outside the history: restore it with a new migration.

Anyone can run it by hand, read-only, against any database: it reads only the
catalog and the time zone settings, and writes nothing. It connects with
`DATABASE_URL`, from the shell or from `.env` (a shell value wins), so
`npm run db:check` checks the dev project from a checkout whose `.env` names
it, and `DATABASE_URL=<url> npm run db:check` checks any other. It prints one
of three things:

- `check-db-sidecars: ok (1223 declared objects present — 496 constraints, 678 indexes, 23 triggers, 1 views, 25 functions; session and database time zone UTC)`, exit 0. The counts grow with the history.
- `check-db-sidecars: FAILED — N of M declared objects are missing from the database:`, then one line per object, such as `- trigger "payment_legs_sum_to_amount" on "PaymentLeg" (declared in prisma/migrations/0_baseline_05_payment_guards)`, and a hint to run `prisma migrate status`; or `check-db-sidecars: FAILED — <time zone problem>` naming its fix. Exit 1.
- `check-db-sidecars: DATABASE_URL unset — skipping` with a warning, exit 0, when no URL is set. Read the output, not only the exit code.

The database tier also runs the property checks in
`scripts/db/rehearsal-9-checks.ts` (`__tests__/db/rehearsal-9-checks.db.test.ts`)
on the history-built database: row-level security on every table with no
policy, the Data API roles holding no grant, both exclusion constraints
refusing an overlap, `btree_gist` in `extensions`, and every function pinned.

Seeding is guarded. `prisma/seed.ts` exits non-zero unless
`SEED_TARGET_CONFIRM` names the database it is about to write (`prisma/seedFiles/seed-target.ts`):
on Supabase the project ref, because one pooler host such as `aws-1-ap-south-1.pooler.supabase.com`
serves many projects, so confirming a host would not tell dev from production; elsewhere the host.
It refuses the production project whatever is confirmed, and it never prints the URL.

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

1. **The database default.** The database owner runs
   `ALTER DATABASE postgres SET timezone TO 'UTC'` once per project, before any
   traffic; it is not a migration, because it needs owner rights and must hold
   before the first session (`references/runbook-cutover.md`, step 6, and the
   readings recorded for `familiarise-dev` and `familiarise-prod`). CI and
   `scripts/dev/db-tier-local.sh` run the same statement on their throwaway
   database `ci` after `migrate deploy`. It takes effect for new sessions only: a
   backend that is already open, including a pooler's server connection, keeps
   its zone until the pooler recycles it; restarting the application does not
   retire it, so restart the pooler or set it before any traffic on a new
   database. A check that passes through the pooler samples one backend and
   does not prove the others recycled; that is verified apart from it, by
   finding no client backend in `pg_stat_activity` whose `backend_start` is
   older than a cutoff taken after the setting committed, read by a role that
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
   fix: `ALTER DATABASE … SET timezone TO 'UTC'` for the database, and for a role
   `ALTER ROLE … RESET timezone`, which the database setting cannot clear. A non-UTC
   session is blamed on where `pg_settings.source` says its zone came from (a
   start-up option, a `SET`, a role or the database), never on a default the
   live value did not come from. On a direct
   connection the start-up option makes the session UTC whatever the database
   and the role say, so the catalog halves are what prove the setting there
   (CI's database job and `db-migrate.yml`, which connects through the session
   pooler). Through the pooled `DATABASE_URL` (the daily `db-live-drift.yml`)
   the session half sees what the application sees.

A new database or Supabase project gets the setting from its owner before
`db-migrate.yml` first builds it. See the check pass before any traffic reaches
it.

## Calendar days and instants

Every `DateTime` is an instant, `@db.Timestamptz(3)`, or one of nine calendar
days, `@db.Date`. `__tests__/schema/datetime-columns.vt.test.ts` fails on any other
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
`__tests__/schema/uuid-row-ids.vt.test.ts`, which fails on any other. Better Auth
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
every write: `__tests__/schema/no-redundant-indexes.vt.test.ts` fails the build on
it. A unique that Prisma cannot express (a partial unique, `NULLS NOT DISTINCT`)
lives in a migration; when the schema declares the same columns plain, keep the
migration's form only if it enforces more, and drop the other. A nullable unique allows many NULLs, which is why a vendor id that a
handler clears (an order id after a credit note) can be `@unique`. A write that
reads "is there a default yet" and then inserts races; the partial unique is the
arbiter and the route handles its refusal. Record:
`docs/decisions/2026-12-09-baseline-accepted-integrity.md`.

## Making a schema change

The ordering is what matters.

1. Edit `prisma/schema.prisma`: money columns as `BigInt` paise named with a
   `Paise` suffix (`*Minor` only where the currency varies; a field has no `@map`,
   so the column carries the field name, and a rename that changes a JSON key,
   query parameter or enum value adds its rows to `docs/api/wire-change-ledger.md`
   in the same pull request), and enums declared below the models that use them.
2. Write the migration against a local database with
   `npm run db:migrate:dev -- --create-only --name <what>` (above), read the SQL,
   replace every `DROP` and `CREATE` pair that was meant to be a rename, and wrap
   it as `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`. A constraint, trigger,
   partial unique or view the change needs goes in the same file. Destructive DDL
   goes only in a folder ending `_contract` (`references/ci-migrations.md`).
3. Update the seed suite so it populates the new shape from the first day,
   because new tables are written from every code path rather than backfilled.
4. Run `npx prisma generate`, the type-check and the affected jest suites, and
   `scripts/dev/db-tier-local.sh` when the change touches booking, payment or
   Stream state. CI builds its database from the history, runs the history gate
   (`check-migrations.ts`: transaction shape, destructive DDL only in a contract
   folder, pinned `search_path`, linear history, and the history-versus-schema
   diff on a shadow database), Squawk on the new migration file, the object
   check, and the database tier.
5. The merge into `dev` starts `db-migrate.yml`, and the owner approves the
   waiting run (a merge that changes no migration ends without asking). It
   checks that no applied migration changed, refuses a pending `_contract`
   folder its input does not name, runs `migrate deploy`,
   `migrate status` and the object check, and fires the `dev` build hook. The
   release into `prod` starts it again against production. While a `_contract`
   folder added since the last migrated commit is pending, a merge-started run
   ends before approval with a notice; the owner then starts
   the run by hand with every pending `_contract` name
   (`references/ci-migrations.md`, "What a merge starts, and what waits").

An applied migration is never edited or deleted (`check-migrations.ts` and the
workflow both refuse it); a fix is another migration. A backfill over existing
rows is a batched script run after the expand migration, never an `UPDATE` in
the migration (`references/expand-contract.md`). If a migration fails halfway,
follow "When a migration fails" in `references/runbook-cutover.md`.

**Drops on the cutover baseline.** The baseline dropped the columns listed in
`docs/prisma/04-baseline-drops.md`. A tax fact lives on the encrypted tax-info row
(`ExpertTaxInfo`, `OrganizationTaxInfo`), never on a profile: the TDS engine reads
only whether a PAN is on file. No row stores a currency, a display currency or
an FX rate: every money column is INR paise by its `…Paise` name. Outgoing payloads
(API JSON, webhooks, emails, Novu, gateway calls) still carry `currency: "INR"`
from `SETTLEMENT_CURRENCY` (`lib/payments/settlement-currency.ts`), as Razorpay,
Google `Money`, Square and PayPal pair every amount with an ISO 4217 code; a type
that mirrors a row drops `currency`, a type that describes a payload keeps it.
Record: `docs/finance/10-money-in/04-razorpay-gateway-and-currency.md`.

A column that holds a fixed vocabulary is a Prisma enum, and code derives its Zod
schema from that enum (`z.nativeEnum`), never from a second hand-written list:
`Payment.paymentMethod` is `PaymentMethod` and `SystemJobExecution.outcome` is
`RunOutcome`. One column holds one fact. The rail an organisation's money paid on
is `PaymentLeg.source`, never the payment's instrument; the record is
`docs/decisions/2026-12-09-baseline-types-enums.md`.

## Drift

`db-live-drift.yml` runs daily against the dev project, read-only.
`scripts/ci/check-db-live-drift.ts` runs
`prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`
and fails on any planned statement other than the drop of a `NULLS NOT DISTINCT`
unique the history created, which the schema cannot declare; then the object
check runs. A finding means something changed the database outside the history;
the fix is a migration, never a hand-applied statement. `--from-url` no longer
exists in Prisma 7, so `--from-config-datasource` (which reads `DIRECT_URL`) is
the read-only diff.

To reproduce a `lib/data` reader locally and see the real Prisma error, run `NODE_OPTIONS="--conditions=react-server" npx tsx --env-file=.env --tsconfig tsconfig.json <script>`. Without `--env-file`, Prisma silently connects to localhost.

## Previews read the dev project

A deploy preview serves its branch's code from `familiarise-dev`, which holds
the history as merged into `dev`, so a branch's new column is missing there
until the branch merges and the owner applies it. The build check warns on a
preview and builds anyway; a page that reads the new column fails on the preview
until then. Before the cutover one project served everything and four schema
gaps reached production this way; the build check and `db-migrate.yml` replaced
the read-only gates that tried to catch them (`docs/prisma/README.md`).

## Ids in code

Every id is a uuid in a `uuid` column, so code must never treat one as free text:

- Check an id with `isId` or `idSchema` from `schemas/common/id.ts` (uuid only). Never add `.cuid()`, `.uuid()` or another id regex.
- A search box never runs `contains`, `startsWith` or `endsWith` on an id column: a `uuid` column has no `LIKE`. Take `const qId = searchId(q)`, add `...(qId ? [{ id: qId }] : [])`, and keep partial matches on readable fields. The compiler refuses this only for a filter written in place: one shared through a variable (`const contains = { contains: q, mode }`, then `{ id: contains }`) compiles and fails on Postgres.
- A route that reads by a caller's path or query id calls `malformedIdResponse(id)` from `lib/api/parse.ts` first: a `uuid` column raises SQLSTATE `22P02` on a malformed value instead of matching no row. One that still reaches the database answers 400 `INVALID_ID` through `apiError` or `refusalJson` (`isInvalidUuidInput` in `lib/db/pg-errors.ts`), and `beforeSend` keeps it out of Sentry's errors in a caller's request only: a job, a webhook or an erasure reports it as an error. Never catch `P2007` per route. A new machine door (a webhook, a job route) goes on the list in `lib/observability/caller-request.ts`.
- A filter that must match nothing uses `NO_ROW_ID` from `schemas/common/id.ts`, never `""` or a string sentinel. An id from a `text` column, a Stream user list, a gateway reference or a storage path passes `isId` before it reaches a filter, because one non-uuid value fails the whole statement.
- Raw SQL never casts an id parameter to `text` (`= ANY(${ids}::text[])`, `${id}::text`); write `= ANY(${ids})` and let Postgres type it from the column. A value read from JSON (`->>`) is `text` and needs `::uuid` before it is compared with or assigned to an id column. Mint ids in SQL with `uuidv7()` uncast.
- An `unnest` that carries per-row values needs a typed array; `stampRefundsOwed` in `lib/payments/operations/refund-owed.ts` matches with `p."id"::text = v.id` and keeps `p."id" = ANY(${ids})` for the index.
- A SQL function in a migration that takes or holds an id declares it `uuid`.

The rules and the evidence: `docs/decisions/2026-12-08-id-format-agnostic-code.md`.

## The cutover to versioned migrations (done)

The rebuild ran on 11 and 12 December 2026. Dev moved to the new project
`familiarise-dev`, built by `db-migrate.yml` from `dev` and seeded. Production
was planned as today's project, wiped and rebuilt; the owner instead had the old
`familiarise` project deleted after a proven `pg_dump`, and a new
`familiarise-prod` (Postgres 17.12, Mumbai, UTC) was built by `db-migrate.yml`
from `prod`, with the TDS rates, the cancellation policy and the first admin
(`scripts/bootstrap-admin.ts`) as its only rows. The record, with what changed
from the plan, is the "What actually happened" section of
`docs/decisions/2026-12-11-production-is-todays-project.md`; the steps are in
`references/runbook-cutover.md`, and the traps are
`docs/prisma/09-cutover-lessons.md`.

The renames made before launch ran against mock data as `@map` and `@@map` with
no DDL; the baseline removed those maps
(`docs/decisions/2026-12-11-baseline-drops-maps.md`), so every table, column and
enum type carries its Prisma name and only an enum value with stored text such
as `call_ended` keeps a `@map`. After launch a rename is three deploys
(`references/expand-contract.md`), and `references/live-data-playbook.md`
section 18 lists the pre-launch shortcuts not to copy. One repository rule from
the adds: an organisation invoice prints the parties it copied at issue
(`lib/payments/billing/invoice-parties.ts`), never the live organisation; the
record is `docs/decisions/2026-12-09-baseline-adds.md`.

### Product drops the baseline made

The baseline schema has no replay-sale model or columns, no `RegularTime`, `PlanEndChoice` or `MeetingAttendance`, no rating column on `SupportFlowOutcome`, and none of the other dead product columns and enum values listed under DR-01, DR-07 and DR-09 to DR-14 in `docs/prisma/04-baseline-drops.md`. Their CHECKs went with them, and `Recording_storage_check` replaces `Recording_storage_and_publish_check`. `__tests__/schema/baseline-drops-product-absent.vt.test.ts` fails when any of them returns. A column with a reader is dropped in the same pull request as the reader, and a seed that writes it changes in that pull request too.

## Related skills and documents

`/jobs` covers keeping the seed suite in sync with the schema, and the
serverless failure modes that a schema change can trigger. `/booking` carries the
verification recipes for booking state. `/finance` covers the money invariants
the history's constraints and triggers enforce, which is the reason those
invariants are not expressible in the Prisma schema in the first place.

Under `docs/prisma/`, the general reference is `01-migrations-guide.md`, the
model-by-model diagrams are in `00-schema-map.md`, and the per-change
specification of the baseline (what was dropped, added, retyped or constrained)
is `03-baseline-changes-overview.md` to `06-baseline-accepted-items.md`. The
cutover's plan and rehearsals, kept as history, are
`02-schema-freeze-and-migration-cutover.md`, `07-sidecars-to-migrations-plan.md`
and `08-cutover-rehearsals.md`.

## Deprecated & Superseded Approaches

- **`npm run db:push`** (until 12 December 2026). One project served dev and
  production, and the owner reconciled it to the schema with `prisma db push`,
  then replayed `prisma/sql/*.sql` (`db:sidecars`) and asserted the objects. It
  wrote no history and dropped anything the schema did not mention, which is why
  three sidecar uniques vanished on every push. The scripts, the push preflight
  and its known-drift allowlist were deleted.
- **The live schema requirement check and the release schema gate.** They asked
  the one shared database whether it already held a pull request's columns,
  because a preview read production. With two projects and a build check that
  refuses a pending migration, they would fail every migration pull request, so
  they were retired.
- **The cutover tooling.** The history generator and its placement plan wrote
  the `0_baseline*` folders once; rehearsals 1, 2, 5, 6 and 9 compared the
  history with the old build. The rehearsal record stays in
  `docs/prisma/08-cutover-rehearsals.md`; rehearsals 3, 4, 7 and 8 remain under
  `scripts/dev/cutover-rehearsals/` for a Prisma bump or a money-path change.
