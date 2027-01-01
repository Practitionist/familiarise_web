---
title: Funding sources and programmes
type: explanation
band: 00-foundations
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# Funding sources and programmes

Who pays for a sponsored booking, what a programme meters, and what happens at the cap. The first is set by one field on the sponsor's billing account, `BillingAccount.fundingSource`. The other two are set by the `Program` under a `Contract`, and are felt through each member's seat (`ProgramAssignment`).

Organisation-funded bookings (`WALLET`, `INVOICE`, `LICENSE`) are refused while the platform is not GST-registered, so every example here assumes `PLATFORM_GSTIN` is set. [The overview](01-overview.md#why-organisations-buy-only-after-gst-registration) says why.

## Who pays

Only a sponsor (an organisation with `canSponsor`) has a billing account, and it has one funding source at a time. A host-only organisation has none. A sponsor that also hosts pays in the same way and earns its host share separately, on the same payment. Hosting needs `ENABLE_HOST_ORGS`, without which creating a host is refused with `HOST_ORGS_GATED` ([feature flags](../30-programs-and-lifecycle/06-feature-flags-and-rollout.md)).

Look for where a booking is refused, and which funding leg (`PaymentLeg.source`, the record of what paid) the others write.

```mermaid
flowchart TD
  accTitle: From funding source and seat to the funding leg
  accDescr: A personal booking is paid by the learner's card. Wallet, invoice and licence bookings need a learner with a covering seat, a GST registration and room under the cap, and then write a wallet, invoice accrual or zero licence leg.
  A["Checkout with an organisation"] --> B{"fundingSource"}
  B -->|"PERSONAL"| P["CARD leg,<br/>the learner pays"]
  B -->|"the other three"| S{"Learner with a<br/>covering seat?"}
  S -->|"no"| X1["409 refused"]
  S -->|"yes"| G{"GST registered?"}
  G -->|"no"| X2["403 refused"]
  G -->|"yes"| C{"Past the cap<br/>under BLOCK?"}
  C -->|"yes"| X3["402 refused"]
  C -->|"no"| R{"fundingSource"}
  R -->|"WALLET"| W["WALLET leg,<br/>balance debited"]
  R -->|"INVOICE"| I["INVOICE_ACCRUAL leg,<br/>billed monthly"]
  R -->|"LICENSE"| L["LICENSE leg of 0"]
```

The wallet also refuses a short balance (402, `WALLET_INSUFFICIENT_FUNDS`) and a frozen wallet (409). The full gate list, the invoice credit limit among them, is in [funding rails](../../finance/50-b2b/01-funding-rails-and-permutations.md#the-gates-checkout-applies).

### One booking under each funding source

A learner books a consultation listed at ₹3,000.00 (300,000 paise). GST adds ₹540.00 (54,000 paise), so `Payment.amountPaise` is 354,000 (₹3,540.00) in all four cases. What differs is the leg and the account the `booking:<paymentId>` journal debits.

| Funding source | Leg written       | Leg amount                | Journal debit                       | When the money moves                   |
| -------------- | ----------------- | ------------------------- | ----------------------------------- | -------------------------------------- |
| `PERSONAL`     | `CARD`            | 354,000 paise (₹3,540.00) | `GATEWAY_CLEARING`                  | At capture, from the learner's card    |
| `WALLET`       | `WALLET`          | 354,000 paise (₹3,540.00) | `WALLET(org)`                       | Earlier, at the top-up                 |
| `INVOICE`      | `INVOICE_ACCRUAL` | 354,000 paise (₹3,540.00) | `ORG_RECEIVABLE(org)`               | When the organisation pays the invoice |
| `LICENSE`      | `LICENSE`         | 0 paise                   | `DISCOUNT`, 300,000 paise (no cash) | With the licence fee's own invoice     |

A licensed booking still posts a journal, because the expert has earned a share although this booking brought in no money. It books no GST (`taxAmountPaise` is 0), since the licence invoice carries the tax. The three sponsored rows never call the payment gateway: the payment is written `SUCCEEDED` in the checkout transaction.

`PERSONAL` is the no-sponsorship case. The organisation is a reporting tag, a seat is optional, and the member may spend their own referral credits. Those payments are listed in the organisation's reimbursements view, so it can repay members outside the platform.

### Choosing and changing the source

- A new organisation can choose `PERSONAL` (the default) or `WALLET`. `INVOICE` is credit and `LICENSE` carries a fee we agree, so only the platform switches them on (`INVOICE_FUNDING_PLATFORM_ONLY`, `LICENCE_SET_BY_US`). For the same reason an organisation may lower its credit limit but not raise it. On an `ACTIVE` organisation an empty `creditLimitPaise` means no limit.
- Changing the source needs the `billing.fundingSource.switch` permission (owner or billing admin) and an `ACTIVE` organisation. It is refused while anything is still open on the old way, so no money is left behind ([what blocks a change](#what-blocks-a-change)).
- The same source can be changed later, so a sponsor may start on `PERSONAL` and move to a wallet.
- A new wallet account starts with a low-balance floor of ₹2,000.00 (200,000 paise). The floor only sends an alert; nothing charges the organisation automatically ([wallet](../../finance/50-b2b/02-wallet-and-top-ups.md)).
- A licence records its fee as a `BillingSubscription`, and only the platform writes one ([who sets up a licence](../30-programs-and-lifecycle/07-contract-lifecycle.md#only-familiarise-sets-up-a-licence)). A programme's `ratePerSeatPaise` bills nothing by itself; the subscription does: `flatFeePaise` for `FLAT_FEE`, or active seats times its own `ratePerSeatPaise` for `PER_SEAT` ([invoices](../../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md)).

### What blocks a change

`assertFundingSwitchable` (`lib/enterprise/funding-switch.ts`) decides inside the transaction that writes, for the organisation's own route and the platform's. It locks the billing account first. A sponsored booking, a top-up and a new contract hold the same row while they commit, so either they finish and the change sees them, or the change wins and they are refused. The refusal is 409 with a list of `blockers`; `describeFundingBlocker` holds the words. `GET .../billing-account/funding-source` returns the same list before anyone chooses. The page offers only `WALLET` and `PERSONAL`, the two an organisation may switch to itself.

| Leaving   | Blocked by                                                                                                                                                                                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WALLET`  | Money in the wallet, a top-up not confirmed, a shortfall, an unpaid extra session, a refund on its way, a wallet booking still ahead, or a frozen wallet                                                                                                         |
| `INVOICE` | An unpaid or draft invoice, a charge not on an invoice yet, or an extra session not settled                                                                                                                                                                      |
| `LICENSE` | A licence contract in draft or in force, a licence period not invoiced yet, and everything that blocks `INVOICE`                                                                                                                                                 |
| Any       | Moving to `LICENSE` is also blocked by an open contract without a licence fee (its sessions would be free). An earlier licence is [checked when we set up the new one](../30-programs-and-lifecycle/07-contract-lifecycle.md#only-familiarise-sets-up-a-licence) |

Ending a licence contract by hand [invoices the days used](../30-programs-and-lifecycle/07-contract-lifecycle.md#days-used-before-a-change), so the period stops blocking by itself and the unpaid invoice blocks instead. A term that ran out is [invoiced by the jobs](../30-programs-and-lifecycle/07-contract-lifecycle.md#the-end-of-a-term). A per-person licence ended with nobody counted still needs an invoice from us.

A wallet booking still ahead blocks because cancelling it returns money to a wallet nobody would look at. Moving to `INVOICE` stays the platform's.

## Programmes

A programme sits under a contract and states what each seat may book. A seat gives one member that allowance between `periodStart` and `periodEnd`. There are two types, and every funding source accepts both.

| Type            | Meters                                   | Cap field, on the type's config table                              |
| --------------- | ---------------------------------------- | ------------------------------------------------------------------ |
| `LICENSED_SEAT` | Sessions booked (`engagementsUsed`)      | `coveredEngagementsPerCycle`; empty means unlimited                |
| `CREDIT_POOL`   | Money booked, in paise (`consumedPaise`) | `creditBudgetPaise`, a whole number of rupees; one credit is ₹1.00 |

An uncapped seat programme on a `LICENSE` account puts the usage risk on the platform: the fee is flat, and every session still pays an expert. Set `coveredEngagementsPerCycle` to bound it. Billing by engagement (a fixed fee or by the hour) does not exist; it would be a third programme type, not a funding source.

Both config tables also carry `cycle` (`MONTHLY`, `QUARTERLY`, `ANNUAL`), `overageBehavior`, `priceCapPerEngagementPaise`, `overageSurchargeBps` and `maxOveragePerCyclePaise`. `LicensedSeatConfig` adds `ratePerSeatPaise`. The meter covers the seat's own dates; `cycle` sets the length of the next period when the [cycle engine](../30-programs-and-lifecycle/08-cycle-engine-and-rollover.md) rolls a seat.

`coveredPlanTypes` limits a programme to some of `CONSULTATION`, `CLASS`, `WEBINAR` and `MENTORSHIP`; an empty list covers all four. Trials are never funded by an organisation. A second active programme on the same contract with overlapping coverage is refused (`PROGRAM_COVERAGE_OVERLAP`) unless the caller forces it, because checkout could pick either. A programme that has had seats is archived rather than deleted.

### What is metered, and when

| Booking       | Units metered                  | When                         |
| ------------- | ------------------------------ | ---------------------------- |
| Consultation  | 1                              | At checkout                  |
| Webinar       | 1                              | At checkout                  |
| Class         | One for each session bought    | At enrolment                 |
| Mentorship    | One for each session scheduled | When the expert schedules it |
| Extra session | None, because it is free       | Never                        |

A credit pool meters what a consultation, webinar or class is charged, **GST included**, so a ₹3,000.00 listing uses ₹3,540.00 of budget. A mentorship is different: each session draws the list price divided by the plan's sessions, without GST.

The meter moves in one conditional write inside the booking transaction, so under `BLOCK` two bookings cannot both take the last unit.

**A mentorship is metered late.** The organisation pays the whole plan at checkout, but the meter runs as sessions are scheduled. Under `BLOCK`, checkout refuses it when no session fits the cap today and warns when only some do. It reserves nothing. A session counts on the day its time is set, so setting one past the cap fails (402, `PROGRAM_CAP_EXHAUSTED`), even for a time in the next period. A refund gives the units back to the seat ([the rule](../../finance/50-b2b/03-rate-cards-and-overage.md#mentorships)).

## What happens at the cap

`overageBehavior` decides. When a new programme does not say, an `INVOICE` sponsor's programme defaults to `CHARGE_ORG`, so the extra rides the invoice it already pays, and every other source defaults to `BLOCK` (`defaultOverageBehaviorForFunding`). Both charging behaviours require a positive `maxOveragePerCyclePaise` when a programme is saved through the API, and an unlimited seat cap accepts no overage settings. No pairing of source, type and behaviour is refused; the admin screens only label some as advanced or discouraged ([guidance tiers](../../finance/50-b2b/01-funding-rails-and-permutations.md#every-combination-is-accepted)). Before paying, the payer picker previews the outcome (`GET /api/organizations/[orgId]/checkout/overage-preview`), which is advice; checkout decides.

| Behaviour       | What happens to an over-cap booking on a sponsored source                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BLOCK`         | Checkout refuses it (402, `PROGRAM_SESSION_CAP_REACHED`). Only [the sponsor's notice](../../finance/50-b2b/01-funding-rails-and-permutations.md#the-sponsor-hears-of-a-refusal) is written. |
| `CHARGE_ORG`    | It goes through and the organisation owes the over-cap part: on its next invoice, or, from a wallet that already paid the price, only the surcharge and its GST.                            |
| `CHARGE_MEMBER` | **Accepted today.** It goes through, the member gets a separate card payment for the over-cap part, and the expert's earnings are held until that charge is closed.                         |

On `PERSONAL` funding none of this applies. The member's card paid the full price, so the booking uses none of the cap, is never refused by it and records no overage charge ([who counts](../../finance/50-b2b/03-rate-cards-and-overage.md#who-paid-decides-what-counts)).

Three settings shape the charge. The over-cap part is a slice of the real price rather than a flat per-session fee, because consulting rates differ.

- **Price cap.** On a seat programme it matters only past the cap: it limits how much of one over-cap session is treated as overage. On a credit pool, a booking dearer than the price cap counts as over it even with budget to spare.
- **Surcharge.** `overageSurchargeBps` marks the over-cap part up, and GST is added on the surcharge alone, because the rest of the price already carries its tax. The payer decides the rate: an organisation's own country for `CHARGE_ORG`, the consumer country for `CHARGE_MEMBER`. In India it is 18 %.
- **Ceiling.** When the period's over-cap total, surcharge included and tax excluded, would pass `maxOveragePerCyclePaise`, the booking is refused (402, `PROGRAM_CAP_EXHAUSTED`) whatever the behaviour, and no row is written.

A member charge that was never taken to the gateway is marked `FAILED` after 7 days, and any charge still unpaid after 14 days. What the booking's refunds left of the over-cap amount then returns to the organisation's account, or to its next invoice when the booking was already billed ([unpaid member charges](../../finance/50-b2b/06-unpaid-member-charges.md)). On a licensed booking there is nothing to return it to, so the earnings stay held until an admin settles it. The legs under each funding source are in [rate cards and overage](../../finance/50-b2b/03-rate-cards-and-overage.md#overage-when-a-booking-passes-the-cap).

## Changing a programme's terms

The first seat stamps `Program.configLockedAt`, in the same transaction. From then on the money fields and `coveredPlanTypes` are read-only (409, `PROGRAM_CONFIG_LOCKED`), while the name, status and archive flag stay editable. The list is `LOCKED_PROGRAM_FIELDS` in `lib/enterprise/config-lock.ts`.

### Why a programme's money settings lock

A retroactive edit would reprice bookings already settled under the old terms. The lock starts at the first seat and not at creation, so a typing mistake on a new programme can still be fixed. Holding a pending change until the next cycle was considered and removed: changing the terms means a new programme, as with rate cards and contracts.

To amend, supersede: `POST /api/organizations/[orgId]/programs/[programId]/supersede`. In one Serializable transaction it cancels and archives the old programme, creates its replacement with the new config and the same expert allowlist, and moves live seats across with their dates and usage. Passing `migrateAssignments: false` cancels the old seats and creates no new ones, so those members are refused at checkout until someone assigns them again. Contract terms change by [supersession](../30-programs-and-lifecycle/07-contract-lifecycle.md) too.

## Where in code

| Concern                            | File                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| Gates and funding resolution       | `lib/payments/checkout/org-funding.ts`, `lib/payments/checkout/orchestrate.ts`                |
| Leg, wallet debit, meter           | `lib/payments/checkout/commit/org-utilization.ts`, `lib/api/organizations/program-helpers.ts` |
| Mentorship metering                | `lib/booking/allocation/commit/mentorship-cap.ts`                                             |
| Overage arithmetic and settlement  | `lib/payments/billing/overage.ts`, `lib/payments/billing/overage-settlement.ts`               |
| Programme create, edit, supersede  | `app/api/organizations/[orgId]/programs/`                                                     |
| Accepted pairs, defaults, guidance | `lib/enterprise/reachable-paths.ts`                                                           |
| Funding source switch              | `lib/enterprise/funding-switch.ts`, `app/api/organizations/[orgId]/billing-account/route.ts`  |
| Labels shown to people             | `lib/labels/org-labels.ts`                                                                    |

Programme and seat states are on [programmes](../30-programs-and-lifecycle/02-programs.md).

## Deprecated & Superseded Approaches

- The billing modes `TAG_ONLY`, `SEAT_PACK`, `INVOICED_MONTHLY` and `PREPAID_UNLIMITED` became `PERSONAL`, `WALLET`, `INVOICE` and `LICENSE`. Unlimited is now a seat programme with no cap.
- The `PROJECT` funding source, the `premiumMultiplier` and `creditValuePaise` fields, the `creditBudgetPerCycle` request key and the `minimumCreditsPerPeriod` and auto-top-up mandate fields are gone.
- An allowlist that refused some combinations (wallet or licence overage, `CHARGE_MEMBER`) was replaced by guidance tiers. The unused `CHARGE_MEMBER_NEEDS_EARNINGS_HOLD` message is a leftover.
- GitHub Actions no longer runs the billing jobs; the [ticker](../../finance/70-operations/01-scheduled-jobs.md) does.
