---
title: Rate cards and overage
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-24
---

# Rate cards and overage

Who gets what, and what happens past the cap? A **rate card** splits a sale between the platform, a host organisation and the expert. **Overage** is what a booking owes when it passes the cap of the programme that sponsors it. The journal lines are in [postings](../20-ledger/04-postings.md) and the rails in [funding rails](01-funding-rails-and-permutations.md).

## Who sets the platform's cut

| Sale                                                                             | Platform cut                           | Organisation share                   | Expert share           |
| -------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------ | ---------------------- |
| Independent expert (no `ACTIVE` `EXPERT` membership at a `canHost` organisation) | The payment's stamped `platformFeeBps` | none                                 | the rest               |
| Expert at a host, `payoutRecipient = SELF`                                       | The card's `platformBps`               | The card's `orgBps`                  | The card's `expertBps` |
| Expert at a host, `payoutRecipient = ORGANIZATION` (salaried)                    | The card's `platformBps`               | The card's `orgBps` plus `expertBps` | none                   |
| A webinar or class owned by an organisation with no expert                       | The org card's `platformBps`           | the rest                             | none                   |

With no card for the last row, the cut is the payment's stamped `platformFeeBps`; if there is none it is 0 on an organisation-funded sale and 20 % otherwise. With `ENABLE_HOST_ORGS` off, an expert's sale splits like an independent expert's. A webinar or class that an organisation owns with no expert still pays that organisation everything after the platform fee.

How the fee meets discounts and referral credit is in [checkout and pricing](../10-money-in/01-checkout-and-pricing.md). The stamped rate is the newest approved `PlatformFeeSchedule`: `marketplaceBps` for a marketplace sale, `ownLinkBps` for an expert's own link. `resolveCheckoutAttribution` stamps it at checkout, so a later schedule never rewrites a sale. With no approved schedule it is 20 % (`PAYOUT_CONSTANTS.PLATFORM_FEE_PERCENTAGE`). Any admin, the schedule's author included, approves a schedule at once by typing APPROVE (`POST /api/admin/fee-schedules/[scheduleId]/approve`, a compare-and-set on `approvedAt`), and `platform_fee_schedule_valid` requires an approver exactly when there is an approval time.

## The rate card

A `RateCard` holds three whole basis-point numbers that sum to 10,000: `platformBps`, `orgBps` and `expertBps`. It belongs to an organisation or to one contract, and may be narrowed to a plan type or one plan.

| Rule                                                            | Enforced by                                                                                                                  |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| The three numbers are non-negative and sum to 10,000            | `rate_card_bps_sum_is_whole`                                                                                                 |
| A card created through the API gives the platform at least 10 % | `POST /api/organizations/[orgId]/rate-cards` (`payouts.manage`, on an `ACTIVE` host)                                         |
| A card is never edited: the old one closes and a new one opens  | `bumpRateCard`, in one Serializable transaction                                                                              |
| At most one open card per scope                                 | `rate_card_one_open_window` (partial unique, `NULLS NOT DISTINCT`); a collision answers 409 `RATE_CARD_OPEN_WINDOW_CONFLICT` |
| A booking uses the card in force when the payment was created   | `resolveEffectiveRateCard` with `at = payment.createdAt`; the earnings rows store the basis points applied                   |

The card's `minGrossPaise` and `maxGrossPaise` can be stored but settlement does not read them.

`resolveEffectiveRateCard` takes the most specific match. Look for the two places a contract card can come in.

```mermaid
flowchart TD
  accTitle: Rate card resolution
  accDescr: The member override wins, then a card for the plan, then for the plan type, then a default card, contract before organisation at each level, then a built-in card.
  A{"Member override<br/>of this org or contract?"} -->|yes| U["Use it"]
  A -->|no| B{"Card for this plan?<br/>contract, then org"}
  B -->|yes| U
  B -->|no| C{"Card for this plan type?<br/>contract, then org"}
  C -->|yes| U
  C -->|no| D{"Default card?<br/>contract, then org"}
  D -->|yes| U
  D -->|no| E["DEFAULT_RATE_CARD<br/>10 / 10 / 80"]
```

The built-in card has no id, which is how the code knows a default was used. The override is `OrgMembership.rateCardOverride`, and it counts only if it belongs to the resolving organisation or contract.

**Settlement usually sees less than the order above.** It always passes the organisation and the member override, but passes the contract, plan type and plan only when `RATE_CARD_SCOPED_RESOLUTION` is `on`. Unset, blank or `off` read as off silently; any other value reads as off and is reported to Sentry once. Turning it on changes which card pays live money, so audit scoped cards first. With it off, a plan-scoped or contract-scoped card can exist and never be chosen. With it on, a contract is used only when its organisation is the host being settled, so one tenant's negotiated split never reaches another. A collaborator's share never sees the seller's contract or plan. When the buying organisation is not the host, the buyer's funding pays and the host's card sets the split.

## The split arithmetic

`resolveOrgSplit` (`lib/payments/payouts/earnings-service.ts`) works in integer paise on `Payment.originalAmountPaise`, the price before GST. Each share is rounded down and the organisation takes the remainder:

```
platformFee = floor(gross x platformBps / 10000)
expertShare = floor(gross x expertBps / 10000)
orgShare    = gross - platformFee - expertShare
```

On LearnPro Academy's seeded 10 / 10 / 80 card, an ₹8,000.00 session (800,000 paise) gives ₹800.00 platform, ₹800.00 LearnPro and ₹6,400.00 to the expert. At ₹8,001.00 (800,100 paise) the shares are 80,010, 80,010 and 640,080 paise. A salaried expert's slice goes to the organisation, and the stored basis points say so. A card that yielded a negative organisation share would be clamped to zero and reported; the CHECK above makes that unreachable. Grace Anderson, an independent expert, on the same ₹8,000.00 at the 20 % rate keeps ₹6,400.00 and the platform takes ₹1,600.00.

The earnings rows cache the journal. `ExpertEarnings` and `OrganizationEarnings` carry the amounts and applied basis points so a payout reads one row, and the reconciler checks them against the booking journal (`EARNINGS_LEDGER_DRIFT`). `OrganizationEarnings` is unique on payment, organisation, expert, role and cycle, so several experts of one host can earn from one session.

## Which organisation is the host

A plan an organisation owns (consultation, mentorship, webinar or class) pays that organisation, if the expert is an `ACTIVE` `EXPERT` member there, which is also what `Payment.hostOrganizationId` records. A personal plan pays the expert's oldest host organisation, as does an owned plan whose expert is not a member of its owner. Example: the seed puts Arjun Anderson on the IIT Madras panel before it creates his own coaching organisation, so a consultation listed under the coaching organisation credits `ORG_PAYABLE` of the coaching organisation, and his personal plans credit `ORG_PAYABLE(iit-madras)`. A collaborator on an event is settled through the plan's organisation when they are its `ACTIVE` expert and the organisation is itself `ACTIVE` and may host (`canHost`); otherwise they are paid themself at the stamped platform fee. The split is decided as the payment is confirmed, so a later suspension does not change it.

## Overage: when a booking passes the cap

A programme caps what it sponsors per cycle: `LICENSED_SEAT` by engagements (`coveredEngagementsPerCycle`), `CREDIT_POOL` by money (`creditBudgetPaise`). `OverageBehavior` decides what happens past it. `computeOverage` (`lib/payments/billing/overage.ts`) is a pure function shared by the recorder and the preview.

1. **Covered and over-cap.** A credit pool covers the smaller of the price, the remaining budget and any price cap per engagement. A seat programme covers the booking while seats remain; past that, the over-cap engagements are priced at the booking's price per engagement, capped by `priceCapPerEngagementPaise`. The over-cap part is never more than the price, which at checkout includes GST.
2. **Surcharge.** `basePaise` is the over-cap part. `surchargePaise = floor(basePaise x overageSurchargeBps / 10000)`. GST is added on the surcharge only, by the payer's country, because the base is a slice of a price that already includes it. A licensed booking posts no GST, so its `CHARGE_ORG` child books the GST inside the base instead. Whether that split suits a member's document is an [open accountant question](../60-tax/06-open-gst-questions-for-the-accountant.md).
3. **Ceiling.** If the cycle's earlier over-cap total plus this one (base and surcharge, without tax) would pass `maxOveragePerCyclePaise`, the booking is refused with `PROGRAM_CAP_EXHAUSTED` (402) whatever the behaviour. Reversed and failed events do not count, and a seat re-assigned in the same period keeps its earlier total.
4. **Behaviour.** `BLOCK` refuses (`PROGRAM_SESSION_CAP_REACHED` at checkout) and bells the member and operators. `CHARGE_MEMBER` books it and charges the member; `CHARGE_ORG` charges the organisation. An unknown value is treated as `BLOCK`.

`GET /api/organizations/[orgId]/checkout/overage-preview` shows the result before Pay, and checkout decides. A charging behaviour needs a positive ceiling, checked when the programme is saved.

### What each rail does

`recordOverageAtCheckout` (`lib/payments/billing/overage-settlement.ts`) runs inside the booking transaction and writes an `OverageEvent`. `marginalPaise` is the total charged, GST included (`overage_marginal_is_base_plus_surcharge`). Checkout runs it only for `WALLET`, `INVOICE` and `LICENSE`. On `PERSONAL` the meter and `BLOCK` still apply to a seat holder, but a charging behaviour just lets the booking through, because the card paid the full price. Look for where the money for the over-cap part comes from.

```mermaid
flowchart TD
  accTitle: Where the over-cap money comes from
  accDescr: For an organisation charge the invoice leg is split, the wallet pays the surcharge, or a child charge is written. For a member charge the base is carved out of the parent and the member pays a side payment.
  A["Over the cap"] --> B{"Behaviour"}
  B -->|BLOCK| X["402 refused"]
  B -->|CHARGE_ORG| C{"Parent"}
  C -->|invoice| D["Overage leg on<br/>the next invoice"]
  C -->|wallet| E["Debit surcharge<br/>and GST now"]
  C -->|"licence, card, invoiced"| F["Child accrual,<br/>billed by rollup"]
  B -->|CHARGE_MEMBER| G["Carve base from parent<br/>if it can be"]
  G --> H["Member pays side charge,<br/>earnings held"]
```

The figures below are for a ₹12,000.00 booking (₹14,160.00, 1,416,000 paise, with GST), over a seat cap with a ₹10,000.00 price cap and a 15 % surcharge: base 1,000,000 paise, surcharge 150,000, GST on the surcharge 27,000, total 1,177,000.

| Rail and behaviour                  | Booking payment afterwards                                                          | Collected from                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------ |
| `CHARGE_ORG`, `INVOICE`             | `INVOICE_ACCRUAL` 416,000 and `OVERAGE_INVOICE_ACCRUAL` 1,177,000; amount 1,593,000 | The next invoice (`PENDING`, then `ACCRUED`)     |
| `CHARGE_ORG`, `WALLET`              | `WALLET` 1,593,000: 1,416,000 debited, then 177,000                                 | The wallet, at once (born `CHARGED`)             |
| `CHARGE_ORG`, `LICENSE`             | Unchanged: `LICENSE` 0, amount 1,416,000                                            | A child payment of 1,177,000 on the next invoice |
| `CHARGE_MEMBER`, `INVOICE`/`WALLET` | 416,000; a wallet gets the other 1,000,000 back                                     | The member's card, 1,177,000                     |
| `CHARGE_MEMBER`, `LICENSE`          | Unchanged                                                                           | The member's card, 1,177,000                     |

A charge to a member is a child `Payment`, `PENDING`, with its own `CARD` leg. The member is told by bell and email and pays on the resume page. The capture moves the event to `CHARGED` and posts `Dr GATEWAY_CLEARING / Cr DISCOUNT` (base) `/ Cr PLATFORM_FEE` (surcharge) `/ Cr GST_PAYABLE` under `overage:<childPaymentId>`, so the base reverses the discount that funded the carve. The parent's earnings are held (`OVERAGE` hold) until every member charge on the booking is settled. A carve after the booking journal posted, as for a session scheduled later, also writes `overage-carve-credit:<eventId>` (`Dr DISCOUNT / Cr WALLET` or `ORG_RECEIVABLE`); a wallet surcharge after it writes `overage-accrual:<eventId>`.

A carve never takes more than the leg holds, or more than the booking's refunds have left of it. If the parent was already invoiced, its legs are left alone. `CHARGE_ORG` writes a child payment for the surcharge and its GST, and with no surcharge records an `ACCRUED` event of zero. `CHARGE_MEMBER` carves nothing, so the member pays only the surcharge. That child is born `SUCCEEDED` with one `OVERAGE_INVOICE_ACCRUAL` leg. A parent whose funding cannot carry the charge is refused (`OVERAGE_CHARGE_MEMBER_UNSUPPORTED`, `OVERAGE_UNSUPPORTED_FUNDING`), reported to Sentry as a configuration mistake.

### Lazy mentorship sessions

An organisation-tagged mentorship is metered as the expert schedules sessions (`recordMentorshipAllocationCap`, `lib/booking/allocation/commit/mentorship-cap.ts`), against the member's covering seat today. A session is priced at the booking's `originalAmountPaise`, before GST, divided by the plan's sessions. `BLOCK` refuses the scheduling with `PROGRAM_CAP_EXHAUSTED`. The function does not look at the funding source, so **a mentorship paid by card (`PERSONAL`), booked under an organisation by a seat holder, is metered and can still create a charge** after the learner paid in full:

- The base is zero on a card parent. `CHARGE_ORG` writes a child accrual for the surcharge and GST, and writes a 0-paise child and a `PENDING` event when there is no surcharge. `CHARGE_MEMBER` charges the member the surcharge and GST and holds the earnings, or does nothing with no surcharge.
- Example: a ₹12,000.00 plan of four sessions on an exhausted seat with 15 % surcharge: each session is ₹3,000.00, so the charge is ₹450.00 plus ₹81.00 GST, ₹531.00 (53,100 paise).
- The rollup bills only charges created while the platform was GST-registered.

Under `CHARGE_ORG`, a `WALLET` mentorship takes the surcharge from the wallet at scheduling time, so a short wallet can stop the scheduling.

### Known faults

- **A member's charge on a `LICENSE` booking books no GST on the base.** The base is a slice of the GST-inclusive price, and the capture credits it to `DISCOUNT`. A `CHARGE_ORG` child splits it: the example above credits `PLATFORM_FEE` 997,458 and `GST_PAYABLE` 179,542, of which 152,542 is the GST inside the base.
- **A `LICENSE` mentorship's over-cap session carries no GST on its base.** The session is priced before GST and the licensed booking books none, so only the surcharge is taxed.
- **A wallet booking entirely over the cap under `CHARGE_MEMBER` is refused.** The carve takes the whole `WALLET` leg before the booking journal is posted, so the journal has no `Dr WALLET` line and `assertWalletDebitJournaled` rolls back with `WALLET_DEBIT_UNJOURNALED`. A partly covered booking works. This was found by reading the code, not by running it.

### The `OverageEvent` states

```mermaid
stateDiagram-v2
  accTitle: OverageEvent charge states
  accDescr: An event starts pending, or already charged on a wallet or accrued on an invoiced parent. It is billed, paid, failed or reversed.
  [*] --> PENDING
  [*] --> CHARGED: wallet
  [*] --> ACCRUED: invoiced parent, no surcharge
  PENDING --> ACCRUED: rollup
  ACCRUED --> PENDING: invoice cancelled or re-billed
  PENDING --> CHARGED: member capture
  ACCRUED --> CHARGED: invoice paid
  PENDING --> FAILED: abandoned or timed out
  FAILED --> PENDING: member retries
  FAILED --> CHARGED: late capture
  PENDING --> REVERSED: refund
  ACCRUED --> REVERSED: refund
  FAILED --> REVERSED: refund, settle to org,<br/>or late payment returned
  CHARGED --> REVERSED: full refund
```

Every move is one `updateMany` whose `WHERE` lists the legal from-states, so an illegal move matches nothing. All use `transitionOverage` except invoice payment (`ACCRUED` to `CHARGED`, `org-invoice-settlement.ts`) and the 14-day timeout (`PENDING` to `FAILED`). A full refund moves a charged event to `REVERSED` and stamps `reversedAt`; corrections are otherwise new events.

### A member who never pays

A `PENDING` member charge counts toward the ceiling, so two [jobs](../70-operations/01-scheduled-jobs.md) retire it. `sweep-abandoned-overage-charges` fails one whose order was never started, after 7 days and silently. `timeout-member-overages` fails any unpaid one after 14 days, stamps `chargeTimedOutAt` and tells the member. For a charge created on Tuesday 12 January 2027 at 14:00 IST, never started, the sweep fails it on 19 January at 15:00 IST; if the member had started paying, the timeout fails it on 27 January at 05:05 IST.

Both, and a charge the gateway declines, give the carved base back in the same transaction as the `FAILED` claim:

- an invoice leg gets it back, and `Dr ORG_RECEIVABLE / Cr DISCOUNT` (`overage-base:<eventId>`) follows once the booking journal has posted, unless the parent is already on an invoice or a draft: then [the next invoice](#the-booking-was-already-invoiced-when-the-charge-failed) carries it;
- a wallet is debited again, and what it no longer holds becomes `ORG_RECEIVABLE` (`overage-restore:<eventId>`);
- a `LICENSE` parent has nothing to take it, so the earnings stay held.

The two jobs cannot both take a row, because a failed event is no longer `PENDING`. A charge can fail, be retried and fail again: from the second time on, each of these keys ends in `:2`, `:3` and so on. A retry or a late capture carves it back out (`overage-recarve:<eventId>` on a wallet, `overage-base-off:<eventId>` on an invoice leg), also from a booking on a draft invoice, which must then be cancelled and generated again. The wallet-covered part returns to the wallet; a receivable is cancelled, or credited to the wallet where a top-up already paid it; a `LICENSE` parent has nothing to take back. A late capture after an issued invoice billed the base also posts `Dr DISCOUNT / Cr ORG_RECEIVABLE` for the base (`overage-recarve-invoice:<childPaymentId>`). A retry after the base was billed is refused (409). Only a `LICENSE` parent leaves the base with nobody, so an admin settles that overage to the organisation (`POST /api/admin/organizations/[orgId]/overages/[overageEventId]/settle-to-org`, `invoices.manage`, one admin with step-up). It accrues base, surcharge and GST to the next invoice, closes the member's event `REVERSED` and releases the hold. See [the runbook](../70-operations/05-money-runbooks.md#6-a-member-overage-is-stuck-pending).

### The booking was already invoiced when the charge failed

**Decided** 29 December 2026 by the owner. **Enforced by** `restoreOverageBaseCarve`, `lowerBaseAccrualsAfterRefund` and `invoicedBaseOf` (`lib/payments/billing/overage-base-carve.ts`).

An issued invoice is never changed, and a draft's lines cannot be edited, so the base waits for the organisation's next invoice as a payment of its own: a child of the booking, born `SUCCEEDED`, whose one `INVOICE_ACCRUAL` leg names the overage event in `sourceRef`. It posts `Dr ORG_RECEIVABLE / Cr DISCOUNT` (`overage-base:<childPaymentId>`). It carries no GST: the booking's own line already bills the tax of the full price. The rollup bills it once, like any booking. Example: a ₹3,000.00 booking, ₹2,400.00 of it already invoiced, and a member who never pays ₹600.00.

| What happens next                                         | The next invoice | The organisation is credited |
| --------------------------------------------------------- | ---------------- | ---------------------------- |
| Nothing                                                   | ₹600.00          | none                         |
| The member pays before it is billed                       | none             | none                         |
| The member pays after it is billed                        | ₹600.00          | ₹600.00 on that invoice      |
| The booking is refunded in full, or reversed, before that | none             | for the refund only          |
| Half of a booking still running is refunded before that   | ₹300.00          | for the refund only          |

- The member's money is kept in every row where they pay. A retry from the charge page is refused (409) only once an issued invoice bills the base.
- Taking it off posts the mirror (`overage-base-off:<childPaymentId>:<amount before>`). On a draft, the draft must then be cancelled and generated again.
- An invoice voided to re-bill, the booking's or the base's, returns both to the next rollup, less what a member paid.
- A refund after an issued invoice billed the base leaves it billed and records `OVERAGE_BASE_INVOICED` for a credit note by hand.

### When the booking was refunded while the base was back

**Decided** 28 December 2026 by the owner. **Enforced by** `restoredBaseWasRefunded` (`lib/payments/billing/overage-base-carve.ts`), asked by the retry route and by the capture, and by the trigger `payment_amount_vs_refunds`.

The base can come off the booking again only while refunds and lost chargebacks fit in what is left. Once they exceed the carved amount:

- a retry is refused (409) before a charge is made: "You don’t need to pay this. Most of this booking was already refunded.";
- a payment that arrives anyway is parked and goes back to the member in full, once, through the automatic refund. The member's event closes `REVERSED`, so nothing is asked again. The refund is sent after that commit; one that fails stays owed on the payment and `retry-auto-refunds` sends it again;
- the booking, its legs, the wallet or receivable, the journals and the earnings stay as they were, on a wallet, an accrual, a draft or an issued invoice.

| Step                                                         | Booking payment | Refunded  |
| ------------------------------------------------------------ | --------------- | --------- |
| A ₹3,000.00 seat carved at checkout; the member owes ₹600.00 | ₹2,400.00       | none      |
| The member's charge fails and the base goes back             | ₹3,000.00       | none      |
| The learner leaves                                           | ₹3,000.00       | ₹2,800.00 |
| The member's ₹600.00 arrives late and is returned            | ₹3,000.00       | ₹2,800.00 |

The organisation bears the ₹200.00 that was not refunded. The simple rule was chosen because money can never go out twice; an exact split of the late payment is kept for later. With ₹2,400.00 or less refunded the payment is kept and the base comes off as before.

## Where in code

| Concern                             | File                                                                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Rate card resolution and bump       | `lib/api/organizations/rate-card.ts`, `app/api/organizations/[orgId]/rate-cards/route.ts`                                                      |
| Split arithmetic, earnings rows     | `lib/payments/payouts/earnings-service.ts`                                                                                                     |
| Platform fee                        | `lib/payments/pricing/platform-fee.ts`                                                                                                         |
| Overage calculator and preview      | `lib/payments/billing/overage.ts`, `lib/payments/billing/overage-preview.ts`                                                                   |
| Recording, carve and member payment | `lib/payments/billing/overage-settlement.ts`, `lib/payments/billing/overage-base-carve.ts`, `lib/payments/webhooks/overage-handlers.ts`        |
| Mentorship metering                 | `lib/booking/allocation/commit/mentorship-cap.ts`                                                                                              |
| State moves and jobs                | `lib/payments/billing/overage-transitions.ts`, `scripts/cleanup/sweep-abandoned-overage-charges.ts`, `jobs/billing/timeout-member-overages.ts` |

Numbers for each rail are in [worked examples](05-worked-examples.md), and the billing of accruals in [invoices](04-invoices-purchase-orders-and-dunning.md).

## Deprecated & Superseded Approaches

- A flat 20 % platform fee as the rule. It is only the fallback when no schedule is approved.
- Float revenue-share columns (`sharePercentage`, `revenueSharePercentage`). Splits are integer basis points, and `ExpertEarnings.shareBps` carries a collaborator's share.
- A single payment with an organisation leg plus a learner card leg for member overage. The member pays a separate child payment.
- Refusing `CHARGE_MEMBER` on a wallet. It is allowed, with the fault above.
- A `BLOCKED` overage status. No such value exists: a refused booking is rolled back.
- Mutable rate cards that settlement reads live.
