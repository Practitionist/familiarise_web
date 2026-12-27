---
title: B2B worked examples
type: tutorial
band: 50-b2b
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# B2B worked examples

This page follows money through four organisation-sponsored flows with every journal line. The rules are in [funding rails](01-funding-rails-and-permutations.md), [wallet](02-wallet-and-top-ups.md), [rate cards and overage](03-rate-cards-and-overage.md) and [invoices](04-invoices-purchase-orders-and-dunning.md).

The cast is seeded (`prisma/seedFiles/14a-create-organizations.ts`). Rachel is a learner at IIT Madras, which pays from a wallet and also hosts experts; Charlotte owns it and Benjamin and Andrew are its experts. Olivia is a learner at Wipro, which is billed by invoice. Aarav is an expert at LearnPro Academy, a host with a 10 / 10 / 80 rate card. All surnames are Anderson.

All four assume `PLATFORM_GSTIN` is set (otherwise organisation billing is refused) and `ENABLE_HOST_ORGS` is on (otherwise there is no host share). IIT Madras has no rate card, so the default 10 / 10 / 80 applies, and `RATE_CARD_SCOPED_RESOLUTION` is off. Times are IST unless a zone is given.

## Example 1: IIT Madras tops up and a student books (wallet rail)

**Setup.** After `14a` the wallet holds ₹14,75,000.00 (147,500,000 paise); a later seed phase takes one more ₹5,000.00 booking. "IIT Student Coaching Pool" is a `CREDIT_POOL` of ₹10,000.00 (1,000,000 paise) per seat, with a ₹5,000.00 price cap per session and `BLOCK`.

1. **Monday 11 January 2027, 11:00.** Rachel books Benjamin's ₹4,000.00 consultation for Friday 15 January, 15:00. GST adds ₹720.00: ₹4,720.00 (472,000 paise).
2. **Gates.** IIT Madras is `ACTIVE` and sponsors, Rachel is an active learner member with consent, her seat covers consultations, and the wallet is not frozen.
3. **One transaction.** The pool covers it (472,000 is within the price cap and the budget). `walletDebit` takes 472,000, leaving ₹14,70,280.00 (147,028,000 paise). The payment is written `SUCCEEDED` as `org_wallet_...` with one `WALLET` leg, and the seat's `consumedPaise` rises to 472,000, leaving 528,000.
4. **Split.** Benjamin is paid directly (`payoutRecipient = SELF`) and IIT Madras is his only host, so on ₹4,000.00 (400,000 paise) the platform takes 40,000, IIT Madras 40,000 and Benjamin 320,000.

| Journal `booking:<paymentId>` | Dr (paise) | Cr (paise) |
| ----------------------------- | ---------: | ---------: |
| `WALLET(iit-madras)`          |    472,000 |            |
| `PLATFORM_FEE`                |            |     40,000 |
| `ORG_PAYABLE(iit-madras)`     |            |     40,000 |
| `EXPERT_PAYABLE(benjamin)`    |            |    320,000 |
| `GST_PAYABLE`                 |            |     72,000 |
| Total                         |    472,000 |    472,000 |

`assertWalletDebitJournaled` requires that `Dr WALLET` line. Benjamin's earning is held for 48 hours after the session (to 16:00 on Sunday 17 January) and 3 more days while he counts as a new expert, then waits for the weekly payout.

5. **Tuesday 12 January, 10:00.** Charlotte tops up ₹2,00,000.00 (20,000,000 paise). The capture posts `Dr GATEWAY_CLEARING 20,000,000 / Cr WALLET(iit-madras) 20,000,000` under `topup:<clientIdempotencyKey>`, and the wallet reads ₹16,70,280.00 (167,028,000 paise).

**Variations.** If Rachel had booked Andrew, who is salaried (`payoutRecipient = ORGANIZATION`), IIT Madras would take the expert share: `ORG_PAYABLE` 360,000 and no expert line. A second ₹4,720.00 booking fits the pool (944,000 consumed). A third needs 472,000 of the 56,000 left, so checkout refuses it (402, `PROGRAM_SESSION_CAP_REACHED`) and nothing moves. A short wallet is refused with 402 and a frozen one with 409.

**Cancellation.** If Rachel cancels on Thursday 14 January at 10:00, 29 hours ahead, the platform ladder returns 100 %. The wallet and `WALLET` account are credited, a `WALLET_REFUND` audit row is written and the pool use is reversed ([refunds](../30-refunds-disputes/01-refunds.md)).

## Example 2: Wipro's learner goes past the cap (invoice rail)

**Setup.** "Wipro Engineer Leadership Program" is `LICENSED_SEAT`: 12 sessions per seat, a ₹10,000.00 (1,000,000 paise) price cap per session and `CHARGE_ORG`. For this example it also has a 15 % surcharge (`overageSurchargeBps = 1500`) and a ₹20,000.00 (2,000,000 paise) ceiling per cycle, which the seed does not set. The seed also creates no verified domain for Wipro, so add one first. Assume Olivia has used 11 sessions.

1. **Tuesday 12 January 2027, the 12th session.** Olivia books Aarav for ₹4,000.00 (₹4,720.00 with GST). The leg is `INVOICE_ACCRUAL` 472,000 and the journal is `Dr ORG_RECEIVABLE 472,000 / Cr PLATFORM_FEE 40,000, ORG_PAYABLE(learnpro) 40,000, EXPERT_PAYABLE(aarav) 320,000, GST_PAYABLE 72,000`. No cash moves.
2. **Same day, 14:00, the 13th session.** A ₹12,000.00 booking is ₹14,160.00 (1,416,000 paise). The seat is full, so `computeOverage` gives `basePaise` = 1,000,000 (the price cap), `surchargePaise` = 150,000, and 1,150,000 is within the ceiling.
3. **Carve.** 1,000,000 leaves the `INVOICE_ACCRUAL` leg (416,000 stays). An `OVERAGE_INVOICE_ACCRUAL` leg of 1,000,000 + 150,000 + 27,000 GST on the surcharge = 1,177,000 is added. `amountPaise` becomes 1,593,000 and `taxAmountPaise` 243,000. The legs add up (416,000 + 1,177,000), which `payment_legs_sum_to_amount` checks at commit. The `OverageEvent` is `PENDING` with `marginalPaise` 1,177,000.

| Journal `booking:<paymentId>` | Dr (paise) | Cr (paise) |
| ----------------------------- | ---------: | ---------: |
| `ORG_RECEIVABLE(wipro)`       |  1,593,000 |            |
| `PLATFORM_FEE`                |            |    270,000 |
| `ORG_PAYABLE(learnpro)`       |            |    120,000 |
| `EXPERT_PAYABLE(aarav)`       |            |    960,000 |
| `GST_PAYABLE`                 |            |    243,000 |
| Total                         |  1,593,000 |  1,593,000 |

The platform's 270,000 is 10 % of the 1,200,000 price plus the 150,000 surcharge. Aarav is paid on ₹12,000.00, not on the marked-up total.

4. **The 14th, same price.** The cycle's over-cap total would become 2,300,000, past 2,000,000. `computeOverage` returns `BLOCK` whatever the behaviour, checkout throws `PROGRAM_CAP_EXHAUSTED` (402) and nothing is written.

## Example 2b: a credit pool straddling its budget (reference sponsor)

Take Wipro with its seat programme swapped for a `CREDIT_POOL` (assumed, not seeded): ₹50,000.00 (5,000,000 paise) a period, `CHARGE_ORG`, a 10 % surcharge and a ₹10,000.00 ceiling. A learner has used 4,900,000 paise, so ₹1,000.00 is left.

1. The learner books Aarav for ₹5,000.00: ₹5,900.00 (590,000 paise) with GST.
2. The pool covers 100,000. The rest, 490,000, is `basePaise`; the surcharge is 49,000 and its GST 8,820, so the over-cap charge is 547,820. Base plus surcharge (539,000) is within the ceiling.
3. Legs are `INVOICE_ACCRUAL` 100,000 and `OVERAGE_INVOICE_ACCRUAL` 547,820, so `amountPaise` is 647,820 and `taxAmountPaise` 98,820.

| Journal `booking:<paymentId>` | Dr (paise) | Cr (paise) |
| ----------------------------- | ---------: | ---------: |
| `ORG_RECEIVABLE(wipro)`       |    647,820 |            |
| `PLATFORM_FEE`                |            |     99,000 |
| `ORG_PAYABLE(learnpro)`       |            |     50,000 |
| `EXPERT_PAYABLE(aarav)`       |            |    400,000 |
| `GST_PAYABLE`                 |            |     98,820 |
| Total                         |    647,820 |    647,820 |

## Example 3: the overage reaches the invoice

Continue from Example 2, with its first two bookings as Wipro's only unbilled accruals.

1. **Monday 1 February 2027, 04:45 UTC (10:15 IST).** `settle-invoice-accruals` writes one line for each booking: subtotals 400,000 and 1,350,000 (the ₹12,000.00 price plus the ₹1,500.00 surcharge), with GST 72,000 and 243,000. The total is 2,065,000 (₹20,650.00). It draws the purchase order down to 497,935,000 paise, moves the event to `ACCRUED` and issues the invoice, due Friday 2 April (60 days). It posts nothing, because the booking journals already hold the receivable and the GST. (On a seeded database the draft `WIPRO-2026-0001` makes this first number collide.)
2. **Tuesday 16 March.** Wipro pays by card. The capture posts `Dr GATEWAY_CLEARING 2,065,000 / Cr ORG_RECEIVABLE(wipro) 2,065,000` under `invoicepaid:<invoiceId>`, writes the receipt and marks the invoice `PAID`, and the event moves to `CHARGED`.

**What if Wipro paid ₹10,000.00 by bank transfer first?** The receipt posts `Dr CASH 1,000,000 / Cr ORG_RECEIVABLE 1,000,000`, the invoice stays `ISSUED` with 1,065,000 owed, and `/pay` charges that. Suppose a checkout opened before the transfer then captures the old 2,065,000 order: `AMOUNT_MISMATCH` parks it (`unapplied:<pay_id>`, a `ParkedCapture` row and a finding), no receipt is written, and Wipro still owes 1,065,000. An admin refunds it to source from the Backlog tab (or at the Razorpay dashboard), and the refund posts `Dr UNAPPLIED_RECEIPTS / Cr GATEWAY_CLEARING`; the invoice, revenue and GST do not move. Had the invoice already been `PAID` or `VOID`, the finding would say `INVOICE_NOT_PAYABLE` instead. See [capture confirmation](../10-money-in/02-capture-confirmation-and-webhooks.md#captures-no-booking-or-invoice-can-take).

## Example 4: a top-up is refunded after the money was spent

IIT Madras confirmed a ₹5,00,000.00 top-up (50,000,000 paise), spent most of it, and the wallet now holds ₹10,000.00 (1,000,000 paise).

1. **Monday 22 February 2027, 12:00.** Razorpay reports the whole top-up refunded from the dashboard.
2. `bookTopUpRefund` posts `topup-refund:<gatewayRefundId>`: `Dr WALLET(iit-madras) 50,000,000 / Cr GATEWAY_CLEARING 50,000,000`.
3. The cache can give only what it holds, so it falls by 1,000,000 to zero. A negative value would be refused by the database and the webhook would redeliver forever.
4. The other ₹4,90,000.00 (49,000,000 paise) posts `topup-refund-shortfall:<gatewayRefundId>`: `Dr ORG_RECEIVABLE(iit-madras) 49,000,000 / Cr WALLET(iit-madras) 49,000,000`. The net wallet debit of 1,000,000 equals the cache move, so the nightly audit stays clean.
5. If the webhook and the admin door both fire, the second finds the key posted and does nothing.
6. IIT Madras's next ₹5,00,000.00 top-up first pays the receivable (49,000,000) and credits the wallet with 1,000,000.

## Where in code

| Step                     | Code                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Gates, leg, wallet debit | `lib/payments/checkout/org-funding.ts`, `lib/payments/checkout/commit/org-utilization.ts`, `lib/api/organizations/wallet.ts` |
| Split and journal        | `lib/payments/payouts/earnings-service.ts` (`resolveOrgSplit`)                                                               |
| Overage                  | `lib/payments/billing/overage.ts`, `lib/payments/billing/overage-settlement.ts`                                              |
| Rollup, payment, parking | `lib/payments/billing/invoice-rollup.ts`, `lib/payments/billing/org-invoice-settlement.ts`                                   |
| Top-up refund            | `lib/payments/operations/wallet-refund.ts`                                                                                   |

## Deprecated & Superseded Approaches

- Examples that debit `CASH` at a top-up or card payment. Card money lands in `GATEWAY_CLEARING`; only a bank transfer debits `CASH`.
- A refused booking stored as `OverageEvent(BLOCKED)`. It is rolled back and nothing is stored.
- Unseeded sponsors (Acmeware). Use the seeded organisations.
