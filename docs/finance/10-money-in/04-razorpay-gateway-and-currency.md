---
title: Razorpay gateway and currency
type: reference
audience: engineers and operators configuring or debugging the gateway
status: live
last-reviewed: 2026-12-24
---

# Razorpay gateway and currency

Razorpay collects, RazorpayX pays out, and every charge is in INR.

## 1. One gateway

`checkoutSchema` accepts only `RAZORPAY`. `PaymentGateway` still has a `STRIPE` value, listed in `UNIMPLEMENTED_GATEWAYS` (`lib/payments/constants.ts`), so `assertGatewayUsable` refuses it on any money path.

### Why Razorpay and RazorpayX only

**Decided** 9 November 2026 by the owner. **Enforced by** `assertGatewayUsable` and `assertInrSettlement`.

Razorpay takes UPI and cards and settles in INR. It is also what the regulatory position rests on: a plain gateway relationship that settles into the platform's account, with experts paid from that account through RazorpayX, so the platform is not a payment aggregator ([payment-aggregator conditions](../../enterprise/40-compliance-and-data/01-compliance-dpdp-gst-tds-msme.md)). A learner abroad pays the same INR order with an international card.

| Rejected                                                                 | Why                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Stripe directly                                                          | Invite-only for new Indian accounts since May 2024, no UPI, high international fees        |
| A US company using Stripe US                                             | Stripe's cross-border payouts do not reach India, so experts could not be paid that way    |
| Merchant-of-record platforms (Dodo, Polar, Lemon Squeezy, Paddle, Creem) | Their use policies exclude one-to-one services and marketplaces; none offers split payouts |

The research is dated 5 October 2026. Its tax and legal side, for a US company and for a merchant of record, is kept in Notion (Familiarise / Tax & CA Working Notes).

| Deferred | What it would be for           | Look again when                                                                                                                                     |
| -------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cashfree | A second domestic rail         | Resilience or commercial terms require one                                                                                                          |
| Tazapay  | Paying experts outside India   | Foreign experts are onboarded                                                                                                                       |
| Xflow    | High-ticket export collections | International packages pass an owner-set value (value kept in Notion (Familiarise / Finance and Pricing)); its minimum fee rules out small bookings |

Stripe US is revisited only when international sales pass an owner-set value (value kept in Notion (Familiarise / Finance and Pricing)). A new gateway needs one of these triggers and an owner decision first.

## 2. The currency guards

Follow where a non-INR code can enter and where it stops.

```mermaid
flowchart TB
  accTitle: Currency guards
  accDescr: Orders are refused unless INR. A foreign capture is parked for an admin. A foreign refund of a payment the order did not settle is deferred, and other foreign refund, dispute and payout events are dead-lettered.
  A["Order creation<br/>assertInrSettlement"] --> RZP["Razorpay"]
  RZP --> K{"what comes<br/>back?"}
  K -->|"capture"| C{"INR?"}
  K -->|"refund, dispute,<br/>payout event"| E{"INR?"}
  C -->|"yes"| S["settle"]
  C -->|"no"| P["ParkedCapture<br/>NOT_INR"]
  C -->|"not a code"| N["nothing settled<br/>or parked"]
  E -->|"yes"| W["apply"]
  E -->|"no"| X["dead-letter<br/>permanent:"]
  E -->|"no, refund of an<br/>unsettled payment"| D["defer"]
```

| Where                      | Rule                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Order creation             | `createRazorpayOrder` throws `NON_INR_SETTLEMENT` (422) before calling Razorpay                                                                                                                                                                                                                                                                                                                                    |
| Capture, on every rail     | A foreign capture is parked with its own code and minor units, confirms nothing and posts no gateway fee                                                                                                                                                                                                                                                                                                           |
| Recovery without a webhook | A top-up, invoice or standalone-sale recovery, and the re-read of a booking order that Request again or an expert's rejection closed, parks a foreign capture the same way (`readHoldingParkingForeign`; `captureToApply` in `reconcile-payment-status`, which lists the captures itself because it also needs what was refunded of them); an INR capture on the same order is still handled, whichever came first |
| Refund and dispute events  | `toSettlementCurrency` runs before the first write. A parked capture's refund must instead match that capture, and a foreign refund of a payment the row did not settle is deferred                                                                                                                                                                                                                                |
| Refund read or created     | `refundResultOf` throws, so the reservation stays pending, because money may have moved                                                                                                                                                                                                                                                                                                                            |
| Payouts                    | A foreign `payout.*` event is dead-lettered, and a foreign status read holds the payout                                                                                                                                                                                                                                                                                                                            |
| Settlement report          | A non-INR line books no fee, and its settlement stays open until a person posts the journal                                                                                                                                                                                                                                                                                                                        |

A dead-lettered event is never retried by the sweep. The guards exist because an organisation could once be created with a USD billing currency, and its paise would have gone to Razorpay as cents, a charge about a hundred times too large.

### Why no row stores a currency but every payload names INR

**Decided** 9 December 2026 by the owner. **Enforced by** the guards above and `SETTLEMENT_CURRENCY` (`lib/payments/settlement-currency.ts`).

Every money column is `BigInt` paise and named `…Paise`, so a per-row currency held no information. The exception is `ParkedCapture.currency`, kept exactly as Razorpay sent it. Outgoing JSON, webhooks, emails and gateway calls still carry `currency: "INR"`, because a receiver such as an integrator's ledger should not have to assume the unit. A row returned whole has lost the key silently, so pass it through `withSettlementCurrency` or `withPlanCurrency`, or pass the whole answer through `withAmountCurrency`, which adds `currency` to every object in it that holds a `…Paise` amount, nested rows included. `withOpsAction` does that for every back-office door. `scripts/ci/check-amount-currency.ts`, run in CI's Type check job, reads the type of every `NextResponse.json` body under `app/` and fails on an object with an amount and no `currency`; a body typed `unknown` is not seen, and the files still waiting are listed in the script.

| Considered                         | Why not                                            |
| ---------------------------------- | -------------------------------------------------- |
| Remove the `currency` keys as well | Receivers would have to infer the unit             |
| Keep a currency column on each row | Every row held INR, and checks existed only for it |

**Example.** A ₹1,000.00 wallet top-up stores `amountPaise = 100000`; the order and the email both say `INR`.

`__tests__/payments/gateway-money-entry-points.test.ts` lists every file that reads Razorpay with its currency check, and fails when a new one appears.

Request bodies no longer take a currency. `displayCurrency` on an organisation invoice is a 400, while `priceCurrency` on plans and `currency` on purchase orders and organisations are stripped. **Look again when** a second currency is really charged: its column is then `…Minor` beside its own code (`prisma/AGENTS.md`).

## 3. Buyer country and displayed prices

Every consumer sale is taxed as a sale to a buyer in India, whatever the profile or network says (`CONSUMER_TAX_COUNTRY`): no GST while unregistered, 18 % once registered. An organisation's invoice uses its own country (`orgBuyerCountry`). The buyer's state still decides CGST and SGST or IGST ([place of supply](../60-tax/02-gst-invoices-and-credit-notes.md#place-of-supply)). The owner's decision is in the [launch in India record](../../decisions/2026-12-11-launch-in-india-in-rupees.md).

Every price shown is the INR amount charged. There is no currency selector or exchange-rate feed. Browse cards drop a zero fraction ("₹1,500"), and money statements always show paise ("₹1,500.00"), both from `utils/formatting.ts`.

## 4. Environment

`NEXT_PUBLIC_RAZORPAY_KEY_ID` is built into the browser bundle, so changing it needs a redeploy. Test and live modes have separate keys and webhook secrets.

| Variable                                    | Purpose                                                                                                                     |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `RAZORPAY_KEY_ID`, `RAZORPAY_SECRET`        | Orders, fetches, refunds; the secret also verifies client signatures                                                        |
| `NEXT_PUBLIC_RAZORPAY_KEY_ID`               | The checkout sheet's key, from the same account                                                                             |
| `RAZORPAY_WEBHOOK_SECRET`, `_PREVIOUS`      | Payment webhooks; `_PREVIOUS` only during a rotation                                                                        |
| `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION`    | Pre-launch override of the test-key guard                                                                                   |
| `PAYMENTS_LIVE_FROM`                        | The [go-live moment](../40-payouts/11-practice-money-and-the-go-live-moment.md): a payment from before it is never paid out |
| `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`  | Payouts; fall back to the Razorpay keys only while live payouts are off                                                     |
| `RAZORPAYX_ACCOUNT_NUMBER`                  | The account payouts are debited from                                                                                        |
| `RAZORPAYX_WEBHOOK_SECRET`, `_PREVIOUS`     | `payout.*` and `fund_account.*` events                                                                                      |
| `RAZORPAYX_EGRESS_PROXY_URL`                | Static egress; a live RazorpayX key without it refuses every call                                                           |
| `ENABLE_LIVE_PAYOUTS`                       | Allows real payout submission                                                                                               |
| `ENABLE_SAVED_CARDS`, `ENABLE_CHECKOUT_EMI` | Optional checkout features                                                                                                  |

**Test-key guard.** In production, outside `next build`, an `rzp_test_` key throws `RAZORPAY_TEST_KEY_IN_PRODUCTION` when the module loads, unless the override is set. Delete the override with the first live keys, in the change that sets `PAYMENTS_LIVE_FROM`. A live RazorpayX key without the proxy also shows in the daily ops digest.

**Rotating a webhook secret** is two-sided: save the new secret in Razorpay, deploy it with the old one as `_PREVIOUS`, wait for the warnings to stop, then delete `_PREVIOUS`. A hard cutover loses the events signed in the gap, and Razorpay disables an endpoint that keeps failing for 24 hours ([go-live checklist](../70-operations/07-go-live-checklist.md)).

## 5. Gateway behaviour

- **Bounded calls.** SDK calls time out after 30 s behind a circuit breaker; creating an order waits at most 6 s, in [checkout](06-holds-retries-and-deadlines.md#3-one-deadline-per-request) and [outside it](06-holds-retries-and-deadlines.md#orders-created-outside-checkout). A 4xx other than 429 never opens the breaker.
- **Refunds** always ask for normal speed and require an idempotency key. An invalid key is refused rather than cleaned up, since two cleaned keys could collide and the second refund would return the first.
- **Saved cards** are offered only with `ENABLE_SAVED_CARDS`; if the customer call fails, checkout goes on without the offer. A customer id from the other key mode is cleared and the order retried. Razorpay takes the card consent, so we keep no consent table.
- **EMI** shows only with `ENABLE_CHECKOUT_EMI`, from ₹3,000.00. The amount charged does not change.
- **Mock payments** exist only under `next dev`.
- **Fees** are Razorpay's commercial terms. Read what was really charged from [gateway clearing](../20-ledger/05-gateway-clearing-and-settlement.md).

## Where in code

- `lib/payments/core/razorpay.ts`, `lib/payments/validation/`, `lib/payments/webhooks/unapplied-capture.ts`, `lib/payments/tax/tax-engine.ts`.
- `lib/payments/settlement-currency.ts` and `scripts/ci/check-amount-currency.ts`.
- Tests: `__tests__/payments/amount-currency.test.ts`, `__tests__/payments/currency-and-tax-gates.test.ts`, `gateway-money-entry-points.test.ts`, `razorpay-test-key-guard.test.ts`, `__tests__/db/booking/non-inr-gateway-events.db.test.ts`.

## Deprecated & Superseded Approaches

Stripe was a live fallback until October 2026; only its refused enum label remains. A `Currency` enum with per-row currency and display-currency fields, a navbar currency selector with an exchange-rate feed, inferring the buyer's country to zero-rate a sale, `ENABLE_MOCK_PAYMENTS` and `EXCHANGE_RATE_API_URL` are all gone. A parked capture alone keeps the gateway's own code. Delete any of these if found.
