---
title: Charges we give up
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2027-01-01
---

# Charges we give up

What happens to an extra charge a member has not paid when our team refunds the booking or lets them off it? It ends, and nobody else gets it. The charge is the member's part of a session past their sponsor's limit ([unpaid member charges](06-unpaid-member-charges.md)); the sponsor is the organisation that pays for its members, and a hybrid is one too.

**Decided** 1 January 2027 by the owner. **Enforced by** `reverseBookingUtilization` (`lib/api/organizations/program-helpers.ts`), `returnWholeCharges` (`lib/payments/billing/member-charge-return.ts`) and `waiveMemberCharge` (`lib/payments/operations/waive-member-charge.ts`).

A member owes ₹3,354.00 by card and has not paid, and our team gives the booking up. Then nobody owes it: the member is not asked, the sponsor is not billed, neither job moves it, and money that still arrives goes back in full.

| What our team does                                           | The ₹3,354.00                                                                                   | The booking and the expert's pay |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------- |
| Refunds the whole booking, from a case or the payment's page | Written off with it                                                                             | Given back                       |
| Gives all of its price as goodwill                           | Written off with it                                                                             | The expert keeps what was earned |
| Refunds a part                                               | Still owed ([a single session's share](06-unpaid-member-charges.md#a-booking-refunded-in-part)) | That part given back             |
| **Waives** the charge on a support case                      | Waived                                                                                          | Both stand                       |

- **The record** is the charge itself: `REVERSED`, dated in `reversedAt`, with why in `chargeFailureReason` (`WRITTEN_OFF` or `WAIVED`, `lib/payments/billing/overage-transitions.ts`). A waiver also has a row in the staff log. Any other door that gives the whole booking back (the expert, our team, a ban) writes the same record.
- **Who bears it.** We do. The booking's journal already took the member's part from `DISCOUNT`, so no new line is posted. A base that had gone back to the sponsor comes off it again, as when [a member pays late](06-unpaid-member-charges.md#a-late-payment-whose-webhook-was-lost): its booking, its wallet, or a credit note on the invoice that bills it. That note carries no GST. So where the member was to pay the whole price, the GST in it stays on the sponsor's invoice (₹180.00 of ₹1,180.00), and an `OVERAGE_ACCRUAL_INVOICED` event names it for an administrator.
- **After a waiver the booking goes on as if the member had paid.** If its sessions are given back later, the sponsor gets its own part and the member nothing. The session still counts as past the limit.
- **Goodwill may have returned the base to the sponsor already.** The charge then closes (`WAIVED_AFTER_REFUND`) and nothing more comes off the sponsor.
- **The member is told once**, in the app: "You no longer need to pay ₹3,354.00".
- Support waives within [the staff refund limits](../70-operations/08-staff-refund-limits.md): ₹5,000.00 for one charge.

## Where in code

| Concern                        | File                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Writing it off with its refund | `lib/api/organizations/program-helpers.ts`, `lib/payments/billing/member-charge-return.ts`                               |
| Waiving it                     | `lib/payments/operations/waive-member-charge.ts`, `lib/support/waive-charge-door.ts`, `lib/support/case-charges.ts`      |
| A waived session at the close  | `lib/payments/billing/plan-payers-read.ts`, `lib/payments/billing/removed-sessions.ts`                                   |
| Tests                          | `__tests__/db/enterprise/unpaid-charge-written-off.db.test.ts`, `__tests__/db/enterprise/waive-member-charge.db.test.ts` |

## Deprecated & Superseded Approaches

- Closing an unpaid charge with its booking without a date or a reason, or with "Its sessions were never held".
- Telling support to cancel the whole booking because nothing could end the charge alone.
