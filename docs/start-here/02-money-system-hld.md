---
title: Money System — High-Level Design
type: explanation
band: index
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# Money System — High-Level Design

This page follows one rupee from the price to a payout or a refund and names the finance page that owns each step. See also the [money map](../finance/00-overview/01-money-map.md), the worked bookings in [the machinery guide](./03-booking-and-money-machinery.md) and [the finance index](../finance/README.md).

## 1. The pipeline in one picture

Look for the two places money waits: the hold before an earning can be paid, and the payout before the bank confirms it. All amounts are integer paise, and there is one append-only journal, written only by `postLedgerTxn()`.

```mermaid
flowchart TB
  accTitle: From price to payout or refund
  accDescr: A price is derived, an order is created and captured, the journal and earnings are written, the hold passes and a payout is sent. A refund after capture reverses the legs, earnings and journal.
  P["Price<br/>deriveCheckoutAmount"] --> O["Order and rows<br/>handleCheckout"]
  O --> C["Capture<br/>a SUCCEEDED writer"]
  C --> J["Journal and earnings"]
  J --> H["Hold, then READY"]
  H --> B["Payout batch<br/>TDS, RazorpayX"]
  C -.-> R["Refund or<br/>chargeback"]
  R -.-> J
```

`Payment.paymentStatus = SUCCEEDED` means the money was captured, or that no gateway was needed. It does not by itself mean the booking was confirmed. Six places write it, and each either moves the row from the status it read or creates it in the same transaction as its legs.

| Writer                                                                                                                                                                                                                                            | Row it confirms                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `handlePaymentSuccess()` (`lib/payments/webhooks/handlers.ts`), including its stamps for a late or unusable capture that must be refunded                                                                                                         | A gateway booking                                                                                         |
| `handleOverageMemberSuccess()` (`lib/payments/webhooks/overage-handlers.ts`)                                                                                                                                                                      | A member's overage side payment                                                                           |
| `handleDigitalProductPurchaseSuccess()` (`lib/payments/webhooks/digital-product-purchase.ts`), with `lib/payments/webhooks/standalone-sale-capture.ts` for a capture that fulfils nothing, which is kept under an auto-refund marker and refunded | A [digital product](../digital-products/01-architecture.md) sale                                          |
| `writeCheckoutPayment()` (`lib/payments/checkout/commit/payment-row.ts`)                                                                                                                                                                          | Wallet, invoice, licence and free rails, born `SUCCEEDED`                                                 |
| `mintChildOverageAccrualPayment()` (`lib/payments/billing/overage-settlement.ts`)                                                                                                                                                                 | An invoiced overage, so the next invoice rollup bills it                                                  |
| `restoreOverageBaseCarve()` (`lib/payments/billing/overage-base-carve.ts`)                                                                                                                                                                        | An unpaid overage base whose booking was already invoiced or partly refunded, so the next rollup bills it |

## 2. End-to-end architecture

Look for the fork at checkout. A card sale waits for a capture, and a sponsored or free sale is finished in the checkout transaction.

```mermaid
flowchart TB
  accTitle: Checkout fork and settlement
  accDescr: A sponsored buyer passes organisation gates first. After pricing and locks, either a gateway order waits for a capture or the payment is confirmed in the same transaction. Both end in the journal and earnings, which feed payouts, invoices and refunds.
  U["Buyer"] --> PR["Organisation gates<br/>if sponsored, then<br/>price and locks"]
  PR --> F{"Funding rail"}
  F -->|"card"| PD["PENDING payment,<br/>Razorpay order"]
  F -->|"wallet, invoice,<br/>licence, free"| S["Born SUCCEEDED"]
  PD -->|"capture"| W["handlePaymentSuccess"]
  W --> E["Journal and earnings"]
  S --> E
  E --> PO["Payouts"]
  E --> INV["Invoice rollup"]
  E --> RF["Refunds, disputes"]
```

The organisation gates fail closed: status and `canSponsor`, membership, consent, credit limit and an active programme assignment. Consumer and organisation sales differ only in which `PaymentLeg` rows fund the payment and whether a host organisation takes a share. A refund never changes `PaymentStatus`, because refunds are their own `Refund` rows.

## 3. Price derivation

`deriveCheckoutAmount()` (`lib/payments/pricing/derive-checkout-amount.ts`) runs four stages in a fixed order: the list price, at most one discount, GST on the discounted amount, then referral credits against the tax-inclusive total. GST is 18 % once the platform is GST-registered and nothing while `PLATFORM_GSTIN` is unset ([tax regime](../finance/60-tax/05-gst-registration-and-tax-regime.md)). Credits apply only on a personal-card rail and only to an order of at least ₹500.00 (50,000 paise).

Everything the platform funds on one order (code, welcome discount and credits together) is held to the profitability floor, `platformFundedCapPaise`: the platform fee less the worst-case gateway cost. While registered, a ₹2,000.00 marketplace price with a 10 % code and ₹500.00 of credit is ₹1,800.00 discounted, ₹324.00 of GST and ₹2,124.00 before credit. The floor is ₹400.00 less ₹83.55, or ₹316.45, so after the ₹200.00 code at most ₹116.45 of credit applies and the card is charged ₹2,007.55 (200,755 paise).

The platform fee, the host share and the expert share are taken on `Payment.originalAmountPaise`, the list price before discounts and tax. A promo or a credit is a platform-funded subsidy and never reduces what the expert earns. GST is charged on the discounted amount because a discount shown before supply reduces the taxable value under section 15(3)(a) of the CGST Act. The fee is not a fixed 20 %: it comes from the latest approved `PlatformFeeSchedule` and is stamped on the payment, with 20 % only when none exists. A host organisation's rate card sets the split for its experts. See [checkout and pricing](../finance/10-money-in/01-checkout-and-pricing.md) and [rate cards and overage](../finance/50-b2b/03-rate-cards-and-overage.md).

## 4. Order mint and funding rails

`handleCheckout()` (`lib/payments/checkout/orchestrate.ts`) takes Redis locks, re-checks inside them, creates the Razorpay order outside the database transaction, then commits the appointment, occurrence, participants, `Payment` and `PaymentLeg` rows in one Serializable transaction.

| Rail                                                      | What happens                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Card                                                      | `PENDING` for 30 minutes. A webinar or class seat is committed with a placeholder first and ordered after, holds for 15 minutes (12 for the payment sheet, 3 for a late capture) and stops counting once that passes                                                                                                                                              |
| `WALLET`, `INVOICE`, `LICENSE`, or nothing left to charge | Born `SUCCEEDED` with a synthetic `org_*` or `free_*` intent, and settled in the same transaction                                                                                                                                                                                                                                                                 |
| Approval or paid trial                                    | A [pay link](../finance/10-money-in/05-approval-payments.md). A `PENDING` row with a `premint_<uuid>` intent is written first, then the order is created and its id filled by compare-and-set, so no order exists without a row. The window is 24 hours but ends 15 minutes before the first session, and under 30 minutes no link is made (`TOO_CLOSE_TO_START`) |

A retry with the same idempotency key must match the priced inputs (`Payment.requestFingerprint`), a reload reuses the buyer's own open order, and a payment that ends unpaid returns the credit, the code use and any programme engagement in the same transaction. A re-bought seat reuses its row and moves the old order to an `EXPIRED` tombstone, so a late capture on it is refunded. See [holds, retries and deadlines](../finance/10-money-in/06-holds-retries-and-deadlines.md) and [funding rails](../finance/50-b2b/01-funding-rails-and-permutations.md).

## 5. Capture: four doors, one booking writer

Only `handlePaymentSuccess()` confirms a gateway booking. Four doors reach it: the Razorpay webhook, `POST /api/checkout/verify-signature`, `GET /api/checkout/verify?sync=true` and the `reconcile-payment-status` sweep. They call `routeCapturedPayment()`, which picks the rail from the app's own rows for the order and treats the gateway's notes as a cross-check. The admin recover door, the re-checks of closed orders (Request again, an unverified expert's sales) and the closed-order refund call the writer without it. The two verify routes read the payment from Razorpay first, because a client signature proves that the ids belong together, not that money moved.

The writer flips `PENDING` to `SUCCEEDED` by compare-and-set, so zero rows means it was already settled. It confirms the slots and the seat, advances the request, and writes the earnings and the `booking:<paymentId>` journal inside a savepoint. If the savepoint rolls back, `sync-payment-earnings` rebuilds them from the rows. A capture that cannot be honoured (released booking, slot taken, buyer busy, session already started, event no longer sold) is still recorded as `SUCCEEDED` and refunded through the `Auto-refund pending:` marker, which `retry-auto-refunds` re-drives. Because no payment status says "refunded", the recover door refuses a payment with a refund, an owed marker or an open or lost dispute (409 `PAYMENT_RETURNED`). The consumer tax invoice is made after commit, never for a payment stamped `UNREGISTERED`, and `heal-consumer-invoices` makes a missed one every six hours for payments of the last 90 days. See [capture confirmation](../finance/10-money-in/02-capture-confirmation-and-webhooks.md).

## 6. Payment legs and the funding-sum trigger

A `PaymentLeg` says how part of a payment is funded: `CARD`, `WALLET`, `REFERRAL_CREDIT`, `INVOICE_ACCRUAL`, `OVERAGE_INVOICE_ACCRUAL`, `LICENSE`, or one of two negative reversal sources. The deferred triggers `payment_legs_sum_to_amount` and `payment_amount_vs_legs` refuse at `COMMIT` any payment whose non-reversal legs, leaving out `REFERRAL_CREDIT` and `LICENSE`, do not add up to `Payment.amountPaise`, or whose reversal is larger than its original. No application sweep checks this again. See [payment legs](../finance/20-ledger/03-payment-legs.md).

## 7. The double-entry ledger

Every money event is one balanced transaction. The trigger `ledger_txn_balanced` refuses an unbalanced one at `COMMIT`, `ledger_entry_immutable` and `ledger_transaction_immutable` forbid changes, and a unique idempotency key makes a repeated posting a no-op. There are 18 account kinds ([chart of accounts](../finance/20-ledger/02-chart-of-accounts.md)); these carry the story.

| Account                         | Normal side | Meaning                                                               |
| ------------------------------- | ----------- | --------------------------------------------------------------------- |
| `GATEWAY_CLEARING`              | Debit       | Card money Razorpay still holds; a settlement moves the net to `CASH` |
| `WALLET`                        | Credit      | Prepaid money owed to an organisation (cached on `BillingAccount`)    |
| `ORG_RECEIVABLE`                | Debit       | What an invoiced sponsor owes the platform                            |
| `EXPERT_PAYABLE`, `ORG_PAYABLE` | Credit      | Owed to experts and host organisations                                |
| `PLATFORM_FEE`                  | Credit      | Platform revenue, overage surcharge included                          |
| `GST_PAYABLE`, `TDS_PAYABLE`    | Credit      | Output GST and income tax withheld                                    |

Card money reaches `CASH` only when `reconcile-gateway-settlements` confirms it from Razorpay's settlement report, and the gateway's fee is its own journal. The lines of each event are in [postings](../finance/20-ledger/04-postings.md) and [gateway clearing](../finance/20-ledger/05-gateway-clearing-and-settlement.md).

## 8. Earnings, holds and the state machines

Settlement writes `ExpertEarnings`, and `OrganizationEarnings` for a host organisation, as `PENDING`. An earning becomes `READY` when its `holdUntilAt` has passed and nothing is owed back on its payment. The hold runs from the later of the capture and the end of the last live session: 48 hours for a consultation or a webinar, 24 for a class, 168 for a mentorship or a digital product, plus 3 days on a new expert's own earnings. A mentorship's earnings are one tranche per cycle, each dated when its own cycle is delivered. Earnings of an unverified sponsor that funds by invoice and has never paid one wait in `PENDING_TRUST`. A `HELD` earning has at least one active `EarningsHold` (dispute, moderation, operator, overage or support case), and `lib/payments/payouts/earnings-holds.ts` is the only writer of `HELD`. See [earnings lifecycle](../finance/40-payouts/02-earnings-lifecycle.md).

A dead payment becomes `SUCCEEDED` only so that a late capture can be refunded.

```mermaid
stateDiagram-v2
  accTitle: Payment status
  accDescr: A pending payment succeeds, fails or expires. A dead payment can succeed on a late capture that is refunded, or be re-used by a new order.
  [*] --> PENDING: checkout or pay link
  [*] --> SUCCEEDED: no gateway needed
  PENDING --> SUCCEEDED: handlePaymentSuccess
  PENDING --> FAILED: handlePaymentFailure
  PENDING --> EXPIRED: cancel, sweep, lapse
  FAILED --> SUCCEEDED: late capture, refunded
  EXPIRED --> SUCCEEDED: late capture, refunded
  FAILED --> PENDING: seat or pay link re-made
  EXPIRED --> PENDING: seat or pay link re-made
```

One late capture is not refunded in full automatically. If the gateway took more than the payment's own amount, the first attempt is refused and recorded for a person (`CAPTURE_AFTER_RELEASE_REFUND_FAILED`), and `retry-auto-refunds` then returns at most the payment's amount, so the surplus waits for that person.

The main path of an earning, without holds and parking:

```mermaid
stateDiagram-v2
  accTitle: Earning status, main path
  accDescr: An earning is pending, becomes ready after its hold, is batched into a payout and is paid, or is refunded.
  [*] --> PENDING: capture
  PENDING --> READY: release-earnings
  READY --> BATCHED: payout claim
  BATCHED --> PAID: payout completed
  BATCHED --> READY: payout failed
  PAID --> READY: bank returned it
  PENDING --> REFUNDED: fully reversed
  READY --> REFUNDED: fully reversed
  PAID --> REFUNDED: clawback
```

Every status change on `Payment`, `Appointment`, `Refund` and `Payout` is a conditional `updateMany` that names the expected status in its `WHERE`. All values are in the [status reference](../finance/00-overview/02-glossary-and-status-reference.md).

## 9. Payouts and TDS

`create-payout-batch` runs in a window that opens Mondays at 20:00 UTC (Tuesdays 01:30 IST) and lasts three hours, and `process-payouts` fires hourly. Nothing is sent while `ENABLE_LIVE_PAYOUTS` is off. The batch claims `READY` earnings into `BATCHED` before it computes the payout (the database requires a `BATCHED` earning to name its payout, `expert_earnings_batched_has_payout`) and leaves out any earning whose payment owes money back. A refund that becomes owed later cancels the unsent payout, and the next batch pays the rest.

The system approves a payout only when no risk gate holds it: a first payout, an account changed in the last seven days, an amount above the stored automatic limit (which starts at ₹0.00), more than three times the largest completed payout, and one earning above the cap per payout. A held payout waits for an admin, and administrators also set daily caps, a stop switch and a per-expert pause. An organisation payout needs an organisation approver, and a platform co-approval above ₹50,000.00 or within seven days of an account change. A new payout account waits 48 hours before any payout may use it.

Doubt never fails a payout. A payout whose reply was lost stays `PROCESSING`. While RazorpayX has no record of it, a job sends it again in place under the same idempotency key, at most three sends in all and none later than six days after the first, and then parks it for an operator, who settles it on positive evidence. A payout the bank returns after it completed pauses the account it was sent to. RazorpayX answers only allowlisted IPs, so every call goes through a static-egress proxy.

TDS on an expert payout is withheld under section 194-O on the gross sale. An individual or HUF with a PAN is exempt while the financial-year gross is at most ₹5,00,000.00; the rate is 0.1 %, or 5 % without a PAN. The payout that first crosses the limit withholds on the whole year-to-date gross, a reading pending CA confirmation. The rules are in [TDS withholding](../finance/40-payouts/06-tds-withholding.md), and the steps in [how payouts work](../finance/40-payouts/01-how-payouts-work.md), [expert payouts](../finance/40-payouts/03-expert-payouts.md) and [organisation payouts](../finance/40-payouts/05-org-payouts-and-clawbacks.md).

## 10. Refunds

No code calls the gateway refund directly. There are three doors: `refundBookingPayment()` for one booking (card through the gateway, `org_*` reversed in the ledger, `free_*` credit restored), `refundWholeEventPayments()` for every seat of a cancelled webinar or class, and `refundRemovedAttendeeSeat()` for one removed seat. A gateway refund is two-phase. A `PENDING` row reserves the amount, Razorpay is called with the reservation id as idempotency key, and `applyRefundCascade()` reverses legs, programme usage, earnings and journal and mints the credit note, once, claimed through `Refund.cascadedAt`. The refund that completes a payment takes the exact remainder of every share.

The cancel route quotes inside the cancel transaction and answers 409 `REFUND_QUOTE_CHANGED` if the amount differs from what the dialog showed. The same commit stamps an owed marker on the payment, so a crash leaves a `CANCELLED` booking and a marker that `retry-auto-refunds` finishes. A payment carries one owed marker and the first door wins it; a later door answers 409 `REFUND_IN_PROGRESS`, or `REFUND_NEEDS_SUPPORT` once the marker has spent its attempts or a dispute holds the payment. A mentorship also settles once at its fixed plan end (`Mentorship.planEndsAt`), when every session not delivered is refunded pro rata. A plan paid wholly in referral credit restores the credit only while nothing was delivered; after that the undelivered share is returned by a person. A discount code's use comes back only when an unpaid order ends, never on a refund. A credit note covers the refunded part only; past 30 November after the financial year of the supply it carries no tax. See [refunds](../finance/30-refunds-disputes/01-refunds.md).

### 10.1 Disputes

A `Dispute` is a gateway chargeback, never a support complaint. When one opens, the unsent payout that batched the payment is cancelled and a `DISPUTE` hold is placed. A won dispute releases it. A lost one reverses the amount the bank took, never more than the disputed amount, from every share, and raises a receivable for what was already paid out. A service complaint follows a separate path, a recommendation that an operator decides. See [chargebacks](../finance/30-refunds-disputes/02-chargebacks.md) and [service complaints](../finance/30-refunds-disputes/03-service-complaints-and-remedies.md).

## 11. Refund and cancellation policy decisions

The owner's decisions in force. A worked tier is in [the machinery guide](./03-booking-and-money-machinery.md#example-6--cancelling-at-23-hours-after-seeing-a-full-refund).

- Notice of 24 hours or more refunds 100 %, 2 to 24 hours 50 %, under 2 hours nothing. The notice is floored only by the learner's own earlier reschedule of the session, never the expert's.
- Nothing can be cancelled from 15 minutes before a session until it ends, or after delivery (409 `SESSION_IN_PROGRESS`, `SESSION_ALREADY_DELIVERED`), so a cancel never refunds a delivered session.
- A cancel by the expert, an admin, the platform or a host-organisation operator refunds 100 %, and an organisation's policy cannot lower that. The public `/refund` page renders these tiers from the engine's own constants.
- A returned mentorship session goes back to the plan allowance (at most two a plan) and extends the plan by seven days.
- A consultation voided by a declared platform incident is refunded in cash after 48 hours.
- The platform absorbs the gateway fee on every refund.
- Sponsors can place only bookings the expert has already approved.
- Transferring a webinar seat is deferred; leaving refunds in full while the refund window is open.
- Rule 4(8) of the Consumer Protection (E-Commerce) Rules 2020 bars a cancellation fee unless the platform bears a similar charge when it cancels, so an expert cancel refunds in full and experts get reliability strikes, not fees.

## 12. Reconcilers

Jobs reconcile only across a vendor boundary and never re-check what Postgres enforces. `reconcile-refunds` and `reconcile-disputes` also discover: they list what Razorpay holds and import what the database never heard of, so a refund made in the Razorpay dashboard is found even when its webhook is lost. `reconcile-ledgers` compares cached balances and counters with the journal and repairs nothing, but freezes a drifted wallet's spend until the cache matches again. Cadences are in [scheduled money jobs](../finance/70-operations/01-scheduled-jobs.md), and the audit in [integrity and reconciliation](../finance/20-ledger/06-integrity-and-reconciliation.md).

## 13. B2B invoicing and organisation credit

Only the platform extends credit and issues or voids invoices. A tenant owner may lower the credit limit but cannot raise it or switch to invoice funding, and a tenant can only cancel a `DRAFT` invoice. For example, Wipro Limited's rollup invoice of ₹1,18,000.00 can be voided as `REBILL` (the bookings roll into next month and no revenue is reversed) or `FORGIVE` (the receivable is written off against GST and the platform fee), and a ₹50,000.00 transfer against it leaves it `ISSUED` with ₹68,000.00 outstanding. See [invoices, purchase orders and dunning](../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md) and [wallet and top-ups](../finance/50-b2b/02-wallet-and-top-ups.md).

## 14. Admin money doors

Every back-office door that moves money runs through `withOpsAction()` (`lib/backoffice/ops-action-log.ts`): the caller holds the right surface, gives a reason of at least five characters, and writes one `OpsActionLog` row. Most money doors also need a sign-in from the last 15 minutes, and an amount of ₹10,000.00 or more needs a typed confirmation word. One admin's call is final and no door waits for a second admin ([one admin decides](../decisions/2026-12-15-one-admin-decides.md)). A daily digest emails the admins every money action of ₹10,000.00 or more and every refund above ₹5,000.00.

Staff can send or decide only bounded refunds, session outcomes included: ₹5,000.00 per payment and ₹30,000.00 per operator over a rolling 24 hours, counting restored credit at its credit value. A wallet refund to card returns only the organisation's own top-up money. During `DEGRADED` maintenance the admin money writes are blocked at the edge. The door index is in [admin money doors](../finance/70-operations/02-admin-money-doors.md) and [the maintenance gate](../finance/70-operations/03-maintenance-gate-and-recovery.md).

## 15. Glossary

The booking words (hold, tentative, compare-and-set and sweep) are in [the booking HLD's glossary](./01-booking-system-hld.md#10-glossary), and the money words in [the finance glossary](../finance/00-overview/02-glossary-and-status-reference.md).

- **Pre-mint.** A `PENDING` payment row written before its Razorpay order exists.
- **Tombstone.** An `EXPIRED` payment with no booking that keeps an old gateway order, so a late capture on it is refunded.
- **Dedupe key.** The unique `Refund.dedupeKey` that makes a retried refund return the first one.
- **Leg.** A `PaymentLeg` row saying how part of a payment is funded.
- **Credit note.** The GST document that reverses the refunded part of a tax invoice.

## Where in code

- `lib/payments/checkout/`, `lib/payments/pricing/`, `lib/payments/webhooks/`, `app/api/webhooks/razorpay-dispatch.ts`
- `lib/payments/ledger/`, `lib/payments/payouts/`, `lib/payments/operations/`, `lib/payments/billing/`
- `lib/backoffice/`, `lib/support/money-policy.ts`, `scripts/earnings/release-earnings.ts`, `lib/cron/schedule.ts`

## Deprecated & Superseded Approaches

Delete anything that still shows single-entry ledgers (`FundingLedgerEntry`, `WalletEntry`, `SettlementLedgerEntry`) or float percentages, card money posted straight to `CASH`, a `PARTIALLY_REFUNDED` payment status (`paymentDisplayStatus` derives it for display only), a refusal of `CHARGE_MEMBER` or wallet `CHARGE_ORG` overage (both are accepted and classified by guidance tiers), one dispute-time `HELD` flip instead of reason-scoped `EarningsHold` rows, clawbacks recovered by hand, the 194J flat-percentage calculator (`TDS_ENGINE=LEGACY` keeps only its ₹50,000 threshold), JavaScript checks for what Postgres enforces, organisation routes that raise credit or create and void invoices, a quote that falls back to a reschedule notice after the session ran, or a void paid back in the middle of a mentorship.
