---
title: Service complaints and remedies
type: explanation
audience: support staff, finance operators and engineers touching case-driven refunds or holds
status: live
last-reviewed: 2026-12-24
---

# Service complaints and remedies

A service complaint is a `SupportCase` about a booking. It is not a chargeback and moves no money by itself. Money enters at two seams: a recommended refund, reviewed and then sent through the ordinary refund door, and a freeze on the payee's unpaid earnings while the case is worked. Queues, deadlines, evidence, decisions and appeals are in [the support docs](../../support/README.md).

## 1. The refund seam

A recommendation moves nothing; look for the point where the money leaves.

```mermaid
sequenceDiagram
  accTitle: A support refund
  accDescr: Staff recommend a refund. An operator reviews it behind a fresh session, limits and a claim on the decision, then the refund runs under a key naming the recommendation.
  participant S as Staff
  participant C as SupportCase
  participant R as Reviewer
  participant D as Review door
  participant RF as refundBookingPayment
  S->>C: recommend: payment, paise, reason
  R->>D: approve, with the refundable figure seen
  D->>D: fresh session, gate, rate limit, staff caps
  D->>C: claim the decision (compare-and-set on decidedAt)
  D->>RF: key case-recommendation:id
  RF-->>C: refund linked to the recommendation
```

**Recommending** (`RECOMMEND_REFUND`, `lib/support/case-actions.ts`) records a `SupportFinancialRecommendation` for one payment on the case: amount in paise, reason, and whether to release the seat. It is refused when the refund door would refuse (nothing left, a free seat, a live dispute), and there is one undecided recommendation per payment. A credit-funded payment must ask to release the seat (`SEAT_RELEASE_REQUIRED`), because credit returns the whole booking. A plan refund by amount also asks what it is for ([why](04-released-seats-and-owed-refunds.md#a-hand-refund-settles-the-owed-refund)).

**Reviewing** (`REVIEW_REFUND` through `reviewSupportRefundDoor`) needs a session re-confirmed in the last 15 minutes and writes an `OpsActionLog` row. Approval also needs the maintenance gate open, the money rate limit, the refundable figure the reviewer saw (else `PREVIEW_CHANGED`), a payment with no live chargeback, and the typed `REFUND` at ₹10,000.00 or more. An administrator may review their own recommendation.

**Staff limits** (`assertBoundedRefund`, `lib/support/money-policy.ts`): staff send at most ₹5,000.00 (500,000 paise) per payment, counting every live refund and approved remedy on it, and at most ₹30,000.00 (3,000,000 paise) per staff member in 24 hours, summed from their own ops-log rows of every door that refunds. A credit payment counts at the credit it restores. Only an administrator goes above, and no amount waits for a second one ([admin money doors](../70-operations/02-admin-money-doors.md)). While a staff approval runs, a per-person lock and a reservation on the audit row count it against the limit. A refusal decided before money moved releases both; any other failure keeps them, the lock for 120 seconds, so an unknown refund cannot be followed by another.

**Executing** calls `refundBookingPayment` with `case-recommendation:<id>`, so the `Refund` is born linked to the recommendation and a retry resumes it. It settles any owed refund like other operator refunds. If it failed or never started, the decider retries the same approval, or an administrator voids it (`support.recommendation.void`, only when the refund failed or has not started within 15 minutes). If a webhook row for the same gateway refund wins the race, the recommendation moves to that row first ([refunds](01-refunds.md#3-the-two-phase-gateway-refund)).

**Deciding the case** releases its holds, so a decision is refused while a recommendation awaits review (`RECOMMENDATION_OPEN`).

## 2. The hold seam

A hold is an `EarningsHold` of reason `SUPPORT_CASE` whose source is the case. The case's timeline owns the intent: the latest `HOLD_APPLIED` or `HOLD_RELEASED` event for a payment says whether the case still holds it, so earnings written later for a held payment are frozen too. A hold on a member's own payment beside a booking freezes the booking's pay. When one case holds both payments, that pay is free once both are let go.

- **Applying** (`support.hold.apply`, `supportHolds.manage`, fresh session, maintenance gate) first cancels any payout holding the earnings whose request to the bank has not started ([the rule](05-one-refund-per-obligation.md#money-owed-back-stops-a-payout-not-yet-sent)), refuses with `PAYOUT_IN_FLIGHT` if one went to the bank or may have, then freezes `PENDING`, `PENDING_TRUST`, `READY` and `HELD` earnings.
- **Releasing** one payment (`support.hold.release`) takes the same checks.
- **Closing a case** releases all its holds only with a fresh session (`REAUTH_REQUIRED` otherwise), an open maintenance gate and no open recommendation, and logs `support.case.release-holds`. Resolving a problem does the same for its open incidents, and an incident stays open under a code when it cannot (`HOLD_AFTER_PROBLEM_RESOLVED`, `RECOMMENDATION_OPEN` or closed money doors).

A support release clears only its own reason, never a `DISPUTE`, `MODERATION`, `OPERATOR` or `OVERAGE` hold, and cancels no refund. It cannot recall money already sent.

**Example.** On Friday 15 January 2027 Charlotte Brown says Hannah Anderson's session of Thursday never happened; she paid ₹1,180.00 (118,000 paise). Maria Brown (staff) holds the payment at 10:05 IST, freezing Hannah's ₹800.00 earning, and recommends ₹590.00. Olivia Brown (administrator) reviews at 10:40 IST with a fresh session, sees ₹1,180.00 refundable and approves. The refund takes ₹400.00 off Hannah's earning, ₹90.00 off GST and ₹100.00 off the fee. Maria resolves the case; having not re-confirmed for 15 minutes she is asked to (`REAUTH_REQUIRED`), then the hold releases and Hannah's remaining ₹400.00 matures if nothing else holds it.

## 3. Invariants

| Rule                                                  | Enforcer                                                                      | Test                                                   |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------ |
| One undecided recommendation per payment              | `support_recommendation_one_open_per_payment`; `support_recommendation_shape` | database                                               |
| A decision is made once                               | compare-and-set on `decidedAt`                                                | `__tests__/support/case-refund-approval.test.tsx`      |
| One refund per recommendation                         | `Refund.dedupeKey` `case-recommendation:<id>`                                 | `__tests__/payments/refund-placeholder-retire.test.ts` |
| Staff cannot pass their limits                        | `assertBoundedRefund` under `lockStaffRefunds`                                | `__tests__/support/case-money-hardening.test.ts`       |
| A case releases no hold around an open recommendation | `holdReleaseRefusalTx`                                                        | `__tests__/support/case-hold-lifecycle.test.ts`        |

## Where in code

- `lib/support/case-actions.ts`, `refund-door.ts`, `case-doors.ts`: actions and audited doors.
- `lib/support/money-policy.ts`, `staff-refund-limits.ts`: the limits.
- `lib/support/case-holds.ts`, `case-service.ts`, `problem-cascade.ts`; `lib/payments/payouts/earnings-holds.ts`.

## Related

[Refunds](01-refunds.md), [chargebacks](02-chargebacks.md), [earnings lifecycle](../40-payouts/02-earnings-lifecycle.md) for hold reasons, [support money remedies](../../support/05-money-remedies.md).

## Deprecated & Superseded Approaches

Delete any code that treats a `SupportCase` as a `Dispute`, requires an administrator to approve every support refund, releases holds as a side effect of closing a case with no checks, or sums the staff limit from remedies alone.
