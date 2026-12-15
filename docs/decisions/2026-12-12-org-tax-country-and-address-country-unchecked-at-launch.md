# ADR: An organisation's tax country and registered-address country are not compared at launch

- **Status**: Accepted by the owner on 12 December 2026.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: [Launch in India, in rupees](2026-12-11-launch-in-india-in-rupees.md); [Individuals first, organisations after GST](2026-12-11-individuals-first-organisations-after-gst.md); [Baseline adds](2026-12-09-baseline-adds.md)

## Context

An organisation's invoice tax follows its billing country (`orgBuyerCountry`, read from `dataResidencyRegion`). Its registered address carries a separate country (`registeredCountryCode`). The routes that save the address, `app/api/organizations/route.ts` and `app/api/organizations/[orgId]/route.ts`, do not compare the two, so an organisation billed outside India could save an Indian address. The review of the registered-address work raised it as an open question.

## Decision

- **Leave the two countries unchecked on save for launch.** Every buyer is in India at launch ([launch in India](2026-12-11-launch-in-india-in-rupees.md)), and organisations cannot buy before GST registration, so no organisation can be billed outside India.
- **Add the match check when the first non-Indian buyer is allowed.** That change belongs to the record that reopens selling abroad, together with the LUT and the export documents.

## Consequences

- Nothing about launch behaviour changes. This record only fixes the owner's answer to the open question, so nobody adds the save-time check early.
- The invoice-time refusal `ORG_ADDRESS_COUNTRY_MISMATCH` in `lib/payments/billing/invoice-parties.ts` stays. It is today's enforcement: an invoice is not issued when the address country disagrees with the billing country. A save-time check comes with the first non-Indian buyer.

## Deprecated & Superseded Approaches

- **Comparing the address country with the billing country in the create and PATCH routes at launch.** Proposed in the review of the registered-address work and not adopted: with India-only buyers it can never fire.
