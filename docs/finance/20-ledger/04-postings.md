---
title: Journal postings
type: reference
audience: engineers and finance operators who must know which lines a money event posts
status: live
last-reviewed: 2026-12-24
---

# Journal postings

Every journal the platform posts, by key and lines. All amounts are integer paise, and every entry below balances. [The model](01-double-entry-model.md#3-how-a-posting-behaves) says how a posting behaves, and [the chart](02-chart-of-accounts.md) what each account holds.

## 1. The journal vocabulary

| `LedgerTransactionKind` | Keys                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BOOKING`               | `booking:<paymentId>`, `overage-accrual:<overageEventId>`; before 30 December 2026 also `overage-accrual-off-booking:<overageEventId>`                                                                                                                                                                                                                                                                                                                            |
| `TOPUP`                 | `topup:<clientIdempotencyKey>`, `wallet-debt-repayment:<UTR>`                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TOPUP_REFUND`          | `topup-refund:<gatewayRefundId>`, `topup-refund-shortfall:<gatewayRefundId>`, `topup-refund-shortfall:dispute:<clientIdempotencyKey>:<gatewayRefundId>`                                                                                                                                                                                                                                                                                                           |
| `INVOICE_ISSUED`        | `invoice-issued:<invoiceId>`, `invoice-voided:<invoiceId>`, `overage-accrual:<childPaymentId>`, `overage-accrual-off:<childPaymentId>:<amount before>`                                                                                                                                                                                                                                                                                                            |
| `INVOICE_PAID`          | `invoicepaid:<invoiceId>`, `invoicepaid:<invoiceId>:<pay_id>` when it is paid again after a lost dispute, `invoicereceipt:<receiptId>`                                                                                                                                                                                                                                                                                                                            |
| `INVOICE_REFUND`        | `invoice-refund:<gatewayRefundId>`, `invoice-credit-sent:<organizationId>:<UTR>` (Dr `ORG_RECEIVABLE` / Cr `CASH`)                                                                                                                                                                                                                                                                                                                                                |
| `OVERAGE_MEMBER`        | `overage:<sidePaymentId>`, `overage-carve-credit:<eventId>`, `overage-restore:<eventId>`, `overage-recarve:<eventId>`, `overage-recarve-invoice:<sidePaymentId>`, `overage-base:<eventId or childPaymentId>`, `overage-base-off:<eventId>` or `overage-base-off:<childPaymentId>:<paise>`                                                                                                                                                                         |
| `REFUND`                | `refund:<refundId>`, `refund-shares:<refundId>`, `overage-refund:<eventId>:<refundId>`, `goodwill-covered:<close>:<paymentId>`, `kept-pay…:<refund>:<share>` ([pay for a session not held](../../booking/30-pay-for-a-session-not-held.md)), `chargeback:<disputeId>`, `invoice-chargeback:<disputeId>`, `unapplied-chargeback:<disputeId>`, `unapplied-refund:<gatewayRefundId>`, `overage-base-returned:<eventId>:<partEventId>`, `plan-close:<paymentId>:<id>` |
| `DISPUTE_FEE`           | `dispute-fee:<disputeId>:<phase>`, `dispute-fee-moved:<…>`, `dispute-fee-reversed:<…>`, `dispute-fee-sent:<payeeId>:<UTR>`, `clawback-void:<fee key>`; an organisation's also `clawback:<fee key>` and `dispute-fee-lifted:<fee key>`                                                                                                                                                                                                                             |
| `GATEWAY_RECEIVABLE`    | `gateway-receivable:<ref>`, `gateway-receivable-settled:<ref>`                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PAYOUT`                | `payout:<payoutId>`, `payout-reversal:<payoutId>`, `clawback:<driver>:<payoutId>`, `clawback-recovery:<payoutId>`, `clawback-void:<key>`                                                                                                                                                                                                                                                                                                                          |
| `ORG_PAYOUT`            | `orgpayout:<payoutId>`, `orgpayout-reversal:<payoutId>`, and the clawback keys for the organisation rail                                                                                                                                                                                                                                                                                                                                                          |
| `EXPERT_DEBT`           | `expert-debt-repayment:<expertProfileId>:<UTR>`, `expert-debt-write-off:<uuid>`                                                                                                                                                                                                                                                                                                                                                                                   |
| `REFERRAL_CREDIT`       | `referral-vest:`, `referral-redeem:`, `referral-restore:`, `referral-breakage:`, `referral-reverse:`, `referral-issue:` ([credits](07-referral-credits.md#4-the-journal))                                                                                                                                                                                                                                                                                         |
| `UNAPPLIED_RECEIPT`     | `unapplied:<paymentId or pay_id>`                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GATEWAY_FEE`           | `gatewayfee:<pay_id>`, `payoutfee:<pout_id>`, `payoutfee-reversal:<pout_id>`                                                                                                                                                                                                                                                                                                                                                                                      |
| `GATEWAY_SETTLEMENT`    | `settlement:<settlementId>`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `WALLET_ADJUSTMENT`     | `walletadj:<billingAccountId>:<key>`                                                                                                                                                                                                                                                                                                                                                                                                                              |

## 2. The booking journal

`createEarningsFromPayment` posts `booking:<paymentId>` in the transaction that writes the earnings. Debits come from the [legs](03-payment-legs.md), credits from the earnings split.

```mermaid
flowchart TB
  accTitle: Booking journal sides
  accDescr: Legs and the discount gap form the debit side. The earnings split and GST form the credit side. Both go into one booking journal.
  DR["Debits<br/>one line per leg source<br/>DISCOUNT: list + tax − legs"]
  J["booking:paymentId"]
  CR["Credits<br/>PLATFORM_FEE<br/>EXPERT_PAYABLE, one per expert<br/>ORG_PAYABLE<br/>GST_PAYABLE"]
  DR --> J --> CR
```

- The fee is `floor(list × bps ÷ 10,000)` of `originalAmountPaise`, at the [fee schedule's](../10-money-in/01-checkout-and-pricing.md#the-platform-fee-is-not-a-flat-20-) rate or the host organisation's rate card. The platform alone funds a discount.
- `DISCOUNT` is computed from the leg debits, not from `amountPaise`, which already excludes referral credit.
- An organisation overage surcharge is added to `PLATFORM_FEE`.
- A booking with no lines and nothing charged, such as a ₹0 plan, posts no journal (`bookingNeedsJournal`).
- On the rails that confirm at checkout, a failed posting rolls the checkout back. On a capture it rolls back to the savepoint `sp_phase1_earnings`: the booking confirms, and `sync-payment-earnings` retries the earnings with their journal.

## 3. Booking examples

Charlotte books Hannah's consultation, listed at ₹1,000.00 (100,000 paise), with the platform GST-registered and a 2,000 bps fee. The code is 10 %, and the [profitability floor](../10-money-in/01-checkout-and-pricing.md#the-profitability-floor) leaves 5,822 paise for credit. The wallet belongs to an organisation she is a member of.

| Line (paise)          |    Card | Code and credit |  Wallet | Licensed seat |
| --------------------- | ------: | --------------: | ------: | ------------: |
| Dr `GATEWAY_CLEARING` | 118,000 |         100,378 |         |               |
| Dr `WALLET`           |         |                 | 118,000 |               |
| Dr `PLATFORM_PROMO`   |         |           5,822 |         |               |
| Dr `DISCOUNT`         |         |          10,000 |         |       100,000 |
| Cr `PLATFORM_FEE`     |  20,000 |          20,000 |  20,000 |        20,000 |
| Cr `EXPERT_PAYABLE`   |  80,000 |          80,000 |  80,000 |        80,000 |
| Cr `GST_PAYABLE`      |  18,000 |          16,200 |  18,000 |               |
| **Each side**         | 118,000 |         116,200 | 118,000 |       100,000 |

An invoice-funded booking is the wallet column with `ORG_RECEIVABLE` in place of `WALLET`. A licensed booking posts no GST, because the licence invoice books it. A host organisation's split is in [the chart's example](02-chart-of-accounts.md#worked-example).

## 4. Capture, fee and settlement

| Event                                 | Debit                             | Credit               |
| ------------------------------------- | --------------------------------- | -------------------- |
| Capture that funds no booking         | `GATEWAY_CLEARING`                | `UNAPPLIED_RECEIPTS` |
| Its release into a booking, or refund | `UNAPPLIED_RECEIPTS`              | `GATEWAY_CLEARING`   |
| Gateway fee                           | `GATEWAY_FEE`, `GST_INPUT_CREDIT` | `GATEWAY_CLEARING`   |
| Settlement, reversed if negative      | `CASH`                            | `GATEWAY_CLEARING`   |

Their keys and rules are in [gateway clearing and settlement](05-gateway-clearing-and-settlement.md).

## 5. Wallet and invoices

| Event and key                    | Lines                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| Top-up                           | Dr `GATEWAY_CLEARING` / Cr `ORG_RECEIVABLE` for any open shortfall, then Cr `WALLET` |
| Operator adjustment, credit      | Dr `PLATFORM_PROMO` / Cr `WALLET`                                                    |
| Operator adjustment, debit       | Dr `WALLET` / Cr `PLATFORM_FEE`                                                      |
| Top-up refund                    | Dr `WALLET` / Cr `GATEWAY_CLEARING`, at most the top-up                              |
| Its shortfall (already spent)    | Dr `ORG_RECEIVABLE` / Cr `WALLET`                                                    |
| Invoice issued                   | Dr `ORG_RECEIVABLE` / Cr `PLATFORM_FEE` (subtotal), Cr `GST_PAYABLE` (tax)           |
| Forgiving void                   | Dr `GST_PAYABLE` (note's tax), Dr `PLATFORM_FEE` (rest) / Cr `ORG_RECEIVABLE`        |
| `invoicepaid:`, by card          | Dr `GATEWAY_CLEARING` / Cr `ORG_RECEIVABLE`                                          |
| `invoicereceipt:`, bank transfer | Dr `CASH` / Cr `ORG_RECEIVABLE`, one per receipt                                     |
| Invoice refund                   | see below                                                                            |

- With ₹40,000 of shortfall open, a ₹5,00,000 top-up credits `ORG_RECEIVABLE` 4,000,000 and `WALLET` 46,000,000.
- An invoice that bills bookings posts nothing at issue, because each booking already debited `ORG_RECEIVABLE` and credited `GST_PAYABLE`. A void that rebills posts nothing either.
- An invoice refund debits `ORG_RECEIVABLE` for an invoice of bookings, whose own refunds reverse fee and GST. For an issue-journalled invoice it debits `PLATFORM_FEE` and the credit note's `GST_PAYABLE`; past the GST cutoff the note carries no tax. The credit is always `GATEWAY_CLEARING`, because Razorpay returned the money; a wallet gets nothing, even if the organisation pays from one now.
- An adjustment moves the cache and the journal together, so it cannot repair a drift, and a key reused for another amount is refused.

## 6. Overage

The member or the organisation pays for going over a programme cap. In the examples the base is ₹800.00, the surcharge ₹80.00 and GST on the surcharge ₹14.40.

| Event                                                                | Lines (paise)                                                                                  |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Member pays the side payment (`overage:`)                            | Dr `GATEWAY_CLEARING` 89,440 / Cr `DISCOUNT` 80,000, `PLATFORM_FEE` 8,000, `GST_PAYABLE` 1,440 |
| Organisation's child accrual (`overage-accrual:`)                    | Dr `ORG_RECEIVABLE` 89,440 / Cr `PLATFORM_FEE` 88,000, `GST_PAYABLE` 1,440                     |
| Half of it refunded (`overage-accrual-off:`)                         | Dr `PLATFORM_FEE` 44,000, `GST_PAYABLE` 720 / Cr `ORG_RECEIVABLE` 44,720                       |
| The same child on a licensed booking                                 | Dr `ORG_RECEIVABLE` 89,440 / Cr `PLATFORM_FEE` 75,797, `GST_PAYABLE` 13,643                    |
| Surcharge taken from a wallet (`overage-accrual:`)                   | Dr `WALLET` 9,440 / Cr `PLATFORM_FEE` 8,000, `GST_PAYABLE` 1,440                               |
| Child accrual voided with its booking                                | the mirror of the accrual                                                                      |
| Base carved after the booking journal (`overage-carve-credit:`)      | Dr `DISCOUNT` / Cr `WALLET` or `ORG_RECEIVABLE`                                                |
| Charge abandoned, wallet (`overage-restore:`)                        | Dr `WALLET`, and `ORG_RECEIVABLE` for what the wallet cannot cover / Cr `DISCOUNT`             |
| Charge retried or paid after all, wallet (`overage-recarve:`)        | Dr `DISCOUNT` / Cr `WALLET`, and `ORG_RECEIVABLE` for what is still open                       |
| Booking refunded, wallet (`overage-refund:`)                         | Dr `PLATFORM_FEE` / Cr `ORG_RECEIVABLE`, or `WALLET` for what a top-up already paid            |
| Base put back on what the organisation is invoiced (`overage-base:`) | Dr `ORG_RECEIVABLE` / Cr `DISCOUNT`; taken off again (`overage-base-off:`), the mirror         |
| Member pays after the base was invoiced                              | Dr `DISCOUNT` / Cr `ORG_RECEIVABLE`, by the credit note's total (`overage-recarve-invoice:`)   |

A base moved again after a retry numbers its key (`overage-restore:<eventId>:2`), and nothing posts while the booking journal has not: that journal counts the leg itself. Paying after invoicing moves no `GST_PAYABLE`, and its line sits on the payment that billed the base, so a later refund of the booking returns that `DISCOUNT`. With no credit note nothing posts, and a system error asks for a manual check.

A session given back whose price a member was to pay posts `overage-base-returned:`, Dr `PLATFORM_FEE` / Cr `DISCOUNT`, before the booking's own refund takes the expert's share back. `plan-close:` takes it back when the close owes the booking no refund.

A refund that credits an invoiced base posts `overage-base-off:` for the note's total. Goodwill debits `PLATFORM_GOODWILL` where the row above says `PLATFORM_FEE`.

The child accrual exists when the booking cannot carry the charge on its own `OVERAGE_INVOICE_ACCRUAL` leg. When it can, the booking journal posts it.

## 7. Refunds: `refund:<refundId>`

`applyRefundCascade` posts the reversal in the transaction that applies a succeeded refund. Look for which lines are computed and which one balances.

```mermaid
flowchart TB
  accTitle: Refund reversal
  accDescr: Funding goes back by leg, the discount and shares are reversed in proportion, GST only before the cutoff, and the platform fee balances the journal.
  R["Refund of part<br/>or all of a payment"]
  L["Credit each leg's account,<br/>and DISCOUNT"]
  S["Debit EXPERT_PAYABLE<br/>and ORG_PAYABLE<br/>by their share"]
  G{"Past the GST<br/>cutoff?"}
  GY["Debit GST_PAYABLE"]
  P["PLATFORM_FEE<br/>balances the rest"]
  R --> L --> S --> G
  G -->|"no"| GY --> P
  G -->|"yes"| P
```

- **Shares and GST round as one.** Each is brought to `floor(total × refunded so far ÷ amountPaise)` less what was already reversed, so the last refund lands exactly on the total.
- `DISCOUNT` returns `floor(booked × refund ÷ amountPaise)`; the completing refund returns what is left.
- Each leg returns `floor(leg × refund ÷ amountPaise)`, the last taking the remainder ([legs](03-payment-legs.md#5-how-a-refund-is-split-across-legs)). An accrual credits `ORG_RECEIVABLE`, or `PLATFORM_FEE` if a forgiving void already wrote it off.
- The GST cutoff is CGST s.34(2): 30 November after the supply's financial year. After it the platform bears the tax.
- The payables are debited by what the earnings reversal actually applied, not by what was requested, so the journal and the earnings rows agree.
- A failed posting rolls the whole cascade back and records a `LEDGER` system error, which is where an operator looks. The gateway redelivery or `reconcile-refunds` retries it.

**Example: the ₹1,180.00 card booking refunded in three parts.**

| Refund (paise)       | Dr `EXPERT_PAYABLE` | Dr `GST_PAYABLE` | Dr `PLATFORM_FEE` | Cr `GATEWAY_CLEARING` |
| -------------------- | ------------------: | ---------------: | ----------------: | --------------------: |
| first                |              26,666 |            5,999 |             6,668 |                39,333 |
| second               |              26,666 |            6,000 |             6,667 |                39,333 |
| third, completes it  |              26,668 |            6,001 |             6,665 |                39,334 |
| **total, as booked** |              80,000 |           18,000 |            20,000 |               118,000 |

**Other shapes of the same key.**

| Refund of                         | Lines                                                                                                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The code-and-credit booking, full | Dr fee 14,178, expert 80,000, GST 16,200 / Cr `GATEWAY_CLEARING` 100,378, `DISCOUNT` 10,000. The credit is [restored](07-referral-credits.md#5-refunds-and-restoring-credits) separately. |
| A wallet booking, full            | Dr fee 20,000, expert 80,000, GST 18,000 / Cr `WALLET` 118,000                                                                                                                            |
| A licensed booking, full          | Dr fee 20,000, expert 80,000 / Cr `DISCOUNT` 100,000                                                                                                                                      |
| A booking with no cash leg        | Cr `PLATFORM_PROMO` and any `DISCOUNT` against the same debits                                                                                                                            |
| A parked capture                  | Dr `UNAPPLIED_RECEIPTS` / Cr `GATEWAY_CLEARING` only                                                                                                                                      |
| A member's overage side payment   | Dr `DISCOUNT` and `PLATFORM_FEE`, pro rata to what its capture credited, plus GST / Cr `GATEWAY_CLEARING`                                                                                 |

In the first row the fee keeps a 5,822 credit and `PLATFORM_PROMO` the matching debit: the two cancel between them, though neither line returns to zero. Checkout can no longer make a booking with no cash leg, because the profitability floor holds credit below the price.

**Goodwill** takes nothing from the expert or the host. A ₹118.00 goodwill refund posts Dr `PLATFORM_GOODWILL` 10,000, `GST_PAYABLE` 1,800 / Cr `GATEWAY_CLEARING` 11,800. If a later close owes all ₹1,180.00 and only ₹1,062.00 is left to send, `goodwill-covered:` takes the expert's share of the missing part: Dr `EXPERT_PAYABLE` 8,000, `PLATFORM_FEE` 2,000 / Cr `PLATFORM_GOODWILL` 10,000.

**Late earnings.** A refund that settled before the earnings existed had no shares to debit. When they are written, `refund-shares:<refundId>` debits the payables, credits `DISCOUNT` and moves the difference on `PLATFORM_FEE`.

## 8. Chargebacks: `chargeback:<disputeId>`

A lost dispute is posted by `settleLostDispute` (`app/api/webhooks/utils.ts`). The amount is what the bank took, capped at what earlier refunds and losses left of the sale.

```mermaid
flowchart TB
  accTitle: Who bears a lost chargeback
  accDescr: An organisation-funded payment is recovered from its wallet or booked as a receivable. A card payment reverses the booking lines. On the card path, a share already paid out becomes a receivable.
  A{"Wallet, invoice<br/>or licence leg?"}
  O["Dr WALLET, else<br/>ORG_RECEIVABLE"]
  C["Flip the booking<br/>lines pro rata"]
  P{"Share already<br/>paid out?"}
  X["Move it to<br/>a receivable"]
  A -->|"yes"| O
  A -->|"no"| C
  C --> P
  P -->|"yes"| X
```

- On the card path each booking line is reversed by its floored part, so split losses round as one, and `PLATFORM_FEE` absorbs the residue. Past the GST cutoff the GST line is left out. A full loss of the ₹1,180.00 booking is its exact mirror; a loss of 59,000 halves every line.
- A paid-out expert share posts Dr `EXPERT_RECEIVABLE` / Cr `EXPERT_PAYABLE`, less the tax given back, under `clawback:dispute:<disputeRowId>:<payoutId>`. The organisation-funded path raises none. A paid-out host share posts Dr `ORG_RECEIVABLE` / Cr `ORG_PAYABLE`.
- What the bank takes beyond what is left is owed back by the gateway. After a ₹590.00 refund and a ₹1,180.00 loss, `chargeback:` posts 59,000 and `gateway-receivable:` posts the other 59,000: Dr `GATEWAY_RECEIVABLE` / Cr `GATEWAY_CLEARING`. When it comes back, `gateway-receivable-settled:` posts Dr `GATEWAY_CLEARING` / Cr `GATEWAY_RECEIVABLE`; when it is given up, the debit is `DISPUTE_COST`.

**An organisation's own money.** A dispute on a top-up, on an invoice payment or on a held capture touches no revenue, GST or credit note (`lib/payments/receipt-dispute.ts`):

| Lost dispute on                            | Lines                                                                                               |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| a wallet top-up (`chargeback:`)            | Dr `WALLET` (all it has but granted credit), Dr `ORG_RECEIVABLE` (the rest) / Cr `GATEWAY_CLEARING` |
| an invoice payment (`invoice-chargeback:`) | Dr `ORG_RECEIVABLE` / Cr `GATEWAY_CLEARING`; the invoice is due again                               |
| a held capture (`unapplied-chargeback:`)   | Dr `UNAPPLIED_RECEIPTS` / Cr `GATEWAY_CLEARING`                                                     |

A ₹50,000.00 top-up with ₹15,000.00 left in the wallet posts Dr `WALLET` 1,500,000, `ORG_RECEIVABLE` 3,500,000 / Cr `GATEWAY_CLEARING` 5,000,000. The invoice key is not one a top-up settles, so only paying the invoice clears it.

**The bank's fee.** `dispute-fee:` posts Dr `EXPERT_RECEIVABLE` when the expert was at fault and the booking pays them, else Dr `DISPUTE_COST` / Cr `GATEWAY_CLEARING`. When it pays their organisation, two journals book it as every debt of an organisation's payouts is: `dispute-fee:` posts Dr `ORG_PAYABLE` / Cr `GATEWAY_CLEARING` and `clawback:dispute-fee:` posts Dr `ORG_RECEIVABLE` / Cr `ORG_PAYABLE`. A later ruling moves it once. A fee given back posts Dr `GATEWAY_CLEARING` against whichever holds it. A returned fee the payee had already paid is sent by hand: `dispute-fee-sent:` posts Dr `EXPERT_RECEIVABLE` (or the organisation's pair) / Cr `CASH`. A fee taken off an expert is keyed `clawback-void:<the key that raised it>`, like any debt that no longer stands.

The dispute's lifecycle is in [chargebacks](../30-refunds-disputes/02-chargebacks.md).

## 9. Payouts, clawbacks and debt

| Event                                                                                    | Lines                                                                             |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Payout completes                                                                         | Dr payable (gross) / Cr `CASH` (net), Cr `TDS_PAYABLE`; TDS given back is a debit |
| Bank returns it (`payout-reversal:`)                                                     | the same lines flipped                                                            |
| RazorpayX reports its fee on the processed payout (`payoutfee:<pout_id>`)                | Dr `GATEWAY_FEE` (fee less GST), Dr `GST_INPUT_CREDIT` (GST) / Cr `CASH` (fee)    |
| The payout is reversed (`payoutfee-reversal:<pout_id>`)                                  | the fee lines flipped, because the reversal credits the fee back                  |
| Refund takes back a paid share (`clawback:<driver>:<payoutId>`)                          | Dr receivable / Cr payable, net of the tax given back                             |
| A later payout nets it (`clawback-recovery:`)                                            | Dr payable / Cr receivable                                                        |
| That payout fails, or tax and the minimum leave less room (`clawback-recovery-release:`) | the mirror of the recovery                                                        |
| Returned payout's own clawbacks (`clawback-void:`)                                       | the mirror, for the part not yet recovered                                        |
| A corrected ruling gives a session's pay back (`kept-pay-given-…`, `clawback-void:` it)  | Dr `PLATFORM_GOODWILL` / Cr payable, then Dr payable / Cr receivable net of tax   |
| A later one takes it again (`kept-pay-owed-…`, `clawback:` it)                           | the mirror of both                                                                |
| Debt repaid by bank transfer                                                             | Dr `CASH` / Cr `EXPERT_RECEIVABLE`, at most what is owed                          |
| Debt written off                                                                         | Dr `EXPERT_DEBT_WRITE_OFF` / Cr `EXPERT_RECEIVABLE`, at most what is owed         |

Recovery keys run `clawback-recovery:`, `clawback-recovery-release:`, `clawback-recovery-retake:` (a failed payout the gateway later confirms), then `clawback-recovery-release:<payoutId>:retake`. A reduction at the send is `clawback-recovery-release:<payoutId>:send:<n>`.

The gross excludes any recovered clawback. An organisation payout checks `amount + TDS + recovered = netPayoutPaise` before posting. If 10 bps were withheld on Hannah's ₹800.00, `payout:` would post Dr `EXPERT_PAYABLE` 80,000 / Cr `CASH` 79,920, `TDS_PAYABLE` 80. Whether to withhold is in [TDS withholding](../40-payouts/06-tds-withholding.md).

RazorpayX deducts its payout fee and GST from the balance beside the amount. Both rails book it from the first answer that carries it, webhook or status read, keyed on the RazorpayX payout id so a second answer posts nothing (`bookPayoutFee`, `lib/payments/ledger/payout-fee.ts`). For a ₹5.90 fee with ₹0.90 GST: Dr `GATEWAY_FEE` 500, `GST_INPUT_CREDIT` 90 / Cr `CASH` 590. The balance check before a run does not yet add fees, because the fee schedule is not known.

## Where in code

`lib/payments/payouts/earnings-service.ts` (booking); `lib/payments/operations/` (refunds, top-up refunds, goodwill, late earnings); `lib/payments/billing/` and `lib/payments/webhooks/overage-handlers.ts` (invoices, overage); `lib/api/organizations/wallet.ts`; `lib/payments/payouts/`; `app/api/webhooks/utils.ts` (chargebacks, invoice refunds)

## Deprecated & Superseded Approaches

`GRANT` is not a kind. A clawback is not `Dr CASH / Cr EXPERT_PAYABLE`, and a referral reversal does not debit `PLATFORM_FEE`. A refund once left the whole `DISCOUNT` to the fee line; `DISCOUNT` now returns with its funding. Card money no longer debits `CASH` at capture.
