# ADR: The earnings row loses its occurrence id, and the last seven paise columns say so (cutover baseline)

- **Status**: Accepted. The owner approved the occurrence-id drop on 2026-11-23 and approved carrying it onto the cutover baseline on 2026-12-11; the seven renames finish group 4 of `docs/decisions/2026-12-07-money-fields-paise-suffix.md`.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: `docs/decisions/2026-12-07-money-fields-paise-suffix.md`; `docs/decisions/2026-12-11-baseline-accepted-names-instants-flags.md`; `docs/api/wire-change-ledger.md` section 6.16; tracker #3265

## Context

The database is rebuilt empty at the cutover, so nothing here carries a `@map`, a backfill or a two-step deploy: the new name is the stored name.

Two pieces of money work were still open. `ExpertEarnings.appointmentOccurrenceId` was written at capture and read by nothing, and after a reschedule it pointed at a deleted session. And group 4 of the paise rename (earnings, payouts and TDS records) was never built, so seven money columns still had bare names that do not say they hold paise.

## Decisions

### The occurrence id is dropped

`ExpertEarnings.appointmentOccurrenceId` is removed. The sidecar unique `consultant_earnings_occurrence_key` keeps its name and becomes `("paymentId", "consultantProfileId", "role", "cycleOrdinal") NULLS NOT DISTINCT`. One capture works out one anchor and gives every row it writes the same value, so the column never told two rows of a capture apart; rows differ by expert, role or cycle, and those stay in the key. A second capture of the same payment cannot add rows, because the creator returns the existing earning first.

The hold anchor reads `lastLiveOccurrenceEnd`, which ran the same query. `resolveEarningsAnchor` and `PER_CALL_TYPES` are deleted, and the pre-plan carries `lastOccurrenceEndsAt` instead of an `anchor` object. The two-step release (known-drift entry, push order) of the original change does not apply: the baseline database is built from the schema, so there is no live column to drop.

### Seven columns end in `Paise`

| Model          | Was                        | Now                             |
| -------------- | -------------------------- | ------------------------------- |
| ExpertEarnings | `grossAmount`              | `grossAmountPaise`              |
| ExpertEarnings | `refundedShareAmount`      | `refundedSharePaise`            |
| ExpertPayout   | `amount`                   | `amountPaise`                   |
| ExpertPayout   | `tdsDeducted`              | `tdsAmountPaise`                |
| ExpertPayout   | `netAmount`                | `netAmountPaise`                |
| TDSRecord      | `cumulativeAmountCredited` | `cumulativeAmountCreditedPaise` |
| TDSRecord      | `tdsDeducted`              | `tdsAmountPaise`                |

All seven hold whole paise (`BigInt`, mapped to `number` in `lib/prisma-extensions.ts`): the earnings gross is `Payment.originalAmountPaise`, the payout amount is the sum of the expert shares less refunds, `netAmountPaise` is the amount sent to RazorpayX, and the TDS record's two columns are the withheld tax and the financial-year running total of payouts credited.

### Names follow the organisation rail where it names the same fact

`OrganizationEarnings` already says `grossAmountPaise`, and `OrganizationPayout` already says `amountPaise` and `tdsAmountPaise` next to `tdsDeductedAt`. So the expert rail takes those names, and the TDS record, which both rails write, takes `tdsAmountPaise` too. The earlier decision record's rule (old name plus `Paise`) would have produced `tdsDeductedPaise`, a second spelling for the same withheld amount.

Two names stay different from the organisation rail on purpose:

- `ExpertEarnings.refundedSharePaise` is not `refundedAmountPaise`. The organisation column counts only the organisation's share refunded, and the expert column counts only the expert's, so they are two different amounts. Distinct names keep the reversal tests that pin the organisation column from matching the expert one, and the name parallels `expertSharePaise`.
- `ExpertPayout.netAmountPaise` is not `netPayoutPaise`. The organisation column is the payout base before TDS (`netPayoutPaise - tdsAmountPaise` is what is sent), while the expert column is already what is sent.

### Stored and external keys keep their spelling

The wire keys follow the columns end to end (routes, Zod schemas, hand-written client types, seeds, tests and docs), with no alias. These keep their spelling because something else owns them:

- The Razorpay and RazorpayX request and response field `amount` (`processRazorpayPayout` still sends `amount`), and the notification payload key `amount` the payout notices carry.
- The structured log line `tds_deduction`, whose `grossAmount` is a log field and not a column.
- The derived keys of the admin TDS summaries (`totalCredited`, `totalTDS`, `totalAmountCredited`, `totalTDSDeducted`), which name an aggregate and not a column.
- Sidecar constraint and index names (`consultant_payout_amounts_nonnegative`, `consultant_earnings_amounts_nonnegative`, `consultant_earnings_occurrence_key`), which are explicit names.

### Strings the compiler cannot see

The compiler finds a typed read. These it cannot, and each was searched for by hand: the sidecar CHECKs on the three tables (`prisma/sql/check-constraints.sql`), the raw SQL that names `"ConsultantPayout"` (`lib/cron/pending-ages.ts` and `lib/payments/payouts/reconcile-cursor.ts` touch only `updatedAt` and `lastReconciledAt`), Prisma error metadata and constraint-name checks, `_sum`, `_max` and `orderBy` aggregate keys, the QA SQL recipes and the runbook SQL under `docs/finance` and `prompts`, and the hand-written payout and TDS client types and Zod schemas (`lib/backoffice/money-list-schemas.ts`, `lib/api/operators/payouts.ts`, `lib/dashboard/earnings-state.ts`). The money-column guard `scripts/ci/check-money-columns.ts` no longer lists the bare names, because no `Int` or `BigInt` money field keeps one.

## Deprecated & Superseded Approaches

- **Old name plus `Paise` for the TDS amount** (`tdsDeductedPaise`): rejected, because the organisation payout already calls the same amount `tdsAmountPaise`.
- **Keeping `ExpertEarnings.appointmentOccurrenceId` as a foreign key**: rejected; nothing reads it, and the soft-id batch (`docs/prisma/06-baseline-accepted-items.md`, AC-F1) drops it from its list.
- **A known-drift entry and a two-step release for the occurrence drop**: not needed on the baseline, whose database is built empty.
- **`@map` to keep the old columns**: the baseline database is rebuilt.
