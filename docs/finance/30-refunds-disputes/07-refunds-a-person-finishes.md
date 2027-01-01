---
title: Refunds a person finishes
type: explanation
audience: engineers changing refund sending, and operators who pay a refund by bank
status: live
last-reviewed: 2027-01-01
---

# Refunds a person finishes

Most refunds need nobody. Razorpay can also refuse one, or hold it without an end. This page says when such a refund reaches a person, what they do, and what the payer reads. It holds for an individual buyer, and for the card part that a member of a sponsor or hybrid organisation paid. A part the organisation paid goes back to its wallet, invoice or licence, and never to a bank account.

| What happens                                                     | When a person has it               | What they do                                       |
| ---------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------- |
| Razorpay refuses the refund                                      | After 3 tries, about 5 hours       | Press Issue refund, or pay it by bank              |
| The payment is over six months old                               | After 1 try                        | Pay it by bank                                     |
| The refund is still pending                                      | After 7 working days               | Open a ticket with Razorpay. Pay nothing meanwhile |
| Razorpay answers with a status we don't know, such as "reversed" | At the next run (every 15 minutes) | The same ticket                                    |

Both lists are on the Refunds page, under "Needs you". A slow refund is also in the Stuck tab.

## Why one instant try

Razorpay refuses a normal refund of a payment over six months old, and its [errors page](https://razorpay.com/docs/payments/refunds/errors/) says to try an instant one. So the one request for such a payment goes out with `speed: "optimum"`, which tries instant and [falls back to normal](https://razorpay.com/docs/api/refunds/create-instant/). If that is refused too, no later try can work, and all three tries are spent at once (`REFUND_TOO_OLD`). A refusal for lack of balance is not such an answer: the usual tries go on.

An accepted instant refund can still fail later, and the webhook or `reconcile-refunds` hears of it. That ends the tries too. Razorpay's small fee for an instant refund is booked from the settlement report, as a payment's fee is.

## Paying by bank

The payer must ask for it, and the account or UPI ID must be in their own name: the money may go back another way only at the payer's request. The administrator asks them, pays within 5 working days, and presses **I sent it** with the bank reference, the date and a reason (`POST /api/admin/refunds/by-bank`). We store the reference, the amount and the date. We never store the account or the UPI ID.

The record does in one transaction what a Razorpay refund does: it settles the owed refund, reverses the expert's pay, the journal and the tax document, and decides the seat. The journal credits `CASH`, not `GATEWAY_CLEARING`, because the money left our own bank account. The refund's id is `bank_` and the reference, so one transfer counts once.

The door refuses when:

| Code                        | Why                                                                      |
| --------------------------- | ------------------------------------------------------------------------ |
| `REFUND_STILL_PENDING`      | A refund of this payment is on its way, so the payer could be paid twice |
| `RAZORPAY_STILL_TRYING`     | A try is left                                                            |
| `REFUND_BLOCKED_BY_DISPUTE` | The payer's bank is deciding and may return the money itself             |
| `AMOUNT_CHANGED`            | The amount is not what is owed now                                       |
| `REFERENCE_REUSED`          | This reference is recorded for another refund or amount                  |
| `NOTHING_TO_SEND`           | Nothing is owed. Sending the same record again answers `replayed`        |
| `NOT_PAID_BY_CARD`          | No card or UPI paid for it                                               |

**Example.** Priya paid ₹4,000 on 10 June for a mentorship of four sessions. One session was held when the expert leaves in January, so ₹3,000 is owed. Razorpay refuses the instant refund. Priya reads that we will ask for a bank account or UPI ID in her own name. She sends her UPI ID, the administrator pays ₹3,000 and records the reference, and Priya reads that the money was sent, with that reference.

## A slow refund

Razorpay promises 5 to 7 working days. Working days are Monday to Friday in India; bank holidays are not counted out, so a person may hear a day early. The list shows what the ticket needs: the payment id, the refund id, and the bank's reference once Razorpay gives one. The job reports each slow refund once. The row stays `PENDING` until Razorpay says processed or failed; a failed one then goes the way of a refused one.

## More refunded than is left

Razorpay can report a refund for more than is left on the payment, for example one made in its dashboard after we paid by bank. Only what is left is booked, and the rest is reported once for a person. If ₹1,000 is left and ₹2,500 arrives, ₹1,000 is booked and the finding says ₹1,500.

## Where in code

- `lib/payments/refund-window.ts`, `lib/payments/operations/owed-refund-failure.ts`: when no try can work.
- `lib/payments/operations/bank-refund.ts`, `app/api/admin/refunds/by-bank/route.ts`: the bank record.
- `lib/backoffice/slow-refunds.ts`, `scripts/refunds/reconcile-pending-refunds.ts`: slow refunds.

Tests: `__tests__/db/booking/refund-paid-by-bank.db.test.ts`, `slow-refund-reaches-a-person.db.test.ts` and `refund-twice-guards.db.test.ts`.
