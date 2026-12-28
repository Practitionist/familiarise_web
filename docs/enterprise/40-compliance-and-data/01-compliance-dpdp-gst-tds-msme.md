---
title: "Compliance: which legal duties touch an organisation"
type: reference
band: 40-compliance-and-data
audience: engineers changing organisation billing, payouts or personal data
status: live
last-reviewed: 2026-12-24
---

# Compliance: which legal duties touch an organisation

Which legal duty touches an organisation, what in the code carries it out, and which page owns the rule? This page is a map. The law itself is in [the compliance index](../../compliance/00-overview.md) and the tax pages under [finance](../../finance/60-tax/01-tax-explainer.md); where one of those and this page differ, they win on the rule and the code wins on behaviour.

GST is the tax on a sale. TDS is income tax held back from a payment and deposited for the payee. MSME here means the deadline for paying a micro or small supplier. DPDP is India's data protection law.

## 1. The map

Look for what each duty reads from an organisation, and what acts on it.

```mermaid
flowchart LR
  accTitle: Legal duties that touch an organisation
  accDescr: An organisation's tax details feed invoices and e-invoicing, its MSME details set a payout deadline, and its members' consent, erasure and data export are handled by named libraries and jobs. A data breach is platform-wide.
  O["Organisation"]
  O --> T["Tax details<br/>OrganizationTaxInfo"] --> TI["GST invoice, then<br/>irp-uploader"]
  O --> M["MSME details<br/>OrganizationMsmeInfo"] --> MI["mustPayByAt, then<br/>msme-payment-alerts"]
  O --> P["Host payouts"] --> PI["computeTdsForPayout"]
  O --> C["Members' consent"] --> CI["lib/compliance/dpdp.ts"]
  O --> E["A member's erasure"] --> EI["scrubUser"]
  O --> X["Data export"] --> XI["process-data-exports"]
  B["Data breach<br/>(platform-wide)"] --> BI["databreach-deadline-alerts"]
```

| Duty                       | What happens for an organisation                                                                                                 | Rule owned by                                                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| GST on invoices            | An invoice splits tax by place of supply. It is refused without a registered address, or when the address country disagrees      | [GST invoices](../../finance/60-tax/02-gst-invoices-and-credit-notes.md)                                                                        |
| GST registration           | Organisation-funded billing is refused while `PLATFORM_GSTIN` is unset (`GST_REGISTRATION_REQUIRED`)                             | [GST registration](../../finance/60-tax/05-gst-registration-and-tax-regime.md)                                                                  |
| E-invoice (IRN)            | `irp-uploader` sends B2B invoices to the government portal when the GSTIN and ClearTax keys are set. Credit notes are never sent | [GST invoices](../../finance/60-tax/02-gst-invoices-and-credit-notes.md)                                                                        |
| TDS on host payouts        | Withheld on each organisation payout, section 194-O by default                                                                   | [TDS rules](../../finance/60-tax/03-tds-rules-and-returns.md)                                                                                   |
| MSME payment deadline      | See below                                                                                                                        | [MSME and exports](../../finance/60-tax/04-msme-statutory-exports-and-calendar.md)                                                              |
| Consent                    | See below                                                                                                                        | [DPDP and privacy](../../compliance/02-dpdp-and-privacy.md)                                                                                     |
| Erasure                    | A member's personal data is scrubbed, and the money records stay                                                                 | [Deletion policy](02-deletion-policy.md)                                                                                                        |
| Access (export)            | The organisation can export its people or finance data                                                                           | [Data export](03-data-export.md)                                                                                                                |
| Breach reporting           | A `DataBreach` row has no organisation. `databreach-deadline-alerts` runs hourly against the 72-hour detailed report             | [DPDP and privacy](../../compliance/02-dpdp-and-privacy.md)                                                                                     |
| Audit and record retention | `prune-audit-logs` keeps money and consent audit categories 8 years and the rest 2                                               | [Organisation audit log](../50-operations/05-organisation-audit-log.md), [retention](../../compliance/02-dpdp-and-privacy.md#retention-windows) |

The organisation's tax identity and MSME status are owner-only fields (`settings.ownerFields`).

## 2. The two duties an organisation feels first

### MSME: a deadline on the payout

The duty falls on the platform as the payer. `computeMsmePaymentDeadline()` (`lib/compliance/msme.ts`) gives a `MICRO` or `SMALL` payee 15 days, or 45 with a written agreement on file, and everyone else 60. The payout rails stamp `mustPayByAt` when they create the payout. Each day `msme-payment-alerts` emails finance the organisation and expert payouts due within five days that are not `COMPLETED`. No late-payment interest is computed.

**Example.** LearnPro Academy is marked `MICRO` with no written agreement. A payout of ₹6,400.00 (640,000 paise) created on 4 January 2027 at 11:00 IST must be paid by 19 January. It enters the daily alert on 14 January.

### Consent: a member decides

Booking a session through an organisation needs the member's `SESSION_BOOKING` consent; without it checkout answers 403 `CONSENT_REQUIRED`, on every funding rail.

| Action on `/api/organizations/[orgId]/consent` | Who                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `POST`, grant                                  | Only the member, for themselves (`CONSENT_GRANT_SELF_ONLY`)                                |
| `DELETE?purposeCode=…`, withdraw               | Only the member (`CONSENT_WITHDRAW_SELF_ONLY`). `purposeCode` is required                  |
| `GET`, read                                    | The member their own. `consent.read` (`OWNER`, `MAINTAINER`, `MANAGER`) the organisation's |
| Ask a member to withdraw                       | `consent.requestWithdrawal`, recorded in the audit log                                     |

A grant and a withdrawal are kept seven years (`auditRetainedUntil`, restarted by a withdrawal). `consent-retention-sweeper` runs weekly and only counts rows past that date.

## 3. Keeping the platform outside payment-aggregator rules

The platform's position is that it is not a payment aggregator: buyers pay it through Razorpay, and it pays experts and organisations from its own account through RazorpayX. The posture and its sources are in [the compliance index](../../compliance/00-overview.md#rbi-payment-aggregator-posture). Three things must stay true, and a change that breaks one needs legal review before it is built.

1. The terms of service present the platform as principal to both the buyer and the expert, not as a conduit that passes a learner's money to an expert.
2. The accounts treat wallet balances and pending payouts as the platform's own liabilities, not as money held in trust.
3. No feature lets a buyer pay an expert through the platform as a pass-through, with the expert as the seller and the platform taking only a fee.

## 4. Decisions

### Why an organisation's two countries are not compared when saved

**Decided** 12 December 2026 by the owner. **Enforced today by** the invoice-time refusal `ORG_ADDRESS_COUNTRY_MISMATCH` in `lib/payments/billing/invoice-parties.ts`.

Invoice tax follows the billing country (`orgBuyerCountry`, from `dataResidencyRegion`). The registered address carries its own `registeredCountryCode`, and the create and update routes do not compare them. Every buyer is in India at launch, and organisations cannot buy before GST registration, so a mismatch cannot be billed.

| Considered                               | Why not                                               |
| ---------------------------------------- | ----------------------------------------------------- |
| Compare the two countries in both routes | With India-only buyers the check can never fire today |

**Look again when** the first buyer outside India is allowed. The check is added with the export documents.

## Where in code

- GST and e-invoice: `lib/compliance/gst.ts`, `lib/payments/billing/invoice-parties.ts`, `lib/payments/tax/gst-regime.ts`, `jobs/compliance/irp-uploader.ts`, `lib/compliance/irp.ts`, `lib/compliance/irp-payload.ts`.
- TDS and MSME: `lib/compliance/tds.ts`, `lib/compliance/msme.ts`, `jobs/compliance/msme-payment-alerts.ts`, `lib/payments/payouts/org-payout-service.ts`.
- Consent, breach, export, erasure: `lib/compliance/dpdp.ts`, `app/api/organizations/[orgId]/consent/route.ts`, `lib/compliance/databreach-deadline-alerts.ts`, `scripts/cleanup/process-data-exports.ts`, `lib/compliance/erasure/scrub-user.ts`.

## Deprecated & Superseded Approaches

- Consent rows were once described as purged by the weekly sweeper. It only counts until a hash-only archive exists.
- Operators once granted or withdrew consent for a member. Only the member does now.
- Wallet top-ups were once described as posting against a cash account. A top-up posts `Dr GATEWAY_CLEARING / Cr WALLET`.
