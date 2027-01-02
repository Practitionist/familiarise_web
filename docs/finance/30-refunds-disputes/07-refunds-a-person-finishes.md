---
title: Refunds a person finishes
type: explanation
audience: engineers changing refund sending, and operators who pay a refund by bank
status: live
last-reviewed: 2027-01-01
---

# Refunds a person finishes

Most refunds need nobody. Razorpay can also refuse one, or hold it without an end. This page says when such a refund reaches a person, what they do, and what the payer reads. It holds for an individual buyer, and for the card part that a member of a sponsor or hybrid organisation paid. A part the organisation paid goes back to its wallet, invoice or licence, and never to a bank account.

```mermaid
flowchart TD
  accTitle: What happens to a refund Razorpay does not send
  accDescr: A refused owed refund is tried again until no try is left. A refused or failed refund with no try left is paid by a person. A refund that stays pending for 7 working days, or has an unknown status, gets a ticket and no bank payment.
  A["We ask Razorpay for a refund"] --> B{"Its answer"}
  B -->|"sent"| C["Done"]
  B -->|"refused, or it failed later"| D{"Can another try work?"}
  D -->|"yes, an owed refund"| E["Try again: 3 in all, about 5 hours"]
  E --> B
  D -->|"no try is left"| F["The payer is told, and a person has it"]
  F --> G["Issue refund, or pay by bank and press I sent it"]
  B -->|"pending"| H{"Over 7 working days?"}
  H -->|"no"| I["Wait"]
  H -->|"yes"| J["A ticket with Razorpay. Pay nothing by bank"]
  B -->|"a status we don't know"| J
```

| What happens                                                         | When a person has it                                     | What they do                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------- |
| Razorpay refuses the refund                                          | After 3 tries, about 5 hours                             | Press Issue refund, or pay it by bank              |
| The payment is over six months old, and Razorpay says no or fails it | After 1 try; a refusal for low balance keeps its 3 tries | Pay it by bank                                     |
| A refund nobody owed before fails, such as one staff sent by hand    | At the next run (every 15 minutes)                       | Press Issue refund, or pay it by bank              |
| The refund is still pending                                          | After 7 working days                                     | Open a ticket with Razorpay. Pay nothing meanwhile |
| Razorpay answers with a status we don't know, such as "reversed"     | At the next run (every 15 minutes)                       | The same ticket                                    |

Both lists are on the Refunds page, under "Needs you". A slow refund is also in the Stuck tab.

## Why one instant try

Razorpay refuses a normal refund of a payment over six months old, and its [errors page](https://razorpay.com/docs/payments/refunds/errors/) says to try an instant one. So the one request for such a payment goes out with `speed: "optimum"`, which tries instant and [falls back to normal](https://razorpay.com/docs/api/refunds/create-instant/). If that is refused too, no later try can work, and all three tries are spent at once (`REFUND_TOO_OLD`). A refusal for lack of balance is not such an answer: the usual tries go on.

An accepted instant refund can still fail later, and the webhook or `reconcile-refunds` hears of it. That ends the tries too. Razorpay's small fee for an instant refund is booked from the settlement report, as a payment's fee is.

## Telling the payer and owing it happen together

The email says that we will pay by bank if the money can't go back to the card. So when it goes out, the payment owes that refund, in the same transaction (`failedRefundStep()` in `lib/payments/operations/failed-refund-debt.ts`), and a person can always record what was promised.

- It owes what that refund failed to send, and never more than the payment has left.
- A refund that was sent again meanwhile, or paid by bank, is not owed, and its payer is not told of the failure.
- A cancel, a leave or a plan's end after the failure counts what really went back, so it pays this money too, and nothing more is owed.
- One refund is owed at a time. While the payment owes another one, the failed one waits, and is told and owed once that one is done.
- Money that bought nothing (`Auto-refund pending:`) waits for the job's own three tries first.

**Example.** Rahul left a class and is owed ₹1,000. Staff send ₹1,600 by hand, and it fails. The ₹1,000 is owed again and the job sends it. Then Rahul reads that ₹600 could not go back, and staff pay ₹600 by bank.

## Paying by bank

The payer must ask for it, and the account or UPI ID must be in their own name: the money may go back another way only at the payer's request. The administrator asks them, pays within 5 working days, and presses **I sent it** with the bank reference, the date and a reason (`POST /api/admin/refunds/by-bank`). We store the reference, the amount and the date. We never store the account or the UPI ID.

The record does in one transaction what a Razorpay refund does: it settles the owed refund, reverses the expert's pay, the journal and the tax document, and decides the seat. The journal credits `CASH`, not `GATEWAY_CLEARING`, because the money left our own bank account. The refund's id is `bank_` and the reference, so one transfer counts once.

The door refuses when:

| Code                        | Why                                                                      |
| --------------------------- | ------------------------------------------------------------------------ |
| `REFUND_STILL_PENDING`      | A refund of this payment is on its way, so the payer could be paid twice |
| `RAZORPAY_STILL_TRYING`     | A try is left                                                            |
| `REFUND_BLOCKED_BY_DISPUTE` | The payer's bank is deciding and may return the money itself             |
| `DISPUTE_AWAITS_FIGURE`     | We lost a dispute, and nobody recorded how much the bank took            |
| `AMOUNT_CHANGED`            | The amount is not what is owed now                                       |
| `REFERENCE_REUSED`          | This reference is recorded for another refund or amount                  |
| `NOTHING_TO_SEND`           | Nothing is owed. Sending the same record again answers `replayed`        |
| `NOT_PAID_BY_CARD`          | No card or UPI paid for it                                               |

**Example.** Priya paid ₹4,000 on 10 June for a mentorship of four sessions. One session was held when the expert leaves in January, so ₹3,000 is owed. Razorpay refuses the instant refund. Priya reads that we will ask for a bank account or UPI ID in her own name. She sends her UPI ID, the administrator pays ₹3,000 and records the reference, and Priya reads that the money was sent, with that reference.

## A slow refund

Razorpay promises 5 to 7 working days. Working days are Monday to Friday in India; bank holidays are not counted out, so a person may hear a day early. The list shows what the ticket needs: the payment id, the refund id, and the bank's reference once Razorpay gives one. The job reports each slow refund once. The row stays `PENDING` until Razorpay says processed or failed; a failed one then goes the way of a refused one.

## More refunded than is left

Razorpay can report a refund for more than is left on the payment, for example one made in its dashboard after we paid by bank. Only what is left is booked, and the rest is reported once for a person. If ₹1,000 is left and ₹2,500 arrives, ₹1,000 is booked and the finding says ₹1,500. The finding is written with the booking, so neither exists without the other.

A refund that Razorpay reported as failed can also arrive after all. What the payment still owed for it is then settled. If we had already paid it by bank, a person is told that the payer may have it twice.

## Where in code

- `lib/payments/refund-window.ts`, `lib/payments/operations/owed-refund-failure.ts`: when no try can work.
- `lib/payments/operations/failed-refund-debt.ts`: what a failed refund still owes its payer.
- `lib/payments/operations/bank-refund.ts`, `app/api/admin/refunds/by-bank/route.ts`: the bank record.
- `lib/backoffice/slow-refunds.ts`, `scripts/refunds/reconcile-pending-refunds.ts`: slow refunds.

Tests: `__tests__/db/booking/refund-paid-by-bank.db.test.ts`, `slow-refund-reaches-a-person.db.test.ts` and `refund-twice-guards.db.test.ts`.

## Deprecated & Superseded Approaches

- A refund still pending was asked about for ever, and nobody was told of it.
- A refund of a payment over six months old was asked for three times at normal speed, which Razorpay refuses.
- A refund Razorpay would not send was paid outside the app, with no record of it.
