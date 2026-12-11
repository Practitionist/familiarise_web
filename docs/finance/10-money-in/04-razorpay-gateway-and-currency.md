---
title: Razorpay gateway and currency
type: reference
audience: engineers and operators configuring or debugging the payment gateway
status: live
last-reviewed: 2026-12-06
---

# Razorpay gateway and currency

This page states which payment gateway the platform runs, what is enforced about currency, which country's tax a buyer pays, how prices are shown, and what environment variables configure the gateway. The short version is that Razorpay is the only gateway with code behind it, every charge is an INR order, and every price on screen is that INR amount.

## 1. One gateway, INR only

`paymentGatewaySchema` (`schemas/checkout.ts`) accepts only `RAZORPAY`, so a client cannot ask for anything else, and every order is in INR. A buyer who pays with an overseas card pays the same INR order; their issuer converts at its own rate. `assertGatewayUsable` guards the same value again at order creation.

`PaymentGateway` has two enum values (`STRIPE`, `RAZORPAY`), but `UNIMPLEMENTED_GATEWAYS` in `lib/payments/constants.ts` lists `STRIPE`, and every money path refuses it with `UnsupportedGatewayError`. Searching the application code for Cashfree, Tazapay or Xflow finds one comment and an unused `PayoutRailProvider.CASHFREE_PAYOUTS` value; those gateways have been researched and parked, not built.

Settlement being INR-only is enforced at four independent points, so no single mistake can charge in the wrong currency.

| Point                 | Enforcer                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Order creation        | `assertInrSettlement` (`lib/payments/validation/currency-guards.ts`) is the first statement of `createRazorpayOrder` and throws `NON_INR_SETTLEMENT` (422)                                                                                                                                                                                                    |
| Inbound gateway data  | `toSettlementCurrency` throws on a blank code or any code but `INR`, so a refund or dispute webhook in another currency dead-letters. A capture in another currency is parked instead (section 3)                                                                                                                                                             |
| Administrative inputs | The billing-account patch accepts only `currency: "INR"` (`z.literal`) and stores nothing; organisation creation and purchase-order bodies carry no currency                                                                                                                                                                                                  |
| Storage (convention)  | No settled money row has a currency column and every amount is named `…Paise`. Postgres cannot check a denomination, so this is a naming convention that the three points above enforce, not a database guard; the six `*_currency_inr` CHECKs went with the columns at the cutover baseline (`docs/decisions/2026-12-09-settlement-currency-on-the-wire.md`) |

A 100x charge was once possible because an organisation could be created with a USD billing currency and its INR paise were sent to Razorpay as dollars; the guards above exist so that cannot recur. The `Currency` enum is gone; a future second currency gets a `…Minor` amount column beside its own currency code (`prisma/AGENTS.md` rule 7). [ADR 15](../../enterprise/70-design-decisions/15-currency-as-enum-with-display-fields.md) records the enum it replaced.

## 2. Every buyer is taxed as a buyer in India

Every consumer sale is taxed as a sale to a buyer in India: nothing while the platform is unregistered for GST, and 18 % once it is registered (`determineTax` in [checkout and pricing](01-checkout-and-pricing.md)). No signal about the buyer's country changes that. `CONSUMER_TAX_COUNTRY` (`lib/payments/tax/tax-engine.ts`) is the one place that says so, and every consumer door uses it: checkout, the approval pay link, a digital product and a member's overage charge. The payment stores it as `buyerCountry`. The buyer's state still matters, because it decides CGST and SGST or IGST on the tax invoice ([place of supply](../60-tax/02-gst-invoices-and-credit-notes.md#place-of-supply)).

For example, a learner whose profile says United States books a ₹1,000 session. She pays ₹1,000 while the platform is unregistered and ₹1,180 once it is registered, exactly as a learner in Karnataka does (`__tests__/db/booking/consumer-tax-is-domestic.db.test.ts`).

An organisation is still billed by its own country (`orgBuyerCountry`); that rule is on the invoice, not at checkout.

**(Planned)** The owner decided on 11 December 2026 to launch in India with every buyer taxed as a buyer in India, so the buyer-country signal will stop deciding tax and the export branch will be unreachable at launch. The behaviour above is what the code does today ([decision record](../../decisions/2026-12-11-launch-in-india-in-rupees.md)).

## 3. Prices read in INR

Every price the site shows is the INR amount the buyer will be charged. There is no currency selector, no stored preference and no exchange-rate feed. Two forms of one formatter in `utils/formatting.ts` print it:

- **Browse prices** (plan and product cards, buyer prices through `BuyerPriceProvider`, the expert profile price toggles, the explore filters and chips) use `formatCurrencyAmountDroppingZeroFraction`: a ₹1,500 session reads "₹1,500", and a ₹1,499.50 one reads "₹1,499.50". It never rounds.
- **Money statements** (checkout totals, payments, refunds, invoices, emails, learner credit balances, back-office figures) use `formatCurrencyAmount` and always show paise: "₹1,500.00".

The card is charged ₹1,500.00 either way. An overseas card's issuer converts the INR charge at its own rate, outside the platform.

Plans are priced in INR only and store no currency. The consultation, subscription, webinar and class body schemas in `schemas/plans.ts` strip a `priceCurrency` key that an old client still sends, and `assertInrSettlement` stays as the last gate at the gateway order.

The checkout body has no currency field. A stale page that still sends `displayCurrency` is not refused: `checkoutSchema` (`schemas/checkout.ts`) strips unknown keys, so the field never reaches `handleCheckout`. Neither `Payment` nor `Refund` has a display-currency or exchange-rate column; the cutover baseline dropped all four (`docs/prisma/04-baseline-drops.md`, DR-05).

A capture in a foreign currency is a different matter and is still handled: the gateway can still capture a non-INR payment, and `lib/payments/webhooks/unapplied-capture.ts` parks it for an operator (reason `NOT_INR`) with its own currency and minor-unit amount (`ParkedCapture.currency`, `amountMinor`), to be refunded from there. It never confirms a booking.

## 4. Environment

Server-side variables are read at runtime. `NEXT_PUBLIC_RAZORPAY_KEY_ID` is inlined into the browser bundle at build time, so changing it needs a rebuild and redeploy. Test and live Razorpay modes have separate keys and separate webhook secrets, so a secret generated in test mode rejects every live delivery.

| Variable                                    | Purpose                                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `RAZORPAY_KEY_ID`, `RAZORPAY_SECRET`        | Server API credentials for orders, fetches and refunds. The secret is also the key for client signatures.                            |
| `NEXT_PUBLIC_RAZORPAY_KEY_ID`               | The publishable key the checkout sheet uses; it must be the same account as `RAZORPAY_KEY_ID`.                                       |
| `RAZORPAY_WEBHOOK_SECRET`                   | HMAC secret for payment webhooks. Distinct from the API secret. Missing means the route answers 500.                                 |
| `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`          | Set only during a rotation; accepted and reported as a warning while set.                                                            |
| `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION`    | Pre-launch override that downgrades the test-key boot guard to a log line. Delete it when live keys go in.                           |
| `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`  | RazorpayX credentials; outside production they fall back to the Razorpay keys.                                                       |
| `RAZORPAYX_ACCOUNT_NUMBER`                  | The RazorpayX account payouts are debited from.                                                                                      |
| `RAZORPAYX_WEBHOOK_SECRET` and `_PREVIOUS`  | Secret for `payout.*` and `fund_account.*` events only.                                                                              |
| `RAZORPAYX_EGRESS_PROXY_URL`                | Static-egress proxy; a live RazorpayX key without it makes each payout call refuse (see [RazorpayX](../40-payouts/04-razorpayx.md)). |
| `ENABLE_LIVE_PAYOUTS`                       | Gates real payout submission and the live-key guard for the payouts client.                                                          |
| `ENABLE_SAVED_CARDS`, `ENABLE_CHECKOUT_EMI` | Opt-in checkout features (section 5).                                                                                                |

Mock payments exist only under `next dev` (`shouldEnableMockPayments` in `lib/payments/operations/mock.ts` checks `NODE_ENV` is `development`); no environment variable enables them elsewhere.

**Test-key guard.** `lib/payments/core/razorpay.ts` runs a check when it loads: a key starting `rzp_test_` with `NODE_ENV=production` throws `RAZORPAY_TEST_KEY_IN_PRODUCTION` (pinned by `__tests__/payments/razorpay-test-key-guard.test.ts`). It is skipped during `next build`, because builds run with `NODE_ENV=production` and legitimately hold test keys, and the override variable downgrades it to an error log while the site runs on test keys before launch. A live RazorpayX key without the egress proxy is reported once per process at load.

**Rotating the webhook secret** has to be a two-sided change. Save the new secret in the Razorpay dashboard, set the old value as `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` and the new one as `RAZORPAY_WEBHOOK_SECRET` in the same deploy, wait for the warnings to stop, then delete the previous variable. A hard cutover loses events signed in the gap, and Razorpay disables an endpoint that returns non-2xx for 24 hours.

## 5. Gateway behaviour worth knowing

- **Client calls are bounded.** Every SDK call goes through `withRazorpaySdkTimeout` (30 seconds) and a circuit breaker held in Redis. Client errors (4xx other than 429) never trip the breaker; 5xx, 429 and timeouts do. Refunds use raw HTTP with an `AbortSignal` timeout and a required `X-Refund-Idempotency` header, rejected unless it is a valid key, because a repaired key could collide with another refund.
- **Orders** carry a generated `receipt`, the sanitised notes, `customer_id` when a saved-card customer exists, and a capture window sized to the hold. A stale `customer_id` after a switch from test to live keys is cleared and the order retried without it.
- **Saved cards** (`ENABLE_SAVED_CARDS`): `ensureRazorpayCustomer` creates the Customer once with `fail_existing: 0` so Razorpay returns the existing one for the same contact, and stores the id by CAS on the null column. Razorpay shows its own tokenisation consent, so the platform keeps no consent table.
- **EMI** (`ENABLE_CHECKOUT_EMI`): while off, the checkout sheet hides the EMI block; while on, it is offered for gateway-paid totals of at least ₹3,000. The merchant receives the full amount either way, so `Payment.amountPaise` does not change.

## 6. Vendor facts to confirm

Razorpay's fees, settlement cycle and international card availability are commercial terms outside the code. Razorpay has charged roughly 2 % plus GST for domestic cards and roughly 3 % plus GST for international ones, and the platform reconciles the real fee per capture (`postGatewayFee`) and per settlement ([gateway clearing](../20-ledger/05-gateway-clearing-and-settlement.md)); read those journals, not this page, for what Razorpay actually charged.

## Where in code

- `lib/payments/constants.ts`, `lib/payments/validation/currency-guards.ts`, `lib/payments/validation/gateway-guards.ts`.
- `lib/payments/core/razorpay.ts`: client, breaker, orders, customers, refunds.
- `lib/payments/tax/tax-engine.ts`.
- `utils/formatting.ts`: `formatCurrencyAmount`, the one money formatter.

## Related

- [Checkout and pricing](01-checkout-and-pricing.md).
- [Go-live checklist](../70-operations/07-go-live-checklist.md) for switching to live keys.
- [Money decisions](../90-decisions/README.md) for why Stripe was removed.

## Deprecated & Superseded Approaches

Stripe was a live fallback gateway until it was removed in October 2026; its checkout-session code, webhook handler, forex-fee table and `createStripeCheckoutSession` guard call are gone, and the `STRIPE` enum value remains only as a refused label. International buyers were once described as routed to a separate rail at one percent with zero forex markup; that was a different Razorpay product the code never used. A "Future Phases" plan for multi-currency pricing, Wise payouts, EU VAT and Australian GST is not scheduled and is not code. Documents that listed `assertNoTestKeysInLiveProduction` as a function describe a guard that is now a module-load block. Delete any of these if found.

- **`ENABLE_MOCK_PAYMENTS` and `EXCHANGE_RATE_API_URL`**: both env keys were removed. Mock payments follow `NODE_ENV=development` alone.
- **Display currencies**: until December 2026 the navbar offered nine display currencies (INR, USD, EUR, GBP, AUD, CAD, SGD, AED, JPY). A choice was stored in the browser under `preferred-currency`, `useCurrency` converted INR paise with a rate from `/api/currency` (ExchangeRate-API's open endpoint, cached in `lib/currency.ts`, flushed by `/api/admin/exchange-rates`), checkout added an "Estimated in USD" note with the provider's attribution (`FxEstimateNote`), and the server recorded the shown currency and rate on the Payment and copied them to each Refund. It was removed for the India launch because the currency shown differed from the currency charged. Multi-currency may return as real charging in the gateway's international payments, which is a different feature. Delete any of `useCurrency`, `SUPPORTED_CURRENCY_CODES`, `RATE_PROVIDER_*`, `getExchangeRates`, `currencyLimiter` or a `displayCurrency` checkout field if found.
- **Inferring the buyer's country**: checkout once read a two-letter country from the profile or a geo-IP header, and before that the browser language, and zero-rated a sale as an export on it. A sale settled in rupees on an inferred country is not evidence of an export, so the signal and the gateway router that read it were removed.
