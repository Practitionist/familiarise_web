---
title: Checkout and pricing
type: explanation
audience: engineers changing checkout, pricing or booking holds
status: live
last-reviewed: 2026-11-09
---

# Checkout and pricing

Checkout turns a buyer's click into three things that commit together or not at all: a `Payment` row, the `PaymentLeg` rows that say what funds it, and a tentative booking that holds the slot or seat. The one row that outlives a failed commit is the `EXPIRED` tombstone for an already-minted gateway order, described in section 1. This page explains how `handleCheckout` (`lib/payments/checkout/orchestrate.ts`) does that, how the amount is derived, and how the locks, the open-order reuse and the idempotency key keep a double click, a second tab or a crashed request from charging twice. Capture is the next stage and has its own page: [capture and webhooks](02-capture-confirmation-and-webhooks.md).

## 1. The pipeline in one picture

`POST /api/checkout` (`app/api/checkout/route.ts`) authenticates the buyer, spends one of five requests per minute from `checkoutLimiter`, validates the body with `checkoutSchema`, mints a `clientIdempotencyKey` if the client sent none, and replays any earlier attempt that used the same key (`replayByIdempotencyKey`). It then resolves the buyer's country, routes to Razorpay (`routeGateway`) and calls `handleCheckout`.

```mermaid
sequenceDiagram
  autonumber
  participant B as Buyer
  participant R as POST /api/checkout
  participant H as handleCheckout
  participant L as Redis locks
  participant G as Razorpay
  participant DB as Postgres (Serializable)

  B->>R: plan, slot or event, discount code, credits
  R->>R: auth, rate limit, replay by idempotency key
  R->>H: validated input, buyer country
  H->>H: org funding gate, price (calculateAmountAndValidate)
  H->>L: consultee lock, then slot or event lock
  H->>DB: revalidate plan, slot, capacity, org rail under the lock
  H->>DB: open PENDING order for this booking?
  alt an equivalent open order exists
    H-->>B: reused: true, same order id
  else new order
    H->>G: create INR order (skipped for wallet, licence, invoice, free)
    H->>DB: commitCheckout: appointment hold, Payment, legs, usage
    H-->>B: order id, amount, holdExpiresAt
  end
  H->>L: release locks
```

The gateway order is created inside the lock but outside the database transaction, because an external call must never sit inside a Serializable transaction. If the transaction then fails, `handleCheckout` writes an `EXPIRED` tombstone `Payment` for the order (`tombstoneAbortedGatewayOrder`), because Razorpay has no order-cancel call: a buyer who still completes it needs a row for the late capture to land on, where it is refunded automatically.

## 2. How the amount is derived

`deriveCheckoutAmount` (`lib/payments/pricing/derive-checkout-amount.ts`) is a pure function. The order of its four stages is fixed. The server, the pay-links, replays and digital products call it, and the checkout preview's `calculatePricing` (`app/checkout/plans/math.ts`) applies the same stages and the same caps, so a displayed price cannot drift from a charged one (`__tests__/payments/checkout-price-parity.test.ts`, `__tests__/payments/pricing-levers-invariants.test.ts`).

```mermaid
flowchart LR
  A["List price<br/>plan.price (or pro-rated class base)"] --> B["One pre-tax discount<br/>code, else welcome discount"]
  B --> C["GST on the discounted base<br/>18 %, or 0 % while unregistered"]
  C --> D["Referral credits against the<br/>tax-inclusive total"]
  D --> E["Payment.amount<br/>what the gateway charges"]
```

1. **Discount.** A `DiscountCode` is re-validated against the database on the server. A `PERCENTAGE` code takes `round(list × value / 100)` capped by `maxDiscount`; a `FIXED_AMOUNT` code never takes more than the list price; either is then held to the profitability floor below. With no code, the referee's welcome discount applies (`computeWelcomeDiscountPaise`, `lib/referrals/promo-math.ts`), held to the same floor, and is dropped again if the cash left after it falls under its floor (`keepsWelcomeDiscount`). A code always suppresses the welcome discount, so an order carries at most one pre-tax modifier.
2. **GST.** `determineTax` (`lib/payments/tax/tax-engine.ts`) charges nothing while the platform is not GST-registered (`PLATFORM_GSTIN` unset; [the tax regime](../60-tax/05-gst-registration-and-tax-regime.md)), and once registered charges 18 % to every domestic buyer on the discounted base. The regime is stamped on `Payment.gstRegime`; a NULL stamp (a sale before the column existed) counts as unregistered, so only a `REGISTERED` payment is ever tax-invoiced. `GET /api/checkout/context` answers a malformed `PLATFORM_GSTIN` with the typed 503 `GST_CONFIG_INVALID` and no Sentry event. An overseas buyer is zero-rated only while a platform Letter of Undertaking is valid for the financial year (`hasValidPlatformLut`); without one the sale is taxed at 18 % IGST. Buyer country is the profile country if it is a two-letter code, else `cf-ipcountry`, else India. `Accept-Language` is deliberately not used, because it once zero-rated Indian sales as exports.
3. **Referral credits.** Credits apply only when the tax-inclusive total is at least `MIN_CREDIT_REDEMPTION_PAISE` (₹500, 50,000 paise), and the amount is the smallest of the available balance, the total, `floor(list × creditCapBps / 10,000)` less any welcome discount, and what the profitability floor has left after the discount (`creditCapPaise`). `creditCapBps` is the smaller of the programme's redemption cap (20 % by default) and the sale's take rate, and it is zero while a fee waiver or a host organisation means the take cannot fund a promotion (`lib/referrals/attribution.ts`).
4. **Floor.** An amount between ₹0.01 and ₹0.99 is refused, because Razorpay's minimum order is ₹1 (100 paise). An amount of exactly zero (a ₹0 plan, a full discount, or credits covering the total) takes the free path described in section 5. Only a ₹0-priced plan moves no money at all: it posts no booking journal, mints no tax invoice and qualifies no referral reward (a completed trial still converts). A full discount still journals its `DISCOUNT` line and a credit-funded order its `PLATFORM_PROMO` line, because their list price is positive.

### The profitability floor

Everything the platform funds on one order (a platform discount code, the welcome discount and referral credits together) is held to one cap, `platformFundedCapPaise` (`lib/payments/pricing/platform-funded-cap.ts`):

`cap = max(0, floor(list × promoFeeBps / 10,000) − ceil(ceiling × GATEWAY_COST_BPS / 10,000))`

The first term is the platform fee as settlement computes it. `GATEWAY_COST_BPS` is 354, Razorpay's worst-case rate (3 % on international cards, Amex, Diners and EMI) plus 18 % GST on that fee, charged on `ceiling`, the largest amount the order can charge: the list price plus 18 % while registered, or the list price while unregistered. `promoFeeBps` comes from `resolveCheckoutAttribution` and is the order's take that can fund promotion: the marketplace or own-link rate, or 0 on a fee-waiver or host-organisation order. Because the order never charges more than `ceiling`, promotion never pushes the platform's margin after the gateway below zero. The cap limits promotional spend only: a fee-waiver order keeps no fee and carries no promotion, so its margin is the gateway's cut, negative by design. When the cap is zero (a fee-waiver or host-organisation order, or a list price too small to cover the gateway), a discount code is refused with 409 `DISCOUNT_NOT_APPLICABLE` ("This code can't be used on this expert's sessions") before commit, so no redemption is spent; the discount preview route refuses it the same way. The programme's own `discountBps`, `discountMaxPaise` and `redemptionCapBps` still apply as additional limits.

The discount preview route, `POST /api/payments/discounts/validate`, takes the plan's `consultantProfileId` with the amount and returns the capped amount, and the checkout pages pass `promoFeeBps` from `GET /api/checkout/referral-pricing` into `calculatePricing`, so the preview applies the same floor the charge does.

### Worked example

Charlotte Brown, an independent marketplace consultee, books Hannah Anderson's consultation, listed at ₹2,000, with a 10 % discount code and ₹500 of vested referral credit, after the platform has registered for GST. The seeded fee schedule (`prisma/seedFiles/13a-create-referral-codes.ts`) is 2,000 bps marketplace and 1,000 bps own link, and Charlotte reaches Hannah through the marketplace.

| Step                                                  |   Paise |    Rupees |
| ----------------------------------------------------- | ------: | --------: |
| List price (`Payment.originalAmount`)                 | 200,000 | ₹2,000.00 |
| Platform fee, 20 % of list                            |  40,000 |   ₹400.00 |
| Gateway estimate, 3.54 % of ₹2,360 rounded up         |   8,355 |    ₹83.55 |
| Profitability floor                                   |  31,645 |   ₹316.45 |
| Discount, 10 %                                        |  20,000 |   ₹200.00 |
| Discounted base                                       | 180,000 | ₹1,800.00 |
| GST 18 % (`Payment.taxAmount`)                        |  32,400 |   ₹324.00 |
| Tax-inclusive total                                   | 212,400 | ₹2,124.00 |
| Credit cap: 20 % of list, and what the floor has left |  11,645 |   ₹116.45 |
| Credits applied (balance 50,000)                      |  11,645 |   ₹116.45 |
| Charged to the card (`Payment.amount`)                | 200,755 | ₹2,007.55 |

The credits stop at 11,645 because the code already spent 20,000 of the 31,645 floor; the programme's own 20 % cap alone would have allowed 40,000. The checkout transaction writes a `CARD` leg of 200,755 and a `REFERRAL_CREDIT` leg of 11,645. When the capture is confirmed, the booking journal debits `GATEWAY_CLEARING` 200,755, `PLATFORM_PROMO` 11,645 and `DISCOUNT` 20,000, and credits `PLATFORM_FEE` 40,000 (20 % of the list price), `CONSULTANT_PAYABLE` 160,000 and `GST_PAYABLE` 32,400; both sides total 232,400 paise. The platform keeps 40,000 − 20,000 − 11,645 = 8,355 before the gateway's actual cost: 7,107 at the worst-case 3.54 % of ₹2,007.55 rounded up, or 4,738 at the domestic 2.36 %. Section 5 of [postings](../20-ledger/04-postings.md) walks through the journal shape line by line.

### The platform fee is not a flat 20 %

The fee on a business-to-consumer sale is `grossAmount × bps / 10,000`, where `grossAmount` is `Payment.originalAmount`, so discounts are funded by the platform, never reduce the consultant's share, and are capped by the profitability floor above. The bps come from `readActiveFeeSchedule` (`lib/payments/pricing/platform-fee.ts`): the latest `PlatformFeeSchedule` that has an approver and an `effectiveFrom` in the past, using `marketplaceBps` for a marketplace sale and `ownLinkBps` for a sale through an expert's own link (`fam_via` cookie). A live `ConsultantFeeWaiver` makes the fee zero unless the order carries platform-funded promotion: a welcome discount, a `REFERRAL_CREDIT` leg, or a discount code that took something off the list price (`carriesPromo` in `consumeFeeWaiver`), so a waiver granted after checkout never leaves the platform funding a code from a zero fee. Twenty percent (`PAYOUT_CONSTANTS.PLATFORM_FEE_PERCENTAGE`) is only the fallback when no approved schedule exists. A new schedule needs a second administrator (`feeScheduleApprovalRefusal`); a sole administrator may approve their own schedule only after 24 hours. Bookings funded by an organisation use a rate card instead; see [rate cards and overage](../50-b2b/03-rate-cards-and-overage.md).

## 3. Locks, TTLs and the transaction

Concurrency is handled in three layers, each with a named owner.

| Layer                    | What it protects                                             | Enforcer                                                                                   |
| ------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Consultee lock           | One buyer booking two different experts at overlapping times | `lockConsulteeBooking` in `utils/appointmentlock.ts`                                       |
| Slot or event lock       | Two buyers taking one slot or the last seat                  | `lockSlotBooking` or `lockEventCheckout`, taken after the consultee lock for slot bookings |
| Serializable transaction | Phantom reads on capacity when a lock expires under load     | `commitCheckout` (`lib/payments/checkout/commit/index.ts`) with `withSerializableRetry`    |
| Database                 | A confirmed overlap for one expert                           | `occurrence_no_confirmed_overlap` (`prisma/sql/check-constraints.sql`)                     |

The lock order is always event or expert first, consultee second, slot third, which is what keeps it deadlock free. Grants are sized by appointment type in `CHECKOUT_LOCK_TTL_MS`: consultation 60 s, subscription 120 s, webinar 120 s, class 600 s. Each transaction attempt renews the grant to at least its own 25 s timeout plus 10 s, so a slow retry loop cannot outlive the lock. A buyer who cannot get a lock is retried up to five times and is then told the slot or event is being booked by someone else.

Every stage before the booking commit shares one request deadline (`lib/payments/checkout/request-deadline.ts`). It starts when `POST /api/checkout` receives the request and ends `CHECKOUT_PRE_COMMIT_DEADLINE_MS` (16 s) later: the ~26 s edge 504 measured on this host, less about 10 s kept for the gateway order, the booking commit and the response. The edge starts its clock earlier than the route does: edge middleware, a cold function start (bursts of about 1 to 2 s measured on this host) and routing run before `POST` reads the time, so on a cold instance the reserve is really 8 to 9 s. Pricing, the in-lock checks and the superseded-hold release each run on their own limits (`CHECKOUT_PRE_COMMIT_TX_OPTIONS`: up to 2 s to get a connection, then 8 s to run), cut so the stage ends by the deadline: the run shrinks first, and the connection wait keeps its 2 s until fewer than 4 s are left, when the two split the time left in half. A wait that runs out (Prisma's P2028 "Unable to start a transaction in the given time") started nothing and gets the busy answer below. The lock tiers' shared wait ends at the deadline at the latest, and a tier refused once the deadline has passed ran out of time: it gets the busy answer below, not the 409 saying another checkout holds the key. A stage left under 2 s (`CHECKOUT_STAGE_FLOOR_MS`) is not started. The deadline is checked last at each rail's final reversible point: just before the gateway order on the card path, and on the rails that mint no order first (organisation funding, a free order, a seat whose order is minted after its commit) twice per Serializable attempt, retries included: after the attempt's lock renewal, and again inside the transaction once it has its connection, before its first statement (`commitCheckout`, which receives the deadline only when no order exists). On those rails the commit's connection wait follows the stages' rule, 2 s while 4 s or more are left and half the time left below that, never zero (`commitConnectionWait`), so a write conflict or a slow pool near the deadline ends in the busy answer instead of a late start. The bound is on when an attempt may begin: one that begins in time keeps the commit's own timeout, described below. A retry only follows an attempt Postgres rolled back, so that stop leaves nothing the earlier attempt wrote (`__tests__/db/booking/checkout-deadline-commit-retry.db.test.ts`). For example, a ₹1,500 organisation-wallet booking renews its locks at 15.9 s and passes the first check with 100 ms left, so its connection wait is capped at 50 ms. With the pool busy, Prisma gives up at about 15.95 s (`P2028`, "Unable to start a transaction in the given time") before any statement runs: the wallet is not debited, no payment row exists and the buyer gets the busy answer; the same key's retry books and debits once. The check inside the transaction is the backstop for a connection that still arrives after the deadline (a stalled event loop, or a wait floored at 1 ms): it rolls back before reserving the slot (`__tests__/db/booking/checkout-deadline-connection-wait.db.test.ts`, which moves a controlled clock; no test yet holds the only connection past the wait). Once an order may exist the deadline no longer stops the checkout; a failed commit cancels and retires the order as before. The buyer gets the same 503 `DATABASE_BUSY` with `retryAfter: 5` as a transaction timeout, and the page retries with the same idempotency key. A second request with the same key that the deadline stops gets this answer even when its sibling has committed; the retry's replay lookup then resumes the sibling's order and mints nothing new (`__tests__/db/booking/checkout-deadline-same-key.db.test.ts`).

For example, pricing takes 7 s and the in-lock checks take 7 s, so the release of an earlier order starts with 2 s left and runs on 1 s plus 1 s. It commits at 16 s, the deadline has passed, and the checkout stops before minting an order. The earlier order is already `EXPIRED`, its slots cancelled and its credits, code use and engagement returned, so the retry has nothing to resume or supersede: it prices the freed window, mints a fresh order and books it. If the buyer pays the earlier Razorpay order in another tab, the capture lands on an `EXPIRED` row and is refunded. Once started, a commit attempt keeps its own 25 s Serializable timeout and the gateway call its own 30 s timeout; the deadline never cuts either short. On the card path no later check exists, so the commit's retries run whatever the clock says.

Inside `commitCheckout`, one Serializable transaction does the following in order: re-checks the invoice credit limit when the rail is `INVOICE`; asserts the buyer has no overlapping session (`assertConsulteeHasNoOverlappingSession`); creates the tentative appointment through the per-type handler; writes the `Payment` row (`writeCheckoutPayment`); writes the org funding leg and meters programme usage (`recordCheckoutUtilization`); writes the `CARD` leg, spends the discount use and re-reads referral credits (`settleCheckoutLegs`); and, on the rails that confirm immediately, creates earnings and the `booking:<paymentId>` journal (`recordSynchronousEarnings`). A credit shortfall discovered here aborts the checkout with a retryable 409 `CREDIT_SHORTFALL` so the buyer is re-priced rather than undercharged.

`settleCheckoutLegs` does not re-read the legs it writes. The database is the only guard: the `payment_legs_sum_to_amount` constraint trigger refuses the commit if the legs do not sum to `Payment.amount` ([payment legs](../20-ledger/03-payment-legs.md)).

## 4. Holds, open-order reuse and idempotency

A direct checkout is born `PENDING` with `expiresAt` thirty minutes out (`DIRECT_CHECKOUT_HOLD_MS`) and the same deadline is given to Razorpay as the order's capture window (`holdCaptureSettings` in `lib/payments/core/razorpay.ts`, clamped between 12 minutes and five days). The `abandoned-payments` sweep expires a `PENDING` row past its deadline, releases the hold, restores credits, returns the discount use and returns the organisation engagement the checkout metered (see "Every unpaid exit gives back what checkout consumed" below). A row with no `expiresAt` is treated as lapsed 35 minutes after creation. Separately, `cleanup-tentative-occurrences` frees any tentative occurrence older than 24 hours as a belt-and-braces backstop.

Three mechanisms stop a repeat attempt from creating a second charge.

- **Same key.** `Payment.clientIdempotencyKey` is unique. A second request with the same key gets the first attempt's answer: the open order to resume, or 409 `IDEMPOTENT_REPLAY_TERMINAL` for a dead one (`replayByIdempotencyKey`). A paid (`SUCCEEDED`) one answers its true outcome, read from the payment's own rows: the auto-refund marker on `Payment.description`, the owed-refund marker, its `PENDING` and `SUCCEEDED` refunds, and whether the caller's seat on the appointment is still live. `booked` is the only success (`skipPayment`, `outcome: "booked"`). `refunded`, `being_refunded`, `needs_support` and `ended` answer 409 with `outcome` and the error types `CHECKOUT_REFUNDED`, `CHECKOUT_REFUND_IN_PROGRESS`, `CHECKOUT_NEEDS_SUPPORT` and `CHECKOUT_BOOKING_ENDED`, which the checkout toast map titles; the sentence comes from the server. A zero-amount payment whose booking is no longer live reads `ended`: nothing was charged, so the answer names no charge and no refund. A capture parked for manual recovery, one whose automatic refund gave up, and a paid checkout with no booking and no refund all read `needs_support`.
- **Open-order reuse.** A remounted page or a second tab sends a new key. Before any gateway call, `findReusablePendingOrderPayment` (`lib/payments/checkout/order-reuse.ts`) looks for the buyer's own `PENDING` payment on the same gateway and organisation whose window is still open. It is adopted only if it is for the same item (defined below), its frozen amount equals the amount this request just computed, and it carries the same discount code (an order that spent another code's use is superseded even at the same amount, so that use is given back). Candidates that fail those tests are superseded in one transaction: `PENDING` to `EXPIRED` by CAS, the credits, discount use and organisation engagement returned (`releaseSupersededHolds`), and the tentative occurrences released through `transitionOccurrenceCompletion`, so the buyer's next attempt is not blocked by their own dead hold.
- **Own-hold exclusion.** The slot occupancy check ignores the buyer's own live `PENDING` hold for exactly the requested window (`findSelfHoldAppointmentIds`), so resuming never collides with itself.

A buyer who abandons a checkout can release the hold at once with `DELETE /api/checkout/pending/[paymentId]` (`cancelPendingCheckout`, `lib/payments/operations/cancel-pending.ts`, ten requests per minute). It runs in one Serializable transaction whose first write is `UPDATE payment SET status = EXPIRED WHERE status = PENDING`; zero rows means a capture or another cancel already won, and nothing else runs. Afterwards it calls `cancelPaymentIntent` on a best-effort basis; for Razorpay that only checks the order for a live payment, since an order cannot be voided and a late capture lands on the `EXPIRED` row and is refunded.

### What a reload or second tab counts

Checkout takes the buyer's referral credit and a limited-use discount code at the moment it mints the order. Those are held by the open order until it is paid or expires. Before this rule, a reload therefore saw a smaller picture than the first attempt. The worked case, seen on a preview: Charlotte Brown opens a plan priced ₹2,990.47 (299,047 paise) and applies ₹200.00 (20,000 paise) of referral credit. The first order is ₹2,790.47 (279,047 paise) and the ₹200 is now held by it. She reloads. The page showed no credit available and charged the full ₹2,990.47, while her ₹200 sat unused on the open order.

The rule now is "count the buyer's own reserved credits". Pricing (`calculateAmountAndValidate` in `lib/payments/checkout/pricing.ts`) prices the request as if the buyer's own open order for the same item were already released:

- **Credits.** `ownOpenOrderHolds` (`lib/payments/checkout/order-reuse.ts`) adds up the credit that order holds with `releasableHeldCreditsPaise` (`lib/referrals/service.ts`), counting only usage on a credit that is vested, in rupees, not reversed and not expired. That sum is added to the buyer's available credit. In the worked case the reload now offers the same ₹200.00 and prices the order at ₹2,790.47, the amount equals the open order's frozen amount, and the open order is reused instead of superseded.
- **A limited-use code.** The use the buyer's own open order spent is subtracted before the "code exhausted" check, so a one-use code the buyer already holds on that open order is not refused to the same buyer. Another buyer's pending use still exhausts the code.
- **What "the same item" means** (`classifyOpenOrders`, `openOrderTargetOf`). For a 1:1 consultation it is the same plan and exactly the same start and end time. For a subscription with a chosen later start it is the same plan and exactly the same first cycle. A subscription checkout that names no start, or one already past, starts "now": `resolvePlanStart` clamps it to the request's own clock, so no two such requests share a first cycle. Two "start now" checkouts of the same plan are therefore the same item while the open order's hold is live; the open order is recognised as "start now" when its subscription is not a renewal and its stored `schedulingPeriodStartsAt` is no later than the row's `createdAt` (plus one minute of clock skew). A reused order keeps the start it was created with, and a superseding order starts at the new request's clock. A renewal (`renewsSubscriptionId`) always needs exactly the same first cycle. The page sends its load time as the start, which is already past at Pay and so counts as "start now". For a webinar or class it is the same event with the buyer's seat still held. A live order for a different time is a different booking: it is never counted and never superseded. A trial is never matched.
- **The page side.** The checkout page asks `POST /api/checkout/own-open-order` (`lib/payments/checkout/own-open-order.ts`, hook `useOwnOpenOrderCredits` under `app/checkout/plans/`) how much credit its own open order holds and adds it to the balance it shows. The optional `checkout` item on `POST /api/payments/discounts/validate` lets the discount check discount the buyer's own use in the same way.

The guards stay where they were. The commit-time conditional write on the credit balance still decides: if the open order is paid between the page load and the new attempt, the new attempt is refused with `CREDIT_SHORTFALL` (credits) or `DISCOUNT_EXHAUSTED` (code) and the buyer is re-priced.

Honest limits. The "That time was just taken" turn-away that a second tab used to get when it re-asked the grid is avoided only in the same browser, because the hold marker moved from `sessionStorage` to `localStorage` (`use-consultation-checkout.tsx`); a second device still gets the turn-away. This was judged acceptable against the cost of the alternatives recorded in [the 2026-11-12 decision record](../../decisions/2026-11-12-bug-hunt-money-doors.md).

### Every unpaid exit gives back what checkout consumed

Checkout consumes four things when it mints an order: the referral credits, one use of a discount code, the organisation's metered programme engagement (`reverseBookingUtilization`, so a member's programme cap counts the booking), and the tentative hold. Every exit from `PENDING` that is not a payment now returns all of them in the same transaction as the status change: the buyer's own cancel (`cancelPendingCheckout`), a superseded open order (`releaseSupersededHolds`), the abandoned-payments sweep (`expirePendingPayments` and `retireOrphanPendingPayment` in `scripts/payments/cleanup-abandoned-payments.ts`), `handlePaymentFailure`, the payment-status reconcile (`scripts/payments/reconcile-payment-status.ts`) and an expert declining a request (`releaseDeclinedRequestHold` in `lib/booking/request-route-guards.ts`, which now goes through `expirePendingPaymentsInTx`). An approved request that lapses or is withdrawn unpaid (`lapseApprovedRequest`) goes through `expirePendingPaymentsInTx` too, and an approval re-mint returns the replaced order's referral credit and code use at once and drops the code and the welcome discount from the full-price order ([decision record](../../decisions/2026-11-20-unpaid-approval-orders-return-what-checkout-consumed.md)). Before this rule the decline of a direct-checkout request whose hold had lapsed lost the buyer's referral credits and discount-code use, and the sweep, the failure handler, the reconcile and the superseded-hold path never returned the metered engagement, so abandoned checkouts ate a member's programme cap.

Example. Rachel Anderson, a member of IIT Madras, starts a sponsored checkout and abandons it. The programme counted one session against her cap when the order was minted. When the sweep expires the row, `reverseBookingUtilization` takes that session back, so an abandoned checkout no longer uses up part of her cap.

## 5. Rails that skip the gateway

Four rails confirm in the checkout transaction itself, because there is nothing to wait for:

- **Wallet, invoice accrual and licence** (`isOrgSponsoredPayment`): the order id is synthetic (`org_wallet_…`, `org_invoice_…`, `org_license_…`), the payment is born `SUCCEEDED`, and the funding leg is `WALLET`, `INVOICE_ACCRUAL` or a zero-value `LICENSE`. A wallet debit is refused if it has no `Dr WALLET` line in the booking journal (`assertWalletDebitJournaled`).
- **Free** (`amount === 0` with credits applied): the order id is `free_…` and no funding leg is written because there is no funding amount; the only leg is the `REFERRAL_CREDIT` leg for the credit.
- **Mock** (`isMockPayment`, honoured only when `NODE_ENV === "development"`): an `order_mock_…` id and a `SUCCEEDED` row for local work.

These payments never see a capture webhook, so checkout also mints the consumer tax invoice and ensures the chat channels itself. Their refunds do not go to a gateway; see [refunds](../30-refunds-disputes/01-refunds.md).

## 6. Event seats, late joiners and guards

- **Seat re-buy.** A webinar or class shares one appointment among attendees, so a buyer's earlier dead payment is re-minted in place: `UPDATE … WHERE id AND paymentStatus IN (EXPIRED, FAILED)`, with the old order moved to a tombstone row in the same transaction. A live `SUCCEEDED` seat answers 409 `ALREADY_REGISTERED` before any gateway call; a price-free seat its holder left (every row `CANCELLED`, no removal mark, a recorded leave or lift as its latest SEAT row) is rejoined on its earlier ₹0 payment with no money written; a removed seat, a fully refunded seat, or a left credit-funded or paid seat answers 409 `SEAT_REBUY_UNSUPPORTED`; a `PENDING` payment in a different scope answers 409 `PAYMENT_ALREADY_EXISTS`.
- **Late joining a class.** `classEnrolmentFrom` (`lib/booking/class-enrolment.ts`) counts the sessions that have already begun. A learner who joins after session 1 pays `floor(price × remaining / totalSessions)`, the discount and credits then apply to that base, and the seat stores `sessionsPurchased` so every later refund unit divides by the right number. Enrolment closes once the session chosen in `ClassPlan.lateJoinUntilSession` has started (409 `ENROLMENT_CLOSED`). If a session starts between the quote and the transaction, checkout answers 409 `CLASS_PRICE_CHANGED` and the retry mints a new order at the new price.
- **Window length.** A consultation window must equal the plan duration (`WINDOW_DURATION_MISMATCH`, 400).
- **Paused experts.** An expert who is not accepting requests cannot be booked directly (`NOT_ACCEPTING_BOOKINGS`, 409). Pay links already minted for an approved request are unaffected.
- **Unverified experts.** An expert whose profile is not `VERIFIED` cannot be booked or paid: pricing and the in-lock re-read (`verifyPlanExistsInsideLock`) both call `assertExpertVerified` (`EXPERT_NOT_VERIFIED`, 409), so an expert rejected after pricing is refused before any gateway order. The trial and request doors and the pay-link price apply the same check, and the trial and request doors share checkout's archived and organisation-only refusals (`assertPlanOnSale`). See [the decision record](../../decisions/2026-11-21-unverified-experts-cannot-be-booked.md).
- **Saved cards and EMI.** With `ENABLE_SAVED_CARDS` on, a personal checkout resolves the buyer's Razorpay Customer (`savedCardCustomerId`) before taking the slot lock, and a Customer API failure only costs the buyer the saved-card offer. With `ENABLE_CHECKOUT_EMI` on, the bank EMI block is shown for totals of at least ₹3,000 (`EMI_MIN_PAISE`).

## 7. Invariants

| Rule                                                    | Enforcer                                                                     | Test                                                                | Repair                                  |
| ------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------- |
| Payment, legs and hold commit together                  | One Serializable transaction in `commitCheckout`                             | `__tests__/payments/checkout-pool-1-nesting.test.ts`                | None needed; the transaction rolls back |
| Funding legs sum to `Payment.amount`                    | `payment_legs_sum_to_amount` trigger                                         | `__tests__/payments/dispute-payout-block.test.ts` (source contract) | None; uncommittable                     |
| One order per logical attempt                           | `clientIdempotencyKey` unique, `findReusablePendingOrderPayment`             | `__tests__/payments/checkout-open-order-reuse.test.ts`              | `abandoned-payments` expires leftovers  |
| A reload or second tab prices like the first attempt    | `ownOpenOrderHolds` counted in `calculateAmountAndValidate`                  | `__tests__/payments/checkout-own-open-order.test.ts`                | The commit-time credit CAS re-prices    |
| Every unpaid exit returns credits, code use, engagement | `reverseCreditsForPayment`, `returnDiscountUse`, `reverseBookingUtilization` | `__tests__/payments/discount-return-on-unpaid-end.test.ts`          | `abandoned-payments`                    |
| A 1:1 slot is held by one buyer                         | Redis slot lock plus `occurrence_no_confirmed_overlap`                       | `__tests__/payments/checkout-lock-ttl.test.ts`                      | `cleanup-tentative-occurrences`         |
| Only INR is charged                                     | `assertInrSettlement`; `payment_currency_inr` CHECK                          | `__tests__/payments/currency-and-tax-gates.test.ts`                 | None; refused at the boundary           |
| Status moves only from the expected prior status        | CAS-in-WHERE on every `Payment` update                                       | `__tests__/payments/cancel-pending-checkout.test.ts`                | `reconcile-payment-status`              |
| Platform-funded promo never makes an order lose money   | `platformFundedCapPaise` in `deriveCheckoutAmount`                           | `__tests__/payments/pricing-levers-invariants.test.ts`              | None; the cap applies at pricing        |
| No gateway order or commit starts past the deadline     | `assertTimeForCommit` and `stageTxOptions` in `request-deadline.ts`          | `__tests__/payments/checkout-request-deadline.test.ts`              | The buyer's retry mints a fresh order   |

## Where in code

- `app/api/checkout/route.ts`: the route, rate limit and replay.
- `lib/payments/checkout/orchestrate.ts`: `handleCheckout`.
- `lib/payments/checkout/request-deadline.ts`: the request deadline and the pre-commit transaction limits.
- `lib/payments/checkout/commit/`: `commitCheckout` and its four steps.
- `lib/payments/pricing/derive-checkout-amount.ts`, `platform-funded-cap.ts` and `platform-fee.ts`.
- `lib/payments/checkout/order-reuse.ts` (`classifyOpenOrders`, `ownOpenOrderHolds`, `openOrderTargetOf`, `releaseSupersededHolds`), `own-open-order.ts`, `self-hold.ts`, `seats.ts`.
- `app/api/checkout/own-open-order/route.ts`, `app/checkout/plans/useOwnOpenOrderCredits.ts`.
- `lib/payments/operations/cancel-pending.ts`, `checkout-replay.ts`, `approval-payment.ts`.

## Related

- [Capture and webhooks](02-capture-confirmation-and-webhooks.md) for what happens after the buyer pays.
- [Approval payments](05-approval-payments.md) for the request-then-pay flow.
- [Funding rails](../50-b2b/01-funding-rails-and-permutations.md) for the organisation rails.

## Deprecated & Superseded Approaches

Discount codes used to be uncapped, and the welcome discount and credits were held only by the programme configuration; the profitability floor now caps all three together. Older checkout documents described a Stripe checkout session, a `SKIP_PAYMENT` environment flag, a flat 20 % marketplace fee, an appointment created by the webhook after payment, a class lock TTL of 300 seconds, and a cap of three concurrent attempts per slot. None of these exists: Razorpay is the only gateway, the appointment is created in the checkout transaction, the class TTL is 600 seconds, and the live hold itself is the cap on attempts per slot. Older documents said a reload resumed only at an unchanged price, so a buyer's own held credit made the reload charge more than the first attempt, and that the sweep, the failure handler and the reconcile returned credits and the code use but not the programme engagement; none of that is current. Older documents named a local cleanup script, a GitHub Actions workflow and a `vercel.json` cron as the scheduler of the abandoned-payment sweep; today the Netlify ticker runs it. Delete any reference to those artifacts. Each transaction before the commit once had only its own fixed limit, so pricing, the in-lock checks and a superseded-hold release could together pass the edge cut without any one of them timing out; the shared request deadline replaced that.
