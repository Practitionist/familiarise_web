---
title: Settlement currency stays the Currency enum; a foreign gateway code is parked, not settled
band: 70-design-decisions
audience: sde3
status: superseded
last-reviewed: 2026-12-06
---

# ADR 15 — Settlement currency is the `Currency` enum, not free-text

> **Superseded for storage on 9 December 2026.** At the cutover baseline no settled money row stores a currency; a capture parked in a foreign currency still keeps its gateway code in `ParkedCapture.currency`. Outgoing payloads still carry `currency: "INR"`. See `docs/decisions/2026-12-09-settlement-currency-on-the-wire.md`.

## Context

ADR 02 fixed money as integer paise, and the v3 audit (#781 §A) converted the
`currency` column on every money-bearing row — `Payment`, `Refund`, `Dispute`,
`ConsultantEarnings`, `OrganizationEarnings`, the payout rows, and the plan
`priceCurrency` fields — from a free-text string to the four-value `Currency`
enum (`INR`, `USD`, `EUR`, `GBP`). A productionization review reopened the
question: should the settlement column instead be a free-text `String` guarded
by a database `CHECK`, so it can "faithfully store whatever ISO code a gateway
returns"? The concern behind the question is real — a strict enum could reject
a gateway response carrying a currency the platform does not model.

## Decision

Settlement currency stays the `Currency` enum. The concern that motivated the
free-text proposal is handled at the gateway boundary instead: an inbound code
the enum cannot represent dead-letters (below), and a capture actually taken in
a foreign currency is parked with its raw code and minor-unit amount
(`ParkedCapture.currency`, `amountMinor`) rather than settled. The site shows
every price in INR, the currency charged, so there is no buyer-facing display
currency to record. The enum governs the value the platform actually settles and books to the
ledger, where a constrained, closed set is a stronger guarantee than a runtime
`CHECK`: it is enforced at both the type layer and the database, and it makes
an unsettleable currency a compile-time impossibility rather than a row that
slips through validation. Reverting it would trade that guarantee for nothing,
because foreign gateway codes already have a home. The ledger itself remains
INR-denominated per #783, so settlement currency never varies in practice today.

`OrganizationInvoice.displayCurrency` intentionally keeps the enum: an invoice
is a formal document and should render only a currency the platform can settle.

## Consequences for the gateway boundary

Gateway adapters receive arbitrary ISO strings and must normalise them at the
boundary. `toCurrencyEnum()` (in `lib/payments/validation/currency-guards.ts`)
is the single normaliser: it trims, upper-cases, and accepts only codes in the
enum, throwing on anything else so a webhook caller dead-letters the event
rather than settling a currency the platform cannot represent.

The same file now carries `assertInrSettlement`, which is the enforcement half
of this decision. `toCurrencyEnum` says which currencies the platform can
represent; `assertInrSettlement` says which one it can actually settle, and it
runs as the first statement of `createRazorpayOrder`. A caller that reads a currency out of the
database and hands it to a gateway therefore fails loudly rather than minting an
order denominated in a foreign subunit.

This decision also closed three latent multi-currency defects found in the same
review. Ledger accounts must never be keyed by a row's settlement currency:
`postLedgerTxn` keys every account to INR (#783), and the organisation-payout
postings (both the settlement and the reversal legs) were forwarding
`payout.currency` into the account reference, which would have orphaned INR
paise in a foreign-labelled account the moment a non-INR payout existed. That
is fixed, and the consultant-payout postings — which already omitted currency —
remain the reference pattern.

## Deprecated & Superseded Approaches

- **Free-text display fields.** This decision first named
  `Payment.displayCurrencyAtCheckout` and `Refund.displayCurrency`, with the FX
  snapshots `exchangeRateAtCheckout` and `exchangeRateAtRefund`, as the home of
  the buyer-facing code, fed by a navbar selector of nine display currencies
  (`SUPPORTED_CURRENCY_CODES` in `lib/currency-codes.ts`). The selector and its
  rate feed were removed for the India launch, and the cutover baseline drops
  the four columns. Do not re-add a display currency: real
  multi-currency would charge in that currency through the gateway.
- **`CURRENCY_MULTIPLIERS`** played the role `toCurrencyEnum` plays now and was
  deleted because nothing imported it.
