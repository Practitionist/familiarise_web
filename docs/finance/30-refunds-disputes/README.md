---
title: Refunds, chargebacks and service complaints
type: explanation
audience: engineers, support staff and finance operators
status: live
last-reviewed: 2026-10-23
---

# Refunds, chargebacks and service complaints

Three different things move or threaten to move a buyer's money, and they are handled by three different mechanisms. Mixing them up is the commonest mistake in this area, so the first job of this section is to name them.

| Term              | What it is                                                                                                                | Record        | Page                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------ |
| Refund            | Money the platform sends back to the payer for a booking, on a cancellation, a rejection, an incident or a remedy         | `Refund`      | [refunds](01-refunds.md)                                                 |
| Dispute           | A gateway chargeback: the cardholder's bank asks Razorpay to pull the money back. Always means a chargeback in these docs | `Dispute`     | [chargebacks](02-chargebacks.md)                                         |
| Service complaint | A person's complaint about a booking, worked by support staff. It moves no money by itself                                | `SupportCase` | [service complaints and remedies](03-service-complaints-and-remedies.md) |

A service complaint can lead to a refund, and a dispute can be filed on a payment that was also refunded, but each keeps its own record, status vocabulary and owner. A `SupportCase` never carries a `DisputeStatus`, and a `Dispute` never carries a case status.

## The map

```mermaid
flowchart LR
  subgraph Buyer["What the buyer does"]
    CAN["Cancels a booking"]
    CMP["Files a complaint"]
    BNK["Asks their bank"]
  end
  CAN --> RF["Refund<br/>refundBookingPayment"]
  CMP --> SC["SupportCase<br/>recommend, review"]
  SC -->|"approved remedy"| RF
  BNK --> DS["Dispute<br/>Razorpay webhooks"]
  RF --> CAS["applyRefundCascade<br/>legs, earnings, journal, credit note"]
  DS -->|"lost"| CB["settleLostDispute<br/>earnings, journal, credit note"]
  DS -->|"live"| HOLD["earnings and payout holds,<br/>refund blocked"]
```

## What is shared

- **One front door for refunds.** Every refund, whatever started it, goes through `refundBookingPayment`, which picks the gateway, in-ledger or credits rail from the payment's intent.
- **Hard limits that apply to all three.** A payment can never have more refunded and charged back than it was paid: the `payment_refunds_within_amount` trigger refuses issuing a refund (a new `Refund` row, a change of its amount or payment, or a move back to pending) that would exceed `Payment.amountPaise` once what the bank took on ended disputes is counted. It never refuses recording what already happened: a refund already issued moving to succeeded, failed or cancelled, or a refund the gateway paid (a succeeded row carrying a Razorpay `rfnd_` id) recorded even while our own refunds are pending or a dispute waits for its figure; a refund the gateway paid is recorded as succeeded even when the bank has since taken the whole sale back (migration `20261213090000_refund_guard_records_outcomes`, owner's decision of 13 December 2026). That refund's cascade then reverses only what is left of the sale, and a refund found at the gateway after a loss took the rest is booked nowhere, so its delivery is not retried. Either way the refund gets its own row on the Refunds "needs a person" list, once, keyed on the payment and the refund (`dispute-figure-mismatch:<paymentId>:<refundId>`), beside the dispute's own row and never rewriting it (owner's decision, 13 December 2026). What was taken twice is counted from settled facts only: refunds that succeeded and cascaded, at what the gateway paid, and losses with a figure. The part over the payment is listed once against the event that crossed the line, so the rows always add up to what the payment lost beyond its amount; a refund still pending raises nothing until it succeeds. A refund found at the gateway that is only partly over books the part the sale can still bear (its row keeps the gateway amount in `metadata.gatewayAmountPaise`) and lists the rest: ₹6,000 paid, ₹3,000 lost, then a ₹4,000 refund at the gateway books ₹3,000 and lists ₹1,000. Example: ₹6,000 paid, ₹2,000 refunded, the bank takes the whole ₹6,000 (the dispute's row says ₹2,000 taken twice), then a ₹1,000 refund of ours is confirmed: a second row says "Dispute <id>: ₹1,000.00 of refund <refund id> went out after the bank had already taken the rest of the sale, so the customer has that ₹1,000.00 twice. Ask Razorpay to return it, with proof of the refund and of the dispute." A refund only partly over what was left names only the part over it. A lost, charge-refunded or closed dispute counts its recorded deduction, 0 included (₹10,000 paid and disputed, ₹4,000 taken: up to ₹6,000 can still be refunded). With no recorded deduction, each of the three counts its whole disputed amount (₹8,000 paid, closed with no figure: nothing can be refunded until the figure arrives). A live dispute blocks a new refund, and an uncascaded or pending refund blocks a payout.
- **Money in integer paise, INR only, with balanced immutable journals.** See [the double-entry model](../20-ledger/01-double-entry-model.md).

Legal credit-note and GST treatment is in [GST invoices and credit notes](../60-tax/02-gst-invoices-and-credit-notes.md). The support product that owns a complaint end to end is in [the support docs](../../support/README.md); its refund and hold doors are in [support money remedies](../../support/05-money-remedies.md).

## Where in code

- `lib/payments/operations/`: `booking-refund.ts`, `refund.ts`, `refund-owed.ts`, `cancellation-policy.ts`.
- `app/api/webhooks/utils.ts`, `lib/payments/dispute-status.ts`: disputes.
- `lib/support/case-actions.ts`, `refund-door.ts`, `case-holds.ts`: complaints.

## Deprecated & Superseded Approaches

Stripe-era refund and dispute descriptions, a webhook-only account of Razorpay evidence, and any statement that a gateway accepting a refund means the buyer's bank has credited them are superseded: the platform records the gateway's state and reference and promises nothing about bank arrival. Delete any internal "dispute" wording that refers to a service complaint, and any totals computed from the latest page of a list instead of server-side aggregates.
