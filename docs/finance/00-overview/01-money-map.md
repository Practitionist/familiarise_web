---
title: Money map
type: explanation
audience: engineers who have read the money HLD and want the system on one page
status: live
last-reviewed: 2026-12-24
---

# Money map

Which part owns each money step, and the rules that hold across them. The long version is [the money system HLD](../../start-here/02-money-system-hld.md). Money runs inside one Next.js application, one Postgres database and one Redis instance, with no queue or broker: the rows record what is still owed, and scheduled jobs finish whatever did not complete.

## 1. The parts

Look for what crosses each boundary. Only Postgres holds money truth; Redis holds checkout and payout locks and rate limits.

```mermaid
flowchart TB
  accTitle: Money system parts
  accDescr: The buyer checks out on the app and pays Razorpay. The app creates orders and refunds there and receives webhooks and settlements. It keeps money rows in Postgres and locks in Redis, is driven by a ticker, and pays experts and host organisations through RazorpayX.
  Buyer["Buyer or<br/>organisation admin"]
  Ticker["Netlify ticker"]
  App["Next.js<br/>API routes"]
  RZP["Razorpay"]
  Store[("Postgres: money rows<br/>Redis: locks")]
  RZPX["RazorpayX"]
  Payee["Payee's account"]
  Buyer -->|"checkout"| App
  Buyer -->|"card, UPI"| RZP
  Ticker -->|"cleanup routes"| App
  App <-->|"orders, refunds out<br/>webhooks, settlements in"| RZP
  App --> Store
  App <-->|"payouts out<br/>webhooks in"| RZPX
  RZPX -->|"cash"| Payee
```

| Part                                                             | Read                                                                                                                                                                           |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Price, locks, checkout commit                                    | [Checkout and pricing](../10-money-in/01-checkout-and-pricing.md), [holds, retries and deadlines](../10-money-in/06-holds-retries-and-deadlines.md)                            |
| Capture, webhooks, paying after approval                         | [Capture confirmation](../10-money-in/02-capture-confirmation-and-webhooks.md), [approval payments](../10-money-in/05-approval-payments.md)                                    |
| Journal, payment legs, referral credits                          | [Double-entry model](../20-ledger/01-double-entry-model.md), [payment legs](../20-ledger/03-payment-legs.md), [referral credits](../20-ledger/07-referral-credits.md)          |
| Money back                                                       | [Refunds, chargebacks and complaints](../30-refunds-disputes/README.md)                                                                                                        |
| Earnings, payouts, TDS                                           | [How payouts work](../40-payouts/01-how-payouts-work.md)                                                                                                                       |
| Organisation funding (wallet, licence, invoice accrual, overage) | [Funding rails](../50-b2b/01-funding-rails-and-permutations.md). These skip the card order; wallet top-ups, invoice payments and member overage are captured through Razorpay. |
| Tax and operations                                               | [Tax explainer](../60-tax/01-tax-explainer.md), [scheduled jobs](../70-operations/01-scheduled-jobs.md)                                                                        |

## 2. One booking, in money

Charlotte books a one-hour consultation with Hannah, an established expert, listed at ₹1,000.00. The example assumes the platform is GST-registered and the payment carries a 20 % platform fee.

| When (IST, January 2027) | What happens                                                                             | State afterwards                                |
| ------------------------ | ---------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Mon 11, 10:00            | Checkout creates the Razorpay order for ₹1,180.00 (118,000 paise), then commits the rows | `Payment` `PENDING` until 10:30, tentative slot |
| Mon 11, 10:05            | Charlotte pays and the capture is confirmed                                              | `SUCCEEDED`, slot confirmed, earning `PENDING`  |
| Sat 16, 11:00            | 48 hours have passed since the session of Thu 14 ended                                   | `release-earnings` moves the earning to `READY` |
| A later weekly batch     | The payout is approved, sent and reported processed                                      | Earning `BATCHED`, then `PAID`; `payout:<id>`   |

The confirming transaction posts the journal `booking:<paymentId>`:

| Account            | Debit                     | Credit                 |
| ------------------ | ------------------------- | ---------------------- |
| `GATEWAY_CLEARING` | ₹1,180.00 (118,000 paise) |                        |
| `PLATFORM_FEE`     |                           | ₹200.00 (20,000 paise) |
| `EXPERT_PAYABLE`   |                           | ₹800.00 (80,000 paise) |
| `GST_PAYABLE`      |                           | ₹180.00 (18,000 paise) |

If the capture arrives after the job has marked the payment `EXPIRED`, nothing is confirmed: the money is recorded against `UNAPPLIED_RECEIPTS` and the ₹1,180.00 is refunded.

## 3. One writer, several callers

Only `handlePaymentSuccess` confirms a captured booking order. Look for how every caller ends there.

```mermaid
flowchart TB
  accTitle: Callers of handlePaymentSuccess
  accDescr: Webhooks, the two verify routes and the status sweep go through routeCapturedPayment. The closed-order refund, the admin recover door and the re-checks after a close reach handlePaymentSuccess without it.
  Doors["Webhook,<br/>verify routes,<br/>status sweep"]
  Route["routeCapturedPayment"]
  Manual["Admin recover door,<br/>re-checks after<br/>a close"]
  Other["Other rails'<br/>own handlers"]
  Closed["refundClosedOrderCapture"]
  W["handlePaymentSuccess"]
  Doors --> Route
  Route -->|"other order"| Other
  Route -->|"booking order"| W
  Route -->|"already refunded"| Closed
  Doors -->|"sweep: closed order"| Closed
  Closed --> W
  Manual --> W
```

- The status sweep is `reconcile-payment-status`, and the re-checks are those of Request again and of an unverified expert's closed sales. Other rails are top-ups, organisation invoices, overage and digital products.
- The verify routes (`verify-signature`, `verify?sync=true`) read the payment from Razorpay first, because a client signature proves that the ids belong together, not that money moved.
- `SUCCEEDED` means the money was captured, not that the booking was confirmed. A capture that cannot be applied is stamped for a refund or for a person in `Payment.description`.
- The reason for one writer is in [ADR 21](../../enterprise/70-design-decisions/21-single-writer-for-payment-confirmation.md).

## 4. Rules that always hold

| Rule                                                                                                         | Enforced by                                                                        |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Money is integer paise (`BigInt`), read as `number` in the app                                               | the schema and `lib/prisma.ts`                                                     |
| Funding legs add up to `Payment.amountPaise`; referral-credit, licence and reversal legs are outside the sum | triggers `payment_legs_sum_to_amount`, `payment_amount_vs_legs`                    |
| Every journal's debits equal its credits                                                                     | trigger `ledger_txn_balanced`                                                      |
| Refunds issued plus chargebacks lost never exceed the payment                                                | trigger `payment_refunds_within_amount`, which still records a refund already paid |
| A payment is never lowered below what was refunded or charged back                                           | trigger `payment_amount_vs_refunds`                                                |
| One expert never has two confirmed sessions at the same time                                                 | constraint `occurrence_no_confirmed_overlap`                                       |
| A status moves only from the status the writer read                                                          | conditional `updateMany` in the app                                                |
| A wrong amount or a non-INR capture never confirms a booking                                                 | `handlePaymentSuccess`, `parkUnappliedCapture()`                                   |
| A repeated delivery or journal write does its work once                                                      | unique `WebhookEvent.eventId` and `LedgerTransaction.idempotencyKey`               |
| A payment that still owes money back funds no payout                                                         | `MONEY_OWED_PAYMENT` in `scripts/earnings/release-earnings.ts`                     |
| Approved payouts are held, not sent, while `ENABLE_LIVE_PAYOUTS` is off                                      | `lib/payments/payouts/payout-service.ts`                                           |

## 5. Work that did not finish

Each gap has a job that reads the rows and completes it. Cadences are in [scheduled jobs](../70-operations/01-scheduled-jobs.md).

| What is left                               | Job                                |
| ------------------------------------------ | ---------------------------------- |
| A stored webhook not processed             | `sweep-stuck-webhook-events`       |
| Paid at Razorpay, still `PENDING` here     | `reconcile-payment-status`         |
| `SUCCEEDED`, slots still tentative         | `reconcile-orphaned-confirmations` |
| `SUCCEEDED`, no booking                    | `reconcile-orphaned-payments`      |
| Unpaid past its window                     | `abandoned-payments`               |
| Earnings and journal missing               | `sync-payment-earnings`            |
| An owed automatic refund                   | `retry-auto-refunds`               |
| A refund still `PENDING`, or unknown to us | `reconcile-refunds`                |

`reconcile-ledgers` audits the journal against the rows; it moves no money but can freeze a drifted wallet ([integrity](../20-ledger/06-integrity-and-reconciliation.md)).

## 6. When this design should change

There is no broker because the rows already carry each pending obligation ([why state in Postgres is the queue](../../jobs/05-outboxes-and-owed-work.md#4-why-state-in-postgres-is-the-queue)). Look again when a second independently deployed service needs the same events, when webhooks sustain tens of events a second, or when the app leaves serverless hosting and can run a consumer all day. The first step then is an HTTP queue driving the same cleanup routes, not a streaming platform. The cost is that a reader has to know the jobs exist.

## Where in code

- `lib/payments/checkout/`, `lib/payments/webhooks/handlers.ts`, `app/api/webhooks/razorpay-dispatch.ts`
- `lib/payments/operations/`, `lib/payments/payouts/`, `lib/payments/ledger/post.ts`
- `netlify/functions/cron-tick.mts`, `lib/cron/schedule.ts`, `lib/cron/cleanup-registry.ts`

## Deprecated & Superseded Approaches

Delete any picture or code that still shows Stripe as a second gateway, GitHub Actions as a backstop for money jobs, a `cascade-refund-earnings` sweep, a Redis cron lock, or earnings and the journal always written after the confirming commit. They are written inside it, and after it only when that attempt fails.
