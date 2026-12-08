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
3. **A schema test holds both rules.** `__tests__/schema/datetime-columns.test.ts` fails on any `DateTime` that is not `@db.Timestamptz(3)` or `@db.Date`, and on any `@db.Date` outside the nine. It checks its own parser against a fixture, so a parsing slip cannot make it pass on nothing.
4. **Sidecars match.** The two sidecars that add columns (`reconciliation-cursors.sql`, `support-auto-close-progress.sql`) add `TIMESTAMPTZ(3)`. The Collaborator backfill and `assert_collaborator_transition` (`check-constraints.sql`) assign a `timestamptz` to a `timestamptz` directly; the old `AT TIME ZONE 'UTC'` turned it into a plain timestamp that Postgres cast back in the session's zone.
5. **Cursors carry the exact key.** The exact-keyset helper (`exactKeysetBand`) is deleted. The consultant Appointments list (`olderThan` in `lib/data/consultant-appointments.ts`) and the requests inbox (`keysetWhere` in `lib/data/requests-inbox.ts`) page with a plain `(timestamp, id)` comparison, and the product-review cursor (`readProductReviewsAfter` in `lib/data/digital-product-reviews.ts`) compares the cursor's own `(createdAt, id)`.
6. **The three unused calendar columns stay until the audit drops.** `ExpertProfile.tdsLowerRateCertValidFrom`, `tdsLowerRateCertValidTo` and `ExpertTaxInfo.lutValidUntil` are `@db.Timestamptz(3)` here and are dropped with their clusters (DR-02 and DR-06 of the schema audit's baseline drops page, in the audit spec of PR #3326).

Worked example: a webhook received at 10:00:00.123 UTC is stored as `2026-12-08 10:00:00.123+00` and read back as the same `Date`. A trigger stamp of `10:00:00.1236` (Postgres's clock) is stored as `10:00:00.124`. A purchase order valid until 31 December is stored as the date `2026-12-31`, read back as `2026-12-31T00:00:00.000Z`, and draws until 00:00 IST on 1 January.

## Consequences

- **Every column depends on the UTC session.** A plain column compared wrongly with `now()` on another zone but survived a Prisma round trip; a `timestamptz` read through `@prisma/adapter-pg` on a non-UTC session moves by the zone's offset. Every column now behaves the second way, which `prisma/sql/database-settings.sql`, `lib/db/utc-session.ts` and the check in `scripts/ci/check-db-sidecars.ts` already hold to UTC (`__tests__/db/session-time-zone.db.test.ts`).
- **The baseline needs no conversion.** The cutover builds production from an empty database with `migrate deploy` and rebuilds and reseeds dev, so the baseline migration creates these types directly.

## Converting an existing database in place

Only a database kept across the cutover needs this. Rehearsed on Postgres 17.12 with the baseline branch's schema and up to three sample rows in each of the 179 tables that hold a time column (1,944 values across all 652 columns):

| Conversion SQL                                                    | Session      | Result                                                                                                                         |
| ----------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| As Prisma generates it (`SET DATA TYPE TIMESTAMPTZ(3)`, no USING) | UTC          | Every value exact; the 361 sub-millisecond samples rounded to the millisecond (at most 0.4 ms)                                 |
| As Prisma generates it                                            | Asia/Kolkata | All 822 plain values moved 19,800 seconds (5.5 hours) early                                                                    |
| With `USING col AT TIME ZONE 'UTC'` (plain) and `USING col::date` | Asia/Kolkata | Every value exact                                                                                                              |
| Any of them with the `demand` view in place                       | UTC          | Refused: `cannot alter type of a column used by a view or rule`; drop the view first and let `npm run db:sidecars` recreate it |

So an in-place conversion names `USING` for every plain column, drops `demand` first, wraps each table's statement in `BEGIN` and `SET LOCAL lock_timeout`, and expects a full table rewrite under `ACCESS EXCLUSIVE` for every converted table (Postgres 17 rewrote the table for all four conversions). A filing date stored as 00:00 IST before the related change would need `USING ((col AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date`; the shared database had none on 8 December.

Prisma's schema-to-schema diff (`migrate diff --from-schema … --to-schema …`) shows only the 286 plain columns: it treats a bare `@db.Timestamptz` and `@db.Timestamptz(3)` as the same type. A diff against a database (`--from-config-datasource`) shows all 647 changes, and the same diff after the conversion is empty.

## Verification

- `__tests__/schema/datetime-columns.test.ts`: red on the old schema (647 fields with the wrong type, 8 calendar days not dates), green after.
- The Collaborator trigger, rehearsed with the columns already `timestamptz(3)`: on an Asia/Kolkata session the old function stamped `respondedAt` 19,800 seconds before `acceptedAt` and `endedAt`; the new one stamps the same instant. `__tests__/db/collaborators/state-machine.db.test.ts` pins it in the database tier.
- Keyset paging across rows that share one millisecond, through both real readers: `__tests__/db/keyset-shared-millisecond.db.test.ts`, `__tests__/dashboards/consultant-appointments-window.test.ts`, `__tests__/dashboards/requests-inbox-keyset.test.ts`, and `__tests__/db/digital-product-reviews.db.test.ts` for reviews.

## Deprecated & Superseded Approaches

- **Plain `timestamp(3)` for instants** and **bare `@db.Timestamptz` (`timestamptz(6)`)**: superseded by `@db.Timestamptz(3)`.
- **The exact-keyset helper** (`exactKeysetBand`, a cursor that named its row so SQL could compare microseconds): deleted; the cursor carries the exact key.
- **`toTimestamptz` and `toDate` in `__tests__/db/rollback-harness.ts`**, which converted one column inside a rolled-back transaction to prove a reader on both types: removed, because only one type exists.
