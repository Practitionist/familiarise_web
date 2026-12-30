---
title: Rate cards and overage
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-30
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

A charging behaviour needs a positive ceiling, checked when the programme is saved.

### The quote before Pay

`GET /api/organizations/[orgId]/checkout/overage-preview` tells the member, before Pay, what the booking will cost past the limit, or that it will be refused. Checkout still decides. `quoteOrgBooking` prices the booking with the functions checkout uses, so the two agree:

| Booking                 | Price metered                                                                        | Sessions counted          |
| ----------------------- | ------------------------------------------------------------------------------------ | ------------------------- |
| Consultation or webinar | The list price, less the code applied on the page, plus GST                          | 1                         |
| Class                   | The same, on the price of the sessions a seat is sold now                            | The sessions sold         |
| Mentorship              | The list price without GST, which is what the allocator meters as it places sessions | Every session of the plan |

**Example.** A ₹2,000.00 consultation is ₹2,360.00 with GST. A credit pool with ₹1,360.00 left covers that much, so ₹1,000.00 is over. With a 10 % surcharge of ₹100.00 and its ₹18.00 GST, the page says "You pay ₹1,118" and the charge is ₹1,118.00.

- The surcharge's GST follows whoever pays it: a member is always in India, an organisation by its data region (`dataResidencyRegion`, `orgBuyerCountry`).
- On `PERSONAL` the card pays the whole price, so there is nothing to warn about ([who counts](#who-paid-decides-what-counts)).
- A mentorship's charge is an estimate: every session placed at once, in this cycle. Placed in parts, or in a later cycle, it can differ. On a programme that blocks, the page says how many of its sessions fit now (`sessionsFit`, [below](#mentorships)).

### What each rail does

`recordOverageAtCheckout` (`lib/payments/billing/overage-settlement.ts`) runs inside the booking transaction and writes an `OverageEvent`. `marginalPaise` is the total charged, GST included (`overage_marginal_is_base_plus_surcharge`). Checkout runs it only for `WALLET`, `INVOICE` and `LICENSE`. Look for where the money for the over-cap part comes from.

```mermaid
flowchart TD
  accTitle: Where the over-cap money comes from
  accDescr: For an organisation charge the invoice leg is split, the wallet pays the surcharge, or a child charge is written. For a member charge the base is carved out of the parent and the member pays a side payment.
  A["Over the cap"] --> B{"Behaviour"}
  B -->|BLOCK| X["402 refused"]
  B -->|CHARGE_ORG| C{"Parent"}
  C -->|invoice| D["Overage leg on<br/>the next invoice"]
  C -->|wallet| E["Debit surcharge<br/>and GST now"]
  C -->|"licence, invoiced"| F["Child accrual,<br/>billed by rollup"]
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

A charge to a member is a child `Payment`, `PENDING`, with its own `CARD` leg. The member is told by bell and email and pays on the resume page. The capture moves the event to `CHARGED` and posts `Dr GATEWAY_CLEARING / Cr DISCOUNT` (base) `/ Cr PLATFORM_FEE` (surcharge) `/ Cr GST_PAYABLE` under `overage:<childPaymentId>`, so the base reverses the discount that funded the carve. The parent's earnings are held (`OVERAGE` hold) until every member charge on the booking is settled. A carve after the booking journal posted, as for a session scheduled later, also writes `overage-carve-credit:<eventId>` (`Dr DISCOUNT / Cr WALLET` or `ORG_RECEIVABLE`); a surcharge on the wallet or the unbilled booking after it writes `overage-accrual:<eventId>`.

A carve never takes more than the leg holds, or more than the booking's refunds have left of it. If the parent was already invoiced, its legs are left alone. `CHARGE_ORG` writes a child payment for the surcharge and its GST, and with no surcharge records an `ACCRUED` event of zero. The organisation's child is born `SUCCEEDED` with one `OVERAGE_INVOICE_ACCRUAL` leg. `CHARGE_MEMBER` carves nothing, so the member pays only the surcharge. A parent whose funding cannot carry the charge is refused (`OVERAGE_CHARGE_MEMBER_UNSUPPORTED`, `OVERAGE_UNSUPPORTED_FUNDING`), reported to Sentry as a configuration mistake. The rollup bills only charges created while the platform was GST-registered.

### When a booking with an extra charge is refunded

**Decided** 29 December 2026 by the owner. **Enforced by** `returnOrgCharges` (`lib/payments/operations/refund.ts`).

An extra charge the organisation pays on a line of its own goes back with its booking, by the part refunded, in the refund's own transaction. Example: ₹10,000.00 and ₹1,800.00 GST, ₹11,800.00 in all.

| The charge is                     | Half refunded                            | The rest refunded too |
| --------------------------------- | ---------------------------------------- | --------------------- |
| On an issued invoice, paid or not | A ₹5,900.00 credit note, ₹900.00 its GST | Another ₹5,900.00     |
| Past the GST cut-off              | A commercial note of ₹5,000.00           | Another ₹5,000.00     |
| Not billed yet, or on a draft     | ₹5,900.00 is left to bill                | Nothing is left       |

- One note for each refund (`CreditNote.overageRefundId`), together never above the line. What is owed and the books (`overage-accrual-off:`) fall by it, and the purchase order gets the same back; past the GST cut-off the order also gets the GST the note leaves out.
- When a mentorship closes, [an extra session never held goes back in full](07-credit-on-a-paid-invoice.md#an-extra-session-never-held-when-the-plan-closes).
- Goodwill credits nothing: it is a gift to the booking's payer (`sharesAfterRefund`). Goodwill that later covers money owed counts as owed, and its note names the goodwill refund. If one gift covers money owed a second time, there is no note for the second part: `OVERAGE_ACCRUAL_INVOICED` names it for a person.
- A paid invoice stays paid, so the note leaves the organisation in credit, and [its next invoice uses that credit by itself](07-credit-on-a-paid-invoice.md). Nothing is sent to its bank.
- `OVERAGE_ACCRUAL_INVOICED` names for a person only what no note could take off, or a charge whose booking was reversed with no refund.

### Who paid decides what counts

The limit counts a booking only when the organisation's own money paid for it, which its funding legs say (`WALLET`, `INVOICE_ACCRUAL` or `LICENSE`, `lib/payments/org-funded.ts`). A ₹3,000.00 consultation on the member's own card uses none of the limit, is never refused or charged extra by it, and gives nothing back when it is cancelled. Checkout still writes its `BookingUtilization` row (`recordMemberPaidBooking`), without a ledger row, so the organisation's report keeps counting the session and a contract's own rate card still applies. A booking the organisation pays and the member tops up (`CHARGE_MEMBER`) counts in full.

### What a refund gives back of the limit

**Decided** 30 December 2026 by the owner. **Enforced by** `reverseBookingUtilization` (`lib/api/organizations/program-helpers.ts`) and `usesKept` (`lib/payments/billing/kept-sessions.ts`).

This is the limit the sponsor organisation (it pays for its members; a hybrid also hosts) sets on its programme. A refund of the whole price gives back every use. A refund of part of it gives back only the sessions it pays back whole, and never one that keeps its place: one that was held, one that waits for its verdict, or one the learner cancelled too late for a full refund. When a mentorship closes, every other session never held gives its use back, and a later ruling of our outage or of the expert's absence frees the one it names.

| A mentorship of 4 sessions, ₹14,160.00              | Refunded   | Uses left |
| --------------------------------------------------- | ---------- | --------- |
| 2 set, 1 held, 1 dropped; the plan is cancelled     | ₹10,620.00 | 1         |
| 2 set, 1 held, 1 cancelled an hour before its start | ₹7,080.00  | 2         |
| 4 set, all ahead; one session's price as goodwill   | ₹3,540.00  | 3         |
| 4 held; one session's price as goodwill             | ₹3,540.00  | 4         |
| 4 set; four refunds of ₹1.00                        | ₹4.00      | 4         |
| Any of these, then the rest is refunded             | ₹14,160.00 | 0         |

- **A single session or a webinar seat** keeps its use until its whole price is back.
- **A class seat** the learner leaves keeps the sessions held before the leave. When less than all the others was refunded, it also keeps those that start within 24 hours of it.
- **A programme with a budget in rupees** follows the money: a refund of half gives back half, but a session that keeps its place keeps its price.
- A booking that was never paid, or whose payment failed or expired, gives everything back.

### Mentorships

A mentorship the organisation pays for is metered as the expert places sessions (`recordMentorshipAllocationCap`), against the member's covering seat today. A session is priced at the booking's `originalAmountPaise`, before GST, divided by the plan's sessions. Under `CHARGE_ORG` a `WALLET` mentorship takes the surcharge from the wallet then, so a short wallet can stop the placing. The expert then reads that nothing was saved, that the payment from the learner's organisation did not go through, and to try again later or ask the learner to contact it (402, `ORGANISATION_PAYMENT_FAILED`), never an amount.

**On a programme that blocks, checkout first asks how many sessions fit today's limit** (`mentorshipLimitRefusal`, before the lock and again under it), whenever the mentorship starts:

| Sessions that fit | What happens                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| None              | Refused with `PROGRAM_SESSION_CAP_REACHED` (402). No order, hold, wallet debit or bell. The page shows it before Pay         |
| Some              | Sold. The page says "4 of 8 sessions fit your organisation's limit now. The rest wait until the limit is renewed or raised." |
| All, or no limit  | Sold with no warning                                                                                                         |

**Example.** Eight sessions for ₹12,000.00 are ₹1,500.00 each. A credit pool with ₹7,000.00 left takes four; with ₹1,499.99 left it takes none. A pool whose price cap per session is ₹1,400.00 takes none either.

**Checkout reserves nothing.** Other bookings can use the four sessions first, and placing a session past the limit is still refused (402, `PROGRAM_CAP_EXHAUSTED`) until the limit is renewed or raised. The expert is told why and when the period ends, never the organisation's figures.

**A session counts on the day its time is set**, not the day it takes place. With December used up, an expert who picks a January time on 28 December is refused until January. Moving a counted session uses nothing more, and [neither does replacing one that went back to the plan](07-credit-on-a-paid-invoice.md#a-session-that-goes-back-to-the-plan). One past the limit that is never held or replaced is credited in full when the plan closes.

**A mentorship the member paid for is never counted, blocked or charged again**: not by card, not partly by referral credit, and not at ₹0, because no money of the organisation is in it. Nothing was counted, so a cancel, a refund or a re-planned session gives nothing back. **Example.** A member with a used-up seat pays ₹12,000.00 for four sessions by card. Nobody pays more. A consultation, webinar or class paid by card is not counted either ([who paid decides](#who-paid-decides-what-counts)).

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
  PENDING --> REVERSED: refund,<br/>or never held at the close
  ACCRUED --> REVERSED: refund,<br/>or never held at the close
  FAILED --> REVERSED: refund, settle to org,<br/>late payment returned,<br/>or never held at the close
  CHARGED --> REVERSED: full refund,<br/>or never held at the close
```

Every move is one `updateMany` whose `WHERE` lists the legal from-states, so an illegal move matches nothing. All use `transitionOverage` except invoice payment (`ACCRUED` to `CHARGED`, `org-invoice-settlement.ts`) and the 14-day timeout (`PENDING` to `FAILED`). A full refund of the payment that collected it, or a plan that closes without the session, moves a charged event to `REVERSED` and stamps `reversedAt`; a refund of part of a member's payment leaves it `CHARGED`; corrections are otherwise new events.

### A member who never pays

The base goes back to the organisation, less what the booking's refunds already took of it, and off it again if the member pays after all. Who is billed, credited or refunded what, in every order of a failed charge, a refund, an invoice and a late payment, is on [unpaid member charges](06-unpaid-member-charges.md).

## Where in code

| Concern                             | File                                                                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Rate card resolution and bump       | `lib/api/organizations/rate-card.ts`, `app/api/organizations/[orgId]/rate-cards/route.ts`                                                      |
| Split arithmetic, earnings rows     | `lib/payments/payouts/earnings-service.ts`                                                                                                     |
| Platform fee                        | `lib/payments/pricing/platform-fee.ts`                                                                                                         |
| Overage calculator and preview      | `lib/payments/billing/overage.ts`, `lib/payments/billing/overage-preview.ts`, `lib/payments/checkout/org-quote.ts`                             |
| Recording, carve and member payment | `lib/payments/billing/overage-settlement.ts`, `lib/payments/billing/overage-base-carve.ts`, `lib/payments/webhooks/overage-handlers.ts`        |
| Mentorship metering and its gate    | `lib/booking/allocation/commit/mentorship-cap.ts`, `lib/payments/checkout/mentorship-limit.ts`                                                 |
| State moves and jobs                | `lib/payments/billing/overage-transitions.ts`, `scripts/cleanup/sweep-abandoned-overage-charges.ts`, `jobs/billing/timeout-member-overages.ts` |

Numbers for each rail are in [worked examples](05-worked-examples.md), and the billing of accruals in [invoices](04-invoices-purchase-orders-and-dunning.md).

## Deprecated & Superseded Approaches

- A flat 20 % platform fee as the rule. It is only the fallback when no schedule is approved.
- Float revenue-share columns (`sharePercentage`, `revenueSharePercentage`). Splits are integer basis points, and `ExpertEarnings.shareBps` carries a collaborator's share.
- A single payment with an organisation leg plus a learner card leg for member overage. The member pays a separate child payment.
- Metering a mentorship that its member paid for by card, which blocked it or added ₹531.00 to a plan already paid in full.
- Selling a mentorship on an exhausted programme that blocks, and refusing the expert later.
- Refusing `CHARGE_MEMBER` on a wallet. It is allowed, with the fault above.
- A `BLOCKED` overage status. No such value exists: a refused booking is rolled back.
- Mutable rate cards that settlement reads live.
