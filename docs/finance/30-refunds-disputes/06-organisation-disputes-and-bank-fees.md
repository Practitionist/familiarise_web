---
title: Organisation disputes, bank fees and money taken twice
type: explanation
audience: engineers and finance operators handling gateway disputes
status: live
last-reviewed: 2026-12-29
---

# Organisation disputes, bank fees and money taken twice

[Chargebacks](02-chargebacks.md) covers a dispute on a booking's payment: its statuses, holds, evidence and verdicts. This page answers what happens when the disputed money was an organisation's own, who pays the fee a bank charges, and how money the bank took twice is booked and closed.

## An organisation's own money

**Decided** 29 December 2026 by the owner. **Enforced by** `lib/payments/receipt-dispute.ts`, the CHECK `dispute_one_receipt` and `assertNoDisputePause`, before checkout starts and again inside the booking's own transaction.

The capture's payment id names the receipt: a held capture first, as its refund does, then a wallet top-up, then an invoice payment. The case is a `Dispute` row with no `paymentId`, listed on the same Disputes page with the same deadline alerts, evidence form, poll and discovery walk. A top-up whose capture is not credited yet defers the event, so a capture that arrives later finds its case.

```mermaid
flowchart TB
  accTitle: A lost dispute on an organisation's money
  accDescr: A lost top-up comes out of the whole wallet and only the rest is owed. A lost invoice payment makes the invoice due again. A held capture's liability ends. While the organisation owes money, new bookings on its account pause.
  L{"The bank takes<br/>back what?"}
  T["Wallet top-up:<br/>the wallet pays first,<br/>the rest is owed"]
  I["Invoice payment:<br/>due again, with<br/>the usual reminders"]
  H["Held capture:<br/>nothing left<br/>to refund"]
  P["New bookings on its<br/>money wait until<br/>it has paid"]
  L --> T --> P
  L --> I --> P
  L --> H
```

- **Open.** Up to the disputed amount of a top-up is held from the whole wallet, except credit we granted ([wallet](../50-b2b/02-wallet-and-top-ups.md#when-the-bank-disputes-a-top-up)). An invoice stays paid, and new bookings go on. The organisation's owners and managers get a bell.
- **Won, or closed with nothing taken.** The hold ends.
- **Lost.** The wallet pays a top-up at once and the organisation owes only the rest; an invoice is due again. A bell says so, and an email when something is owed. New bookings on its money pause while it owes any. An organisation without a wallet to add to pays a lost top-up by bank transfer, which [an admin records](../50-b2b/02-wallet-and-top-ups.md#operator-doors). A transfer for the invoice is noted [on the invoice](../50-b2b/04-invoices-purchase-orders-and-dunning.md#paying-void-and-receipts). Sessions already booked still happen and their experts are still paid. No revenue, GST or credit note moves, because the bookings and the invoice stand.
- **Lost with no figure.** Nothing is booked and the hold stays until a figure arrives or an operator records it, as for a booking. New bookings pause from that moment, for a top-up and an invoice alike, and start again by themselves if the bank took nothing or once what it took is paid.

| Considered                                       | Why not                                                     |
| ------------------------------------------------ | ----------------------------------------------------------- |
| We bear the loss                                 | The organisation used what it paid for                      |
| Cancel its members' bookings                     | Learners and experts did nothing wrong                      |
| Take only the disputed top-up's own unspent part | The organisation would owe us while its wallet holds money  |
| Pause new bookings while a dispute is still open | The bank may decide for us, and the hold covers what it can |

**Example.** An organisation adds ₹50,000.00 and spends ₹35,000.00, and its bank takes the top-up back: ₹15,000.00 leaves the wallet and ₹35,000.00 is owed. Another spends a ₹10,000.00 top-up, adds ₹10,000.00 more and loses the first: the wallet pays it, nothing is owed and nothing pauses. A third pays a ₹20,000.00 invoice and its bank takes that back: the invoice is due again for ₹20,000.00.

## Money the bank took twice

The transaction that lists the item books it, whether the loss or the refund came second: `gateway-receivable:<ref>`, Dr `GATEWAY_RECEIVABLE` / Cr `GATEWAY_CLEARING`, where `ref` is the item's key. What the bank took above the disputed amount is booked and listed the same way. The settlement job reads the matching lines as explained.

The item stays on the Refunds list, at any age, until an operator answers it with **It came back** or **Give up on it** (`POST /api/admin/gateway-receivables`, `disputes.manage`, a re-confirmed session and a reason). It closes in full, once: `gateway-receivable-settled:<ref>` credits `GATEWAY_RECEIVABLE` and debits `GATEWAY_CLEARING` or `DISPUTE_COST`. The other answer afterwards is 409 `ALREADY_SETTLED`.

## The bank's fee

**Decided** 29 December 2026 by the owner. **Enforced by** `lib/payments/dispute-fee.ts`, the unique `DisputeFee(disputeRowId, phase)` and the CHECK `dispute_fee_one_bearer`.

A dispute that goes past the first round can carry a `fee`, with a `phase` (`pre_arbitration` or `arbitration`), an `amount`, a `currency` and `reversed` ([fetch a dispute](https://razorpay.com/docs/api/disputes/fetch), read 28 December 2026). It is separate from `amount_deducted`. The webhook, the poll and the discovery walk all read it, and it is booked once per phase, whatever the dispute's status.

```mermaid
flowchart TB
  accTitle: Who pays a dispute fee
  accDescr: When a session this payer held was confirmed as the expert's absence or cut short by them, whoever the booking pays for that expert bears the fee: the expert, or the organisation of a salaried one. Otherwise the platform pays. A later ruling moves the fee once.
  F["Fee charged"] --> Q{"A session this payer held:<br/>expert absent or cut short<br/>by them, confirmed?"}
  Q -->|"yes"| B{"Who does the booking<br/>pay for them?"}
  B -->|"the expert"| E["The expert:<br/>a debt their next<br/>payouts pay"]
  B -->|"their organisation"| O["The organisation:<br/>a debt its next<br/>payouts pay"]
  B -->|"neither"| W
  Q -->|"no"| W["We pay:<br/>DISPUTE_COST"]
  E <-->|"a later ruling,<br/>once"| W
  O <-->|"a later ruling,<br/>once"| W
```

- **Whose session.** The host of the first such session. A salaried expert earns no share, so the organisation paid for the booking bears the fee. In a class or a webinar only a session the payer's own seat covers counts, up to the day the seat was released. A co-host who is not that host never pays. A member's charge for extra sessions is judged on the booking it belongs to, and only by the sessions metered with that charge; when sessions given back since leave those unknown, we pay.
- **The payee's fee** is an ordinary debt, so each payout still sends at least ₹250.00 ([debts](../40-payouts/05-org-payouts-and-clawbacks.md)). The expert, or the organisation's billing people, are told when it is charged and when it is lifted.
- **A ruling that comes later** moves the fee once, by `reconcile-disputes`, within the hour. A change after that leaves it where it is.
- **Given back.** When `reversed` turns true, whoever bears it is credited. What they had already paid is theirs, and [staff send it](#a-returned-fee-already-paid).
- **Not booked.** A fee in another currency, one we cannot read, or a changed amount for a phase already booked writes one `ERROR` system event, `dispute-fee-unbooked:<disputeId>`. The dispute itself still settles.
- GST on the fee is booked as part of its cost, with no input credit claimed.

| Considered                   | Why not                                                                  |
| ---------------------------- | ------------------------------------------------------------------------ |
| The expert always pays       | Most disputes are not about anything the expert did                      |
| We always pay                | The expert who missed the session caused the dispute                     |
| We pay for a salaried expert | Their organisation is paid for the session, and gave the expert the work |

**Example.** A learner disputes a ₹6,000.00 payment and the bank charges ₹3,540.00 for the final round. The expert was confirmed absent, so Dr `EXPERT_RECEIVABLE` 354,000 / Cr `GATEWAY_CLEARING` 354,000. We win and the bank gives it back: Dr `GATEWAY_CLEARING` 354,000 / Cr `EXPERT_RECEIVABLE` 354,000. Had the expert been salaried, their organisation would owe the same ₹3,540.00.

## A returned fee already paid

**Decided** 29 December 2026 by the owner: staff send it by hand, tracked. **Enforced by** `lib/payments/payouts/fee-debt.ts`.

A payout had paid the fee, then the bank gave it back or a ruling took it off them. Their debt goes below zero by what they had really paid, and one item for each expert or organisation stands in Refunds, **Needs you**. It is read from the books each time, never stored: it shows what we owe them now, falls when another debt uses the money, and has no age limit.

An admin sends the money from our bank account and presses **I sent it** (`POST /api/admin/dispute-fee-credits`) with the bank's reference and the date. That posts `dispute-fee-sent:<payee>:<reference>`, Dr `EXPERT_RECEIVABLE` / Cr `CASH`, tells them, and ends the item. The same reference again changes nothing, and no reference can record more than they had paid. If another debt used part of the money while the transfer was on its way, the transfer is recorded whole and that debt stands again. The same holds when a corrected ruling took the session's pay back in between: they owe it again, and the notice says so.

Pay for a session that [a corrected ruling](../../booking/30-pay-for-a-session-not-held.md#staff-correct-whose-fault-it-was) gave back takes the same way when a payout or a transfer had already recovered it. One item adds up both and names each reason.

**Example.** An expert paid ₹3,540.00 out of a payout and the bank gives it back: the item asks for ₹3,540.00. A refund then leaves them owing ₹1,000.00, so it asks for ₹2,540.00.

## Holds a dispute was in the way of

An operator hold kept for a refund top-up cannot be released while a dispute is open. When the verdict settles, the hold of a top-up already settled inside a seat's refund is tried once more in the same transaction (`releaseTopUpHoldsAfterDisputeTx`). A top-up paid by hand still waits for **Lift the hold**, which also works on an earning the bank reversed in full: the hold ends and the earning stays `REFUNDED`. The events the release reads are never purged while the hold is active.

## Where in code

- `lib/payments/receipt-dispute.ts`, `receipt-dispute-notices.ts`, `wallet-dispute.ts`, `ledger/wallet-debt.ts`, and `reopenInvoiceTx` in `billing/org-invoice-settlement.ts`: an organisation's money.
- `lib/payments/dispute-fee.ts` and `payouts/fee-debt.ts`, called by the webhook dispatch, `scripts/disputes/reconcile-disputes.ts` and `lib/payments/discovery/dispute-discovery.ts`.
- `lib/backoffice/fee-credits.ts` and `app/api/admin/dispute-fee-credits/route.ts`: a returned fee to send.
- `lib/payments/ledger/gateway-receivable.ts`, `lib/payments/dispute-taken-twice.ts`, `app/api/admin/gateway-receivables/route.ts`.

## Related

[Wallet and top-ups](../50-b2b/02-wallet-and-top-ups.md), [invoices and dunning](../50-b2b/04-invoices-purchase-orders-and-dunning.md), [postings](../20-ledger/04-postings.md#8-chargebacks-chargebackdisputeid), [clawbacks](../40-payouts/05-org-payouts-and-clawbacks.md).

## Deprecated & Superseded Approaches

A dispute on a top-up or an invoice payment once waited for a booking payment that never came, money taken twice was once only listed, and a dispute's fee was not read. Delete any code that raises a taken-twice item without booking it, or that stores what a wallet owes or holds for a dispute.
