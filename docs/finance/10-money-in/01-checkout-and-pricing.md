---
title: Checkout and pricing
type: explanation
audience: engineers changing checkout or pricing
status: live
last-reviewed: 2026-12-28
---

# Checkout and pricing

Checkout turns one click into a `Payment` row, the `PaymentLeg` rows that say what funds it, and a tentative booking, which commit together or not at all. This page covers the price, what commits and who may buy. Locks, retries and unpaid orders are in [holds, retries and deadlines](06-holds-retries-and-deadlines.md); capture is in [capture confirmation](02-capture-confirmation-and-webhooks.md).

## 1. The modules

Follow the order: everything that can refuse the sale runs before the gateway order is created.

```mermaid
flowchart TB
  accTitle: Modules of a checkout
  accDescr: The route validates and replays, then handleCheckout resolves organisation funding, prices, locks, revalidates, looks for an open order, creates a gateway order and commits the booking.
  R["POST /api/checkout<br/>checkoutSchema, replay"]
  F["resolveOrgFunding"]
  P["calculateAmountAndValidate<br/>assertShownTotalStillHolds"]
  L["checkout locks"]
  V["revalidateInsideLock"]
  O{"open order for<br/>the same item?"}
  S["assertNewSaleStands"]
  G["createPaymentIntent<br/>Razorpay order"]
  C["commitCheckout"]
  Back["answer with<br/>that order"]
  R --> F --> P --> L --> V --> O
  O -->|"yes"| Back
  O -->|"no"| S --> G --> C
```

The order is created inside the lock and outside the database transaction, because an external call must not sit inside a Serializable transaction. A webinar or class seat bought with money turns the last two steps round: it commits with a `premint_` placeholder first, so a slow gateway does not hold up the next buyer (`mintPreMintedSeatOrder`).

## 2. How the amount is derived

`deriveCheckoutAmount` (`lib/payments/pricing/derive-checkout-amount.ts`) is a pure function used by checkout, pay links and replays. The preview (`calculatePricing` in `app/checkout/plans/math.ts`) applies the same stages and caps (`__tests__/payments/checkout-price-parity.test.ts`).

The stages run in a fixed order, and the cap limits the two that the platform pays for.

```mermaid
flowchart TB
  accTitle: Price stages
  accDescr: The list price takes one pre-tax discount, then GST, then referral credits. A platform-funded cap limits the discount and the credits. The total goes to a gateway order, the free rail or a refusal.
  A["List price"] --> B["One discount:<br/>code, else welcome"]
  B --> C["GST on the<br/>discounted base"]
  C --> D["Referral credits on<br/>the taxed total"]
  Cap["platformFundedCapPaise"] -.-> B
  Cap -.-> D
  D --> E{"Total in paise"}
  E -->|"100 or more"| F["Gateway order"]
  E -->|"0"| Z["Free rail"]
  E -->|"1 to 99"| X["Refused"]
```

- **Code.** The `DiscountCode` is read on the server. A percentage takes `round(list × percentBps / 10,000)` up to `maxDiscountPaise`, and a fixed amount never exceeds the list price; `discount_code_value_matches_type` keeps the stored shape valid. An unknown code is refused (`DISCOUNT_CODE_INVALID`).
- **Welcome discount.** It applies to a referred buyer's first purchase, only when no code is present. It is dropped if the cash left after credits falls below the programme's floor, and a buyer has one open welcome order at a time (`Payment_live_welcome_discount_user_key`).
- **GST.** `determineTax` charges nothing while `PLATFORM_GSTIN` is unset and 18 % once registered, to every consumer as a buyer in India (`CONSUMER_TAX_COUNTRY`). The regime is stamped on `Payment.gstRegime`, and only a `REGISTERED` payment gets a tax invoice. A malformed `PLATFORM_GSTIN` refuses pricing (503 `GST_CONFIG_INVALID`) rather than charging 0 %. A sale that money or credit pays for must name the buyer's state, for the invoice.
- **Credits.** They need a taxed total of at least ₹500.00 (50,000 paise, `MIN_CREDIT_REDEMPTION_PAISE`). The amount is the smallest of the balance, the total, `floor(list × creditCapBps / 10,000)` less the welcome discount, and what the cap has left. `creditCapBps` is the smaller of the programme's redemption cap and the sale's take rate.

A zero total takes the free rail (section 4). A ₹0 plan moves no money, so it posts no journal, mints no invoice and qualifies no referral reward. A full discount or a credit-funded order still journals what the platform gave.

### The profitability floor

Code, welcome discount and credits together stay within one cap (`platformFundedCapPaise`):

`cap = max(0, floor(list × promoFeeBps / 10,000) − ceil(ceiling × 354 / 10,000))`

The first term is the platform fee. The second is the worst-case gateway cost: `GATEWAY_COST_BPS` (354) is Razorpay's highest rate, 3 %, plus 18 % GST on it, charged on `ceiling`, the list price plus GST when registered. So a promotion never takes the margin after the gateway below zero. `promoFeeBps` is zero when the expert holds a live fee waiver or sells through a host organisation. A code on an order whose cap is zero is refused with `DISCOUNT_NOT_APPLICABLE` before any use is spent, and the preview (`POST /api/payments/discounts/validate`) refuses it the same way.

**Example.** Charlotte Brown buys Hannah Anderson's consultation through the marketplace (fee 2,000 bps), with a 10 % code and ₹500.00 of credit, after GST registration.

| Step                               |   Paise |    Rupees |
| ---------------------------------- | ------: | --------: |
| List price                         | 200,000 | ₹2,000.00 |
| Platform fee, 20 % of list         |  40,000 |   ₹400.00 |
| Gateway estimate, 3.54 % of ₹2,360 |   8,355 |    ₹83.55 |
| Cap                                |  31,645 |   ₹316.45 |
| Code, 10 %                         |  20,000 |   ₹200.00 |
| GST, 18 % of ₹1,800                |  32,400 |   ₹324.00 |
| Credits: what the cap has left     |  11,645 |   ₹116.45 |
| Charged (`Payment.amountPaise`)    | 200,755 | ₹2,007.55 |

The redemption cap alone would have allowed ₹400.00 of credit. The platform keeps ₹400.00 − ₹200.00 − ₹116.45 = ₹83.55 before the gateway's actual cost. The journal lines are in [postings](../20-ledger/04-postings.md).

### The shown price is a ceiling

The page sends the total it displayed as `shownTotalPaise`, and the buyer is never charged more without confirming. It names a total only once the GST regime and the buyer's offers (`usePriceTerms`, the welcome discount and credit limits) have both loaded; a failed load shows a retry and no price. An organisation tagged only for its reports (`PERSONAL`) leaves those offers in place, because the buyer pays.

- **Before any lock or order** (`assertShownTotalStillHolds`), checkout answers 409 `DISCOUNT_PRICE_CHANGED` with the new total when the code was disabled or expired, or when the fresh total is more than one paise above the shown one (the page keeps fractional paise). A lower total goes through. The body also carries `previousTotalPaise`, the total they last saw, so the page names both. An organisation-funded order skips the comparison. The page removes a dead code as it shows the new total, so the confirm starts a fresh checkout without it.
- **Inside the commit** (`lockCodeStillPricingOrder`), the code row is locked and judged again. If it is unusable or now takes a different amount off, the commit writes nothing and answers the same 409. The comparison is on the total before credits, so it can refuse even when the cash total is unchanged. An order already created is not re-priced.
- **On a retry** (`replayByIdempotencyKey`), an open order that charges more than the page now shows is not handed back; it is [replaced](06-holds-retries-and-deadlines.md#4-retries-reloads-and-second-tabs) at the shown price.

For example, Charlotte sees ₹1,800.00 on a ₹2,000.00 consultation with 10 % off (GST unregistered). The code is disabled at 10:02 IST and she presses Pay at 10:05 IST. She reads "The price changed from ₹1,800.00 to ₹2,000.00." and nothing is charged until she confirms.

A digital product follows the same rule on its own route: a price above the Buy button's answers 409 `PRICE_CHANGED` with the new total, before an order exists, and a lower one goes through.

### The platform fee is not a flat 20 %

The fee on a consumer sale is taken on the list price (`Payment.originalAmountPaise`), so the platform funds every discount and the expert's share never shrinks. The rate comes from the latest approved `PlatformFeeSchedule` in effect (`readActiveFeeSchedule`): `ownLinkBps` for a sale through the expert's own link (the `fam_via` cookie), otherwise `marketplaceBps`. It is stamped on `Payment.platformFeeBps`. Any administrator approves a schedule, its author included, by typing APPROVE. The 20 % constant is only the fallback when no schedule is approved. A digital product is priced the same way, from the source stored on the purchase.

A live `ExpertFeeWaiver` makes the fee zero, except on an order that carries platform-funded promotion, which the fee must pay for (`consumeFeeWaiver`). Organisation hosts split by [rate card](../50-b2b/03-rate-cards-and-overage.md) instead.

## 3. What commits together

`commitCheckout` (`lib/payments/checkout/commit/index.ts`) is one Serializable transaction, retried on a write conflict.

```mermaid
erDiagram
  accTitle: Tables a checkout writes
  accDescr: A payment has funding legs, books one appointment and may spend one discount code.
  Payment ||--o{ PaymentLeg : "funded by"
  Appointment |o--o{ Payment : "books"
  DiscountCode |o--o{ Payment : "discounts"
  Payment {
    bigint amountPaise
    bigint originalAmountPaise
    bigint taxAmountPaise
    string paymentIntent UK
    string clientIdempotencyKey UK
    enum paymentStatus
    datetime expiresAt
  }
  PaymentLeg {
    enum source
    bigint amountPaise
    string sourceRef
  }
  DiscountCode {
    int currentUses
    int maxUses
  }
```

It takes the host-time locks, re-reads the expert's standing and any invoice credit limit, creates the tentative appointment, writes the payment, the organisation leg and programme usage, then the `CARD` leg, the code use and the credits. A rail that needs no capture also writes earnings and the `booking:<paymentId>` journal here.

| Rule                                                    | Enforced by                                                                                                 |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Funding legs add up to the amount charged               | triggers `payment_legs_sum_to_amount` and `payment_amount_vs_legs`; [legs](../20-ledger/03-payment-legs.md) |
| A code is never used beyond `maxUses`                   | CHECK `discount_code_uses_within_cap`                                                                       |
| One payment per buyer and appointment                   | unique `(userId, appointmentId)`                                                                            |
| Credits spent are the credits priced                    | the commit re-reads the balance and aborts with `CREDIT_SHORTFALL`, which is safe to retry                  |
| One expert never has two confirmed sessions at one time | constraint `occurrence_no_confirmed_overlap`                                                                |

A gateway order whose commit fails cannot be cancelled, because Razorpay has no order cancel. `tombstoneAbortedGatewayOrder` therefore writes an `EXPIRED` payment for it, so a capture on it finds a row and is refunded.

## 4. Rails that skip the gateway

These confirm in the checkout transaction, so the payment is born `SUCCEEDED`.

| Rail                        | `paymentIntent` | Legs                           |
| --------------------------- | --------------- | ------------------------------ |
| Organisation wallet         | `org_wallet_…`  | `WALLET`                       |
| Organisation invoice        | `org_invoice_…` | `INVOICE_ACCRUAL`              |
| Organisation licence        | `org_license_…` | `LICENSE`, zero value          |
| Free (zero total)           | `free_…`        | only `REFERRAL_CREDIT`, if any |
| Mock, only under `next dev` | `order_mock_…`  | `CARD`                         |

A wallet debit commits only with its `Dr WALLET` journal line (`assertWalletDebitJournaled`), and a frozen wallet is refused. Referral credits are not spent on organisation-funded bookings. No capture webhook follows, so checkout itself stages the booked notice, reconciles the chat channel and mints any consumer tax invoice. Only the mock rail stores `Payment.isMockPayment` (read it with `isDevelopmentMockPayment`). Refunds of these rails never call the gateway. The refund sentence under the price is built from the priced amounts (`purchaseFundingOf`), so it names the original payment method, the credit, or both.

## 5. Who may buy what

A back-office account (`STAFF` or `ADMIN`) never buys. `POST /api/checkout` answers it 403 `PERSONAL_ACCOUNT_REQUIRED` before the body is read, so nothing is priced or held, and the operator who wants to learn signs in with a personal account. The expert page hides booking for the same two roles. The other doors that start a booking or take a product give the same refusal through `refuseBackofficeBuyer` (`lib/auth/backoffice-buyer.ts`): the request for approval, the trial request, and buying or claiming a digital product. A booking such an account already has keeps working.

Pricing refuses these before any order, and the in-lock re-read repeats the expert checks.

| Refusal                     | When                                                            |
| --------------------------- | --------------------------------------------------------------- |
| `EXPERT_NOT_VERIFIED`       | The expert's profile is not verified                            |
| `NOT_ACCEPTING_BOOKINGS`    | A consultation or subscription with a paused expert             |
| `REQUEST_APPROVAL_REQUIRED` | A consultation with an expert who approves requests first       |
| `PLAN_NOT_PUBLISHED`        | The plan is withdrawn from sale                                 |
| `WINDOW_DURATION_MISMATCH`  | The chosen time does not match the plan's length                |
| `ORG_CREDIT_LIMIT_REACHED`  | Invoice exposure plus its own part exceeds the credit limit     |
| `ACCOUNT_CLOSING`           | The buyer's account is erased or its erasure is open            |
| learner overlap             | The buyer already has a session then, for a seat on any session |

`ACCOUNT_CLOSING` is decided in the commit, under a lock on the buyer's account ([why](../../compliance/02-dpdp-and-privacy.md)). A plan visible only to an organisation sells only to that organisation's sponsored buyers. An approved request is paid through a [pay link](05-approval-payments.md), which does not go through this route.

## 6. Seats and late joiners

A webinar or class shares one appointment among all attendees, so each buyer has one `Payment` on it.

- **Re-buy.** An `EXPIRED` or `FAILED` payment is re-used in place, and its old order moves to a tombstone row. An open `PENDING` one answers `PAYMENT_ALREADY_EXISTS`, a held seat `ALREADY_REGISTERED`. A seat that was removed, refunded or left after paying answers `SEAT_REBUY_UNSUPPORTED`; a free seat the buyer left may be rejoined.
- **Late join.** The base is `floor(price × remaining / total sessions)`, and the seat stores the session numbers it was sold, so later refunds divide correctly (`classEnrolmentFrom`). Enrolment closes once the session named by `ClassPlan.lateJoinUntilSession` has started (`ENROLMENT_CLOSED`).
- **What the page showed is what is sold.** The class page sends its session numbers as `classSessionsShown`. A different set on sale answers 409 `CLASS_PRICE_CHANGED`, checked before any open order is released and again in the commit (`assertSessionsShownOnSale`). Capture confirms the stored list and never derives it again. The plan read behind the page may be up to 60 seconds old at the CDN. Comparing counts was not enough: a page left open while a session started would be sold sessions it had not shown.

The buyer-side rules, with examples, are in [late joiners](../../booking/24-late-joiners.md).

### What a buyer who is already busy is told

Checkout refuses a time that overlaps another booking the buyer holds or hosts: "You already have a session booked during this time." The page says so before they confirm, beside the date and time, with their own booking's time in their zone and a link to it.

- **The read.** `POST /api/checkout/buyer-clashes` takes the checkout body and answers for the signed-in buyer only (`readBuyerClashes`, `lib/payments/checkout/buyer-clashes.ts`). It uses the commit's own rules: `findLearnerClashes` for what counts as busy, and `seatSessionsToClear` for the sessions a webinar or class seat is sold now. A late joiner is not warned about a session that has run. An unpaid order of theirs for the same consultation plan is left out.
- **The way out.** A consultation offers "Choose another time". A webinar or class offers its other dates or batches when one is on sale. The trial page links only to the other booking, because its time is already held and can't be moved while a payment is open.
- **Earlier than checkout.** The webinar page, the class join panel and each other batch on sale show the same notice to a signed-in viewer (`BuyerBusyHint`), and their buttons still work.
- **After a refusal** the page reads again, so a booking made while it was open shows in the same place.
- **Over a seat of their own.** A consultation or a trial may be booked over a class or webinar the buyer only attends, once they confirm it. The picker offers those times (`overOwnSeats`), the page shows a box to tick, and the body carries `acceptSeatClash`. Without it the server answers 409 `SEAT_CLASH_UNCONFIRMED`, whatever the page showed (`lib/booking/seat-clash.ts`). A seat not paid for yet, a session they host or co-host, and any 1:1 are still refused. So is a seat bought over a 1:1.
- **The answer is kept.** The booking's history carries `SEAT_CLASH_CONFIRMED_REASON`, from its opening row or, when an open order is reused, from one added then, and capture reads it, so the payment is not refunded over that seat. The expert's own clashes still refund it.
- **A request asks the same way.** The request door names the seat ("You already have a webinar at 5:00 pm. Ask anyway?") and the learner's yes opens the request's history with the same reason. Approving and paying for the asked time then let that seat pass (`seatsSaidYesTo`). Any other time the expert, auto-schedule or the calendar picks still keeps clear of the learner's seats.

#### Why it only warns

The read can be out of date a second later, so it never refuses a sale by itself, and a failed read leaves the page as it was. The check inside the commit is the one that refuses. The read runs in the browser after the page loads, so it is never part of a cached page. The trial page is rendered per request and reads it on the server.

## Where in code

- `app/api/checkout/route.ts`, `lib/payments/checkout/orchestrate.ts` (`handleCheckout`), `pricing.ts`, `shown-total.ts`, `commit/`.
- `lib/payments/pricing/`, `lib/payments/tax/tax-engine.ts`, `lib/referrals/attribution.ts`, `lib/referrals/promo-math.ts`.
- `lib/payments/checkout/seats.ts`, `lib/booking/class-enrolment.ts`.
- `app/api/checkout/buyer-clashes/route.ts`, `lib/payments/checkout/buyer-clashes.ts`, `app/checkout/plans/useBuyerClashes.ts`, `app/checkout/plans/components/BuyerBusyNotice.tsx`.
- Tests: `__tests__/payments/pricing-levers-invariants.test.ts`, `checkout-shown-total.test.ts`, `class-checkout-planned-sessions.test.ts`.

## Deprecated & Superseded Approaches

Delete anything that creates the appointment from the webhook, a Stripe checkout session, a `SKIP_PAYMENT` flag, a flat 20 % fee as the rule, uncapped discount codes, or a class sold by session count alone.
