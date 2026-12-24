---
title: Glossary and status reference
type: reference
audience: engineers, support and finance operators
status: live
last-reviewed: 2026-12-24
---

# Glossary and status reference

Look up money words, statuses and what a screen may claim. Flows are in the linked pages.

## 1. Terms

| Term              | Meaning                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------- |
| Paise, bps        | Integer paise (₹1,180.00 is 118,000) and basis points (2,000 is 20 %). Settlement is INR.     |
| Capture           | Razorpay holds the buyer's money for an order.                                                |
| Single writer     | `handlePaymentSuccess`, which alone confirms a captured booking order.                        |
| Refund, dispute   | Money returned (`Refund`); a chargeback by the buyer's bank (`Dispute`).                      |
| Service complaint | A `SupportCase`. It moves no money; an approved remedy becomes a refund.                      |
| Parked capture    | Money no order can take, held as `ParkedCapture` until an admin refunds it.                   |
| Payment leg       | One funding source of a payment (`PaymentLeg`).                                               |
| Journal           | A `LedgerTransaction` whose entries balance.                                                  |
| Idempotency key   | Makes a repeat do its work once, such as `booking:<paymentId>` or `Refund.dedupeKey`.         |
| CAS-in-WHERE      | The expected old status is in the `updateMany` condition, so a racing writer changes nothing. |
| Hold              | A slot or seat until `Payment.expiresAt`, or an `EarningsHold` freezing a payout.             |
| Sweep             | A scheduled job that finishes work the rows show as unfinished.                               |
| Tombstone         | An `EXPIRED` row kept for a dead order, so a late capture finds it and is refunded.           |

## 2. Money statuses

### 2.1 PaymentStatus

Look for the edges that leave `EXPIRED` and `FAILED`: neither is final. A refunded payment stays `SUCCEEDED`.

```mermaid
stateDiagram-v2
  accTitle: PaymentStatus
  accDescr: A payment starts PENDING, or SUCCEEDED when no gateway order is needed. PENDING can succeed, expire or fail. Expired and failed rows can still succeed on a late capture or go back to PENDING.
  [*] --> PENDING: gateway order
  [*] --> SUCCEEDED: no gateway order
  PENDING --> SUCCEEDED: capture handler
  PENDING --> EXPIRED: lapsed or closed
  PENDING --> FAILED: payment failed
  EXPIRED --> SUCCEEDED: late capture
  FAILED --> SUCCEEDED: late capture
  EXPIRED --> PENDING: re-mint
  FAILED --> PENDING: seat re-buy
```

| Move              | Made by                                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| New row           | `commitCheckout` (`SUCCEEDED` when no gateway order is needed), `createApprovalPaymentIntent`, an overage charge |
| `SUCCEEDED`       | `handlePaymentSuccess`, or the overage or digital-product handler                                                |
| `EXPIRED`         | `abandoned-payments`, `cancelPendingCheckout`, or a newer order replacing this one                               |
| `FAILED`          | `handlePaymentFailure`, only after the window lapsed; `reconcile-payment-status`                                 |
| Late capture      | Recorded, not confirmed, refunded. A retried overage order counts as paid.                                       |
| Back to `PENDING` | A seat re-buy, or an approval pay link re-minted                                                                 |

`SUCCEEDED` means captured, not confirmed. A capture that books nothing starts `Payment.description` with an `Auto-refund` marker or `REQUIRES_MANUAL_RECOVERY:`.

### 2.2 RefundStatus

Look for the two ways out of `FAILED`.

```mermaid
stateDiagram-v2
  accTitle: RefundStatus
  accDescr: A refund is reserved as PENDING, or recorded as SUCCEEDED when the gateway already paid it. PENDING can succeed, fail or be cancelled. A failed refund can be revived by the gateway.
  [*] --> PENDING: reserved
  [*] --> SUCCEEDED: imported, already paid
  PENDING --> SUCCEEDED: gateway processed
  PENDING --> FAILED: gateway refused
  PENDING --> CANCELLED: gateway cancelled
  FAILED --> SUCCEEDED: late success
  FAILED --> PENDING: still in flight
```

- `PENDING` and `SUCCEEDED` rows both use up the refundable balance.
- An unclear gateway answer or unknown status stays `PENDING` for `reconcile-refunds`; only a definite refusal is `FAILED`.
- Wallet, licence and invoice refunds call no gateway and succeed at once.
- Retrying a `FAILED` or `CANCELLED` refund's `dedupeKey` frees the key. Flow: [refunds](../30-refunds-disputes/01-refunds.md).

### 2.3 DisputeStatus

| Values                                                             | Meaning                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------- |
| `WARNING_NEEDS_RESPONSE`, `WARNING_UNDER_REVIEW`, `WARNING_CLOSED` | Early fraud warning; a closed one can still escalate    |
| `NEEDS_RESPONSE`, `UNDER_REVIEW`                                   | Live chargeback (Razorpay's `open` is `NEEDS_RESPONSE`) |
| `WON`, `LOST`, `CHARGE_REFUNDED`, `CLOSED`                         | Final; `CLOSED` had no verdict                          |

A live dispute blocks a refund. The booking stays frozen while it is live, and after a loss or closure until the deducted figure is known (`disputeKeepsBookingFrozen`). Transitions: [chargebacks](../30-refunds-disputes/02-chargebacks.md).

### 2.4 Earnings and payouts

| `EarningStatus` | Meaning                                                 |
| --------------- | ------------------------------------------------------- |
| `PENDING`       | Inside the hold period                                  |
| `PENDING_TRUST` | From an invoice-funded organisation not yet trusted     |
| `HELD`          | At least one active `EarningsHold`                      |
| `READY`         | Can be batched                                          |
| `BATCHED`       | In a payout; cash has not left                          |
| `PAID`          | Payout completed; a bank reversal returns it to `READY` |
| `REFUNDED`      | Taken back by a refund; final                           |

A hold's reason is `DISPUTE`, `MODERATION`, `OPERATOR`, `OVERAGE` or `SUPPORT_CASE`; the earning stays `HELD` until every reason is released.

`PayoutStatus` is `PENDING` (awaiting approval), `APPROVED`, `PROCESSING`, `COMPLETED`, `FAILED`, `CANCELLED` or `REVERSED` (returned by the bank). Moves: [earnings](../40-payouts/02-earnings-lifecycle.md), [payouts](../40-payouts/03-consultant-payouts.md).

### 2.5 Other money enums

| Enum               | Values or home                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PaymentLegSource` | `CARD`, `WALLET`, `LICENSE`, `INVOICE_ACCRUAL`, `OVERAGE_INVOICE_ACCRUAL`, `REFERRAL_CREDIT`, `INVOICE_ACCRUAL_REVERSAL`, `OVERAGE_INVOICE_ACCRUAL_REVERSAL` |
| `FundingSource`    | `PERSONAL`, `LICENSE`, `WALLET`, `INVOICE`                                                                                                                   |
| `OverageBehavior`  | `BLOCK`, `CHARGE_MEMBER`, `CHARGE_ORG`                                                                                                                       |
| `PaymentGateway`   | `RAZORPAY`; `STRIPE` is a label with no code                                                                                                                 |
| Ledger, referral   | [Chart](../20-ledger/02-chart-of-accounts.md), [postings](../20-ledger/04-postings.md), [credits](../20-ledger/07-referral-credits.md)                       |

## 3. Webhook event states

Read `isProcessed` and `error`. CHECK constraints (`webhook_event_processed_error_exclusive`, `webhook_event_processed_timestamp_consistent`) keep a processed row error-free and stamped.

| State              | `error`                    | Next                                                                            |
| ------------------ | -------------------------- | ------------------------------------------------------------------------------- |
| In flight          | null or `in flight after:` | Reclaimable after 5 minutes                                                     |
| Done (processed)   | null                       | Nothing                                                                         |
| Failed or deferred | text or null               | A redelivery or the sweep retries; a deferral raises `deferCount`               |
| Terminal           | `permanent:` or `gave up:` | No automatic retry: [webhook recovery](../70-operations/04-webhook-recovery.md) |

## 4. What a screen may say about money

Money screens read `deriveBookingPresentation` (`lib/dashboard/money-state.ts`). Once a payment succeeded, the first match wins.

| The rows show                | Badge                     |
| ---------------------------- | ------------------------- |
| A live dispute               | Under review, or Disputed |
| Whole charge refunded        | Refunded                  |
| Whole charge on its way back | Refund pending            |
| Part refunded or on its way  | Partly refunded           |
| Organisation funding legs    | Sponsored, no amount      |
| Zero amount                  | Free                      |
| Anything else                | Paid                      |

With nothing paid, look for the two questions that separate "Not charged" from "Not completed".

```mermaid
flowchart TB
  accTitle: Money line for an unpaid booking
  accDescr: An open window reads Due, a request with no order reads Not due. Otherwise the line says Not charged only if no gateway order existed, and else promises either confirmation or refund.
  A{"Where is the<br/>unpaid booking?"}
  Due["Due"]
  NotDue["Not due"]
  B{"Did a gateway<br/>order exist?"}
  NC["Not charged"]
  C{"Order PENDING and<br/>booking still open?"}
  Both["Not completed:<br/>confirmed or refunded"]
  Ref["Not completed:<br/>refunded if charged"]
  A -->|"window open"| Due
  A -->|"request, no order yet"| NotDue
  A -->|"window closed<br/>or booking ended"| B
  B -->|"no"| NC
  B -->|"yes"| C
  C -->|"yes"| Both
  C -->|"no"| Ref
```

A free or sponsored booking reads Free or Sponsored instead.

### Why the money line says only what the rows prove

**Decided** 20 November 2026 by the owner. **Enforced by** `deriveBookingPresentation`, `__tests__/dashboards/money-state-provable.vt.test.ts` and `__tests__/db/booking/late-capture-money-line.db.vt.test.ts`.

An order can capture after its window closed or the booking was cancelled, so only an order that never existed (no row, or the pre-mint placeholder of `isPreMintIntent`) proves nothing was charged. The order id is read on the server and never sent to the screen.

| Considered                                           | Why not                                     |
| ---------------------------------------------------- | ------------------------------------------- |
| "Nothing was charged" on every unpaid booking        | The learner may still be charged            |
| "Not due yet" for anything that looks like a request | A buyer with an open checkout is paying now |

Every screen of one payment passes the same source, seat and hold deadline (`lib/appointments/presentation-input.ts`). The requests inbox passes no source, or a paid checkout awaiting the expert would read as confirmed and lose Approve.

**Example.** Charlotte opens a checkout with Hannah on Friday 20 November at 10:00 IST and does not finish. At 10:30 the window has closed and the sweep has not run, so she reads: "The payment window closed on Fri 20 Nov. If your payment still goes through, the booking is confirmed while the time can still be booked; otherwise the money is refunded automatically." Once the order is `EXPIRED`: "The payment link expired on Fri 20 Nov. If you were charged, the money is refunded automatically."

### Why a group booking shows money as a status per seat

**Decided** 13 September 2026. **Enforced by** `scopeAppointmentDetail()` (`lib/data/appointment-detail.ts`) and `seesAttendeePayments()` (`lib/collaborators/viewer.ts`).

A webinar or class has one `Payment` per attendee. The expert managing it and platform staff see all of them, a presenter sees the roster without payments, and an attendee sees only their own; on the roster, organisation members who may read money see payments too. Receipts go only to the payer and staff. The host reads totals and a dot per seat, taken from a paid row, else the newest (`seatPaymentsByUser`). A sponsored member reads "Sponsored by" the organisation, decided by the funding legs, with a line only for a charge they paid themselves.

| Considered                                 | Why not                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| One anonymous list of every seat's amounts | It read as one payment repeated, and every attendee got other people's financial data |

**Example.** Priya and Arjun each pay ₹590.00 (59,000 paise, ₹500.00 plus 18 % GST) for Hannah's webinar, and Charlotte's checkout lapses and releases her seat. Hannah reads 2 of 2 seats paid, ₹1,180.00 (118,000 paise) collected and 1 lapsed. Priya sees only her ₹590.00.

## Where in code

`prisma/schema.prisma`, `lib/payments/refund-status.ts`, `lib/payments/dispute-status.ts`, `lib/webhooks/event-log.ts`, `lib/payments/webhooks/auto-refund-marker.ts`, `lib/appointments/payment-display.ts`, `lib/appointments/seat-payments.ts`

## Deprecated & Superseded Approaches

Delete any branch on a `PARTIALLY_REFUNDED` payment status, a Stripe dispute vocabulary, the `WalletEntry` table and its `REFERRAL_BONUS` reason, or `SettlementKind`; the journal replaced the last three. "Not charged" is no longer the badge of every unpaid booking, and a checkout row no longer borrows the 48-hour request hold.
