---
title: Programs, seats and usage
type: explanation
band: 30-programs-and-lifecycle
audience: engineers changing programmes, seats, metering or reversal
status: live
last-reviewed: 2026-12-24
---

# Programs, seats and usage

How is an allowance metered, passed and given back? A **programme** says what a sponsor covers, a **seat** (`ProgramAssignment`) is one member's share of it for one period, and every sponsored booking moves the seat's meter. Who pays, which programme types exist and what they default to are on [funding and programmes](../00-foundations/03-funding-and-programs.md). Organisation-funded bookings are refused while `PLATFORM_GSTIN` is unset, so every sponsored example assumes it is set.

## The tables

Look for the two rows a sponsored booking writes: a per-payment summary and an append-only log.

```mermaid
erDiagram
  accTitle: Programme tables
  accDescr: A contract holds programmes. A programme has one of two settings rows and many seats. A seat has usage summaries, usage log rows and overage events.
  Contract ||--o{ Program : holds
  Program ||--o| LicensedSeatConfig : "if LICENSED_SEAT"
  Program ||--o| CreditPoolConfig : "if CREDIT_POOL"
  Program ||--o{ ProgramAssignment : seats
  ProgramAssignment ||--o{ BookingUtilization : "one per payment"
  ProgramAssignment ||--o{ UsageLedgerEntry : "one per change"
  ProgramAssignment ||--o{ OverageEvent : "past the cap"
  BookingUtilization ||--o{ OverageEvent : "one per batch"
  ProgramAssignment {
    int engagementsUsed
    bigint consumedPaise
    int overageCount
  }
```

`BookingUtilization` is unique per payment and holds what that booking has drawn. A consultation, webinar or class the member paid for has this row too, for reports, but draws nothing; a mentorship the member paid for has none. `UsageLedgerEntry` gets one signed row for every draw and every give-back, and the database refuses to change or delete one (`usage_ledger_entry_immutable`). The three counters on the seat are caches of that log, checked by `reconcile-ledgers`.

## Assigning a seat

`POST .../programs/[programId]/assignments` takes one member or up to 100, a `periodStart` and a later `periodEnd`. It needs `programs.assign`, an `ACTIVE` sponsor and an `ACTIVE` programme. One refusal refuses the whole batch.

| Refusal                     | When                                                   |
| --------------------------- | ------------------------------------------------------ |
| 409 `SPONSOR_SELF`          | An operator assigning themself                         |
| 409 `SPONSOR_SEAT_ROLE`     | The member's persona is not `LEARNER`                  |
| 409 `MEMBERSHIP_NOT_ACTIVE` | The membership is not `ACTIVE`                         |
| 400 `MEMBERSHIP_FOREIGN`    | The membership belongs to another organisation         |
| 409 `ASSIGNMENT_OVERLAP`    | The member already has an active seat on these dates   |
| 409 `ASSIGNMENT_NOT_ACTIVE` | A seat from the same start date has ended or is paused |

A new seat locks the programme's money settings, adds one to the billed count (`BillingSubscription.activeSeatCount`, which a per-seat licence invoices and `reconcile-ledgers` checks), tells the member and sends a `program.assigned` webhook. Assigning an active seat again from the same start date makes no new seat, so a retry is never billed twice. A cancelled seat [comes back](08-cycle-engine-and-rollover.md#cancelling-changing-and-bringing-back-a-seat).

**The Add people page lists the people the route accepts:** active members with the `LEARNER` persona, whatever their role, except the person assigning, searched and paged by the server. Its dates run from today to a month ahead, at 00:00 IST.

## What is metered

The unit is one **engagement**: one scheduled session, whatever its length.

| Booking                   | Units                          | Written                                                       |
| ------------------------- | ------------------------------ | ------------------------------------------------------------- |
| Consultation, webinar     | 1                              | At checkout (`recordCheckoutUtilization()`)                   |
| Class                     | One for each session bought    | At enrolment, the same way                                    |
| Mentorship                | One for each session scheduled | When the expert schedules (`recordMentorshipAllocationCap()`) |
| Trial, free extra session | None                           | Never                                                         |

A `LICENSED_SEAT` seat counts `engagementsUsed` against `coveredEngagementsPerCycle`, where empty means unlimited. A `CREDIT_POOL` seat meters `consumedPaise` against `creditBudgetPaise`, and counts sessions as well. A pool takes what a consultation, webinar or class is charged, GST included. A pool mentorship takes, per session, the list price divided by the plan's sessions, without GST.

The meter is written in the booking transaction. Under `BLOCK` it is one conditional update (`engagementsUsed <= cap - n`, or the paise equivalent), so two bookings cannot both take the last unit ([concurrency](01-concurrency-and-idempotency.md)). The write also records the session ids, so the same session is never counted twice. A mentorship session that is deleted and scheduled again is swapped in without a new charge, and one removed for good is given back.

At the checkout that takes a meter across 80 %, the member, the owners and the maintainers are warned once. A `BLOCK` refusal at the cap tells them too. The warning changes nothing, and mentorship scheduling never triggers it.

### Why the unit is a session

**Enforced by** `recordBookingUtilization()`, which counts the session ids it is given.

| Considered           | Why not                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| Count bookings       | A twelve-session mentorship bought once would use one unit, and eleven sessions would escape the cap |
| Count calendar slots | Sponsors sell sessions, not slots. The price of a long session is policed by the price cap           |

**Example.** An eight-session class uses eight units of a seat at enrolment, and a four-hour consultation uses one. The word is "engagement" so that it is not confused with a sign-in session or a video-call record.

## Past the cap

Each programme says what happens past its cap with `overageBehavior`. Look for the two refusals: they come from different limits.

```mermaid
flowchart TD
  accTitle: A booking against the cap
  accDescr: A booking within the cap is covered. Past it, BLOCK refuses. Otherwise a per-cycle ceiling can still refuse, and if not the organisation or the member is charged.
  A["Sponsored booking"] --> B{"Past the cap?"}
  B -->|"no"| C["Covered"]
  B -->|"yes"| D{"BLOCK?"}
  D -->|"yes"| E["402<br/>PROGRAM_SESSION_CAP_REACHED"]
  D -->|"no"| F{"Past the<br/>ceiling?"}
  F -->|"yes"| G["402<br/>PROGRAM_CAP_EXHAUSTED"]
  F -->|"no"| H{"Who pays?"}
  H -->|"CHARGE_ORG"| I["Organisation charge"]
  H -->|"CHARGE_MEMBER"| J["Member side charge,<br/>earnings held"]
```

Both refusals roll the whole booking back, so nothing is stored. The ceiling is `maxOveragePerCyclePaise`: the over-cap total of this seat, base and surcharge without GST, leaving out reversed and failed charges. A seat carried over by a [programme supersede](#changing-and-retiring-a-programme) with the same start date also counts the old seat's charges. A booking the member pays for (`PERSONAL` funding) uses none of the cap, so neither limit applies to it.

The price cap, the surcharge, what each funding rail does, and the `OverageEvent` states are on [rate cards and overage](../../finance/50-b2b/03-rate-cards-and-overage.md), and the time limits for an unpaid member charge on [unpaid member charges](../../finance/50-b2b/06-unpaid-member-charges.md). Checkout shows a preview before Pay, and checkout decides.

## Giving an allowance back

Checkout draws the allowance when it creates the order, before anyone has paid, so **every unpaid exit must give it back**: a failed payment, the abandoned-checkout sweep, the buyer cancelling the pending checkout, the status reconcile finding the order dead, a newer order replacing an open one, and an expert declining the request. Each runs `reverseBookingUtilization()`, as a refund does. A missed path would leave abandoned checkouts eating a member's allowance.

- A full refund returns everything. A partial refund returns only the sessions it pays back **whole**, counted with the refunds before it, and never one that was held or cancelled too late ([the limit](../../finance/50-b2b/07-credit-on-a-paid-invoice.md#what-a-refund-gives-back-of-the-limit)). A credit pool gets the refunded share of the money, **rounded down**, even when no session is back yet.
- Both are clamped to the payment's **current sale**, meaning the log rows since it was last fully reversed. A re-bought seat on an event reuses its payment id, so this stops a new refund from returning an old sale.
- The units return to the seat that was drawn, even if it has since rolled.
- A part refund of a pool mentorship returns that share of what has been metered so far. Sessions scheduled later join the same sale.
- `BookingUtilization` is never deleted. `reversedAt` is stamped when the whole sale is back, and only then are uncollected overage charges marked `REVERSED`. A collected one is handled by the refund itself.
- A reversed `CHARGE_ORG` overage that was billed as its own child payment (an invoiced parent, a licence or a card) goes back with its booking, by the part refunded: a smaller next invoice, or a credit note once it is invoiced ([extra charges](../../finance/50-b2b/03-rate-cards-and-overage.md#when-a-booking-with-an-extra-charge-is-refunded)).
- If a counter is smaller than the reversal, nothing is written and the refund fails (`ProgramAssignmentUnderflowError`). Fix the drift first.

**Example.** Olivia Anderson's seat at Wipro has used 3 of 12, as the seed leaves it. She enrols in an eight-session class listed at ₹8,000.00, ₹9,440.00 (944,000 paise) with GST.

| Step                                     | Log row            | `engagementsUsed` after | `reversedAt` |
| ---------------------------------------- | ------------------ | ----------------------: | ------------ |
| Enrolment                                | +8, +944,000 paise |                      11 | empty        |
| Refund of 30 %, ₹2,832.00 (2.4 sessions) | -2, -236,000 paise |                       9 | empty        |
| Refund of the rest, ₹6,608.00 (5.6)      | -6, -708,000 paise |                       3 | stamped      |

The first refund pays back two sessions whole. The second completes the price, so everything left goes back. The IIT Madras pool and the Wipro seat going past its cap are worked through in [the B2B examples](../../finance/50-b2b/05-worked-examples.md).

## Changing and retiring a programme

A programme's money settings and `coveredPlanTypes` lock when its first seat is created (409 `PROGRAM_CONFIG_LOCKED`). It also counts as locked when it has any seat, booking or overage event, even if `configLockedAt` is empty. The name, status and archive flag stay editable. A single programme's `GET` returns `locked`. The lock and the reason for it are on [funding and programmes](../00-foundations/03-funding-and-programs.md#changing-a-programmes-terms). The status moves are on [organisation lifecycle](../00-foundations/05-organization-lifecycle.md#programme-status).

- **Archive** hides the programme and stops the cycle job from rolling its seats, so it is refused while an active seat has not ended (409 `PROGRAM_HAS_ACTIVE_ASSIGNMENTS`).
- **Delete** works only for a programme with no seat and no recorded booking (409 otherwise).
- **Supersede** (`POST .../programs/[programId]/supersede`) is how locked terms change. In one Serializable transaction it cancels and archives the old programme and creates an `ACTIVE` successor, even if the old one was paused.

| On supersede                | What happens                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| Name, cover, settings       | Taken from the old programme unless the request changes them. The curated expert panel is copied     |
| Live seats                  | Moved by default, keeping dates and usage. `migrateAssignments: false` cancels them and creates none |
| `carryOverCyclePeriod`      | `false` starts a fresh period of one cycle from now, with zero counters                              |
| A seat already past its end | Cancelled and not carried, even if the cycle job had not rolled it yet                               |
| Billed count                | Unchanged for moved seats                                                                            |

A second supersede of the same programme answers 409 `PROGRAM_ALREADY_CLOSED`.

### A curated expert panel

Rows in `ProgramExpertAllowlist` limit a programme's sponsored bookings to the listed experts, checked under the checkout lock (409 `EXPERT_NOT_ON_PANEL`). With no rows the network is open. No screen or route edits the rows: today they are set in the database, and only supersede copies them.

## Who may call what

All writes need an `ACTIVE` organisation that sponsors. `programs.read` is `OWNER`, `MAINTAINER`, `BILLING_ADMIN` and `MANAGER`; `programs.manage` is `OWNER` and `MAINTAINER`; `programs.assign` adds `MANAGER` to those two.

| Route under `/api/organizations/[orgId]/programs` | Verb                      | Needs                                                                         |
| ------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------- |
| list and `[programId]`                            | `GET`                     | Any active member; without `programs.read` only own programmes, with no usage |
| list                                              | `POST`                    | `programs.manage`                                                             |
| `[programId]`, `[programId]/supersede`            | `PATCH`, `DELETE`, `POST` | `programs.manage`                                                             |
| `[programId]/assignments`                         | `GET`                     | `programs.read` sees names, email and spend; others only their own, no spend  |
| `[programId]/assignments`                         | `POST`                    | `programs.assign`                                                             |
| `.../assignments/[assignmentId]`                  | `GET`                     | Own seat, or `programs.read`                                                  |
| `.../assignments/[assignmentId]`                  | `PATCH`, `DELETE`         | `programs.assign`; changing dates needs `programs.seat.period`                |

Creating a programme is also refused for an ended contract (409), for cover that overlaps another active programme on the contract unless forced (409 `PROGRAM_COVERAGE_OVERLAP`), and for a charging behaviour with no ceiling (400 `OVERAGE_BREAKER_REQUIRED`).

## Where in code

| What                               | Where                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------- |
| Routes                             | `app/api/organizations/[orgId]/programs/`                                       |
| Claim, meter, reversal             | `lib/api/organizations/program-helpers.ts`                                      |
| Who may hold a seat, billing count | `lib/api/organizations/sponsor-seat.ts`, `lib/api/organizations/seat-count.ts`  |
| Checkout metering and warnings     | `lib/payments/checkout/commit/org-utilization.ts`                               |
| Mentorship metering                | `lib/booking/allocation/commit/mentorship-cap.ts`                               |
| Past the cap                       | `lib/payments/billing/overage.ts`, `lib/payments/billing/overage-settlement.ts` |
| Lock and settings checks           | `lib/enterprise/config-lock.ts`, `lib/enterprise/reachable-paths.ts`            |
| Panel check                        | `lib/payments/checkout/revalidate.ts`                                           |

## Deprecated & Superseded Approaches

- Counting one unit per whole booking. The unit is one scheduled session.
- A `BLOCKED` overage status. A refused booking is rolled back and no row is written.
- Rate-card basis points on `BookingUtilization`. The applied split is on the earnings rows.
- `minimumCreditsPerPeriod`, per-credit values, tier multipliers and program settings held as free JSON. The two typed settings tables are all there is.
- A draft programme state. Programmes are created `ACTIVE`, and a used one is cancelled or archived, not deleted.
