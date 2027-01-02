---
title: One order, one pipeline
type: reference
status: live
last-reviewed: 2026-12-24
---

# One order, one pipeline

Every order passes through the same slots in the same order. Each slot has one funder and one cap, so levers do not multiply when a buyer holds several. This page is the rulebook; the code is named in the [overview](00-overview.md) and the commit in [checkout](../finance/10-money-in/01-checkout-and-pricing.md). The expert-funded items are **(planned)**.

## The five slots

Look for where the single pre-tax modifier sits relative to GST.

```mermaid
flowchart LR
  accTitle: The five pricing slots
  accDescr: A list price takes one pre-tax modifier, then GST, then referral credits. The platform fee is then taken from the expert's side.
  A["1 Base price"] --> B["2 One pre-tax<br/>modifier"]
  B --> C["3 GST<br/>18 % or 0 %"]
  C --> D["4 Referral<br/>credits"]
  D --> E["5 Platform fee"]
```

| Step | Lever                                                                             | Funded by                                                             | Cap                                                                                    | GST                                             | TDS 194-O                                           |
| ---- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------- |
| 1    | List price, or an early-bird price inside its window **(planned)**                | none                                                                  | none                                                                                   | starts the taxable value                        | the gross base is the sale price                    |
| 2    | At most one: a platform code, a seller code **(planned)** or the welcome discount | platform for platform codes and welcome; the seller for a seller code | platform-funded: the platform-funded floor; seller code: 1 to 99 %, net at least ₹1.00 | reduces the taxable value; the invoice shows it | platform-funded: none; seller-funded: the net price |
| 3    | GST at 18 %, or 0 % while unregistered                                            | buyer                                                                 | none                                                                                   | computed only by `determineTax`                 | excluded from the base                              |
| 4    | Referral credits, after tax                                                       | platform                                                              | shares step 2's platform-funded floor                                                  | none: GST stays on the pre-credit value         | none                                                |
| 5    | Platform fee: marketplace or own-link rate, or 0 under a waiver                   | the expert's side                                                     | a waiver order gets no platform promo                                                  | none                                            | none                                                |

Treating a credit as part of the value (the reading the decision took from CBIC Circular 243/37/2024-GST) is the current position, not a settled one ([TP-1](../finance/60-tax/06-open-gst-questions-for-the-accountant.md)).

## The rules

| Rule                                                    | Enforcer                                                                                             |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| A code and the welcome discount never stack             | `deriveCheckoutAmount` drops the welcome discount when a code is present                             |
| Discount, then GST on the discounted base, then credits | `deriveCheckoutAmount`; a fixed code never takes more than the price (`computeDiscountPaise`)        |
| Platform promo on one order stays within one cap        | `platformFundedCapPaise`, used by the server, the preview and the code-validate route                |
| No promo on a fee-waiver or host-organisation order     | `takeCannotFundPromo`; a code is refused with `DISCOUNT_NOT_APPLICABLE` before any use is spent      |
| A waiver is never spent on an order that carries promo  | `consumeFeeWaiver`                                                                                   |
| The platform margin is never negative                   | the floor, pinned by `__tests__/payments/pricing-levers-invariants.test.ts` across every combination |
| No GST while unregistered; a bad GSTIN refuses          | `determineTax`, `currentGstRegime`                                                                   |
| Funding legs add up to `Payment.amountPaise`            | `payment_legs_sum_to_amount`, with the credit leg excluded because the amount is already net of it   |
| No fake countdown or scarcity                           | a rule with no code to enforce it; none exists                                                       |
| A struck-through price only with the lawful prior price | only digital products show one (`struckPricePaise`)                                                  |

## Why the cap uses the fee

The platform fee is the only money the platform keeps from an order, so it is the only money that can fund a promotion without taking from the expert. The cap is the fee less the estimated gateway cost: `GATEWAY_COST_BPS` (354) is Razorpay's highest rate, 3 % (international cards, Amex, Diners, EMI), plus 18 % GST on it, on the largest amount the order can charge, rounded up.

**Co-hosts and organisations.** The cap reads one fee, and it holds for a team too: a co-host outside the plan's organisation pays the same stamped rate on their part, so a ₹1,000.00 webinar at 20 % leaves the platform ₹200.00 however it is shared. An expert whose sales go through a host organisation is settled by that organisation's share rule, which the cap does not read, so their offerings take no platform promo at all. Reading the share rule instead, so their buyers could use a code, is an open owner decision.

### Why one shared cap, and one slot each

**Decided** 8 and 9 November 2026 by the owner. **Enforced by** `platformFundedCapPaise` and `deriveCheckoutAmount`.

Every lever was platform-funded, and discount codes had no cap at all, so a generous code could lose money on an order. One cap across code, welcome discount and credits, and one pre-tax slot, keep combinations from multiplying.

| Considered                     | Why not                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------- |
| A separate cap for each lever  | Three unrelated rules, none of which held the order as a whole; a code had none |
| Estimate the gateway at 2.36 % | It covers only the 2 % methods, so an order paid another way could lose money   |

**Example.** A referred learner buys a ₹1,000.00 consultation on the marketplace. The programme promises 20 %, ₹200.00, and the cap holds the welcome discount to ₹158.22.

## Worked example

Priya Anderson buys a ₹1,000.00 (100,000 paise) consultation from Hannah Anderson. The platform fee is 20 %, ₹200.00 (the fallback until a schedule is approved; the approved rates are kept in Notion (Familiarise / Finance and Pricing / Finance Lever Register)). Registered, the gateway estimate is 3.54 % of ₹1,180.00, rounded up: ₹41.78, so the cap is ₹158.22. The numbers are what `deriveCheckoutAmount` returns.

### A: registered, marketplace, referred learner

| Step                                                   |  Paise |  Rupees |
| ------------------------------------------------------ | -----: | ------: |
| Welcome discount: 20 % would be ₹200.00, capped        | 15,822 | ₹158.22 |
| Taxable value                                          | 84,178 | ₹841.78 |
| GST at 18 %                                            | 15,152 | ₹151.52 |
| Priya pays                                             | 99,330 | ₹993.30 |
| Referral credits (the cap is used up)                  |      0 |   ₹0.00 |
| Hannah's share, 80 % of the list price                 | 80,000 | ₹800.00 |
| Gateway cost, worst case 3.54 % of ₹993.30, rounded up |  3,517 |  ₹35.17 |
| Platform margin: 99,330 - 15,152 - 80,000 - 3,517      |    661 |   ₹6.61 |

TDS is computed on the ₹1,000.00, not on the taxable value. At the domestic 2.36 % the gateway would cost ₹23.45 and the margin would be ₹18.33.

### B: unregistered, same order

The estimate is on ₹1,000.00 (₹35.40), so the cap is ₹164.60. Priya pays **₹835.40** with no GST and gets a receipt. Hannah still earns ₹800.00, and the platform keeps 83,540 - 80,000 - 2,958 = 582 paise (₹5.82).

### C: own-link buyer, at an illustrative 10 % fee

The fee is ₹100.00 and the cap ₹58.22 registered (₹64.60 unregistered). No welcome discount applies, so the cap matters for a code or credits. Hannah earns ₹900.00.

### D: a seller-funded 10 % code **(planned)**

The seller pays. The price becomes ₹900.00, the fee 20 % of it (₹180.00), Hannah's share ₹720.00, GST ₹162.00, the buyer pays ₹1,062.00, TDS is on ₹900.00, and no welcome discount applies ([coupons](02-coupons-and-early-bird.md)).

## Deprecated & Superseded Approaches

- **A cap on each promotion** (code uncapped, welcome and credits held only by programme config). The programme caps remain as extra limits under the one shared floor; do not add a fourth.
- **GST whatever `PLATFORM_GSTIN` said.** `determineTax` takes the regime now; never call it with a hard-coded `true`.
- **Calling a code expert-funded.** A platform code leaves the earnings base at the list price; only a seller code **(planned)** lowers it.
