# ADR: Every instant is timestamptz(3) and every calendar day a date

- **Status**: Accepted. The owner's decisions of 8 December 2026 on issue #3178; tracker issue #3265.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: [time readers before the cutover](2026-12-08-time-readers-before-the-timestamptz-cutover.md), which made every reader and writer give the same answer on either type; [the schema skill's calendar-day section](../../.claude/skills/schema/references/this-repo.md); [the schema documentation](../prisma/README.md).

## Context

Before this change the schema held three kinds of time column. 286 `DateTime` fields had no native type, so Prisma made them `timestamp(3)`, a wall time with no zone. 361 were bare `@db.Timestamptz`, which Postgres stores as `timestamptz(6)`, to the microsecond. Four were `@db.Timestamptz(3)` and one was `@db.Date`. A JavaScript `Date` holds milliseconds, so a microsecond column could hold a key the application could not carry in a cursor, and a plain column compared wrongly with `now()` on any session that was not UTC.

## Decision

1. **Every instant is `@db.Timestamptz(3)`**: 643 fields. An instant holds milliseconds, as a `Date` does, so a value the application reads is exactly the value stored. A value Postgres writes itself (`now()`, `clock_timestamp()`) is rounded to the millisecond on storage.
2. **The nine calendar days are `@db.Date`**: `User.dateOfBirth`, `WorkExperience.startDate` and `endDate`, `Certification.issueDate` and `expiryDate`, `PurchaseOrder.poDate` and `validUntil`, `TDSRecord.form26QFilingDate` and `OrganizationInvoiceReceipt.receivedOn`. Prisma writes a `Date` to a `date` column as its UTC date and reads it back as UTC midnight, which is the value every writer already sends and every reader already expects (the related record). No other field is a date.
3. **A schema test holds both rules.** `__tests__/schema/datetime-columns.vt.test.ts` fails on any `DateTime` that is not `@db.Timestamptz(3)` or `@db.Date`, and on any `@db.Date` outside the nine. It checks its own parser against a fixture, so a parsing slip cannot make it pass on nothing.
4. **Sidecars match.** The two sidecars that add columns (`reconciliation-cursors.sql`, `support-auto-close-progress.sql`) add `TIMESTAMPTZ(3)`. The Collaborator backfill and `assert_collaborator_transition` (`check-constraints.sql`) assign a `timestamptz` to a `timestamptz` directly; the old `AT TIME ZONE 'UTC'` turned it into a plain timestamp that Postgres cast back in the session's zone.
5. **Cursors carry the exact key.** The exact-keyset helper (`exactKeysetBand`) is deleted. The consultant Appointments list (`olderThan` in `lib/data/consultant-appointments.ts`) and the requests inbox (`keysetWhere` in `lib/data/requests-inbox.ts`) page with a plain `(timestamp, id)` comparison, and the product-review cursor (`readProductReviewsAfter` in `lib/data/digital-product-reviews.ts`) compares the cursor's own `(createdAt, id)`.
6. **The three unused calendar columns are dropped, not typed.** `ExpertProfile.tdsLowerRateCertValidFrom`, `tdsLowerRateCertValidTo` and `ExpertTaxInfo.lutValidUntil` went with their clusters on the baseline branch (DR-02 and DR-06 of `docs/prisma/04-baseline-drops.md`), so they take neither `@db.Timestamptz(3)` nor `@db.Date`.

Worked example: a webhook received at 10:00:00.123 UTC is stored as `2026-12-08 10:00:00.123+00` and read back as the same `Date`. A trigger stamp of `10:00:00.1236` (Postgres's clock) is stored as `10:00:00.124`. A purchase order valid until 31 December is stored as the date `2026-12-31`, read back as `2026-12-31T00:00:00.000Z`, and draws until 00:00 IST on 1 January.

## Consequences

- **Every column depends on the UTC session.** A plain column compared wrongly with `now()` on another zone but survived a Prisma round trip; a `timestamptz` read through `@prisma/adapter-pg` on a non-UTC session moves by the zone's offset. Every column now behaves the second way, which `prisma/sql/database-settings.sql`, `lib/db/utc-session.ts` and the check in `scripts/ci/check-db-sidecars.ts` already hold to UTC (`__tests__/db/session-time-zone.db.test.ts`).
- **The baseline needs no conversion.** The cutover builds production from an empty database with `migrate deploy` and rebuilds and reseeds dev, so the baseline migration creates these types directly.

## Converting an existing database in place

Only a database kept across the cutover needs this. Two objects in the sidecars name a converted column, and Postgres refuses to change the type of a column that one of them names. They are the only two: a scan of `pg_depend` on a database with every sidecar installed found no other trigger, view, rule, policy or generated column over a time column. Constraints, indexes and defaults over these columns (81, 260 and 174) are rebuilt by `ALTER TYPE` itself.

| Object                                     | Sidecar                 | Columns it names                                                                        | Error without a drop                                         |
| ------------------------------------------ | ----------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| View `demand`                              | `analytics-views.sql`   | `AppointmentWaitlist` and `WindowBackupInterest`: `createdAt`, `notifiedAt`, `bookedAt` | `cannot alter type of a column used by a view or rule`       |
| Trigger `booking_status_history_immutable` | `check-constraints.sql` | `BookingStatusHistory."createdAt"`, in its `UPDATE OF` list                             | `cannot alter type of a column used in a trigger definition` |

So an in-place conversion runs in one transaction with `SET LOCAL lock_timeout`. It drops the view and the trigger, then converts every column with `USING col AT TIME ZONE 'UTC'` for a plain timestamp and `USING col::date` for a calendar day. It then recreates the trigger and the view exactly as their sidecars define them, and commits. It carries only the `ALTER COLUMN … TYPE` statements: a `migrate diff` against a database with the sidecars also proposes dropping the three sidecar partial unique indexes Prisma cannot see, which must never run. Expect a full table rewrite under `ACCESS EXCLUSIVE` for every converted table; Postgres 17 rewrote the table for all four kinds of conversion. A filing date stored as 00:00 IST before the related change would need `USING ((col AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date`; the shared database had none on 8 December.

Rehearsed on Postgres 17.12. The first rehearsal built the baseline branch's schema with up to three sample rows in each of the 179 tables that hold a time column (1,944 values across all 652 columns):

| Conversion SQL                                                      | Session      | Result                                                                                         |
| ------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| As Prisma generates it (`SET DATA TYPE TIMESTAMPTZ(3)`, no `USING`) | UTC          | Every value exact; the 361 sub-millisecond samples rounded to the millisecond (at most 0.4 ms) |
| As Prisma generates it                                              | Asia/Kolkata | All 822 plain values moved 19,800 seconds (5.5 hours) early                                    |
| With `USING`                                                        | Asia/Kolkata | Every value exact                                                                              |

The second added every sidecar (1,514 sample values in 171 tables; the sidecar `CHECK`s refuse the rest of the generic rows):

| Script                                       | Session              | Result                                                                                                                                                                                                                                                                                              |
| -------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drops only the view                          | UTC                  | Refused at `BookingStatusHistory`: `trigger booking_status_history_immutable … depends on column "createdAt"`                                                                                                                                                                                       |
| Drops and recreates the view and the trigger | Asia/Kolkata and UTC | Completes: 643 `timestamptz(3)` and 9 `date`, every value exact; the trigger's definition is identical to the original's and it refuses an audit-column update and a recent delete; 18 triggers, 132 `CHECK` and `EXCLUDE` constraints and 36 partial unique indexes before and after, none invalid |

Prisma's schema-to-schema diff (`migrate diff --from-schema … --to-schema …`) shows only the 286 plain columns: it treats a bare `@db.Timestamptz` and `@db.Timestamptz(3)` as the same type. A diff against a database (`--from-config-datasource`) shows all 647 changes; after the conversion it shows no column change.

## Verification

- `__tests__/schema/datetime-columns.vt.test.ts`: red on the old schema (647 fields with the wrong type, 8 calendar days not dates), green after.
- The Collaborator trigger, rehearsed with the columns already `timestamptz(3)`: on an Asia/Kolkata session the old function stamped `respondedAt` 19,800 seconds before `acceptedAt` and `endedAt`; the new one stamps the same instant. `__tests__/db/collaborators/state-machine.db.test.ts` pins it in the database tier.
- Keyset paging across rows that share one millisecond, through both real readers: `__tests__/db/keyset-shared-millisecond.db.test.ts`, `__tests__/dashboards/consultant-appointments-window.test.ts`, `__tests__/dashboards/requests-inbox-keyset.test.ts`, and `__tests__/db/digital-product-reviews.db.test.ts` for reviews.

## Deprecated & Superseded Approaches

- **Plain `timestamp(3)` for instants** and **bare `@db.Timestamptz` (`timestamptz(6)`)**: superseded by `@db.Timestamptz(3)`.
- **The exact-keyset helper** (`exactKeysetBand`, a cursor that named its row so SQL could compare microseconds): deleted; the cursor carries the exact key.
- **`toTimestamptz` and `toDate` in `__tests__/db/rollback-harness.ts`**, which converted one column inside a rolled-back transaction to prove a reader on both types: removed, because only one type exists.
