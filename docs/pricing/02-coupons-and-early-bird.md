---
title: Coupons and early-bird
type: explanation
status: designed-not-active
last-reviewed: 2026-12-24
---

# Coupons and early-bird

**Everything on this page is designed and not built (planned).** Today a discount code is always the platform's: no expert or organisation can make one, it works only at booking checkout, the platform pays for it and the seller is paid on the list price ([overview](00-overview.md)). The design below adds a **seller code**, made and paid for by a seller (an expert or an organisation) for their own offerings. The first build is for digital products only; bookings come later.

## Two kinds, two bases

Look for which number each kind changes.

```mermaid
flowchart TB
  accTitle: Seller codes and platform codes
  accDescr: A seller code lowers the price first and every later figure uses the net price. A platform code is a discount inside the derivation, capped by the floor, and the seller is still paid on the list price.
  L["List price"] --> K{"Who funds the code?"}
  K -->|"seller"| N["Net price = list - discount"]
  N --> B["GST, fee, seller's share<br/>and TDS on the net"]
  K -->|"platform"| P["Discount inside<br/>deriveCheckoutAmount,<br/>capped by the floor"]
  P --> Q["Seller paid on<br/>the list price"]
```

### Why a seller code lowers the price and a platform code discounts it

**Decided** 5 and 6 December 2026 by the owner. **Enforced by** nothing yet.

A seller code works out the net price first, and that net price is the base of everything: it is what `deriveCheckoutAmount` receives, what is stored as `Payment.originalAmountPaise`, what GST is charged on and what the fee and the seller's share come from. So earnings, the ledger, refunds, credit notes and the product capture's arithmetic need no change, the profitability floor holds by construction (platform promo on the order is capped on the net), and a fee waiver keeps working because the order carries no platform promo.

| Considered                                                      | Why not                                                                                         |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Keep the list price as the base and teach earnings a second one | It edits the earnings service, the booking journal and the refund reversal for the same numbers |
| A higher platform share on seller codes                         | A very small code posted publicly would cut the take on every sale through it                   |
| Free seller codes                                               | They need a new free-claim path and let a seller hand out copies to collect verified reviews    |

**Example.** A ₹1,000.00 product with a 20 % seller code on a registered platform: net ₹800.00, GST ₹144.00, the buyer pays ₹944.00.

| Buyer arrived by (illustrative rates) | Platform fee | Seller's share | Gateway, worst case | Left for the platform |
| ------------------------------------- | -----------: | -------------: | ------------------: | --------------------: |
| The seller's own link (10 %)          |       ₹80.00 |        ₹720.00 |              ₹33.42 |                ₹46.58 |
| The marketplace (20 %)                |      ₹160.00 |        ₹640.00 |              ₹33.42 |               ₹126.58 |

The gateway charges on the total with GST and the fee is taken on the net price, so on a registered platform the fee rate must exceed the gateway rate times 1.18: 3.54 % becomes about 4.18 % of the net. A 4 % fee on a ₹1,000.00 net sale is ₹40.00 against ₹41.78 of gateway cost. Above that rate no discount turns a sale negative, because both scale with the net price; a fee-waived sale loses the gateway cost with or without a code. The approved rates are kept in Notion (Familiarise / Finance and Pricing / Finance Lever Register).

**Look again when** bookings get seller codes.

## Rules the owner has set

- A seller code does not change the fee rate. The rate follows how the buyer arrived, charged on the net price.
- A seller code is any percentage from 1 to 99, so long as the net price is at least the ₹1.00 minimum paid price. It cannot make a product free.
- It is typed at checkout only, never shown on a public page. A public offer line would be a price reduction announcement that must show the prior price.
- A platform-funded discount never exceeds the platform's fee on the sale, one discount per order, a code replaces the welcome discount, and referral credits may still pay part of the total.

The first build also follows these:

- **Only seller codes on products.** Platform codes, the welcome discount and credits stay off product checkout: each spends platform money, and the capture would have to accept a base that differs from the amount charged.
- **Codes share one namespace**, so the existing unique index and booking lookup are unchanged. Per-seller namespaces can come with seller codes on bookings.
- **Every booking door refuses a seller code** (the validate route, `calculateAmountAndValidate` and `lockCodeStillPricingOrder`), and every product door accepts only that owner's code, rechecked under the lock. Without all three, a seller's code would be spent as platform money.
- **An organisation's codes are made by a member with `catalog.manage`**, the permission that gates its products.
- **A buyer sees one sentence for every refusal**, "This code can't be used on this product.", so it never reveals another seller's code.

## What is stored

All additive, in a migration with its CHECK.

| Object                   | Columns                                                                                                 | Purpose                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `DiscountCode`           | `fundedBy` (`PLATFORM` default, or `SELLER`), `expertProfileId?`, `organizationId?`, `createdByUserId?` | Existing rows are platform codes; a seller code has exactly one owner, a platform code none             |
| `DiscountCodeProduct`    | `discountCodeId`, `digitalProductId`                                                                    | Limits a seller code to products; no rows means all of the owner's                                      |
| `DigitalProductPurchase` | `discountCodeId?`, `listPricePaise?`, `discountPaise?`, `discountUseReleasedAt?`                        | What a pending order was priced with; `discountUseReleasedAt` is null while the row still holds its use |
| `Payment`                | `sellerDiscountPaise?`                                                                                  | The seller's discount, for the invoice line and reports; `discountCodeId` is set as for a platform code |

The tax invoice shows list price, the discount with the code's name, and the taxable (net) value: a discount recorded before supply is excluded under CGST section 15(3)(a), and a simply lower price is the transaction value under 15(1). **The accountant should confirm the wording before the build ships.** A refund returns what the buyer paid, with a credit note proportional to the invoice as today.

## Uses and the pending order

A seller sets a percentage, taken off the list price and rounded to the paisa, and, optionally, a total number of uses and an expiry, can pause and resume, and never edits or deletes a code, because sales point at it. There are no fixed-amount seller codes: one amount means something different on each product and can exceed a cheap one's price. There is no per-buyer limit: a buyer holds a product once.

A use is taken in the transaction that creates the pending purchase: lock the product row and then the code row (the same order as the capture, so the two never deadlock), check it is active, unexpired, under its limit and owns and covers this product, then increment. It is returned when the purchase fails or expires, at every door that fails one, by one compare-and-set on the status and `discountUseReleasedAt`, so it is returned once. A paid sale keeps its use after a refund. A resumed order keeps its code and price; changing the code makes a new order and returns the old use.

A payment can still arrive on a superseded order, because the gateway order is not cancelled. In the capture transaction, after locking the product row and then the code row: a row still holding its use settles; a returned one takes it again only if the code is under its limit (pause and expiry are not re-checked, since the buyer paid a price that was valid); at the limit the capture is refunded in full through the existing staged auto-refund. So no more sales settle at the discount than the code allows, even when two captures race. If a buyer changes codes and then pays the old order, it settles when it can take its use back, and a later payment on the new order is refunded by the already-owns check; otherwise the old payment is refunded and the buyer completes the new order.

## How a seller code meets the rest

| Mechanism                  | Rule                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------- |
| Own-link or marketplace    | Resolved as for any sale; the rate applies to the net price                           |
| Fee waiver                 | Unaffected: a zero fee on the net price                                               |
| Organisation rate card     | Applies to the net price, the gross it reads                                          |
| Welcome discount, credits  | Not on products at first; when bookings get seller codes, a code replaces the welcome |
| Recorded sale price        | Unaffected: a typed code is not a public reduction and writes no price history        |
| Reviews, refunds, disputes | A coded buyer is a verified buyer; money reverses in proportion, as today             |
| TDS                        | Not yet checked; the build confirms which stored amount withholding reads             |

## What the build contains, and what it must settle

The schema alone first, then the seller screen (Studio and the organisation catalog), the code field in the product purchase panel with a validate route behind `discountLimiter`, the purchase route (net price before pricing, use taken with the pending row), the capture (`discountCodeId`, `sellerDiscountPaise`, the returned-use rule), the invoice and receipt lines, and the guard at the booking doors.

- A referred buyer whose first paid purchase is a product loses the welcome discount: `resolveSource()` in `lib/referrals/attribution.ts` counts any earlier successful payment, so a later booking is priced as marketplace and the referrer gets nothing.
- A referred expert's first product sale does not qualify their own referral either: the product capture records the relationship, and only booking sales write the qualifying event (`lib/referrals/capture.ts`).
- Today's capture refunds a `FAILED` product order whose base differs from the product's current list price (`lib/payments/webhooks/digital-product-purchase.ts`). A seller-coded order's base is the net price, so the build must compare it with the list price the row stored, or every late payment on such an order is refunded.
- The seed codes have no use limit, expiry or cap, so only the platform floor bounds them. Deactivate them before launch, never delete them, because seed payments point at them ([go-live](../../.claude/skills/go-live/SKILL.md)); the go-live checklist has no line for it.

## Later: coupons on bookings, and early-bird

**Expert coupons on a booking plan** would add an owner and the plans a code covers, a percentage ceiling and validity window, one `DiscountCodeUse` row per redemption written in the payment transaction (voided, not deleted, when a pending payment ends unpaid) and a per-buyer limit held by a partial unique index over live uses, so two checkouts cannot both succeed. The plan's owner creates the code in the app, not by SQL; it is checked at preview and again in the checkout transaction, and a failure is a typed error, never a silent fall-through to the full price.

**Early-bird.** A webinar or class plan may carry one optional price and one real deadline. Before it the base price (step 1) is the early-bird price, after it the list price; there is no second tier and no countdown that resets. The server decides with its own clock when the order is minted, so a tab left open cannot extend it. A buyer who joins the waitlist pays the price current when they buy, and pricing never reserves a seat. Because it is the base, a code or the welcome discount may still be the one step 2 modifier.

**The prior-price rule.** From 1 January 2027 the Consumer Protection (E-Commerce) (Amendment) Rules 2026 (G.S.R. 789(E)) require an announced reduction to show a prior price, the lowest the service was offered at in the 30 days before ([PIB, 2026](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2308759&lang=2&reg=48)). Digital products do this from their price history (`struckPricePaise`). Booking plans have no history, so an early-bird price is stated as "early-bird price until <date>" with the later price named, never as a discount from an invented higher number, and no countdown or "3 seats left" appears unless it reflects a real deadline or seat count. The [compliance pages](../compliance/06-dark-pattern-self-audit.md) hold the legal detail.

## Where in code (what the build would touch)

- `lib/payments/pricing/derive-checkout-amount.ts`, `digital-product-price.ts`.
- `lib/payments/webhooks/digital-product-purchase.ts` (`settleCapture`), `standalone-sale-capture.ts` (`resolveStandaloneCharge`).
- `app/api/payments/discounts/validate/route.ts`, `lib/payments/checkout/pricing.ts`, `commit/payment-legs.ts`.
- `app/api/digital-products/[productId]/purchase/route.ts`, `app/explore/products/[slug]/ProductPurchasePanel.tsx`.

## Deprecated & Superseded Approaches

- **An expert-funded reduction as a platform code.** It would silently make the platform pay.
- **A fixed "suggested code" button on checkout** for a code that is not a database row.
- **Coupons first on booking plans, products last.** The seller-code design builds products first.
