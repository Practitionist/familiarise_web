# ADR: The cutover baseline integrity items — uniques, range and order CHECKs, and the index set

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`); this record covers what the baseline branch carries for AC-G, AC-H and AC-I of `docs/prisma/06-baseline-accepted-items.md` and the choices the build had to make.
- **Date**: 2026-12-09
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md` (AC-G1, G2, G4, G5, H1 to H5, I1, I2); `docs/prisma/03-baseline-changes-overview.md`; tracker #3265

## Context

The database is rebuilt at the cutover, so none of these needs a backfill: each is schema, sidecar, code and tests together on `feat/cutover-baseline`. Before them, five money-adjacent and audit columns were unique or bounded only in JavaScript, and the schema carried 47 indexes that another index or a unique already served.

## Decisions

| Area                    | Now                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One default account     | `payout_account_one_default`, a partial unique on `PayoutAccount ("consultantProfileId") WHERE "isDefault"` (the column keeps its old name until the `@map` removal). `@@index([isDefault])` goes.                                                                                                                                                                                                          |
| A lost default race     | `POST /api/consultant/payout-accounts` reads "is this the first account" before it writes, so two concurrent first adds both ask to be default. The loser's insert hits the unique; the route then creates the account as a non-default and sends no change email. The Razorpay fund account already exists, so failing the request would orphan it.                                                        |
| Vendor payment ids      | `OrganizationInvoice.providerPaymentOrderId`, `providerPaymentId` and `irn`, `CreditNote.irn` and `DigitalProductPurchase.gatewayPaymentId` are `@unique`. Postgres allows many NULLs, which the overage handler needs when it clears an order. The capture-rail and refund-webhook invoice lookups are `findUnique`.                                                                                       |
| Range and sign CHECKs   | 31 constraints, one per table and rule, in `prisma/sql/check-constraints.sql` (names in the PR body). Ratings are 1 to 5, basis points 0 to 10000, the listed money columns are `>= 0` (`> 0` for a receipt), and `RateCard.minGrossPaise <= maxGrossPaise`.                                                                                                                                                |
| Order CHECKs            | `end IS NULL OR end > start` on ten pairs; both-present pairs on nullable columns use `IS NULL OR`. A weekly availability row holds 0 to 1439 minutes and an offset of -720 to 840, with no start-before-end rule because a UTC window may wrap midnight.                                                                                                                                                   |
| Not guarded             | `GatewaySettlementLine` money stays unchecked (vendor input: a CHECK would make ingest fail instead of reconcile), and `UsageLedgerEntry.priceAtBookingPaise` keeps the sign-matches-engagements form from the adds.                                                                                                                                                                                        |
| Redundant indexes       | The rule is the authority, not the audit's list: an `@@index` whose columns are the whole of an `@unique`/`@id`, or a leading prefix of another `@@index`, `@@unique` or `@@id`, is removed. The scan of the baseline schema found exactly 47, all removed. `__tests__/schema/no-redundant-indexes.test.ts` fails on any new one.                                                                           |
| Duplicate sidecar pairs | `Recording_streamRecordingId_unique_idx` (a partial unique over a column that is already `@unique`, plus its dedupe statement) is deleted. `cancellation_policy_scope_version` is kept and the schema's `@@unique([organizationId, version])` is deleted: the sidecar one is `NULLS NOT DISTINCT`, so two platform-wide policies (NULL organisation) cannot share a version, which the schema form allowed. |
| Missing indexes         | `ConsentArtifact.auditRetainedUntil` (the retention sweep filters and orders by it) and `Recording.storagePath` (the orphan-storage sweep matches `storagePath IN (...)`; not unique, because shared class and webinar recordings may name one object). The DB test shows an index scan for both.                                                                                                           |
| Friendly 400s           | `CreateContractBodySchema` refines `effectiveTo > effectiveFrom` and `CreateAnnouncementSchema` refines `endDate > startDate`. Rating, refund-percent, rate-card basis-point and custom-window bounds were already in Zod, so no change there.                                                                                                                                                              |

### How the redundant indexes were re-verified

The audit list came from one scan and was never re-run. It was re-run on the baseline schema (`@@index` against every `@unique`, `@id`, `@@unique`, `@@id` and other `@@index` of the same model, sort order, operator class and index type compared) and gave the same 47. Then, for each class:

- **No code names an index.** `rg "_idx"` over `lib`, `app`, `jobs` and `scripts` finds only comments and sidecar-owned indexes; no `ON CONFLICT ON CONSTRAINT`, no index hint.
- **A leading-column lookup still has an index.** The DB test runs `EXPLAIN` with sequential scans off for `Refund.status`, `Payment.paymentStatus`, `invitations.organizationId` and `Dispute.paymentId`, and expects the composite index.
- **Nothing special on the removed lines.** None carried `type`, `ops`, `length` or `sort`; a descending single column is still served by a backward scan of the composite.

### Where this differs from the spec

- **The five `User.*ProfileId` indexes are removed now**, not "with their columns". They duplicate the columns' `@unique`, so they are dead weight until the role split drops the columns.
- **`MeetingAttendance.meetingId` is removed here too.** The model is dropped by the product drops, which then reduces to a deletion of the whole block.
- **`RateCard` and `Contract` use a strict `end > start`** as the spec says. A rate card closed in the same millisecond it opened would be refused; only two bumps with an identical effective time produce one, and the second request then fails instead of leaving a zero-length card.

## Sidecar objects for the sidecar-to-migration plan

All in `prisma/sql/check-constraints.sql`, appended at the end of the file; none is a new file.

| Object                                                                                                                | Kind                 |
| --------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `payout_account_one_default`                                                                                          | partial unique index |
| the 31 CHECKs listed in the PR body (`appointment_feedback_rating_range` through `availability_window_weekly_ranges`) | CHECK                |
| `Recording_streamRecordingId_unique_idx`                                                                              | removed              |

The `@map` removal renames the column names inside `payout_account_one_default` and inside the CHECKs on `ConsultantReview`, `ConsultantPayout`, `CancellationPolicy` (`consultantInitiatedBps`), `BillingAccount` (`creditLimit`), `ReferralCode`, `Referral`, `DiscountCode` (`maxDiscount`) and `announcements`, wherever the table or the column is mapped.

## Deprecated & Superseded Approaches

- **A plain `@@index` beside the `@unique` or `@@unique` that covers it, or beside a longer index with the same leading columns.** Superseded by the schema test; the one index is the unique or the longer one.
- **Two uniques over the same columns, one in the schema and one in a sidecar.** The sidecar form wins only where it expresses more (`NULLS NOT DISTINCT`); otherwise the schema form stays and the sidecar copy goes.
- **A first-account default decided by a prior read.** Superseded by the unique, with the insert's refusal as the arbiter.
- **A plain non-negative CHECK on every money column.** Not applied to `UsageLedgerEntry`, whose reversal rows are negative by design, nor to vendor-input tables.
