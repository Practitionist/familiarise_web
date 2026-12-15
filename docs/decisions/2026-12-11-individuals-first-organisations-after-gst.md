# ADR: Individuals first, and organisations buy after GST registration

- **Status**: Accepted by the owner on 11 December 2026. The refusal exists in code today; what is **(planned)** is only the launch posture and the unlock steps, which need no new code.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: [GST registration and the tax regime](../finance/60-tax/05-gst-registration-and-tax-regime.md); [the tax compliance and pricing levers decision](./2026-11-09-tax-compliance-and-pricing-levers.md); [the go-live skill](../../.claude/skills/go-live/SKILL.md)

## Context

The platform launches unregistered under the CGST section 22 threshold, so it charges no GST and issues receipts instead of tax invoices. An organisation that buys needs a GST tax invoice to claim input credit, and the organisation rails (wallet, invoice and licence funding) rest on invoices.

## Decision

1. **Launch with individual buyers.** An organisation can buy once the platform is GST-registered and `PLATFORM_GSTIN` is set.
2. **Until then organisation billing is refused**, not hidden or left to fail later.

## What the code does today

`assertOrgBillingAvailable` (`lib/payments/tax/gst-regime.ts`) refuses organisation-funded checkout on the wallet, invoice or licence rail (`lib/payments/checkout/orchestrate.ts`, `lib/payments/checkout/org-funding.ts`) and a wallet top-up (`app/api/organizations/[orgId]/billing-account/wallet/top-ups/route.ts`) with `GST_REGISTRATION_REQUIRED` (403) while `PLATFORM_GSTIN` is unset. `createOrgInvoice`, the invoice rollup and the subscription-invoice job skip. A member's own, personally paid checkout stays available. When a valid `PLATFORM_GSTIN` is set, the same deploy opens every organisation rail.

**Worked example.** Charlotte Brown buys Grace Anderson's ₹2,000.00 (200,000 paise) consultation herself on launch day: it works and she pays ₹2,000.00 with no GST. A company that wants to fund the same session from its wallet is told `GST_REGISTRATION_REQUIRED`. The daily ops digest raises the registration alarm at ₹15,00,000 of financial-year turnover. After registration, the owner sets `PLATFORM_GSTIN` in the production context and redeploys, and the same session on the company's wallet is priced at ₹2,360.00 (236,000 paise) with a tax invoice.

## Consequences

- Organisation sales, wallet balances, invoice accrual and licences carry no launch risk, because none can exist before registration.
- The switch-over runbook in the tax regime page already covers unlocking the organisation rails (its step 5).
- Pages that describe organisation billing as available at launch are wrong until registration. They state the dependency on `PLATFORM_GSTIN`.
