# ADR: The cutover baseline names, part three (instants and flags)

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`); this record covers AC-J8 and AC-J10 of `docs/prisma/06-baseline-accepted-items.md`. AC-J1 and J7 and the rest of AC-J have their own records.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md` (AC-J); `docs/decisions/2026-12-11-baseline-accepted-names.md`; `docs/api/wire-change-ledger.md` section 6.15; tracker #3265

## Context

The database is rebuilt at the cutover, so a rename carries no `@map` and no backfill: the new name is the stored name. Two conventions were broken in about thirty columns. An instant is `…At` (`createdAt`, `paidAt`), but a deadline or a gate was `dueBy`, `holdUntil` or `mustPayByDate`; and a boolean is `is…` or `has…`, but a flag was `paused`, `processed` or `ok`, which reads as a verb or an adjective with no subject.

## Decisions

| Entry  | Was                                                                                                                                                                                                                                                                                                                                                                                                                      | Now                                                                                                                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-J8  | `Dispute.dueBy`, `Webinar.retimeBy`, `Class.retimeBy`, `SupportCase.awaitingUserSince`, `NotificationOutbox.notBefore`, `IdempotencyRecord.lockedUntil`, `ExpertEarnings.holdUntil`, `OrganizationEarnings.holdUntil`, `PayoutAccount.payoutsAllowedAfter`, `OrganizationPayoutAccount.payoutsAllowedAfter`, `ExpertPayout.mustPayByDate`, `OrganizationPayout.mustPayByDate`                                            | `dueAt`, `retimeDeadlineAt` (twice), `awaitingUserSinceAt`, `notBeforeAt`, `lockedUntilAt`, `holdUntilAt` (twice), `payoutsAllowedFromAt` (twice), `mustPayByAt` (twice)                                |
| AC-J10 | `ReferralProgramConfig.paused`, `WebhookEvent.processed`, `LedgerReconciliationReport.ok`, `SupportFinancialRecommendation.approved` and `.releaseSeat`, `DigitalProductDownload.streamed`, `ExpertProfile.acceptingRequests`, `Membership.exclusiveEngagement`, `OrganizationInvoice.reverseCharge`, `ExpertTaxInfo.panVerified` and `.gstinVerified`, `TDSRecord.reportedInForm26Q`, `TdsAdjustment.reportedInForm26Q` | `isPaused`, `isProcessed`, `isBalanced`, `isApproved`, `releasesSeat`, `isStreamed`, `isAcceptingRequests`, `isExclusive`, `isReverseCharge`, `isPanVerified`, `isGstinVerified`, `isReportedInForm26Q` |

The indexes that name a renamed column follow it (`@@index([isProcessed])`, `@@index([status, holdUntilAt])`, `@@index([dueAt])`, `@@index([isBalanced, runAt])`, `@@index([isReportedInForm26Q])`). The sidecars follow too: the `WebhookEvent` exclusivity and timestamp CHECKs and its partial index read `"isProcessed"`, the `NotificationOutbox` drain index reads `"notBeforeAt"`, and the `support_recommendation_shape` CHECK reads `"isApproved"`. The CHECK, index and constraint names keep their spelling.

### What did not change, and why

- **`TwoFactor.lockedUntil`** is a Better Auth column; the audit said to leave it. `IdempotencyRecord.lockedUntil` is ours and became `lockedUntilAt`.
- **The `…Enabled` preference flags** are a different convention the audit kept.
- **The GST calculator's `reverseCharge` and the IRP payload's `RegRev`** are the statutory concept, not the stored column: the GST calculator still returns `reverseCharge`, and the invoice writers store it as `isReverseCharge`.
- **Gateway words.** Razorpay's `payout.processed` and `refund.processed` event names and the `processed` payout status map are the vendor's vocabulary.
- **The audit row's `after.ok`** for a ledger reconciliation run is a stored JSON key; the run result and the overview use `isBalanced`.
- **`supplyDate`, `ackDate`** and the other statutory document words stay where the earlier names record said.

### Strings the compiler cannot see

A bulk rename of unambiguous words (`holdUntil`, `dueBy`, `acceptingRequests`, and the rest) went through every source, test and seed file, and then the compiler and the unit suite found what a regular expression cannot: a destructured `approved` that is a local name for a where-clause field, a test helper's own `processed` result key that is not the column, and a Zod schema for the ledger run result. The generic words (`ok`, `approved`, `processed`, `paused`, `streamed`) were renamed only in files that read the owning model, and each file was read before it was changed.

## The owner's calls

The wire keys follow the columns (the audit's "Zod and wire follow"), so the dispute, earnings, payout, expert-intake, case-action and referral-config payloads change in the same pull request; section 6.12 of the ledger lists each. Compiler-atomic: the pull request passes 150 files, which the owner ruled acceptable for a rename the compiler forces; the body groups them and the CodeRabbit round ran in batches of at most 150.

## Deprecated & Superseded Approaches

- **`@map` to keep the old column names**: the baseline database is rebuilt.
- **Renaming only the columns and leaving the wire keys**: a mismatch between a column and the JSON that mirrors it is what the audit set out to remove, and the mobile team changes each key once, from the ledger.
- **Renaming the audit row's stored `ok` key**: rows already carry it and the trace readers match on it.
