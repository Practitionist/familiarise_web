---
title: Payment legs
type: reference
audience: engineers changing funding, refunds or the booking journal
status: live
last-reviewed: 2026-12-24
---

# Payment legs

`Payment.amountPaise` says how much was funded. The `PaymentLeg` rows say by what. They become the debit side of [the booking journal](04-postings.md#2-the-booking-journal), and they are the only record of which rail paid. A payment has at most one leg of each source (`@@unique([paymentId, source])`).

## 1. From leg to journal debit

```mermaid
flowchart LR
  accTitle: Funding legs and booking debits
  accDescr: Each leg source debits one ledger account in the booking journal. A licence leg is zero and debits nothing.
  C["CARD"] --> GC["GATEWAY_CLEARING"]
  W["WALLET"] --> WL["WALLET, org"]
  I["INVOICE_ACCRUAL,<br/>OVERAGE_INVOICE_ACCRUAL"] --> AR["ORG_RECEIVABLE, org"]
  R["REFERRAL_CREDIT"] --> PR["PLATFORM_PROMO"]
  L["LICENSE, zero"] --> NO["no debit"]
```

The `DISCOUNT` debit is not a leg. It is the gap between list price plus tax and what the legs fund.

## 2. The sources

| Source                    | Written for                                         | `sourceRef`            | On a refund                                                                            |
| ------------------------- | --------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------- |
| `CARD`                    | a gateway charge                                    | the Razorpay order id  | the gateway refund moves the cash                                                      |
| `WALLET`                  | a wallet booking, debited in the same transaction   | the program assignment | `walletCredit` returns it                                                              |
| `INVOICE_ACCRUAL`         | an invoice-funded booking                           | the program assignment | a reversal leg, unless the invoice is already `PAID`                                   |
| `OVERAGE_INVOICE_ACCRUAL` | the over-cap amount an organisation is invoiced for | the program assignment | the same                                                                               |
| `LICENSE`                 | a licensed seat, amount 0                           | the program assignment | no money; the engagement is restored                                                   |
| `REFERRAL_CREDIT`         | credit spent at checkout                            | the first usage row    | restored [outside the cascade](07-referral-credits.md#5-refunds-and-restoring-credits) |

`OVERAGE_INVOICE_ACCRUAL` is its own source so that it can sit beside the base accrual under the one-leg-per-source rule. The two `*_REVERSAL` sources are written only by refunds and accrual voids, never by a sale.

## 3. The sum identity

**The non-reversal legs, leaving out `REFERRAL_CREDIT` and `LICENSE`, add up to `Payment.amountPaise`.** The check runs when a payment is inserted too, so a payment with a positive amount cannot commit without its legs.

`Payment.amountPaise` is already net of referral credit, so adding the credit leg back would demand the same money twice. The leg exists because the journal must debit the promotion. A licence leg is zero by design: a payment whose only non-reversal legs are zero `LICENSE` legs keeps the full list price as its amount and skips the sum.

A refund never edits an original leg. It adds or grows a negative sibling, one per source, so the originals still add up.

| Rule                                                       | Enforcer (`prisma/migrations/0_baseline_05_payment_guards`)                                        |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| The sum identity                                           | deferred triggers `payment_legs_sum_to_amount` and `payment_amount_vs_legs`                        |
| The amount is not lowered below refunds plus lost disputes | deferred trigger `payment_amount_vs_refunds` (migration `20261229110000_payment_amount_cut_guard`) |
| A reversal leg is negative and no larger than its sibling  | the same triggers                                                                                  |
| An original leg is not negative                            | check `payment_leg_nonreversal_nonnegative`                                                        |
| One leg per source                                         | the unique index on `PaymentLeg`                                                                   |

The database guarantees this, so no application code re-reads the legs to check them.

## 4. Worked examples

Each row is one `Payment` for Hannah's consultation, listed at ₹1,000.00, with 18 % GST.

| Case                                  | Legs (paise)                            | `amountPaise` |
| ------------------------------------- | --------------------------------------- | ------------: |
| Charlotte pays by card                | `CARD` 118,000                          |       118,000 |
| Charlotte uses a 10 % code and credit | `CARD` 100,378, `REFERRAL_CREDIT` 5,822 |       100,378 |
| She books on an organisation's wallet | `WALLET` 118,000                        |       118,000 |
| She books on a licensed seat          | `LICENSE` 0                             |       100,000 |

A licensed booking carries no GST on the payment, because the licence invoice books it. A member who is charged for going over a cap pays a separate side payment with its own `CARD` leg, not a second leg on the booking ([rate cards and overage](../50-b2b/03-rate-cards-and-overage.md)).

## 5. How a refund is split across legs

`applyRefundCascade` returns `floor(leg × refund ÷ amountPaise)` to each leg with a positive amount, and the last one takes the rounding remainder, so the parts equal the refund. When the legs add up to more than the amount, `REFERRAL_CREDIT` is left out of the split, so only money that was paid goes back.

## 6. What the payer is shown

A screen reads the legs, not `Payment.paymentMethod`. That column is the instrument: `CARD` when a gateway order is minted, Razorpay's method once a capture reports one, and `NONE` where no instrument paid.

| Function (`lib/appointments/payment-display.ts`) | Gives                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------- |
| `paymentRailLabel`                               | the short "via …" wording                                                       |
| `paymentFundingBreakdown`                        | one entry per rail, both accrual sources merged, reversal and zero legs dropped |

In the second example Charlotte reads "card / UPI" for ₹1,003.78 and "referral credit" for ₹58.22. Organisation funding is detected by `isOrgFundedLegs` (`lib/payments/org-funded.ts`): a `WALLET`, `INVOICE_ACCRUAL` or `LICENSE` leg.

## Where in code

`lib/payments/checkout/commit/payment-legs.ts`, `lib/payments/checkout/commit/org-utilization.ts`, `lib/payments/billing/overage-settlement.ts`, `lib/payments/operations/refund.ts`, `lib/appointments/payment-display.ts`

## Deprecated & Superseded Approaches

The identity once counted `REFERRAL_CREDIT`, so the trigger refused every checkout that spent credit. A refund once edited the original accrual leg. A TypeScript copy of the trigger logged drift after checkout; do not recreate it. `lib/payments/payment-legs.ts` still describes a `CARD` `sourceRef` as a gateway payment id and names Stripe and `WalletEntry`; the writers store the order id, and nothing imports that module.
