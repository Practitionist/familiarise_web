# ADR: Launch in India, in rupees, with every buyer taxed as a buyer in India

- **Status**: Accepted by the owner on 11 December 2026. The code change is **(planned)** and does not exist yet; the sections below say what the code does today.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: [GST invoices and credit notes](../finance/60-tax/02-gst-invoices-and-credit-notes.md) (the place-of-supply and zero-rating rules); [Razorpay gateway and currency](../finance/10-money-in/04-razorpay-gateway-and-currency.md); [tax on the platform, in plain language](../finance/60-tax/01-tax-explainer.md); [GST registration and the tax regime](../finance/60-tax/05-gst-registration-and-tax-regime.md)

## Context

The platform already settles only in rupees, to Indian bank accounts, and a buyer abroad would pay by international card in rupees. The tax engine has a second branch for such a buyer: a sale to a buyer outside India is an export of services, zero-rated only under a Letter of Undertaking (LUT) valid for the financial year, and taxed at 18 percent IGST without one. That branch needs the buyer's country, which the platform has to infer.

## Decision

1. **Launch in India, in rupees.** Selling to buyers abroad comes later and is a separate decision.
2. **Every buyer is taxed as a buyer in India.** At launch no sale is an export, so no sale is zero-rated as one. The signal for the buyer's country will stop deciding tax.
3. **No LUT is needed at launch.** The `PLATFORM_LUT_NUMBER` and `PLATFORM_LUT_VALID_TILL` settings become unused until export returns.

## What the code does today

Everything in this list is read from the code, and none of it changes until the planned work lands.

- `detectBuyerCountry` (`lib/payments/tax/buyer-country.ts`) returns the profile's two-letter country when there is one, then the `cf-ipcountry` header, and otherwise `IN`. The browser language is deliberately not a signal.
- `determineTax` (`lib/payments/tax/tax-engine.ts`) charges nothing while `PLATFORM_GSTIN` is unset, charges 18 percent when the buyer country is `IN`, and for any other country zero-rates only under a valid LUT (`hasValidPlatformLut` in `lib/compliance/lut.ts`) and otherwise charges 18 percent IGST.
- `deriveGstBreakdown` (`lib/compliance/gst.ts`) and `deriveConsumerInvoiceTax` (`lib/payments/billing/consumer-invoice.ts`) read the same gate for invoices, and an organisation's buyer country is India only when its data residency region is India (`orgBuyerCountry`).
- The payment records `buyerCountry` and `isInternational`.

## What changes (planned)

- Tax is decided as for a buyer in India for every sale: 18 percent GST once the platform is registered, split into CGST and SGST or IGST by the buyer's state as today, and none while unregistered.
- The zero-rating branch and its LUT gate stop being reachable from checkout and invoicing. Whether the code is deleted or left unreachable is settled in the pull request that builds this, under the rule that dead code is deleted (`AGENTS.md` section 1.2).
- The columns that record the country are kept or dropped in that pull request. Nothing here changes the stored history.

**Worked example.** Charlotte Brown (`charlotte.brown@protonmail.com`, a seeded learner in Karnataka) books Grace Anderson's ₹2,000.00 (200,000 paise) consultation with no discount on a registered platform. GST is 18 percent, ₹360.00 (36,000 paise), so she pays ₹2,360.00 (236,000 paise). The platform's registered state is Haryana (06) and hers is Karnataka (29), so the whole tax is IGST. This is the same today and after the change. What changes is only a sale that today carries a non-Indian buyer country: it is zero-rated under a valid LUT today, and it is taxed at the same 18 percent as every other sale after the change.

## Consequences

- Launch has one tax path to test and to audit. The evidence an export needs (billing address, remittance country, foreign-exchange proof) is not collected today and is not needed.
- Selling abroad later reopens this decision with its own record: a country signal that is evidence rather than inference, the LUT, the export documents and the payout side.
- Docs and skills that describe zero-rating carry a **(planned)** note until the code lands, so nobody tests a zero-rated path that is about to go.

## Not verified here

Whether an accountant's written answer is needed before the zero-rating branch is removed is not recorded in the repository. The treatment of a non-Indian payout recipient is unchanged: an expert who is not an Indian resident cannot be paid at all (section 195 is not implemented).
