# ADR: Time readers are right under timestamp and timestamptz alike

- **Status**: Accepted. The calendar-day rules are the owner's decisions of 8 December 2026 on issue #3178; tracker issue #3265.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: the timestamptz audit on issue #3178; [the schema skill's session time zone and calendar-day sections](../../.claude/skills/schema/references/this-repo.md); [purchase orders](../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md); [TDS returns](../finance/60-tax/03-tds-rules-and-returns.md).
- **Supersedes**: decision D9 of [the train 6 back office record](2026-11-16-train-6-back-office.md) in one respect: a TDS filing date is stored as its calendar day at UTC midnight, no longer as 00:00 IST.

## Context

The cutover baseline converts every plain `DateTime` column (`timestamp(3)`, 286 fields) and every bare `@db.Timestamptz` (`timestamptz(6)`, 361 fields) to `@db.Timestamptz(3)`, and nine calendar values to `@db.Date`. This change converts no column. It makes the code read and write the same values before and after that conversion, so the conversion changes no behaviour.

Each claim of the audit was checked against `dev` before it was changed.

1. **`readPendingAges` was right only on a UTC session.** It bound `now` as a `Date`, which `@prisma/adapter-pg` sends as its UTC wall time with no offset, so Postgres read `${now}::timestamptz` in the session's zone. It also read four plain columns as `col AT TIME ZONE 'UTC'`, which turns a plain timestamp into the right instant but turns a timestamptz into a plain timestamp that Postgres then casts back in the session's zone.
2. **A purchase order lapsed at the start of its last day.** The dashboard stores `validUntil` as UTC midnight of the typed day, and the draws and the supersede route compared it with `now`, so a PO valid until 31 December stopped drawing at 05:30 IST on 31 December.
3. **A TDS filing date was an IST-midnight instant.** `istFilingDate` returned 00:00 IST, which is 18:30 UTC on the day before; a `DATE` column keeps the UTC day, so every filing would move back a day at the cast.
4. **Calendar days rendered in the viewer's zone.** Certification, work-experience and PO dates were formatted with local components, so a viewer west of UTC saw the previous day or month, and a certification showed "Expired" from 05:30 IST on its last valid day.
5. **Month buckets used UTC or the server's zone.** The org billing tile's month-to-date, the consultant's monthly earnings and the org analytics series put the first 5.5 hours of each IST month in the previous month.
6. **Defaults used the UTC day.** The new-PO dialog defaulted the PO date to the UTC date, which is yesterday between 00:00 and 05:30 IST.

## Decisions

### Instants in raw SQL are compared as epoch seconds

`lib/db/sql-instants.ts` holds the helpers. `epochOf(col)` is `EXTRACT(EPOCH FROM col)`, which gives a timestamptz's stored instant and a plain timestamp's wall time read as UTC, the way this repository stores one. `epochParam(at)` binds an instant as `numeric` epoch seconds, never as a `Date`. `istDayOf(col)` names the IST day of a column through its epoch; the Run metrics daily bucket (`lib/backoffice/job-run-metrics.ts`) reads it, and it moved here from that file so the three share one home. `readPendingAges` uses only these, so for a webhook received two hours before `now` it reads 7200 seconds on a plain or a timestamptz column and on a UTC, Asia/Kolkata or America/New_York session. The Prisma reads in the same function still depend on the UTC session, as every Prisma read does (`prisma/sql/database-settings.sql`, `lib/db/utc-session.ts`).

### A calendar day is stored as UTC midnight of that day

The nine calendar fields are `User.dateOfBirth`, `WorkExperience.startDate` and `endDate`, `Certification.issueDate` and `expiryDate`, `PurchaseOrder.poDate` and `validUntil`, `TDSRecord.form26QFilingDate` and `OrganizationInvoiceReceipt.receivedOn`. Each holds the day as UTC midnight. A plain timestamp keeps that value, and Prisma writes a `Date` to a `DATE` column as its UTC date, so the stored day is the same on both types.

| Piece           | Where                                                                         | What it does                                                                                                                                                                               |
| --------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API bodies      | `CalendarDaySchema` (`schemas/calendar-day.ts`)                               | Takes `YYYY-MM-DD` or an ISO instant, refuses a day that does not exist, and keeps UTC midnight of its UTC date; the two purchase-order routes parse `poDate` and `validUntil` through it. |
| Today in India  | `istCalendarDay(now)` (`lib/compliance/ist-period.ts`)                        | Today's IST date as UTC midnight.                                                                                                                                                          |
| PO validity     | `unexpiredPurchaseOrder(now)` (`lib/payments/billing/purchase-order-draw.ts`) | `validUntil` null or `>= istCalendarDay(now)`, used by both draws and the supersede route.                                                                                                 |
| TDS filing date | `istFilingDate`                                                               | The typed day at UTC midnight, accepted when it is today or earlier in IST.                                                                                                                |
| Readers         | `utils/calendar-day.ts`                                                       | Format with `timeZone: "UTC"`; `isPastCalendarDay` compares the day with today's IST date.                                                                                                 |
| Seeds           | `calendarDay` (`prisma/seedFiles/utils.ts`)                                   | Every seeded calendar value is UTC midnight.                                                                                                                                               |

Worked example: a PO valid until 31 December holds `2026-12-31T00:00Z`, or `2026-12-31` as a `DATE`. At 17:30 IST on 31 December (12:00 UTC) `istCalendarDay` is `2026-12-31T00:00Z`, so the PO draws. At 01:30 IST on 1 January (20:00 UTC on 31 December) it is `2027-01-01T00:00Z`, so the PO has lapsed.

The gateway capture writes `OrganizationInvoiceReceipt.receivedOn` as `istCalendarDay(paidAt)` (`lib/payments/billing/org-invoice-settlement.ts`), and `recordBankTransferReceipt` stores the typed day; taking the day from the gateway's capture time instead of our processing time is issue #3309.

### Reporting months are IST calendar months

`istMonthKey`, `istMonthKeys` and `istMonthStart` name the months and their first instant. The org billing tile, `getConsultantMonthlyEarnings` and `getOrgAnalytics` use them.

## For the cutover baseline

These are not in this change; the baseline carries them in the same commit as the column types.

1. **The Collaborator sidecar** (`prisma/sql/check-constraints.sql`) depends on a UTC session once `respondedAt`, `createdAt` and `updatedAt` are timestamptz. Drop `AT TIME ZONE 'UTC'` in four places: the backfill `SET "acceptedAt" = COALESCE("respondedAt", "createdAt") AT TIME ZONE 'UTC'` and `SET "endedAt" = "updatedAt" AT TIME ZONE 'UTC'`, and in `assert_collaborator_transition` both `NEW."respondedAt" := stamp AT TIME ZONE 'UTC';` become `NEW."respondedAt" := stamp;`. A baseline built from an empty database runs the backfill on no rows, but the trigger runs on every response.
2. **`lib/db/exact-keyset.ts` is removed.** It exists because a `timestamptz(6)` holds microseconds and a JS `Date` holds milliseconds. At `(3)` a cursor carries the exact key. The baseline deletes the helper and `__tests__/db/keyset-microseconds.db.test.ts`, moves its two callers back to a plain `(timestamp, id)` cursor (`readConsultantAppointmentsPage` in `lib/data/consultant-appointments.ts` and the request sources in `lib/data/requests-inbox.ts`, with the comment at its JS sort), and simplifies `readProductReviewsAfter` in `lib/data/digital-product-reviews.ts`, whose cursor compares the row's microsecond timestamp; `docs/digital-products/01-architecture.md` describes that cursor and changes with it.
3. **Existing rows.** On the shared database (8 December): no `TDSRecord` has a filing date; seeded calendar values carry random times (50 of 63 dates of birth, every work-experience and certification date, the one PO). A cast to `date` keeps their UTC day, which is the day every reader now shows, so `USING col::date` is right for all nine. A TDS filing date written before this change (00:00 IST) would need `USING ((col AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date`; there are none.
4. **The three unused columns** (`tdsLowerRateCertValidFrom`, `tdsLowerRateCertValidTo`, `lutValidUntil`) are dropped, per the owner's decision; nothing reads or writes them.

### Today is the IST day where a person or a plan sees it (owner decision, 8 December)

- **The 18+ gate.** `ageInYears` (`lib/compliance/age.ts`) compares the date of birth with `istCalendarDay(asOf)`, so a person is 18 from 00:00 IST on their 18th birthday. With a date of birth of 8 December 2008, at 00:30 IST on 8 December 2026 (19:00 UTC on 7 December) `isAdult` is true; at 23:30 IST on 7 December it is false. `DateOfBirthSchema` and `claimOnboardingCompletion` (`utils/onboarding-completion.ts`) read it through the same function.
- **Contract terms are IST days.** The new-contract, supersede and edit dialogs default "Effective from" to `istDateKey()` and send every typed start and end day as 00:00 IST of that day (`istDayStartOfKey` in `lib/compliance/ist-period.ts`); the dialogs and the contracts and programs pages read a stored boundary back as its IST day (`timeZone: "Asia/Kolkata"`), so a term saves and reloads unchanged. The routes still store the instant they are sent (`CreateContractBodySchema` and `SupersedeContractBodySchema`, now in `schemas/contracts.ts`).
  - Why the boundary is 00:00 IST, not UTC midnight: sponsored checkout covers a contract whose `effectiveFrom` is on or before now (`findCoveringAssignment` in `lib/payments/checkout/org-funding.ts`), and the supersede route retires the old contract and moves its programmes at once. A supersession at 01:30 IST on 8 December sent as `2026-12-08T00:00Z` (05:30 IST) would leave checkout uncovered for four hours; sent as `2026-12-07T18:30Z` it is in force immediately (`__tests__/db/enterprise/contract-supersede-ist-midnight.db.test.ts`).
  - A contract stored before this change at UTC midnight reads as the same IST day (05:30 IST), so no row moves. The edit dialog sends only a day the operator changed, and an amendment that keeps the old end sends no end, so saving an unrelated edit never moves a stored boundary. The renewal end date stays the old term's length after the new start.
- **Plan weeks are cut in the plan's scheduling zone.** The weekly cap is the entitlement's rolling cycle, and `countWeeks` buckets a plan's sessions in its `schedulingTimezone` (booking ADR B9), which is stamped from the expert's zone at creation and defaults to `Asia/Kolkata`. The owner's "IST" is therefore the plan's scheduling zone, IST unless the expert set another. Every live counter already passes that zone, so no booking code changed: a session at 01:30 IST on Sunday or Monday falls in that IST week (`__tests__/booking/plan-week-ist-boundary.test.ts`). The one helper that cut weeks in the server's zone, `utils/subscription.ts`, had no caller and was deleted.

## Not changed

- **UTC day keys used only as dedupe keys or labels** (referral cap weeks, the ops digest subject, Sentry quota periods, the contact-form bucket) are consistent in any zone.
- **`OperatorTime kind="date"`** shows the IST day of an instant, which for a UTC-midnight calendar value is the same day.
- **The date-of-birth picker's `max`** is the UTC date; it never binds, because nobody born today is 18.

## Verification

Red first, then green, under `TZ=Asia/Kolkata` and `TZ=UTC`: `__tests__/maintenance/pending-ages-zone-free.test.ts`, `__tests__/payments/purchase-order-valid-through-ist-day.test.ts`, `__tests__/enterprise/purchase-order-dialog-calendar-days.test.tsx`, `__tests__/profile/calendar-day-display.test.tsx` (also red under `TZ=America/Los_Angeles`), `__tests__/backoffice/money-pages-ist-days.test.ts`, `__tests__/enterprise/org-billing-tile.test.ts`, `__tests__/dashboards/monthly-buckets-ist.test.ts`, `__tests__/compliance/age-ist-birthday.test.ts` and `__tests__/enterprise/contract-dialog-ist-default.test.tsx` (create, a 01:30 IST supersession, and an edit round trip). `__tests__/booking/plan-week-ist-boundary.test.ts` passed before any change, which is the evidence that plan weeks were already cut in the scheduling zone. The database tier converts a column inside a rolled-back transaction (`__tests__/db/rollback-harness.ts`) to prove both types: `__tests__/db/cron/pending-ages-session-zone.db.test.ts` and `__tests__/db/enterprise/purchase-order-valid-until.db.test.ts`.

## Deprecated & Superseded Approaches

- **`col AT TIME ZONE 'UTC'` on a plain column in raw SQL**: right only while the column is plain. Compare epoch seconds instead.
- **A bound `Date` in raw SQL compared with a timestamp**: read in the session's zone. Bind `epochParam`.
- **A filing date as 00:00 IST**: superseded by the calendar day at UTC midnight.
- **`validUntil >= now`**: superseded by `unexpiredPurchaseOrder(now)`.
- **An age or a default date from the UTC day**: superseded by `istCalendarDay` and `istDateKey`.
- **A contract term day sent as UTC midnight**: superseded by 00:00 IST (`istDayStartOfKey`).
- **`utils/subscription.ts`** (Sunday weeks in the server's zone): deleted; plan weeks are cut by `countWeeks` in the plan's scheduling zone.
