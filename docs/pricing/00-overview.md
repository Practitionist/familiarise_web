---
title: Pricing overview
type: explanation
status: live
last-reviewed: 2026-12-24
---

# Pricing overview

An expert sets one **list price** per plan, before GST. An order starts there and passes through up to four steps (one pre-tax discount, GST, referral credits) before the buyer pays, and the platform fee then comes out of the expert's side. Money is integer paise (₹1 is 100 paise), in rupees only. This page names every lever, where it is set and what enforces it. The order of the steps is on [one order, one pipeline](01-one-order-pipeline.md).

## The modules

Look for the one function that every priced order goes through.

```mermaid
flowchart LR
  accTitle: Modules around the price derivation
  accDescr: Checkout, pay links, digital products and the pending checkout page call deriveCheckoutAmount, which takes a code, attribution, the GST regime and credits. The checkout preview repeats the same steps in the browser.
  Pre["Checkout preview<br/>calculatePricing"]
  Chk["Plan checkout<br/>read and commit"]
  Lnk["Approval pay link"]
  Prd["Digital product"]
  Pnd["Pending checkout page"]
  D["deriveCheckoutAmount"]
  Code["Discount code"]
  Att["Referral and fee<br/>attribution"]
  Reg["currentGstRegime"]
  Crd["Referral credits"]
  Chk --> D
  Lnk --> D
  Prd --> D
  Pnd --> D
  Pre -.->|"same stages<br/>and caps"| D
  Code --> D
  Att --> D
  Reg --> D
  Crd --> D
```

A pay link and a digital product pass no code and no credits. Parity of the preview with the server is held by `__tests__/payments/checkout-price-parity.test.ts`.

## The levers

| Lever                        | Set where                                                 | Carried by                                               | Enforcer                                                                                     |
| ---------------------------- | --------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| List price                   | The expert, in the offering editor                        | `pricePaise` on each plan                                | Price floors below                                                                           |
| Platform discount code       | Admin, Discount codes tab                                 | `DiscountCode`                                           | `discount_code_value_matches_type`, `discount_code_uses_within_cap`, the profitability floor |
| Welcome discount and credits | Admin, referral programme config                          | `ReferralProgramConfig`                                  | `resolveCheckoutAttribution` and the floor                                                   |
| Platform fee rates           | Admin, fee schedules                                      | `PlatformFeeSchedule` (`marketplaceBps`, `ownLinkBps`)   | The approve door and `readActiveFeeSchedule`                                                 |
| Fee waivers                  | The referral programme, or an admin founding-expert grant | `ExpertFeeWaiver`                                        | `consumeFeeWaiver`, compare-and-set in the capture                                           |
| Host organisation split      | The organisation's rate card                              | `RateCard` (`platformBps`, `orgBps`, `expertBps`)        | `rate_card_bps_sum_is_whole` ([rate cards](../finance/50-b2b/03-rate-cards-and-overage.md))  |
| GST                          | `PLATFORM_GSTIN`                                          | `Payment.gstRegime`                                      | `currentGstRegime` ([the regimes](../finance/60-tax/05-gst-registration-and-tax-regime.md))  |
| Payout holds and minimum     | A reviewed code change                                    | `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`) | `computeHoldUntil`, `withNewExpertHold`                                                      |

**Codes.** A code is platform-funded, platform-wide and has no owner, plan scope, minimum order or per-buyer limit. It applies to consultations, mentorships, webinars and classes, and never to digital products. Only an admin (`discounts.manage`) creates or edits codes, with a reason, audited. A code is stored upper-case and trimmed (`normalizeDiscountCode`), is 3 to 32 letters, digits, hyphens or underscores, and is paused, never deleted. A percentage is above 0 and at most 100 % with an optional cap; a fixed amount takes no cap. Once a code has a counted use or a payment that references it, its code, type and value are locked (409 `CODE_IN_USE`); the edit is a compare-and-set on the row read (409 `CODE_CHANGED`). Uses are counted inside the payment transaction and returned when a pending payment ends unpaid (`returnDiscountUse`); a paid order keeps its use after a refund. A buyer's own open order does not block their reload of a one-use code. There is no per-use audit row. The rules of applying a code are in [checkout](../finance/10-money-in/01-checkout-and-pricing.md). The pricing read does not count the buyer's own open order against the limit, but the check at commit does (`lib/payments/checkout/commit/payment-legs.ts`).

**Welcome discount and credits.** A buyer referred by a consumer code gets a pre-tax discount on their first marketplace purchase, at `min(discountBps, fee bps)`, with a rupee ceiling and a minimum order. Credits are spent after tax, up to `min(redemptionCapBps, fee bps)` of the list price less the welcome discount, and only when the taxed total is at least ₹500.00 (`MIN_CREDIT_REDEMPTION_PAISE`). One live welcome-discounted order exists per buyer (`Payment_live_welcome_discount_user_key`). See [referrals](../referrals/00-overview.md).

**Fees and attribution.** The sale's source picks the rate: `OWN_LINK` (the expert's signed `?via=` link) takes `ownLinkBps`; `MARKETPLACE` and `CONSUMER_REFERRAL` take `marketplaceBps`. The first source for an expert and buyer pair is permanent (`ExpertCustomerRelationship`). While no schedule is approved both rates are 20 %. Any administrator approves a schedule, its author included, by typing APPROVE; the audit row records a self-approval. The public `/pricing` and `/become-an-expert` pages read the same schedule, regenerated hourly. A founding-expert waiver is for a verified expert, once each, with session count, validity and the total number of holders from the referral config.

**Price floors.** The numbers live in `lib/payments/pricing/floors/`, one file for each kind of offering, and `assertPlanPriceWithinBounds` (`lib/payments/pricing/price-bounds.ts`) is the only place that compares a price with them. A 1:1 session has a minimum by length. A pack, mentorship or monthly plan of any length may sit at most `MAX_PACK_DISCOUNT_BPS` below it for each session. A webinar seat and a class lesson have a minimum up to 60 minutes, which then grows by the minute. A digital product is free or at least `DIGITAL_PRODUCT_MIN_PAID_PRICE_PAISE`, which a CHECK repeats. The host's screen-share choice raises every one of them except the digital product's. Only a webinar, a trial and a digital product may be free. The numbers themselves are on [chat and video rules](../stream/00-overview/03-rules-at-a-glance.md#5-minimum-prices-by-quality). The floor binds when a plan is created, when an edit changes its price, length or screen share, and when a draft webinar or class is published; the answer is 400 `PLAN_PRICE_BELOW_FLOOR`. Any other edit of an older plan saves. Organisation plans go through the same routes and the same floors. Checkout charges the saved price, so there is no second guard. Trials keep `PlatformPricingConfig.minTrialPricePaise`.

### Why the minimums are constants and not a setting

The server check, the sentence in the editor, the tests and the rules page must all use one number. A code change is reviewed and tested; a typing mistake in a setting would be live at once. `GROUP_FLOOR_SETS` keeps the three price levels the owner compared for webinars and classes, and `ACTIVE_GROUP_FLOORS` names the one in force, so changing the level is a one-word edit.

**Display.** While unregistered the list price is the all-in price. Once registered, buyers see it with 18 % GST and "incl. GST" (`buyerDisplayPricePaise`, rounded as `determineTax` rounds), so a ₹1,000.00 price shows ₹1,180.00. The expert still types the ex-GST price. Server pages read the flag from `isPlatformGstRegistered()` and pass it to clients through `BuyerPriceProvider`; a client never reads `PLATFORM_GSTIN`. Public copy states only what the code does.

### Why lever values live in Notion

**Decided** 11 November 2026 by the owner. **Enforced by** the admin routes and code in the table above; no repository document quotes an approved value.

Two registers in Notion are the only home of a tunable value, its bounds, its alternatives and its revisit trigger: the Finance Lever Register (Familiarise / Finance and Pricing) and the Growth & Marketing Lever Register (Familiarise / Growth & Marketing). The owner changes the row first, then the admin configuration or the code that carries it. Fee and referral values are admin configuration because they change often and need no deploy. Payout holds are code because a wrong hold releases money early, so a change should pass review and tests. Price floors are the one exception: the owner chose to enforce them in code, so the file is their home and the Notion row names it and keeps the reasoning.

Vendor plans are bought when a measurable trigger fires, not on a date (Familiarise / Finance and Pricing / Vendors & Spend); the one technical constraint is that the database has backups before it holds real customer data. Company, tax and registration steps follow the law and the accountant (Familiarise / Tax & CA Working Notes / Tax, Legal & Regulatory Register). The monthly health bands on Unit Economics & Financial Model are warnings for the owner; nothing in code reads them.

| Considered                             | Why not                                                         |
| -------------------------------------- | --------------------------------------------------------------- |
| Every value in the repository          | A competitor learns the economics, and a change needs a deploy  |
| Every value in Notion, prices included | An advisory minimum price cannot be enforced                    |
| Payout holds as an admin setting       | A wrong hold releases money early, and a setting gets no review |

**Example.** A new own-link rate is a schedule in the admin console; a new consultation hold is a pull request to `constants.ts`.

**Look again when** a format with only a suggested price launches (its price becomes a floor), a health band stays red for two reviews, or the accountant's answers change the GST model.

## What does not exist yet

- Seller-funded codes, and any code on digital products **(planned)**.
- Expert coupons on booking plans, with a per-use record and a per-buyer limit **(planned)**.
- An early-bird price with a real deadline **(planned)**. Both are in [coupons and early-bird](02-coupons-and-early-bird.md).
- A struck-through "was" price on sessions, webinars or classes. Only digital products show one, from their recorded price history ([digital products](../digital-products/01-architecture.md)).
- Post-sale discounts on organisation invoices as section 15(3)(b) credit notes. The amended rule has applied since 1 November 2026.
- Lower per-month prices for a longer mentorship term.
- Deferred: e-invoicing is built but waits for registration and ClearTax keys, and is not switched on until turnover nears ₹5 crore; selling to consumers abroad (and the LUT exports it needs); country-based prices; an order bump; mixed packages.
- Not planned: a cart, pay-what-you-want, platform-run gateway offers and any fake urgency.
- Owner steps with no code: approve a fee schedule, deactivate the seed codes, and sign the annual dark-pattern self-audit, which publishes the certificate page ([go-live](../finance/70-operations/07-go-live-checklist.md), [self-audit](../compliance/06-dark-pattern-self-audit.md)).

## Where in code

| Concern                          | File and function                                                                                          |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Price derivation                 | `lib/payments/pricing/derive-checkout-amount.ts`, `platform-funded-cap.ts`                                 |
| Pricing read and commit          | `lib/payments/checkout/pricing.ts` (`calculateAmountAndValidate`), `commit/payment-legs.ts`                |
| Code preview                     | `app/api/payments/discounts/validate/route.ts`, `app/checkout/plans/math.ts`                               |
| Code admin                       | `app/api/admin/discount-codes/`, `lib/backoffice/discount-codes.ts`                                        |
| Fee schedule, waiver, fee        | `lib/payments/pricing/platform-fee.ts`, `app/api/admin/fee-schedules/`                                     |
| Attribution and welcome discount | `lib/referrals/attribution.ts`, `lib/referrals/promo-math.ts`                                              |
| Price floors                     | `lib/payments/pricing/floors/`, `lib/payments/pricing/price-bounds.ts`, `lib/api/plans/group-plan-edit.ts` |
| Display price                    | `lib/payments/pricing/display-price.ts`, `components/pricing/BuyerPriceProvider.tsx`                       |
| Discount shown after payment     | `paymentDiscountBreakdown` (`lib/appointments/payment-display.ts`)                                         |

## Deprecated & Superseded Approaches

- **Per-page price formatting for buyers.** Buyer prices go through `useBuyerPrice`, `BuyerPrice` or `buyerPriceLabelInr`, so they can say "incl. GST". Do not format a list price yourself.
- **A "+ GST" suffix on digital product cards** whatever the registration.
- **The welcome discount as a discount code.** It is its own field (`Payment.welcomeDiscountPaise`) and is dropped when a code is present; do not store it as a `DiscountCode`.
- **Lever values quoted in decision records and docs**, and vendor plans bought "at go-live". Both moved to the registers and to triggers.
