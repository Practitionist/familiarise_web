# ADR: Launch in India, in rupees, with every buyer taxed as a buyer in India

- **Status**: Accepted by the owner on 11 December 2026 and built: every consumer sale is taxed as a sale to a buyer in India.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: [GST invoices and credit notes](../finance/60-tax/02-gst-invoices-and-credit-notes.md) (the place-of-supply and zero-rating rules); [Razorpay gateway and currency](../finance/10-money-in/04-razorpay-gateway-and-currency.md); [tax on the platform, in plain language](../finance/60-tax/01-tax-explainer.md); [GST registration and the tax regime](../finance/60-tax/05-gst-registration-and-tax-regime.md)

## Context

The platform already settles only in rupees, to Indian bank accounts, and a buyer abroad would pay by international card in rupees. The tax engine has a second branch for such a buyer: a sale to a buyer outside India is an export of services, zero-rated only under a Letter of Undertaking (LUT) valid for the financial year, and taxed at 18 percent IGST without one. That branch needs the buyer's country, which the platform has to infer.

## Decision

1. **Launch in India, in rupees.** Selling to buyers abroad comes later and is a separate decision.
2. **Every buyer is taxed as a buyer in India.** At launch no sale is an export, so no sale is zero-rated as one. The signal for the buyer's country will stop deciding tax.
3. **No LUT is needed at launch.** The `PLATFORM_LUT_NUMBER` and `PLATFORM_LUT_VALID_TILL` settings become unused until export returns.

## What the code does

- `CONSUMER_TAX_COUNTRY` (`lib/payments/tax/tax-engine.ts`) is `IN`, and checkout, the approval pay link, a digital product and a member's overage charge all use it. No signal about the buyer's country is read.
- A consumer sale is taxed at 18 percent once the platform is registered for GST, split into CGST and SGST or IGST by the buyer's state, and not taxed while it is unregistered.
- The payment stores `buyerCountry` as `IN`. `Payment.isInternational` is no longer written or read.
- An organisation's invoice still follows its own country (`orgBuyerCountry`), so an organisation outside India can be zero-rated under a valid LUT. Organisations cannot buy before GST registration ([individuals first](2026-12-11-individuals-first-organisations-after-gst.md)), so points 2 and 3 of the Decision hold for every sale at launch; once organisations can buy, the LUT settings decide a foreign organisation's invoice and overage surcharge.

**Worked example.** Charlotte Brown (`charlotte.brown@protonmail.com`, a seeded learner in Karnataka) books Grace Anderson's ₹2,000.00 (200,000 paise) consultation with no discount on a registered platform. GST is 18 percent, ₹360.00 (36,000 paise), so she pays ₹2,360.00 (236,000 paise). The platform's registered state is Haryana (06) and hers is Karnataka (29), so the whole tax is IGST. A learner whose profile names another country pays the same.

## Consequences

- Launch has one tax path to test and to audit. The evidence an export needs (billing address, remittance country, foreign-exchange proof) is not collected today and is not needed.
- Selling abroad later reopens this decision with its own record: a country signal that is evidence rather than inference, the LUT, the export documents and the payout side.

## Not verified here

The treatment of a non-Indian payout recipient is unchanged: an expert who is not an Indian resident cannot be paid at all (section 195 is not implemented).
