# ADR: Discount codes: seller-funded and platform-funded, designed once, built for digital products first

- **Status**: Accepted (6 December 2026). Nothing in this record is built yet. Three choices were made by the owner on 5 December and are marked "decided"; the owner approved proposals P1 to P6 as written on 6 December. Each proposal still names the alternative it rejects.
- **Date**: 2026-12-05
- **Author**: Platform engineering
- **Related**: issue #3223 (this design, then the product build); issue #3222 (the product page work it belongs to); issue #3225 (a seller shows a code on the product page, later); issue #3226 (a transaction charge or buyer fee, a separate decision).
- **Supersedes**: nothing.

## Context

A discount code today is always the platform's. No screen creates one: the rows come from the seed file. A code works only at booking checkout, the platform pays for it, and the seller is paid on the list price. The owner wants two tagged kinds:

- a **seller code**, created by a seller (an expert or an organisation) for their own offerings and paid for by that seller;
- a **platform code**, created by the platform and paid for by the platform, as today.

Codes, the referral welcome discount, referral credits and the fee source all pass through one pricing function, so the design has to hold for bookings and products together. The build that follows this record is for digital products only. Bookings follow in a later session.

Vocabulary: the _list price_ is the price on the offering. The _net price_ is the list price less a seller code's discount. The _take_ is the platform's fee on a sale. _Paise_ are hundredths of a rupee; all money is integer paise.

## How it works today

Read from the code on 5 December 2026.

1. **One pricing function.** `deriveCheckoutAmount()` in `lib/payments/pricing/derive-checkout-amount.ts` takes the list price and applies, in order: one pre-tax discount (a code, or the referee's welcome discount when there is no code), GST on the discounted base, then referral credits against the tax-inclusive total.
2. **The platform pays, within a floor.** Every platform-funded stage together stays within `platformFundedCapPaise()` (`lib/payments/pricing/platform-funded-cap.ts`): the take on the list price less a worst-case gateway estimate of 3.54% of the largest amount the order can charge (the list price, plus GST when registered). A code whose cap is zero is refused with `DISCOUNT_NOT_APPLICABLE`.
3. **The seller is paid on the list price.** `createEarningsFromPayment()` in `lib/payments/payouts/earnings-service.ts` takes `Payment.originalAmountPaise` (the list price) as the gross. The fee and the seller's share are both computed from it. No discount today reduces a seller's earnings.
4. **The discount is not stored.** `Payment` stores `originalAmountPaise`, `taxAmountPaise`, `amountPaise`, `discountCodeId` and `welcomeDiscountPaise`. Readers recover the discount by subtraction. The booking journal debits it to the `DISCOUNT` ledger account, and referral credits to `PLATFORM_PROMO`.
5. **The invoice.** GST is charged on the discounted base. The tax invoice's taxable value is the discounted price, and the PDF shows a "Discount" line computed from `originalAmount` less the taxable value.
6. **Uses.** A use is taken when the pending payment is created, under a row lock on the code, after the code is re-validated (`settleCheckoutLegs()` in `lib/payments/checkout/commit/payment-legs.ts`). It is returned when a pending payment expires or fails (`returnDiscountUse()`), and kept after a refund. There is one limit, `maxUses`, for all buyers together.
7. **`DiscountCode` has no owner, no funding kind and no scope.** `code` is unique across the table.
8. **Products take no code.** `deriveDigitalProductChargeForBuyer()` passes only the price, the buyer's country and the GST regime. The capture accepts an order's notes only when the base and the tax add up to the amount charged (`resolveStandaloneCharge()`).

## Decided by the owner (5 December 2026)

| #   | Decision                                                                                                                                                    | Alternative rejected                                                                                                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | A seller code does not change the platform fee rate. The rate follows how the buyer arrived (own link or marketplace). The fee is charged on the net price. | Udemy's rule, where an instructor's coupon earns the higher share: a 1% code posted publicly would halve the take on every marketplace sale.    |
| 2   | A seller code may be any depth, as long as the net price is at least the ₹1 minimum paid price. A code cannot make a product free.                          | Free codes (Gumroad, Udemy): they need a code-aware free-claim path and let a seller hand out copies to collect verified reviews.               |
| 3   | A seller code is typed at checkout only. Nothing about it appears on a public page.                                                                         | An on-page offer line: from 1 January 2027 that is a public price-reduction announcement, which must show the 30-day prior price (issue #3225). |

Earlier decisions this record builds on (issue #3222): two tagged kinds; a platform-funded discount never exceeds the platform's fee on that sale; one discount per order; a code replaces the referral welcome discount; referral credits may still pay part of the total.

## The design

### 1. A seller code lowers the price; a platform code is a discount on the price

This is the whole design in one sentence, and the rest follows from it.

- **Seller code.** The net price is worked out first: list price less the code's discount. The net price is then the base of everything: it is what `deriveCheckoutAmount()` receives as `basePaise`, what is stored as `Payment.originalAmountPaise`, what GST is charged on, what the fee is taken from and what the seller's share is computed from.
- **Platform code.** Unchanged. It is the `discount` argument inside `deriveCheckoutAmount()`, capped by the platform floor, and the seller is paid on the list price.

Why this shape:

- **No change to earnings, the ledger, refunds or credit notes.** They all read `Payment.originalAmountPaise` and `Payment.amountPaise`, and for a seller-coded sale those already hold the right numbers. `lib/payments/payouts/**`, `lib/payments/operations/refund.ts` and `app/api/webhooks/utils.ts` are not edited.
- **The profitability floor holds by construction.** Any platform-funded stage on the same order (referral credits today, and whatever comes later) is capped by `platformFundedCapPaise()` on the base it is given, which is now the net price. Credits can never exceed the take actually earned.
- **The fee waiver keeps working.** A waiver is refused on an order that carries platform promo. A seller-coded order carries none, and the existing test (`carriesPromo` in `lib/payments/pricing/platform-fee.ts`) reads it that way without a change.
- **The product capture needs no new arithmetic.** The order's notes still carry a base and a tax that add up to the amount charged.

Alternative rejected: keep `originalAmountPaise` as the list price and teach earnings a second base. That edits the earnings service, the booking journal and the refund reversal for every offering, for the same numbers.

### 2. What is stored

All additive.

| Object                   | Columns                                                                                                                | Purpose                                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DiscountCode`           | `fundedBy` (`PLATFORM` or `SELLER`, default `PLATFORM`), `consultantProfileId?`, `organizationId?`, `createdByUserId?` | The tag and the owner. Every existing row is a platform code. A CHECK in `prisma/sql/check-constraints.sql`: a seller code has exactly one owner and a platform code has none.  |
| `DiscountCodeProduct`    | `discountCodeId`, `digitalProductId`                                                                                   | The products a seller code is limited to. No rows means every digital product of its owner. Bookings add their own target table later.                                          |
| `DigitalProductPurchase` | `discountCodeId?`, `listPricePaise?`, `discountPaise?`, `discountUseReleasedAt?`                                       | What the pending order was priced with, so a resumed order keeps its terms and a failed one returns its use. `discountUseReleasedAt` is null while the row still holds its use. |
| `Payment`                | `sellerDiscountPaise?`                                                                                                 | The seller-funded discount on this sale, for the invoice line, the receipt and reports. `discountCodeId` is set as it is for a platform code.                                   |

`code` stays unique across the table (see proposal 6).

### 3. The arithmetic, with a worked example

A ₹1,000 product, a seller code for 20%, a GST-registered platform, a buyer in India.

| Line            | Rule                                                        | Amount    |
| --------------- | ----------------------------------------------------------- | --------- |
| List price      | The product's price                                         | ₹1,000.00 |
| Seller discount | 20% of the list price, rounded to the paisa                 | −₹200.00  |
| Net price       | List less discount; stored as `Payment.originalAmountPaise` | ₹800.00   |
| GST             | 18% of the net price                                        | ₹144.00   |
| Buyer pays      | Net plus GST                                                | ₹944.00   |

What each side keeps, by how the buyer arrived (illustrative rates: 10% own link, 20% marketplace; the approved rates are kept in Notion (Familiarise / Finance and Pricing / Finance Lever Register); the gateway figure is the code's worst-case estimate, 3.54% of ₹944):

| Buyer arrived by      | Platform fee | Seller's share | Gateway, worst case | Left for the platform |
| --------------------- | ------------ | -------------- | ------------------- | --------------------- |
| The seller's own link | ₹80.00       | ₹720.00        | ₹33.42              | ₹46.58                |
| The marketplace       | ₹160.00      | ₹640.00        | ₹33.42              | ₹126.58               |

A seller-funded discount never turns a sale negative before storage while the fee rate exceeds the gateway rate, because the fee and the gateway cost both scale with the net price. A fee-waived sale loses the gateway cost with or without a code. Until the fee schedule is approved both rates are 20%.

### 4. GST, the invoice and the credit note

The platform bills as principal supplier. The value of the supply is the net price: the price actually charged. The tax invoice shows three lines for a seller-coded sale: the list price, the discount with the code's name, and the taxable value (the net price), from `Payment.sellerDiscountPaise`. A discount recorded on the invoice before the supply is excluded from the value under section 15(3)(a) of the CGST Act, and a price that is simply lower is the transaction value under section 15(1); the invoice satisfies either reading. **The owner's CA should confirm this wording before the build ships.**

A refund returns what the buyer paid. The credit note is proportional to the invoice, as today; nothing in its computation changes.

### 5. Uses, limits and the pending order

- A seller sets, per code: the percentage, an optional total number of uses and an optional expiry. A seller can pause and resume a code. A code is never deleted or edited, because sales point at it; a seller who wants different terms makes a new code.
- A use is taken in the transaction that creates the pending purchase row: lock the code row, re-check that it is active, unexpired, under its limit, owned by this product's seller and covers this product, then increment. This is the booking path's sequence.
- A use is returned when the pending purchase fails or expires, at every door that fails a pending purchase (the purchase route's re-mint, the recovery sweep, a failed capture). The return is one statement: a compare-and-set on the purchase's status and on `discountUseReleasedAt` being null, which stamps it, with the decrement in the same transaction, so a use is returned once. A paid sale keeps its use after a refund, as a booking does.
- A resumed pending order keeps the code and price it was minted with. A buyer who changes or removes the code gets a new order; the old one fails and returns its use.
- **A capture on an order whose use was returned.** Nothing cancels a gateway order today, so a payment can still arrive on an order that was superseded or had expired; today's capture settles such a `FAILED` row when the product is still on sale and the buyer does not hold it. With a code that must not sell more uses than the code has. In the capture transaction, after the product row and then the code row are locked (the same order as at mint):
  - a row that still holds its use (`discountUseReleasedAt` null) settles;
  - a row whose use was returned takes one again only if the code is under its limit, clears the stamp and settles. Pause and expiry are not re-checked here: the buyer paid a price that was valid when the order was made;
  - if the limit is reached, the row does not settle and the capture is refunded in full through the existing staged auto-refund.
- The order "the buyer changes the code, the new order commits, then the payment on the old order arrives" follows from the same rule. If the old row can take a use back it settles and the buyer owns the product; a later payment on the new order is refunded by the existing already-owns check, or the new order expires and returns its use. If it cannot, the old payment is refunded and the buyer completes the new order. Two captures racing for the last returned use are serialised by the code row's lock. Either way no more sales settle at the discount than the code allows.
- No per-buyer limit: a buyer can hold a product only once.

### 6. The six proposals, approved by the owner on 6 December 2026

| #   | Proposal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Why                                                                                                                                                                                                                                                                                    | Alternative                                                                                                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | **The first build is seller codes on products, and nothing else.** Platform codes, the referral welcome discount and referral credits stay off product checkout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Each of those spends platform money, and on an own-link sale the room is 5.8% of the price after the gateway. Each also needs the product capture to accept a base that differs from the amount charged. They deserve their own decision.                                              | Open product checkout to platform codes and credits in the same build.                                                                                                                   |
| P2  | **A seller code is a percentage, 1 to 99.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A fixed amount behaves differently on every product it covers and can exceed a cheap product's price.                                                                                                                                                                                  | Allow fixed amounts too, refused where the net price would fall under ₹1.                                                                                                                |
| P3  | **Codes share one namespace.** A seller's code must be unused across the platform.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | It needs no change to the existing unique index or to how booking checkout looks a code up.                                                                                                                                                                                            | A namespace per seller: friendlier ("LAUNCH10" for everyone), but it replaces the unique index with partial ones and changes the booking lookup. Revisit when bookings get seller codes. |
| P4  | **Booking checkout accepts platform codes only, at all three of its doors.** A code is read in three places with no shared check: the validate route (`app/api/payments/discounts/validate/route.ts`), the pricing read (`calculateAmountAndValidate()` in `lib/payments/checkout/pricing.ts`) and the commit (`lockCodeStillPricingOrder()` in `lib/payments/checkout/commit/payment-legs.ts`). Each refuses a seller code, and the commit rechecks the kind under the reservation lock. Product checkout mirrors it: its validate route, its pricing and its mint each accept only a seller code of that product's owner, rechecked under the lock. | Without it, a seller's code typed at a booking checkout would be found and spent as platform money. A guard at one door only leaves either a quote that dies at checkout or a stale quote that still spends the wrong kind. This is the only booking-side change in the product build. | None safe.                                                                                                                                                                               |
| P5  | **An organisation's seller codes are made by a member with `catalog.manage`**, the permission that already gates its products.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | It reuses the existing gate.                                                                                                                                                                                                                                                           | A new permission.                                                                                                                                                                        |
| P6  | **The refusal a buyer sees is one sentence for every reason**: "This code can't be used on this product."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | It does not reveal whether a code exists for another seller.                                                                                                                                                                                                                           | Specific messages.                                                                                                                                                                       |

### 7. How a seller code meets the other mechanisms

| Mechanism                            | Rule                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Own-link and marketplace rate        | The source is resolved as for any sale; the rate applies to the net price (decided, 1).                                                          |
| Fee waiver                           | Unaffected. A waived sale has a zero fee on the net price.                                                                                       |
| Organisation rate card               | Applies to the net price, since the gross it reads is `Payment.originalAmountPaise`.                                                             |
| Referral welcome discount            | Not on products in the first build (P1). When bookings get seller codes: a code replaces the welcome discount, so pricing is called without one. |
| Referral credits                     | Not on products in the first build (P1). When allowed: capped on the net price, by construction.                                                 |
| Platform code                        | One discount per order: an order carries a seller code or a platform code, never both.                                                           |
| Recorded sale price (struck-through) | Unaffected. A typed code is not a public price reduction and writes no price history.                                                            |
| Reviews                              | A buyer who paid with a code is a verified buyer like any other.                                                                                 |
| Refund and dispute                   | The buyer is returned what they paid; the seller's and the platform's shares reverse in proportion, as today.                                    |
| Tax withheld from the seller (TDS)   | Not checked for this record. The build confirms which stored amount the withholding reads before it ships.                                       |

### 8. What gets built for products

1. The schema above, alone, first.
2. A seller screen in Studio and in the organisation catalog: list, create, pause, resume.
3. A code field in `app/explore/products/[slug]/ProductPurchasePanel.tsx`, with a validate route for products behind the existing `discountLimiter`.
4. The purchase route: resolve the net price before pricing, take the use with the pending row, carry the code on resume.
5. The capture: stamp `discountCodeId` and `sellerDiscountPaise` on the `Payment`, and apply the returned-use rule of section 5 before settling.
6. The invoice and receipt lines.
7. The guard at the three booking doors (P4).

## Findings for the owner, not part of this design

- **A referee whose first paid purchase is a product loses the welcome discount.** Confirmed in code while building the own-link fee. The referral branch of `resolveSource()` in `lib/referrals/attribution.ts` counts any earlier successful payment, and a product sale creates one, which stays counted even after a refund. So a later first booking is priced as a marketplace sale, the referee gets no welcome discount and the referrer gets nothing. A referred expert's first product sale likewise never qualifies their own referral. The answer belongs with P1.
- **A full cash refund of an order partly paid with referral credits credits less than the invoice total.** The invoice total includes the credits; the credit note is sized from the cash refunded. The CA should say whether the remainder needs its own credit note.
- **A superseded product order stays payable at its old price.** When a price moves, the purchase route marks the old pending row `FAILED` and mints a new order, but the old gateway order is not cancelled: `cancelRazorpayOrder()` in `lib/payments/core/razorpay.ts` only reads the order's payments. A late payment on it settles at the old amount (`settleCapture()` in `lib/payments/webhooks/digital-product-purchase.ts`). This is today's behaviour without any code; section 5 exists because of it.
- **Whether a booking can spend a returned use twice is not examined here.** `returnDiscountUse()` gives a use back when a pending booking payment expires or fails. If a late capture can still confirm such a payment, a limited code could be over-used today. It must be checked before bookings get seller codes. Separately, the commit's limit check does not subtract the buyer's own open hold, as the other two doors do.
- **The seed codes have no use limit, no expiry and no cap of their own.** The platform floor still bounds each use. `.claude/skills/go-live/SKILL.md` says to deactivate them; `docs/finance/70-operations/07-go-live-checklist.md` has no matching line.

## Where the build will be written up

When it is built: `docs/digital-products/01-architecture.md` (product checkout), the money high-level design in `docs/start-here/02-money-system-hld.md` (the two kinds and their bases), and the finance operations pages for the invoice line.

## Deprecated & Superseded Approaches

None yet. If this record is accepted, the comment in `lib/payments/checkout/pricing.ts` that says discounts are platform-funded, not consultant-funded, becomes true of platform codes only and is reworded in the build.
