---
title: GST registration and the tax regime
type: explanation
audience: engineers changing checkout, tax or invoicing, and the owner preparing GST registration
status: live
last-reviewed: 2026-12-24
---

# GST registration and the tax regime

One setting, `PLATFORM_GSTIN`, decides which of two GST regimes the platform runs in. While it is unset the platform is **unregistered**: no GST, a receipt instead of a tax invoice, and organisation-funded billing refused. With a valid GSTIN it is **registered**: 18 % GST as principal supplier, with tax invoices and credit notes. Each order remembers which regime it was sold under.

The platform launches with individual buyers; organisations buy after registration ([individuals first](../../decisions/2026-12-11-individuals-first-organisations-after-gst.md)). The refusal in section 3 is that decision in code.

## 1. Why there are two regimes

A supplier of services must register once its aggregate turnover in a financial year passes ₹20 lakh (CGST s.22), and an unregistered one may not collect any amount as tax (s.32). The platform sells every session as principal supplier ([why](02-gst-invoices-and-credit-notes.md#why-the-platform-bills-as-principal-supplier)), so it collects no s.52 TCS and s.24(x) does not force an earlier registration.

### Why the platform launches unregistered

**Decided** by the owner on 8 and 9 November 2026. **Enforced by** `currentGstRegime()` (`lib/payments/tax/gst-regime.ts`).

| Considered                                 | Why not                                                          |
| ------------------------------------------ | ---------------------------------------------------------------- |
| Charge 18 % whatever `PLATFORM_GSTIN` says | The platform would collect a tax it has no registration to remit |
| Treat a malformed GSTIN as unregistered    | A typo would silently sell at 0 %, so pricing refuses instead    |

**Example.** Charlotte Brown buys Grace Anderson's ₹2,000.00 consultation on launch day and pays ₹2,000.00 with no GST. After registration the same session costs ₹2,360.00.

**Look again when** the accountant rejects the principal-supplier model, which would make registration compulsory from the first rupee.

## 2. How the regime is decided

`isPlatformGstRegistered()` (`lib/pdf/supplier.ts`) is true when `PLATFORM_GSTIN` is a well-formed GSTIN whose first two digits match the registered office's state in `lib/company.ts`, the same check `getPlatformSupplier()` applies to every statutory document.

```mermaid
flowchart TB
  accTitle: How the GST regime is chosen
  accDescr: An unset GSTIN means unregistered. A well-formed GSTIN from the registered office's state means registered. Any other value refuses pricing.
  A{"PLATFORM_GSTIN set?"}
  A -->|"no"| U["UNREGISTERED<br/>0 % GST"]
  A -->|"yes"| B{"Well-formed and<br/>office's state?"}
  B -->|"yes"| R["REGISTERED<br/>18 % GST"]
  B -->|"no"| X["Refuse:<br/>GST_CONFIG_INVALID"]
```

The regime is read from the environment on every pricing call, so a change takes effect on the next deploy that carries it. A refusal is a typed 503 with no Sentry event (through `refusalJson`), answered for example by `GET /api/checkout/context`, the digital-product purchase and the wallet top-up routes.

## 3. What each regime does

| Area                            | Unregistered                                                                                                                                                                               | Registered                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Tax on an order                 | `determineTax` returns 0 with reason `UNREGISTERED_S22_THRESHOLD`                                                                                                                          | 18 % on the discounted base, except a foreign organisation's surcharge under a valid LUT |
| Checkout preview                | `GET /api/checkout/context` sends `gstRegistered: false`; `calculatePricing` shows 0 %, so the quote equals the charge                                                                     | `gstRegistered: true`; the preview adds 18 %                                             |
| Payment row                     | `gstRegime = UNREGISTERED`                                                                                                                                                                 | `gstRegime = REGISTERED`                                                                 |
| Buyer document                  | The gateway receipt; the payment page says no GST was charged                                                                                                                              | A numbered tax invoice and credit notes                                                  |
| Invoice minting and healing     | The mint declines and the healer skips as expected; the daily ops digest runs the turnover alarm                                                                                           | Mints and heals                                                                          |
| Organisation rails              | `WALLET`, `INVOICE` and `LICENSE` checkout and wallet top-ups refuse with `GST_REGISTRATION_REQUIRED` (403); `createOrgInvoice` refuses; the invoice rollup and subscription invoices skip | Available                                                                                |
| Personal (member-paid) checkout | Available                                                                                                                                                                                  | Available                                                                                |

The checkout pages show tax and the total only once that context and the buyer's offers have loaded (`usePriceTerms` over `useCheckoutTaxContext`); a failed load shows a retry instead of a guess, the pay button is off until it loads, and no tax row is printed while GST is not charged.

### Where the regime is stamped

Every Payment that computes tax stamps its regime; the column is null only for rows that predate it.

- Direct checkout: `calculateAmountAndValidate` resolves it once and `writeCheckoutPayment` writes it.
- Approval and trial pay links: `priceWithTax` and the writes in `approval-payment.ts`. A live link minted under the other regime is re-minted.
- Digital products: the purchase route writes `gstRegime` into the order notes, and the capture handlers copy it to the Payment, so a capture after a switch keeps the order's regime.
- Overage side payments: `overage-settlement.ts`.

The pending-checkout page re-derives the total under the current regime, so an order minted before a switch reads as `TAX_CHANGED`.

### Invoices never become retroactive

`CONSUMER_INVOICEABLE_PAYMENT_WHERE` (`lib/payments/billing/consumer-invoice.ts`) admits only rows stamped `REGISTERED`, and `mintConsumerInvoice` returns nothing otherwise. A row with no stamp predates the column, and production never had a GSTIN, so it counts as unregistered. The healer and the monthly register read through that filter, so a sale taken while unregistered never gets an invoice later. The organisation series follows: `rollupOrgInvoiceAccruals` and `settle-invoice-accruals` select only `REGISTERED` payments. A credit note needs an original invoice, so such a sale gets none.

## 4. The turnover alarm

While unregistered, the daily ops digest (09:20 IST) calls `checkGstRegistrationTurnover` (`lib/compliance/gst-turnover.ts`). It sums the current Indian financial year's succeeded sales since 1 April IST:

- every gateway capture, plus the wallet, invoice and fully credit-covered bookings that checkout confirms itself (`paymentMethod` `NONE`), leaving out development mocks (`NOT_DEVELOPMENT_MOCK_WHERE`) and licence-funded rows (none can exist while unregistered);
- leaving out payments from before the [go-live moment](../40-payouts/11-practice-money-and-the-go-live-moment.md), once it is set;
- dated by `capturedAt`, else `createdAt` (a re-mint resets `capturedAt`, so a reused row takes its real sale date);
- the amount charged, less GST and succeeded refunds, plus referral credit still spent (`ReferralCreditUsage.amount`, which a refund reduces or deletes). A fully refunded sale of ₹900.00 cash and ₹100.00 credit counts as zero.

Refunds come off at full value, which is exact while unregistered because no GST is in them; reused after registration it would understate turnover. At ₹15,00,000.00 (`GST_TURNOVER_ALARM_PAISE`) it sends one Sentry warning, fingerprinted so days group into one issue, naming the ₹20,00,000.00 threshold and the duty to apply within 30 days of crossing it; the digest email lists it as a new item. Below that the section shows the figure as a note. One run a day keeps it to at most one event a day against the shared 5,000-event monthly quota. It reads the database of the deploy that runs it, which for the scheduled digest is production's; a test-mode payment made there is not flagged as a mock, so until the go-live moment is set the alarm errs early.

**Example.** By 10 January 2027 the platform has captured ₹15,40,000.00 of payments and ₹60,000.00 of spent credit in the year from 1 April 2026, and refunded ₹80,000.00. The alarm reads ₹15,20,000.00, above ₹15,00,000.00, so the next digest warns.

## 5. Switch-over runbook

1. **Register before ₹20 lakh.** Apply on the GST portal as soon as the alarm fires, no later than 30 days after crossing ₹20 lakh. With Aadhaar authentication the GSTIN usually takes about seven working days. Confirm the registration's state is Haryana (06).
2. **Set `PLATFORM_GSTIN` in the Netlify production context only** and redeploy. A typo or another state's GSTIN makes checkout refuse with `GST_CONFIG_INVALID`; fix the value rather than unset it.
3. **Check the first orders.** A ₹1,000.00 checkout now charges ₹1,180.00 and the Payment reads `REGISTERED`. Run `heal-consumer-invoices` from System health: it should complete without a config skip and mint only for new orders.
4. **Old orders keep their stamp.** Orders sold before the switch carry no GST and never get an invoice or credit note; nothing backfills them.
5. **Organisation rails unlock** on the same deploy. The subscription-invoice job bills the subscriptions that fell due while it skipped.
6. **Check the price display.** Public prices show the all-in price with GST (`buyerDisplayPricePaise`) within the hour, and Terms section 4.4 already says the price includes GST once registered.

## Invariants

| Rule                                                       | Enforcer                                                                                                      | Test                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| No GST is charged while unregistered                       | `determineTax` with `gstRegistered: false`                                                                    | `__tests__/payments/pricing-levers-invariants.test.ts`  |
| A malformed GSTIN never prices at 0 %                      | `currentGstRegime` throws `GST_CONFIG_INVALID`                                                                | `__tests__/payments/pricing-levers-invariants.test.ts`  |
| The preview equals the charge in both regimes              | `calculatePricing` reads `gstRegistered`                                                                      | `__tests__/payments/pricing-levers-invariants.test.ts`  |
| An unregistered or unstamped sale never gets a tax invoice | `CONSUMER_INVOICEABLE_PAYMENT_WHERE`, `mintConsumerInvoice`, the org rollup and settle job                    | `__tests__/payments/gst-unregistered-invoicing.test.ts` |
| Organisation billing waits for registration                | `assertOrgBillingAvailable`, `createOrgInvoice`, `rollupOrgInvoiceAccruals`, `generate-subscription-invoices` | `__tests__/payments/pricing-levers-invariants.test.ts`  |
| The alarm reports at most once a day, at ₹15 lakh          | `checkGstRegistrationTurnover` in `ops-digest`                                                                | `__tests__/payments/gst-unregistered-invoicing.test.ts` |

## Where in code

- `lib/pdf/supplier.ts`: `isPlatformGstRegistered`, `getPlatformSupplier`, `platformSupplierForJob`.
- `lib/payments/tax/gst-regime.ts`: `currentGstRegime`, `assertOrgBillingAvailable`, the refusal codes. `lib/payments/tax/tax-engine.ts`: `determineTax`.
- `lib/compliance/gst-turnover.ts`, run by `lib/observability/ops-digest.ts`.
- `lib/payments/billing/consumer-invoice.ts`, `consumer-invoice-healer.ts`.

## Deprecated & Superseded Approaches

- **18 % on every domestic order.** `determineTax` used to charge it whether or not a GSTIN was set, and unissued documents waited for one to appear. A payment is stamped with its regime now.
- **Organisation invoices without a supplier GSTIN**, issued with the registered office's state. They refuse or skip while unregistered.
- **Invoicing a payment with no stamp.** The filter used to admit a null `gstRegime`; a null stamp counts as unregistered. Do not re-admit it.
