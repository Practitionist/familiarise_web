---
title: Refunds, chargebacks and service complaints
type: explanation
audience: engineers, support staff and finance operators
status: live
last-reviewed: 2026-12-24
---

# Refunds, chargebacks and service complaints

Three different things move, or threaten to move, a buyer's money. Each has its own record, its own status values and its own page, and mixing them up is the commonest mistake here. In these docs "dispute" always means a gateway chargeback, never a complaint.

| Term              | What it is                                                                                                     | Record        |
| ----------------- | -------------------------------------------------------------------------------------------------------------- | ------------- |
| Refund            | Money the platform sends back to the payer, after a cancellation, a rejection, an incident or a support remedy | `Refund`      |
| Dispute           | A chargeback: the cardholder's bank asks Razorpay to pull the money back                                       | `Dispute`     |
| Service complaint | A person's complaint about a booking, worked by support. It moves no money by itself                           | `SupportCase` |

A complaint can lead to a refund, and a dispute can be filed on a payment that was already refunded. A `SupportCase` never carries a `DisputeStatus`.

## The map

Look for which actor starts each path, and where the two paths meet in the reversal of earnings and journal.

```mermaid
flowchart TB
  accTitle: Money going back
  accDescr: A buyer's cancellation, a staff door or an ended booking writes a refund, which Razorpay or the ledger returns and the cascade reverses. A buyer's bank opens a dispute through Razorpay, which holds earnings and, when lost, reverses the sale.
  Buyer["Buyer cancels<br/>or complains"]
  Staff["Staff and admin<br/>doors"]
  Bank["Buyer's bank"]
  Door["refundBookingPayment"]
  RZP["Razorpay"]
  Cascade["applyRefundCascade<br/>legs, earnings, journal, credit note"]
  Holds["Earnings held,<br/>new refunds refused"]
  Loss["settleLostDispute<br/>earnings, journal, credit note"]
  Buyer --> Door
  Staff --> Door
  Door -->|"card money"| RZP
  Door --> Cascade
  Bank -->|"dispute"| RZP
  RZP -->|"webhook"| Holds
  Holds -->|"lost"| Loss
```

## Rules that bind all of them

| Rule                                                                                                      | Enforced by                                                                                                            |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Refunds issued plus what banks took on ended disputes never pass `Payment.amountPaise`                    | trigger `payment_refunds_within_amount`; the refund's own Serializable re-check; the cascade's clamp                   |
| `Payment.amountPaise` is never lowered below that sum                                                     | trigger `payment_amount_vs_refunds`                                                                                    |
| The trigger never refuses recording money that already moved                                              | migration `20261213090000_refund_guard_records_outcomes`                                                               |
| Money a payer got twice is owed back by the gateway, and listed once for a person                         | `lib/payments/dispute-taken-twice.ts` ([page 06](06-organisation-disputes-and-bank-fees.md#money-the-bank-took-twice)) |
| An organisation owes a top-up or an invoice payment again when its bank takes it back                     | `lib/payments/receipt-dispute.ts` ([page 06](06-organisation-disputes-and-bank-fees.md#an-organisations-own-money))    |
| An ended dispute with no recorded figure counts its whole disputed amount, so a refund is never too large | `refundableBalancePaise()` in `lib/payments/refundable-balance.ts`                                                     |
| A live dispute blocks a new refund and a payout for that payment                                          | `REFUND_BLOCKED_BY_DISPUTE`; `DISPUTE_GATED_PAYMENT_WHERE`                                                             |
| A payment that owes a refund, or holds one still pending or not yet cascaded, funds no payout             | `MONEY_OWED_PAYMENT` ([how payouts work](../40-payouts/01-how-payouts-work.md))                                        |
| Amounts are integer paise, INR only, with balanced immutable journals                                     | [double-entry model](../20-ledger/01-double-entry-model.md)                                                            |

The trigger checks a new pending refund, a change of amount or payment, and any move back to `PENDING`. It does not check a reserved refund moving to succeeded, failed or cancelled, or a refund Razorpay has already paid (a succeeded row with an `rfnd_` id). So a payment can end up over its amount when the bank and the platform both paid, and then the excess is a person's to recover.

## The pages

| Page                                                                             | Question it answers                                                               |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [Refunds](01-refunds.md)                                                         | How is a refund started, sized, sent and repaired?                                |
| [Chargebacks](02-chargebacks.md)                                                 | What does a dispute hold, and what does each verdict book?                        |
| [Service complaints and remedies](03-service-complaints-and-remedies.md)         | How does a complaint reach money?                                                 |
| [Released seats and owed refunds](04-released-seats-and-owed-refunds.md)         | What is still owed when a seat or a plan ends, and who sends it once?             |
| [One refund per obligation](05-one-refund-per-obligation.md)                     | Which debt does a refund pay, and how is nothing paid twice?                      |
| [Organisation disputes and bank fees](06-organisation-disputes-and-bank-fees.md) | What if an organisation's bank takes its money back, and who pays the bank's fee? |
| [Refunds a person finishes](07-refunds-a-person-finishes.md)                     | What if Razorpay refuses a refund, or never finishes it?                          |

GST and credit notes are in [GST invoices and credit notes](../60-tax/02-gst-invoices-and-credit-notes.md). The support product that owns a complaint from start to end is in [the support docs](../../support/README.md).

## Where in code

- `lib/payments/operations/`: `booking-refund.ts`, `refund.ts`, `refund-owed.ts`, `cancellation-policy.ts`, `event-refunds.ts`.
- `app/api/webhooks/utils.ts`, `lib/payments/dispute-status.ts`: refund and dispute events.
- `lib/support/case-actions.ts`, `refund-door.ts`, `case-holds.ts`: complaints.

## Deprecated & Superseded Approaches

Stripe-era refund and dispute descriptions, a webhook-only account of Razorpay evidence, and any statement that a refund accepted by the gateway has reached the buyer's bank are superseded: the platform records the gateway's state and reference and promises nothing about arrival. A guard that refused to record a refund Razorpay had already paid is gone. Delete any internal "dispute" wording that means a service complaint, and any total computed from the latest page of a list instead of a server-side aggregate.
