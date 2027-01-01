---
title: Funding rails and permutations
type: explanation
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-31
---

# Funding rails and permutations

Who pays for a sponsored booking? A personal purchase and an organisation-sponsored one use the same checkout, the same confirmation and the same ledger. They differ in the funding source, also called the rail: the `fundingSource` field on the sponsor's `BillingAccount`. This page maps the four rails, the gates before an organisation may pay, what a `Payment` records, and the refund path. The booking side is in [org-funded checkout](../../booking/17-org-funded-checkout.md), and the programme side in [funding and programmes](../../enterprise/00-foundations/03-funding-and-programs.md).

While `PLATFORM_GSTIN` is unset, `WALLET`, `INVOICE` and `LICENSE` bookings are refused with `GST_REGISTRATION_REQUIRED` (403). A member can still pay with their own card.

## The four rails

Checkout reads the rail in `resolveOrgFunding` (`lib/payments/checkout/org-funding.ts`). An organisation with no billing account reads as `PERSONAL`.

| Rail       | Who pays, and when                                  | Gateway call | `paymentMethod` | `paymentIntent`               | Funding leg       |
| ---------- | --------------------------------------------------- | ------------ | --------------- | ----------------------------- | ----------------- |
| `PERSONAL` | The learner's card; the organisation is a tag only  | Yes          | `CARD`          | the Razorpay order id         | `CARD`            |
| `WALLET`   | The prepaid wallet, debited inside checkout         | No           | `NONE`          | `org_wallet_<time>_<random>`  | `WALLET`          |
| `INVOICE`  | Nobody at checkout; it goes on a monthly invoice    | No           | `NONE`          | `org_invoice_<time>_<random>` | `INVOICE_ACCRUAL` |
| `LICENSE`  | A flat licence fee billed apart; nothing is charged | No           | `NONE`          | `org_license_<time>_<random>` | `LICENSE` of 0    |

On the three sponsored rails there is no order and no webhook. `commitCheckout` (`lib/payments/checkout/commit/index.ts`) writes the booking confirmed, writes the `Payment` already `SUCCEEDED` with no expiry, and posts the earnings and the `booking:<paymentId>` journal in the same Serializable transaction (`recordSynchronousEarnings`). Either all of it commits or none of it does. The `org_` prefix is also how refunds know the money is internal (`isInternalFundedIntent`, `lib/payments/funding-rail.ts`).

Organisation money never pays for a trial, and it never stacks with referral credit: `useReferralCredits` is switched off on any sponsored rail.

## The gates checkout applies

Each gate fails closed, and a sponsored rail never falls back to charging the learner's card. Look for where a request can stop.

```mermaid
flowchart TD
  accTitle: Gates before an organisation pays
  accDescr: The organisation, member and consent are checked for every organisation booking. A sponsored rail then needs a learner with a covering seat and a GST registration, and an invoice booking also needs a verified domain. The transaction then checks the cap, and the wallet or the credit limit.
  A["Checkout with<br/>organizationId"] --> B{"Organisation, member,<br/>consent, dunning ok?"}
  B -->|no| X1["Refused"]
  B -->|yes| C{"Rail"}
  C -->|PERSONAL| P["Learner pays<br/>by card"]
  C -->|"other three"| D{"Learner persona and<br/>covering seat?"}
  D -->|no| X2["409 refused"]
  D -->|yes| E{"GST registered; for INVOICE<br/>a verified domain?"}
  E -->|no| X3["402 or 403 refused"]
  E -->|yes| F{"Cap, panel, and wallet or<br/>credit ok in the transaction?"}
  F -->|no| X4["Rolled back"]
  F -->|yes| S["Booked, paid by<br/>the organisation"]
```

| Gate, in order                                                                                                                                      | Refusal                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| The organisation is `ACTIVE` or `PENDING_VERIFICATION`, on every rail                                                                               | 403 `ORG_NOT_OPERATIONAL`                                                                            |
| `canSponsor` is true                                                                                                                                | 403 `ORG_CANNOT_SPONSOR`                                                                             |
| With `ENABLE_DUNNING_SUSPEND` on, no `OVERDUE` invoice carries `dunningSuspendedAt`                                                                 | 402 `BILLING_SUSPENDED_DUNNING`                                                                      |
| The caller holds an `ACTIVE` `OrgMembership` there                                                                                                  | 403 `ORG_MEMBERSHIP_REQUIRED`                                                                        |
| The caller has a live `SESSION_BOOKING` consent (DPDP)                                                                                              | 403 `CONSENT_REQUIRED`                                                                               |
| Sponsored rails: the membership's persona is `LEARNER`                                                                                              | 409 `SPONSOR_SEAT_ROLE`                                                                              |
| `INVOICE`: the organisation has a verified domain                                                                                                   | 403 `DOMAIN_VERIFICATION_REQUIRED`                                                                   |
| Sponsored rails: an `ACTIVE` seat on an `ACTIVE` programme that covers this kind of booking, under an in-term contract                              | 409 `PROGRAM_ASSIGNMENT_INACTIVE`, or `PROGRAM_COVER_NOT_STARTED` with the day when one starts later |
| Sponsored rails: the platform is GST-registered (`assertOrgBillingAvailable`)                                                                       | 403 `GST_REGISTRATION_REQUIRED`                                                                      |
| Under the lock, again: organisation, rail, membership, consent, seat; also the expert panel and exclusivity                                         | as above, or 409 `EXPERT_NOT_ON_PANEL`, `EXPERT_EXCLUSIVE_ENGAGEMENT`                                |
| In the transaction: the wallet not frozen, the programme cap and overage rules, then the credit limit or the wallet for the organisation's own part | 402 `ORG_CREDIT_LIMIT_REACHED`, `WALLET_INSUFFICIENT_FUNDS` or `PROGRAM_*`; 409 frozen               |

A rail that changes between the two reads refuses with `ORG_CANNOT_SPONSOR` instead of billing the wrong party. The cap refusals are on [rate cards and overage](03-rate-cards-and-overage.md), and the wallet ones on [wallet and top-ups](02-wallet-and-top-ups.md).

**The invoice credit limit.** Exposure is unbilled accruals, net of their reversal legs, plus `ISSUED` and `OVERDUE` invoices (`readInvoiceExposurePaise`). The limit is `BillingAccount.creditLimitPaise`, and an empty value means none. An organisation that is not yet `ACTIVE` is also held to the starter limit of ₹50,000.00 (5,000,000 paise, `MAX_INVOICE_BOOKING_PAISE` in `lib/enterprise/governance.ts`), whichever is lower. The Serializable transaction reads the limit itself (`readCreditLimitPaise`) while it holds the account row, so two concurrent bookings cannot both pass it, and an admin who changes the limit waits for a booking being saved. The next booking meets the new one.

**Only the organisation's own part counts**, on the wallet and for the credit limit. **Decided** 30 December 2026 by the owner. **Enforced by** `debitWalletLeg` (`lib/payments/checkout/commit/org-utilization.ts`) and `assertOwnPartFits` (`lib/payments/checkout/commit/index.ts`), after the member's part is off the booking. A session costs ₹1,180.00:

| The organisation pays                                 | Its wallet, or what is left of its credit limit, must hold |
| ----------------------------------------------------- | ---------------------------------------------------------- |
| Up to ₹1,000.00 of a session; the member pays ₹180.00 | ₹1,000.00                                                  |
| Nothing, as its limit is used up                      | ₹0.00                                                      |
| All of it                                             | ₹1,180.00                                                  |

- If the member never pays, their part goes back to the organisation, which [can owe it](06-unpaid-member-charges.md) until its next top-up, or finds it on its next invoice, even past its credit limit.
- A wallet also pays the fee and GST of a session it is charged for past the limit. The credit limit does not count them for the booking being made, but once charged they use up the limit for the next one.
- A mentorship needs its whole price: its sessions are charged as they are placed.
- A frozen wallet sells nothing, even at ₹0.00.

**The payer picker** asks three of these questions before Pay. `orgFundingRefusal` runs the seat lookup, the GST check and a mentorship's [room under the limit](03-rate-cards-and-overage.md#mentorships), and `GET /api/organizations/[orgId]/checkout/overage-preview` returns its answer as `fundingRefusal`, so an organisation that cannot fund this booking type is shown disabled. The other gates answer only at Pay.

### The sponsor hears of a refusal

**Decided** 31 December 2026 by the owner. **Enforced by** `tellSponsorLimitRefused` (`lib/payments/checkout/limit-refused-notice.ts`).

When the limit, the budget or the ceiling refuses a member's booking, the sponsor's owners, maintainers and managers get one bell and one email. They say who was refused, what is used up ("4 of 4 sessions", "₹9,500.00 of their ₹10,000.00 budget") and to raise the limit, never the price, the topic or the expert.

- **Once per programme and period**, whoever is refused next. Places that start on different days are different periods, and the notice names the one it is for. Raising the limit does not reset it: a second refusal in the same period, after the limit was raised and used up again, sends no new notice.
- **After the rollback.** The refusal undoes its own transaction, so the notice has its own. An `IdempotencyRecord` for each recipient commits with it, so two refusals at once tell once. A notice that fails is reported, changes nothing for the member, and the next refusal tries again.
- **A mentorship with no session that fits** is refused in the payer picker, where its organisation can't be chosen, so the member's own look there counts. An admin's look does not.
- **A mentorship session the expert can't set** counts too, by hand or by auto-schedule (1 January 2027). The same claim covers it, in words of its own: "Priya Nair's mentorship needs more sessions than your limit allows. Raise the limit to continue." A check that saves nothing, or a proposal that confirms itself, does not count.
- **Not told:** a member who can pay the rest, a session the programme lets through as an extra, and a session dearer than the price cap while the limit has room.

## What a `Payment` records about the organisation

Look for the two ways an organisation can touch a payment: as the sponsor that paid and as the host that earns.

```mermaid
erDiagram
  accTitle: Tables behind a sponsored payment
  accDescr: A billing account funds payments. A payment has funding legs and, when metered, one utilisation row on a programme seat. An invoice bills accrued payments.
  BillingAccount ||--o{ Payment : "funds"
  Payment ||--o{ PaymentLeg : "paid by"
  Payment ||--o| BookingUtilization : "metered as"
  ProgramAssignment ||--o{ BookingUtilization : "counts"
  OrganizationInvoice |o--o{ Payment : "bills"
  Organization |o--o{ Payment : "sponsors or hosts"
```

| Column                   | Question it answers                 | Notes                                                                                                                                       |
| ------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizationId`         | Which organisation's member booked? | A reporting tag used by analytics, audit feeds and ledger attribution.                                                                      |
| `billingAccountId`       | Which billing account goes with it? | Set for any booking that names an organisation with an account, `PERSONAL` included. `ownerOrgId` is the definitive owner.                  |
| `hostOrganizationId`     | Which organisation hosts the sale?  | Only with `ENABLE_HOST_ORGS`. The plan's owning organisation if the expert has an `ACTIVE` `EXPERT` membership there, else the oldest host. |
| `billableToOrgInvoiceId` | Which invoice billed this accrual?  | Stamped when billed, empty before. The credit check and the rollup read it. Cancelling a draft or a re-billing void clears it.              |

Sponsor and host can differ. A Wipro learner booking an expert hosted at LearnPro Academy debits Wipro's rail and credits LearnPro's `ORG_PAYABLE`, as two lines of one balanced journal that are never netted. The earnings split chooses its host separately, and for a consultation or mentorship it can differ from the column above ([which organisation is the host](03-rate-cards-and-overage.md#which-organisation-is-the-host)).

**Who owns the wallet money.** The wallet is debited through `billingAccountId`, and checkout writes it together with `organizationId`. The refund cascade still uses `payment.organizationId ?? ownerOrgId`, the owner that `walletCredit` returns, so a row without the tag is attributed to the wallet's owner.

## Legs per rail

A leg (`PaymentLeg`) records what funded the payment. `recordCheckoutUtilization` writes one for a sponsored booking: `WALLET` or `INVOICE_ACCRUAL` for the amount, or `LICENSE` for 0, with the seat as `sourceRef`. A payment has at most one leg of each source (`@@unique([paymentId, source])`), and a refund adds a negative `*_REVERSAL` leg. The overage engine does rewrite the booking's own legs when it moves the over-cap part.

The deferred trigger `payment_legs_sum_to_amount` checks at commit that the funding legs, leaving out reversal, `REFERRAL_CREDIT` and `LICENSE` legs, add up to `Payment.amountPaise`. A booking whose only legs are 0-value `LICENSE` legs is exempt. Overage adds an `OVERAGE_INVOICE_ACCRUAL` leg and changes `amountPaise` by exactly what it adds. See [payment legs](../20-ledger/03-payment-legs.md).

A licensed booking still records the price as `amountPaise`, with `taxAmountPaise` 0 because the licence invoice carries the tax, and its journal debits `DISCOUNT` so that the expert's share is still posted.

## Every combination is accepted

Sponsor and hybrid organisations may pair any rail with either programme type and any overage behaviour (`REACHABLE_ORG_FUNDING_PATHS` in `lib/enterprise/reachable-paths.ts`). A host-only organisation has no billing account, and a hybrid runs the sponsor and host flows on the same payment. `overageConfigRefusals` returns no refusals. A programme is refused only for settings that contradict themselves: overage settings on an unlimited seat cap, a surcharge under `BLOCK`, or a charging behaviour without a positive `maxOveragePerCyclePaise` (400, `INVALID_OVERAGE_CONFIG` on edit and supersede, `OVERAGE_BREAKER_REQUIRED` on create). Acceptance does not promise every booking: checkout can still refuse, and one wallet case fails ([overage](03-rate-cards-and-overage.md#overage-when-a-booking-passes-the-cap)).

`getPermutationGuidance` labels each combination for the admin screens:

| Tier          | Meaning                                       | Guidance codes                                                                                                                                                                   |
| ------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RECOMMENDED` | Standard path, no confirmation                | `STANDARD_ENTERPRISE_PATH`, everything not listed below                                                                                                                          |
| `ADVANCED`    | Works, with a trade-off the admin should read | `SPLIT_TENDER_CHARGE_MEMBER` (member pays past the cap, earnings held), `CHARGE_ORG_WITH_SURCHARGE`, `WALLET_LICENSED_SEAT`, `INVOICE_CREDIT_POOL`, `PERSONAL_PROGRAM_ALLOWANCE` |
| `DISCOURAGED` | Awkward to operate, so the screen asks again  | `WALLET_CHARGE_ORG_SURCHARGE`, `LICENSE_CHARGE_ORG`, `PERSONAL_CHARGE_ORG`, `LICENSE_CREDIT_POOL`                                                                                |

A new programme defaults to `CHARGE_ORG` on an `INVOICE` sponsor and to `BLOCK` elsewhere (`defaultOverageBehaviorForFunding`).

## Refunds across the seam

The sponsor's payment for a booking is refunded inside the ledger, never through the gateway. When the member paid an over-cap part (`CHARGE_MEMBER`), that is a separate card payment, and a full refund of the booking also stamps an owed refund on it, which goes back to the card. The cascade (`applyRefundCascade`, `lib/payments/operations/refund.ts`) reverses the funding leg and writes audit rows on the organisation.

| Leg or situation            | Money effect                                                                                                 | Audit row          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------ |
| `WALLET`                    | `walletCredit` raises the cache; the journal credits `WALLET`                                                | `WALLET_REFUND`    |
| Invoice or overage accrual  | A negative reversal leg nets the amount; once the invoice is `PAID` the leg stays as it is                   | `INVOICE_REFUNDED` |
| `LICENSE`                   | The seat's engagements are returned                                                                          | `INVOICE_REFUNDED` |
| Host share already paid out | It is clawed back from the host's later payouts ([clawbacks](../40-payouts/05-org-payouts-and-clawbacks.md)) | `PAYOUT_CLAWBACK`  |

`INVOICE_REFUNDED` is written for every refund on a payment tagged with an organisation, unless a `PAYOUT_CLAWBACK` row already covered it, so a wallet refund usually writes both rows. A refund also returns its part of the organisation's [extra charges](03-rate-cards-and-overage.md#when-a-booking-with-an-extra-charge-is-refunded). Refund amounts and credit notes are in [refunds](../30-refunds-disputes/01-refunds.md). An organisation may publish its own cancellation ladder, which governs the bookings it funds. A booking a member pays personally keeps the platform ladder.

## Where in code

| Concern                                | File                                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------- |
| Gates before the lock, picker refusal  | `lib/payments/checkout/org-funding.ts`                                                  |
| Re-check under the lock                | `lib/payments/checkout/revalidate.ts`                                                   |
| Skip-gateway decision, GST gate        | `lib/payments/checkout/orchestrate.ts`, `lib/payments/tax/gst-regime.ts`                |
| Transaction, payment row, leg, meter   | `lib/payments/checkout/commit/index.ts`, `.../payment-row.ts`, `.../org-utilization.ts` |
| Earnings and journal                   | `lib/payments/checkout/commit/ledger.ts`, `lib/payments/payouts/earnings-service.ts`    |
| Pairs, defaults, guidance              | `lib/enterprise/reachable-paths.ts`                                                     |
| Rail detection and reversal on refunds | `lib/payments/funding-rail.ts`, `lib/payments/operations/refund.ts`                     |

Next: [wallet and top-ups](02-wallet-and-top-ups.md), [rate cards and overage](03-rate-cards-and-overage.md), [invoices and purchase orders](04-invoices-purchase-orders-and-dunning.md) and the [worked examples](05-worked-examples.md).

## Deprecated & Superseded Approaches

- Hard refusals at the API for `CHARGE_MEMBER` or `CHARGE_ORG` on a wallet and for licence overage were replaced by the guidance tiers. Delete code that treats them as unreachable.
- A flat 20 % platform fee as the rule. The rate comes from the approved `PlatformFeeSchedule`, and a rate card sets a host organisation's split.
- A gateway call or a webhook for a sponsored booking.
- `Dr CASH` for a card capture or top-up. Card money is debited to `GATEWAY_CLEARING` until settlement.
