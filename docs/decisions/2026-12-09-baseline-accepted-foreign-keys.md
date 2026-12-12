# ADR: The cutover baseline foreign keys and Restrict relations

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`); this record covers the foreign-key part of `docs/prisma/06-baseline-accepted-items.md` that the baseline branch now carries (AC-F2, AC-F4 and the payment-hub part of AC-F3) and the part it deliberately leaves open.
- **Date**: 2026-12-09
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md` (AC-F); `docs/decisions/2026-12-08-delete-rules-and-plan-faq-check.md`; tracker #3265

## Context

The database is rebuilt at the cutover, so no entry carries a backfill. A foreign key turns a "this id should exist" convention into a database refusal; a `Restrict` relation turns "a hard delete here would erase history" into one too. The cost is every code path that deleted the parent while the children cascaded or were cleared: each now has to refuse, or take the scrub or soft-delete path, before it reaches the key.

## Decisions

| Entry         | Now                                                                                                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-F2a        | `OrganizationEarnings.releasedFromPayoutId` names an `OrganizationPayout` (`Restrict`), like its expert twin's intent.                                                                                                                      |
| AC-F2b        | `ParkedCapture.paymentId` names a `Payment` (`Restrict`).                                                                                                                                                                                   |
| AC-F2c        | `OrgWorkspaceProfile.defaultLandingOrganizationId` names an `Organization` (`SetNull`): a deleted organisation leaves no landing target.                                                                                                    |
| AC-F2d        | `OpsActionProposal.executedOpsActionLogId` (unique) names an `OpsActionLog` (`Restrict`).                                                                                                                                                   |
| AC-F2e        | `ModerationReport.assignedToId` names a `User` (`SetNull`), as `SupportCase.assignedToId` does. The staff PATCH builds its update with the unchecked input type, since the scalar left the checked one.                                     |
| AC-F3 (hub)   | `PaymentLeg.payment`, `ReferralCreditUsage.credit` and `.payment`, `ExpertCustomerRelationship.firstPayment`, and `Payment`'s `organizationId`, `hostOrganizationId` and `billingAccountId` are `Restrict` (the last three were `SetNull`). |
| AC-F4a to F4d | `Referral.referredUser`, `ExpertFeeWaiver.referral`, the four booking-to-plan relations and `Consultation.requestedBy` and `Mentorship.requestedBy` are `Restrict` (were `Cascade`).                                                        |

### What each restricted parent now does first

- **A user's hard delete** (`evaluateUserDeletionEligibility`) counts the user's consultation and mentorship requests, the referral that brought them, and every booking on the plans of their expert profile (the delete cascades user, profile, plans), beside the history it already counted. Any of them sends the account down the scrub path, so the delete never reaches the key.
- **A learner profile delete** refuses a profile that ever made a request, paid or not, with a 409 `BOOKING_HISTORY_BLOCKS_DELETE`, as it already refused a profile with payments.
- **An expert profile delete** treats a booking on any of the expert's plans like money history: the profile is soft-deleted and its plans stay, instead of the plans being deleted out from under the booking. A booking made after the count makes the key refuse the plan delete; the route answers 409 `BOOKING_HISTORY_BLOCKS_DELETE` with nothing deleted, and the retry takes the soft-delete path.
- **The unverified-user purge** (`unverifiedUserPurgeWhere`) skips a user a referral names, as the user deletion gate does, so the referral's key never fails the purge.
- **An organisation delete** counts payments tagged with the organisation (either key) as settled history, so a shell organisation that was ever tagged is soft-deleted.
- **A plan delete** was already refused by the `UNTOUCHED_*` predicate on its `deleteMany`; the key is the backstop.

`OrganizationEarnings.releasedFromPayoutId` and `OrgWorkspaceProfile.defaultLandingOrganizationId` carry an index, so the payout lookup and the organisation delete's `SetNull` do not scan the child table.

### Left open: the user-hub half of AC-F3

`ReferralCredit.user`, `DpdpGrievance.user`, `ModerationReport.reportedBy` and `.targetUser`, `SupportCase.requester` and `.submitter`, `ExpertCustomerRelationship.expertProfile` and `.buyer`, and `DigitalProductPurchase.buyer` are still `Cascade` from `User`. Each needs the same audit of the erasure and user-delete paths (`scrubUser`, `purge-unverified-users`, the DPDP queue) before it can restrict, and the support and moderation ones overlap the gate work of the delete-rules record. They are the next foreign-key pull request.

### Left open: the 24-column soft-id batch (AC-F1)

The list in the spec is 24 columns, not the 25 the audit counted. A fresh scan of the schema finds 150 `String ...Id` columns with no relation; the 24 and the five of AC-F2 are the ones the audit classified as ours. The batch itself changes about 30 columns and the order seeds write them in, which only a seed run on a rebuilt database proves, so it is its own pull request.

Six more columns looked like ours and were in no class: `CreditNote.refundId`, `.disputeId`, `.overageEventId`, `.voidedInvoiceId` and `ConsumerCreditNote.refundId`, `.disputeId`. The owner decided on 9 December to add them to the batch as `Restrict`, and they are built here: a credit note names its real trigger, and the trigger cannot be deleted. Rejected: leaving them soft with a comment, and `SetNull`.

One writer did not fit: a gateway refund of an organisation invoice the organisation paid directly. Such an invoice has no `Payment` row, and a `Refund` row needs one, so there is no local refund for `CreditNote.refundId` to name; the webhook had been storing Razorpay's `rfnd_…` id there, which the key refuses. That trigger now has its own column, `CreditNote.gatewayRefundId` (unique), the same shape as `ParkedCaptureRefund.gatewayRefundId`, the other refund with no `Payment` behind it. `refundId` is left null for it, and the `credit_note_trigger_xor` CHECK counts the new column as a fifth trigger, so a note still has exactly one. Idempotency is unchanged: the `invoice-refund:<gateway refund id>` journal key is probed first, and the unique column keeps one note per gateway refund. Rejected: creating a `Refund` row for the invoice, which would need a synthetic `Payment` the booking money paths would then read as a booking payment.

Two delete paths met the new keys and now order or refuse first:

- **Audit retention** (`scripts/cleanup/prune-audit-logs.ts`) deletes expired `OpsActionProposal` rows before the `OpsActionLog` rows, and skips a log a retained proposal still names, so one referenced log no longer fails the whole page.
- **A learner profile delete** answers 409 `BOOKING_HISTORY_BLOCKS_DELETE` both when the count finds a request and when a request committed after the count makes the key refuse the delete.

A refusal by a `Restrict` relation is SQLSTATE 23001 on some Postgres versions and 23503 on others, so `isForeignKeyViolation` accepts both.

## The owner's calls (9 December 2026)

| Call                                                                                                                                                   | Decision                                                                     | Rejected alternative                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | -------------------------------------------------- |
| The user-hub half of AC-F3 (ReferralCredit, DpdpGrievance, ModerationReport, SupportCase, ExpertCustomerRelationship and DigitalProductPurchase users) | A follow-up pull request after the user-delete and erasure paths are audited | Folding it into this pull request                  |
| An expert with only unpaid bookings                                                                                                                    | The profile is soft-deleted and its plans stay                               | Refusing the delete until the bookings are cleared |
| The six credit-note columns                                                                                                                            | `Restrict` foreign keys, in this pull request                                | Soft with a comment; `SetNull`                     |
| The invoice-direct gateway refund (no local `Refund`)                                                                                                  | Its own `CreditNote.gatewayRefundId` column; `refundId` stays null           | A `Refund` row on a synthetic `Payment`            |

## Deprecated & Superseded Approaches

- **A delete gate that exists in JavaScript only** (`Consultation.requestedBy`, `Referral.referredUser`): the key is now the backstop and the gate counts the same rows, so a missed path is a 23503 refusal, not erased history.
- **`SetNull` on a payment's organisation keys**: a payment keeps the organisation that sponsored or hosted it; erasing the tag erased who was owed.
- **Deleting plans with the expert profile when only money was counted**: a request without a payment now counts as history too.
- **A gateway refund id in `CreditNote.refundId`**: the column names a local `Refund` row now, so the invoice-direct refund keys on `gatewayRefundId`.
