---
title: Staff refund limits
type: reference
audience: engineers who add or change a door that refunds
status: live
last-reviewed: 2027-01-01
---

# Staff refund limits

Every STAFF action that sends a refund, or decides one a job sends later, is held to two limits together. `assertBoundedRefund` (`lib/support/money-policy.ts`) refuses one that would pass either, with 403 `ADMIN_REQUIRED` for the per-payment limit and 403 `STAFF_DAILY_LIMIT` for the rolling limit:

| Limit                          | Value                                                    | How it is counted                                                                                                                                                                                                                                       |
| ------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per payment                    | ₹5,000 (500,000 paise, `STAFF_REFUND_PER_PAYMENT_PAISE`) | Everything committed on the payment, whoever decided it, sent or not: `readCommittedRefunds`, below.                                                                                                                                                    |
| Per operator, rolling 24 hours | ₹30,000 (3,000,000 paise, `STAFF_REFUND_ROLLING_PAISE`)  | The larger of `after.movedPaise` and `after.reservedPaise` on that operator's own rows of the actions below (`BOUNDED_REFUND_ACTIONS`), one session counted once; the reservation is written before money can move and cleared only by a known outcome. |

The doors, and what each one counts:

| Door                                                                   | Action                        | Amount                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Support refund approval                                                | `support.refund.review`       | The recommendation's amount.                                                                                                                                                                                                                                                                                                        |
| Waive a member's unpaid extra charge                                   | `support.charge.waive`        | The charge, as the page showed it. No money moves, but we give it up.                                                                                                                                                                                                                                                               |
| Platform cancel                                                        | `appointment.cancel.platform` | What the cancel gives back: on a call or a mentorship, the quote the operator confirmed; on a class or webinar, each seat's own refund from the dialog's quote (`quoteWholeEventRefunds`), so a class part-way through counts only the sessions not held. A booking or seat paid in referral credit counts the credit it gets back. |
| Set an outcome that voids a session                                    | `session.set-outcome`         | What the void can refund, below.                                                                                                                                                                                                                                                                                                    |
| Confirm such an outcome                                                | `session.confirm-outcome`     | The same.                                                                                                                                                                                                                                                                                                                           |
| Cancel one class session for the host                                  | `class.cancel-session`        | Every live paid seat's share of that session.                                                                                                                                                                                                                                                                                       |
| Remove an attendee through the organiser's door (`api/participants/…`) | `appointment.seat.remove`     | What the seat's release owes, judged and logged in the release's own transaction (`lib/backoffice/seat-removal-limit.ts`). The door asks for no reason, so the row says none was given. An admin's removal writes no such row.                                                                                                      |

**What a decision on a session can refund** (`sessionRefundCharges`, `lib/backoffice/session-refund-charges.ts`) is the settling job's own price, counted when staff decide and not when the job sends it:

- A consultation whose expert was absent: the whole balance, sent at once. Any other void of a consultation or webinar: each paid seat's whole balance, which the 14-day job sends if no make-up comes.
- A class session: each live seat's share of it (`sessionOutstandingPaise`), and for a platform outage the share of each seat released after it.
- A mentorship session: what the plan's end would refund for it (`planEndMarker`), less what was already given back towards it. It moves no money while the plan runs, but goes back at the end if it is not taken again, so it counts now. A plan paid in credit counts its whole credit when nothing of it is left standing. A void on a plan the learner has cancelled, ruled an outage or an expert's absence, counts only what the cancel left of its share, as the ruling sends it (`lateOutagePaise`): ₹750 when a ₹1,500 session came back at half.
- Nothing for what the job leaves to a person: a seat still on hold, one paid in credit in a class or webinar, part of a plan paid in credit, or a paid trial its expert did not miss. Nothing either for a session made up already, or a void whose refund an earlier decision started.

**A correction of who lost a session** counts too ([decided](../../booking/30-pay-for-a-session-not-held.md#staff-correct-whose-fault-it-was) by the owner on 29 December 2026). The refund has already run, so the decision moves the expert's or organisation's pay instead, and `sessionLimitCharges` adds that pay in either direction. It is judged against ₹5,000 by itself, with only what the same decision refunds, because nearly every correction follows a refund of the same session. The limit looks at the pay that moves, not at the session's price. For example, a correction moving ₹6,000 of pay needs an admin; one moving ₹4,000 passes and takes ₹4,000 of their ₹30,000. Pay the bank returned moves nothing and counts nothing. Changing the same session again adds to the 24-hour total only what is above their largest earlier decision on it: ₹4,000 and then ₹4,000 back counts ₹4,000.

## What is already committed on a payment

Every door asks one reader (`readCommittedRefunds` in the same file): live refunds and approved support remedies, plus what is decided but not sent, which is an owed refund, the shares of missed sessions the 14-day job still sends, and a plan's end share. `chargeOn` then adds the new refund without counting money twice: a support refund that is not goodwill pays what is owed first, a platform cancel or a seat removal pays everything still due itself, and no sum passes what was paid. For example, on a ₹16,000 class of eight sessions a staff member cancels sessions 3 and 4 (₹2,000 each); a third would take that payment to ₹6,000 and answers `ADMIN_REQUIRED`.

One session is refunded once, so all of a member's decisions on it count as one, at the largest figure: repeating a decision, or changing a cut-short session to expert absent, adds nothing. Turning a void back to held does not give the room back. The refusal comes before anything is written: no outcome, no booking change and no notice. `GET /api/admin/sessions/[occurrenceId]/refund?decision=…` gives the dialogs the amount and the refusal beforehand.

A credit restoration counts at its credit value. A credit-funded payment (one paid with referral credit and no card money) has no cash to refund, so a refund of it restores the credit instead. For the per-payment limit and the rolling limit, the remedy is counted at the credit still in use on that payment (`remedyValuePaise` in `lib/support/case-actions.ts`, using `creditStillUsedPaise`), not at the cash amount, which is nothing on a payment that carried no card money. For example, a staff approval that restores ₹6,000 (600,000 paise) of referral credit is over the ₹5,000 per-payment limit and answers `ADMIN_REQUIRED`.

## A member's own payment for a session past the limit

A refund of a booking that a sponsor organisation (it pays for its members) pays for can also give money back on the card of a member who paid for a session past the limit. That is a payment of its own, so every door above judges it by itself (`chargesWithMembers`): what it already gave back, what is owed on it, and the new part. The sponsor's payment keeps its own count. The rolling limit takes both amounts.

| A staff member                                                  | Sponsor gets | Member gets | Answer           |
| --------------------------------------------------------------- | ------------ | ----------- | ---------------- |
| takes one unheld session off a mentorship                       | ₹540.00      | ₹3,354.00   | Sent             |
| takes two off, both past the limit and on one member payment    | ₹1,080.00    | ₹6,708.00   | `ADMIN_REQUIRED` |
| rules one missed, after ₹1,677.00 went back on the same payment | ₹540.00      | ₹3,354.00   | `ADMIN_REQUIRED` |

In the last row ₹1,677.00 and ₹3,354.00 come to ₹5,031.00. The refund review dialog names the member's part and says why it cannot be sent. An admin's **Issue refund** dialog names it for the amount typed, priced by the same function (`quoteBesideRefund`); there it is shown, not confirmed.

On [a booking its member pays whole](../50-b2b/06-unpaid-member-charges.md#a-booking-its-member-pays-whole) the sponsor paid ₹0.00, so only the member's payment is judged, and the amount support or an admin types is the member's money. Example: half of ₹1,319.24 takes back half of the expert's pay, our fee and the GST; before the member has paid, the door answers `MEMBER_NOT_PAID`.
The approval confirms that part too: once the member's figure moved it answers `PREVIEW_CHANGED`, and the count takes what the approval accepted.

## The price is checked again before it is written

An admin takes neither lock below, so the money can change after a staff decision is priced. Set outcome and the class-session cancel read the price again in their own transaction, before anything is written, and answer 409 `DECISION_PRICE_CHANGED` when it is not exactly what the limit judged, more or less. Nothing changes and the reservation is cleared. For example, a session stands as cut short and staff set cut short again, which moves nothing. Before it saves, an admin rules a platform problem, so the same click would now move ₹6,000 back: it is refused, and staff see the session as it is now.

## Two locks, from the check to the stored decision

`lockStaffRefunds` takes two Redis locks before the price is read: the staff member's own, so their parallel actions cannot pass the rolling limit together, and the booking's (`staff-refund-booking:<appointmentId>`), so two members deciding on one payment cannot pass the per-payment limit together. Every door above takes both, so the second one reads what the first stored. The waiver is the exception: its second lock is on the charge (`overageEventId`), because it gives up that charge and refunds no payment of the booking. A taken lock is refused at once, with 409 `STAFF_REFUND_IN_PROGRESS` or `BOOKING_REFUND_IN_PROGRESS`, and never waited for; both come before the appointment lock and every row lock, so they add no deadlock.

| Outcome                                            | Locks                                                  | Reservation                        |
| -------------------------------------------------- | ------------------------------------------------------ | ---------------------------------- |
| The door succeeded                                 | Freed once its audit row is final                      | Stays, or becomes the moved amount |
| A typed refusal, decided before anything committed | Freed at once                                          | Cleared                            |
| Unknown: a 5xx or an unexpected error              | Kept to their 120 seconds (`STAFF_REFUND_LOCK_TTL_MS`) | Stays counted                      |

A gateway door writes its reservation first, on a `REQUESTED` row. If the refund goes through but that last audit write fails, the locks are freed and the row stays `REQUESTED`, so its reservation keeps counting. Confirm outcome and the seat removal write theirs in the transaction that decides, and free the locks if it rolls back. A booking lock that was never taken (503 `BookingLockUnavailableError`) also frees both locks and clears the reservation, because nothing was committed.

An admin is not capped, and may execute a remedy they recommended themselves. For example, a STAFF operator refunded ₹3,000 (300,000 paise) on one payment for a service complaint on Mon 19 Oct 2026 at 11:00 IST. A further ₹2,500 on the same payment would total ₹5,500, so the staff execute attempt answers `ADMIN_REQUIRED` and an admin sends it. A service complaint (`SupportCase`) is not a dispute: it ends in a `SupportFinancialRecommendation` that an operator decides and that then goes through `refundBookingPayment`; see [service complaints and remedies](../30-refunds-disputes/03-service-complaints-and-remedies.md). The refund review dialog shows a staff reviewer what is left of the rolling limit, read from those same ops-log rows by `staffRefundRoomPaise` in `lib/support/money-policy.ts`, the figure `assertBoundedRefund` refuses above. When a cash refund is larger than that figure, or would take the payment past the per-payment limit, the dialog says so with the limit's amount, tells the reviewer to ask an admin to send it, and keeps its confirm button off (`ReviewDialog` in `components/support/resolution/FinancialPanel.tsx`). A credit restoration counts its credit value, which the preview does not carry, so the dialog cannot hold it: the approval's own refusal names the limit instead.

## Where in code

- `lib/support/money-policy.ts`: the two limits, the rolling total and the staff lock; `lib/support/staff-refund-limits.ts`: the figures and the counted actions.
- `lib/backoffice/session-refund-charges.ts`: what a session decision can refund, and what is committed on a payment.
- `lib/backoffice/session-refund-limit.ts`, `staff-refund-reservation.ts` and `seat-removal-limit.ts`: the lock, the check and the reservation around each door.
- `lib/booking/platform-cancel.ts`: what a platform cancel gives back, per payment.
- Tests: `__tests__/db/enterprise/member-part-staff-limit.db.test.ts`, `__tests__/db/backoffice/staff-session-refund-limit.db.test.ts`, `__tests__/db/backoffice/staff-platform-cancel-limit.db.test.ts`, `__tests__/db/backoffice/staff-refund-one-payment.db.test.ts`, `__tests__/db/booking/staff-seat-removal-limit.db.test.ts`, `__tests__/backoffice/support-money-doors.test.ts`.

## Deprecated & Superseded Approaches

- **Limits on support refunds and platform cancels only.** A staff member could void a session, cancel a class session or remove an attendee whatever it refunded, because the refund was sent by the no-show claim, the 14-day job or the seat's release and never priced against the limits.
- **A platform cancel counted at each seat's whole balance.** A class part-way through was refused or counted at what its learners had paid, not at what the cancel refunds, and a booking paid in referral credit counted as nothing, so staff could give back any amount of credit by cancelling it.
