---
title: Staff refund limits
type: reference
audience: engineers who add or change a door that refunds
status: live
last-reviewed: 2026-12-26
---

# Staff refund limits

Every STAFF action that sends a refund, or decides one a job sends later, is held to two limits together. `assertBoundedRefund` (`lib/support/money-policy.ts`) refuses one that would pass either, with 403 `ADMIN_REQUIRED` for the per-payment limit and 403 `STAFF_DAILY_LIMIT` for the rolling limit:

| Limit                          | Value                                                    | How it is counted                                                                                                                                                                                                                                       |
| ------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per payment                    | ₹5,000 (500,000 paise, `STAFF_REFUND_PER_PAYMENT_PAISE`) | Every live refund on the payment (pending or succeeded, whichever door made it) plus every approved support remedy on it.                                                                                                                               |
| Per operator, rolling 24 hours | ₹30,000 (3,000,000 paise, `STAFF_REFUND_ROLLING_PAISE`)  | The larger of `after.movedPaise` and `after.reservedPaise` on that operator's own rows of the actions below (`BOUNDED_REFUND_ACTIONS`), one session counted once; the reservation is written before money can move and cleared only by a known outcome. |

The doors, and what each one counts:

| Door                                                                   | Action                        | Amount                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Support refund approval                                                | `support.refund.review`       | The recommendation's amount.                                                                                                                                                                                                   |
| Platform cancel                                                        | `appointment.cancel.platform` | The quote the operator confirmed; for a class or webinar, every seat's whole balance.                                                                                                                                          |
| Set an outcome that voids a session                                    | `session.set-outcome`         | What the void can refund, below.                                                                                                                                                                                               |
| Confirm such an outcome                                                | `session.confirm-outcome`     | The same.                                                                                                                                                                                                                      |
| Cancel one class session for the host                                  | `class.cancel-session`        | Every live paid seat's share of that session.                                                                                                                                                                                  |
| Remove an attendee through the organiser's door (`api/participants/…`) | `appointment.seat.remove`     | What the seat's release owes, judged and logged in the release's own transaction (`lib/backoffice/seat-removal-limit.ts`). The door asks for no reason, so the row says none was given. An admin's removal writes no such row. |

**What a decision on a session can refund** (`sessionRefundCharges`, `lib/backoffice/session-refund-charges.ts`) is the settling job's own price, counted when staff decide and not when the job sends it:

- A consultation whose expert was absent: the whole balance, sent at once. Any other void of a consultation or webinar: each paid seat's whole balance, which the 14-day job sends if no make-up comes.
- A class session: each live seat's share of it (`sessionOutstandingPaise`), and for a platform outage the share of each seat released after it.
- A mentorship session: one session's share of the plan. It moves no money while the plan runs, but goes back at the plan's end if it is not taken again, so it counts now.
- Nothing for a seat the job leaves to a person (still on hold, or paid in credit in a class or webinar), a paid trial, a session made up already, or a void whose refund an earlier decision started.

For the per-payment limit these three doors also count what other sessions of the booking are already due back on that payment and has not been sent, never more than was paid. For example, on a ₹16,000 class of eight sessions a staff member cancels sessions 3 and 4 (₹2,000 each); a third would take that payment to ₹6,000 and answers `ADMIN_REQUIRED`.

One session is refunded once, so all of a member's decisions on it count as one, at the largest figure: repeating a decision, or changing a cut-short session to expert absent, adds nothing. Turning a void back to held does not give the room back. The refusal comes before anything is written: no outcome, no booking change and no notice. `GET /api/admin/sessions/[occurrenceId]/refund?decision=…` gives the dialogs the amount and the refusal beforehand.

A credit restoration counts at its credit value. A credit-funded payment (one paid with referral credit and no card money) has no cash to refund, so a refund of it restores the credit instead. For the per-payment limit and the rolling limit, the remedy is counted at the credit still in use on that payment (`remedyValuePaise` in `lib/support/case-actions.ts`, using `creditStillUsedPaise`), not at the cash amount, which is nothing on a payment that carried no card money. For example, a staff approval that restores ₹6,000 (600,000 paise) of referral credit is over the ₹5,000 per-payment limit and answers `ADMIN_REQUIRED`.

The staff lock (`lockStaffRefunds`, one refund in flight per staff member) is released by the support refund door only when the outcome is a refusal decided before money could move (a typed 4xx). Any other outcome, including a 5xx or an unexpected error, keeps the lock to its time-to-live (120 seconds, `STAFF_REFUND_LOCK_TTL_MS`), so a refund whose result is unknown cannot be followed by a second refund that the rolling limit has not yet counted. The platform cancel door and the session doors behave the same way. Confirm outcome and the seat removal write their reservation in the transaction that decides, so nothing they commit goes uncounted.

An admin is not capped, and may execute a remedy they recommended themselves. For example, a STAFF operator refunded ₹3,000 (300,000 paise) on one payment for a service complaint on Mon 19 Oct 2026 at 11:00 IST. A further ₹2,500 on the same payment would total ₹5,500, so the staff execute attempt answers `ADMIN_REQUIRED` and an admin sends it. A service complaint (`SupportCase`) is not a dispute: it ends in a `SupportFinancialRecommendation` that an operator decides and that then goes through `refundBookingPayment`; see [service complaints and remedies](../30-refunds-disputes/03-service-complaints-and-remedies.md). The refund review dialog shows a staff reviewer what is left of the rolling limit, read from those same ops-log rows by `staffRefundRoomPaise` in `lib/support/money-policy.ts`, the figure `assertBoundedRefund` refuses above. When a cash refund is larger than that figure, or would take the payment past the per-payment limit, the dialog says so with the limit's amount, tells the reviewer to ask an admin to send it, and keeps its confirm button off (`ReviewDialog` in `components/support/resolution/FinancialPanel.tsx`). A credit restoration counts its credit value, which the preview does not carry, so the dialog cannot hold it: the approval's own refusal names the limit instead.

## Where in code

- `lib/support/money-policy.ts`: the two limits, the rolling total and the staff lock; `lib/support/staff-refund-limits.ts`: the figures and the counted actions.
- `lib/backoffice/session-refund-charges.ts`: what a session decision can refund.
- `lib/backoffice/session-refund-limit.ts`, `staff-refund-reservation.ts` and `seat-removal-limit.ts`: the lock, the check and the reservation around each door.
- Tests: `__tests__/db/backoffice/staff-session-refund-limit.db.test.ts`, `__tests__/db/booking/staff-seat-removal-limit.db.test.ts`, `__tests__/backoffice/support-money-doors.test.ts`.

## Deprecated & Superseded Approaches

- **Limits on support refunds and platform cancels only.** A staff member could void a session, cancel a class session or remove an attendee whatever it refunded, because the refund was sent by the no-show claim, the 14-day job or the seat's release and never priced against the limits.
