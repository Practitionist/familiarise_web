# ADR: The cutover baseline length limits and nullability

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`); this record covers what the baseline branch carries for the length and nullability items of `docs/prisma/06-baseline-accepted-items.md` and the choices the build had to make.
- **Date**: 2026-12-09
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md` (AC-C1 to C3, C5 to C9, AC-E2 to E5, AC-E7); `docs/decisions/2026-12-09-baseline-accepted-integrity.md`; tracker #3265

## Context

The database is rebuilt at the cutover, so none of this needs a backfill. Two kinds of column lied about their shape: free-text columns whose real domain is short and standardised (an invoice number is at most sixteen characters by CGST Rule 46, an IFSC code is eleven, a country is two), and columns declared nullable or defaulted although every writer sets them.

## Decisions

| Area                  | Now                                                                                                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Document numbers      | `OrganizationInvoice.invoiceNumber`, `ConsumerInvoice.invoiceNumber`, `CreditNote.creditNoteNumber` and `ConsumerCreditNote.creditNoteNumber` are `VarChar(16)`, the Rule 46(b) and Rule 53(1A) limit. The generator already fits a prefix to the budget; the column is the backstop.                                                            |
| Invoice prefix        | `Organization.invoiceNumberPrefix` is `VarChar(6)`: `<PREFIX>-<FY>-<SEQ>` leaves six characters of a sixteen-character number. A credit note's longer frame cuts the same prefix to three, which `fitPrefixToRule46` already does.                                                                                                               |
| Tax identifiers       | `ExpertTaxInfo.gstin` `VarChar(15)`, both `ifscCode` columns `VarChar(11)`, the four SAC and HSN columns `VarChar(8)`, `ExpertTaxInfo.country` and `Payment.buyerCountry` `VarChar(2)`, `ParkedCapture.currency` `VarChar(3)`. The payout-account route refuses an IFSC code that is not eleven characters.                                      |
| E-mail addresses      | Eight columns are `VarChar(320)`, the RFC 5321 path limit, which the contact route already used; the sign-up, organisation, invitation, billing-account and bulk-import schemas cap an address at 320 so the refusal is a 400.                                                                                                                   |
| Time zones            | Four columns `VarChar(64)`, as `AvailabilityWindowWeekly.timezone` was; the onboarding, profile and notification-preference schemas cap at 64.                                                                                                                                                                                                   |
| Required, with no lie | `User.onboardingCompleted`, `AppointmentFeedback.raterRole` and `ExpertReview.track` are NOT NULL; `ExpertReview.rating` loses its `0` placeholder default (a rating is 1 to 5), and `AvailabilityWindowWeekly` requires its five local columns and loses the `0` default on `utcOffsetMinutes` (0 means UTC, which is a value, not an absence). |
| Optional, honestly    | `ParkedCapture.gatewayOrderId` is nullable: a capture that named no order stores NULL, not an empty string. Readers already treat empty and NULL alike (they print "(none)" for either).                                                                                                                                                         |

### What the NOT NULL columns removed from the code

- A review with a NULL track was "legacy, unclassifiable" and the review write adopted it into the track of the next review. No such row can exist, so `pickExistingReview` matches only the exact (track, event) key, the review write fetches only that key, and the reputation-track presence read no longer filters out NULL.
- The seven writers of weekly availability already set every local column; the one that did not was the validation seed (`prisma/seedFiles/validation/impossible-cases.ts`), which now does.

### Left for their own pull requests

AC-C4 (E.164 phone normalisation with a shared helper and `VarChar(16)`) changes what the profile, onboarding, contact and support routes accept and what the seeds write; AC-E1 (`Recording.recordingUrl` nullable) rewrites ten writers in the files the product drops are deleting; AC-E6 (the `"None"` plan default) changes the planner forms and `PlanDetailBody`. Each is a visible product behaviour, not a column type, and is built after its neighbours merge.

## The owner's calls (9 December 2026)

| Call                               | Decision                                                                           | Rejected alternative                              |
| ---------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------- |
| `Organization.invoiceNumberPrefix` | `VarChar(6)`, the longest prefix that fits beside the fiscal year and the sequence | `VarChar(16)` and rely on the generator's fitting |
| The e-mail cap                     | 320 on every input schema and column                                               | 254 on the inputs                                 |
| AC-C4, AC-E1, AC-E6                | Separate pull requests, built after the product drops                              | Folding them into this one                        |

## Deprecated & Superseded Approaches

- **An unbounded `String` for a standardised code** (an IFSC, a GSTIN, an ISO country): the database now refuses what Zod would have refused, so a writer that skips validation cannot store it.
- **`""` as "none" on a column that can be NULL** (`ParkedCapture.gatewayOrderId`): NULL is the one absence.
- **A nullable enum meaning "unknown provenance, fail closed"** (`raterRole`, `track`): an unclassified row can no longer be written, so there is no legacy row to guard against.
