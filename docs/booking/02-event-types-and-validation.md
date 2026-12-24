---
title: Offerings, what an expert can sell
type: explanation
audience: engineers changing plans, events, their publishing or who may buy them
status: live
last-reviewed: 2026-12-24
---

# Offerings: what an expert can sell

What can an expert sell, and what must be true first? A plan is the offer and its price; a webinar or class also has an event, one dated run of it. Every gate below must pass.

## 1. The products

| Product       | Who attends                  | What is sold                                                   | Limits a plan must keep                                                           |
| ------------- | ---------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Consultation  | One learner                  | One session, bought at checkout or after the expert approves   | 30 minutes to 8 hours, in half-hour steps                                         |
| Mentorship    | One learner                  | A plan of sessions over weeks or months, paid at purchase      | 1 to 7 sessions a week of 30 minutes to 4 hours; 1 to 24 months, or 1 to 52 weeks |
| Webinar       | Up to 200 seats              | One session                                                    | 30 minutes to 8 hours; needs a time to be published                               |
| Class         | Up to 200 seats              | A series of sessions; a late joiner pays for the sessions left | 1 to 7 sessions a week of 30 minutes to 4 hours; 1 to 24 months                   |
| Trial         | One learner                  | One session that lets a learner try a mentorship, free or paid | 30 or 60 minutes ([trials](./09-trials.md))                                       |
| Extra session | The sold class or mentorship | A free session a host adds after the sale                      | See [extra sessions](#7-extra-sessions)                                           |

**Enforced by** `schemas/plans.ts` and `schemas/trial-length.ts`. Prices are in paise. 1:1 plans and short mentorship packs also have a price floor (`assertPlanPriceWithinBounds()`), and a trial's price a platform floor held in `PlatformPricingConfig`.

A mentorship holds sessions a week times weeks, a month counting as four (`planWeeksOf()`); a class the same over its months (`planTotalSessions()`). Terms are frozen at purchase, with no monthly cycle ([plans and classes](./16-recurring-events-journey.md)).

Every plan has a `subtitle`, `targetAudience` and `whatsIncluded` bullets, FAQs, a level and its own detail page; classes and mentorships add a session outline.

### Why offerings are described by structured content

One free-text description could not say who a programme is for or what happens each week. **Enforced by** the plan schemas. Class and mentorship outlines stay two tables, since a syllabus module and a 1:1 appointment differ; one shared table was rejected. `sectionLabel` is free text, not a week number, and only adjacent items with the same label group. A modal for 1:1 detail was rejected, because it has no link to share.

**Example.** Two sessions labelled "Week 1" render under one heading.

Many thin consultation pages were accepted as a search risk.

**Look again when** experts need a structure the label cannot express, or search quality suffers; mark plans without positioning text `noindex` then.

## 2. Sellable or refused

The first refusing gate answers, before any gateway order.

```mermaid
flowchart TD
  accTitle: Sellable or refused
  accDescr: Checkout refuses a paused or review-first expert, a draft plan or event, an unverified expert, a withdrawn plan, a full event, and a webinar or class that cannot be sold on its times. Only then is the order created.
  Buy["Checkout"] --> P{"Paused, or review-first<br/>consultation?"}
  P -->|yes| R1["409 the expert's<br/>switch"]
  P -->|no| D{"Plan or event<br/>a draft?"}
  D -->|yes| R2["409 PLAN_NOT_PUBLISHED"]
  D -->|no| V{"Expert verified?"}
  V -->|no| R3["409 EXPERT_NOT_VERIFIED"]
  V -->|yes| A{"Archived, or not sold<br/>to this buyer?"}
  A -->|yes| R4["409 PLAN_ARCHIVED or<br/>PLAN_NOT_AVAILABLE_TO_ORG"]
  A -->|no| S{"Webinar or class<br/>full?"}
  S -->|yes| R5["409 EVENT_FULL"]
  S -->|no| T{"Its times no longer<br/>sellable?"}
  T -->|yes| R6["WEBINAR_STARTED,<br/>CLASS_NOT_SCHEDULED or<br/>ENROLMENT_CLOSED"]
  T -->|no| OK["Order created"]
```

A 1:1 then takes the time lock ([checkout](./10-checkout-payment-integration.md)).

| Gate                                                                                                                                   | Code                                                  | Enforced by                                              |
| -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------- |
| A paused expert sells no 1:1 or mentorship; a review-first expert sells no consultation directly. Webinar and class seats keep selling | `NOT_ACCEPTING_BOOKINGS`, `REQUEST_APPROVAL_REQUIRED` | `assertExpertTakesDirectCheckout()`                      |
| A new sale of a draft plan or event is refused. Pay links for approved requests skip this                                              | `PLAN_NOT_PUBLISHED`                                  | `planSaleRefusal()`, `assertEventPublished()`            |
| The expert is verified and not deleted                                                                                                 | `EXPERT_NOT_VERIFIED`, or "not found" when deleted    | `assertExpertVerified()`                                 |
| The plan is not archived, and an organisation-only plan is bought for that organisation                                                | `PLAN_ARCHIVED`, `PLAN_NOT_AVAILABLE_TO_ORG`          | `assertPlanOnSale()`                                     |
| A webinar is sold until its session starts, and a completed or cancelled one is not                                                    | `WEBINAR_STARTED`                                     | `webinarSaleClosed()`, the webinar handler               |
| A class sells once every session number has been placed, and until its late-join cutoff                                                | `CLASS_NOT_SCHEDULED`, `ENROLMENT_CLOSED`             | `classEnrolmentFrom()`, `assertClassEnrolmentOpen()`     |
| A mentorship's first week can hold a session, and the expert has room for another client                                               | `NOT_PLACEABLE`, `PLAN_CLIENTS_FULL`                  | `assertMentorshipDemandRoom()`, `assertPlanClientRoom()` |

They run again under the lock or at commit.

## 3. Publishing

A 1:1 plan can go back to draft; a published event cannot.

```mermaid
stateDiagram-v2
  accTitle: A 1 to 1 or mentorship plan
  accDescr: A consultation or mentorship plan is published by default, can be saved as a draft, and can be moved both ways by the expert.
  direction LR
  [*] --> PUBLISHED: default
  [*] --> DRAFT: Save draft
  DRAFT --> PUBLISHED: Publish
  PUBLISHED --> DRAFT: Unpublish, asks first if booked
```

```mermaid
stateDiagram-v2
  accTitle: A webinar or class event
  accDescr: A webinar or class is created as a draft or published. It is published once, completed after its sessions end, and can be cancelled from draft or published. Nothing returns to draft.
  direction LR
  [*] --> DRAFT: saved without publishing
  [*] --> SCHEDULED: created published
  DRAFT --> SCHEDULED: publish
  SCHEDULED --> COMPLETED: auto-complete
  DRAFT --> CANCELLED: cancel
  SCHEDULED --> CANCELLED: cancel
```

**Enforced by** `OfferingPlanStatus` on consultation and mentorship plans, and `EVENT_ALLOWED_FROM` and `EVENT_PUBLISHABLE_FROM` (`lib/booking/transitions.ts`) on events. The webinar and class editors may only write `DRAFT` or `SCHEDULED`; a `status` sent to their update routes is refused (409 `USE_CANCEL_ROUTE`), because cancel owns refunds and history.

- **Unpublishing** a 1:1 plan stops new sales only. Booked sessions, approved unpaid requests and pay links carry on. A draft answers 404 to everyone but its owner, who previews it.
- **Archiving** (`archivedAt`) also stops new sales only. An organisation's plan is archived from the organisation's catalog; the expert's own door answers 403 `PLAN_ORG_GOVERNED`.
- **Delete** works only while nothing ever booked, paid for or took a seat on the offering, else 409 `OFFERING_IN_USE`. The check is inside the delete (`lib/offerings/delete-guard.ts`), as a delete would cascade to payments.
- **A published mentorship must fit the expert's hours.** A first publish, or a change of cadence, is refused with 422 `PLAN_NOT_FEASIBLE` when no week of published hours can hold it (`planPublishFeasibility()`). A draft saves with warnings.

### Why a 1:1 plan has a draft status

**Decided** 27 September 2026 by the owner. **Enforced by** `OfferingPlanStatus` and `planSaleRefusal()`.

"Save draft" used to publish for want of a status column. It defaults to `PUBLISHED`, so old rows stayed on sale. A screen-only draft was rejected.

**Example.** Hannah drafts her ₹1,000.00 (100,000 paise) consultation. Priya cannot see or buy it, but a request Hannah approved last week can still be paid.

**Look again when** an offering needs a third state, such as scheduled.

## 4. Classes and webinars with times

The class editor asks for no date. A save opens "Set times", which offers "Do this later". A published class without times shows "Dates to be announced" and "Notify me when dates are set"; it sells once every session is placed, and that save tells those waiting, once. A webinar needs its time before it can be published ("Set a time for this webinar before you publish it"). The mentorship editor reads "Your open hours can fit about N sessions a week"; both 1:1 editors warn when there are none. An undated class sorts after dated batches, is left out of the sitemap, and keeps taking names even if the sold-out waitlist is off.

### Why a class is created without a calendar

**Decided** 23 December 2026 by the owner. **Enforced by** `assertClassEnrolmentOpen()` and `ensureClassBooking()` (`lib/booking/editor-event-times.ts`).

The editor's one first session was repeated, then picked again on Set times. Now sessions are placed once. Older classes are not altered.

**Example.** On Friday Hannah publishes an eight-session class and presses "Do this later". Grace opens it and asks to be told. On Sunday Hannah sets Mondays and Thursdays at 18:00 IST. Grace gets one bell and one email with a link to enrol.

**Look again when** a host asks to sell a class before all sessions have times.

**Setting times.** A host schedules a class from a weekly pattern: a first day plus weekday and time rows ([plans and classes](./16-recurring-events-journey.md), [time zones](./19-dst-and-timezone-posture.md)). Saving sends exactly those times through manual allocation, which re-checks overlap, co-hosts and the two-a-day cap. A webinar start, a re-time and a make-up must be on the UTC half hour and at least one hour ahead, or 24 hours when a sold event is moved (400 `EVENT_TIME_INVALID`, `eventTimeRefusal()`). The end is the start plus whole minutes. A class created with a start that cannot place every session is refused the same way. An organisation plans its expert's class on the organisation's own page, inside the expert's published hours only; only the expert may go outside them. That page has no week grid, because an organisation may not read the expert's calendar, so the class's own saved sessions also read as booked there.

**A draft with a start holds its time** as a published event does: host and co-hosts must be free, and co-hosts inside their published hours (409 `SCHEDULE_CONFLICT` or `COHOST_OUTSIDE_HOURS`). A draft runs nothing: no reminder, outcome, completion, incident void or maintenance cancel reads it (`NOT_DRAFT_EVENT`), and its room cannot be opened. A new date replaces its sessions and clearing the date frees them, both keeping the booking row; a save that leaves the date alone leaves the sessions alone. A save that moves a draft another tab has since published answers 409 `ILLEGAL_TRANSITION`.

**After it sells**, a live learner seat locks the time (409 `USE_RETIME`), and the host moves or cancels from the booking page ([rescheduling](./07-rescheduling-flow.md)). A payment whose buyer left locks nothing.

## 5. Capacity

A plan holds the default `maxParticipants`; an event may override it. The event's own number wins (`effectiveMaxParticipants()`, `lib/events/capacity.ts`). A seat is a live `LEARNER` participant row, paid or still held for checkout; the host takes none. A lapsed unpaid hold stops counting at once.

- **Server gates** read the roster inside the checkout lock. **Public pages** get only a seat count, never who holds the seats, because those responses are CDN-cached.
- **Raising** capacity above the current value and the seats taken reopens sales and tells the waitlist. **Lowering** it below the people already in it is refused with a 400, checked inside the update. Nobody is ever removed.
- A save equal to the plan's default stores no override.

A viewer's own seat is read uncached (`GET /api/participants/event-seats`). Link previews show no price or seats and are drawn for an anonymous visitor, so a hidden plan gets a generic title and `noindex`. The sitemap lists public, verified plans with a session ahead (5,000 of each kind). There is no `Event` markup, which Google does not support for online-only events.

## 6. An unverified expert

Platform staff verify an expert's identity and credentials. Until then no consultation, plan, seat, trial, request or pay link can be sold. They may still write and publish plans, which are shown to them only, and their planner reads "Live once verified". An organisation's admin sees "Waiting for verification" on the Members page.

A late payment on a 1:1 or plan that ended `EXPIRED` or `REJECTED` unconfirmed reads "This booking closed before your payment arrived", never "paid" (`capturedState()`).

**Enforced by** `assertExpertVerified()` at pricing, the in-lock re-read, the trial and request doors and pay-link pricing; `assertUnpaidApprovalVerified()` before an unpaid request, free or priced, is approved; `assertExpertStandsInTx()`, which re-reads the standing under a share lock in the sale's own write; and `publicExpertProfileWhere` on every public list, plan page, organisation catalog, sitemap and waitlist.

### Why an unverified expert cannot be booked

**Decided** 20 and 21 November 2026 by the owner. The platform sells under its own name and holds the money, so it verifies first, and the RBI's 2025 direction on payment aggregators bars a marketplace from taking payments for a seller it has not onboarded. Open listing with a badge was rejected, and so was cancelling paid bookings on a rejection: suspend or ban is the tool for that.

**Example.** Moderation rejects Hannah. Priya, who paid ₹1,500.00 (150,000 paise) for a session next Tuesday, keeps it. Grace's request, approved yesterday and unpaid, expires and her order is closed. If Grace's bank captures that order an hour later, the money is refunded and the booking stays expired.

**Look again when** slow verification stops organisations onboarding experts.

### What a reject ends

`endUnverifiedExpertSales()` (`lib/booking/unverified-expert-notices.ts`) runs after the reject commits. It asks the gateway about every open order first, 4 at a time for at most 15 seconds; an unread order keeps its sale open and the step is recorded unfinished. A live payment keeps its sale open for reconciliation, and a gateway that cannot answer closes nothing for that sale. It then ends every cleared sale in one Serializable transaction, stages each learner's notice with it, and reads each closed order once more so a capture that slipped in is refunded.

| State before the reject                                              | After                                             |
| -------------------------------------------------------------------- | ------------------------------------------------- |
| Approved and unpaid 1:1 or plan                                      | `EXPIRED`, tentative holds released, order closed |
| Unanswered and unpaid request, or a checkout still open              | `REJECTED`, holds and seats released              |
| Unpaid trial (`AWAITING_PAYMENT`)                                    | `CANCELLED`                                       |
| Unpaid webinar or class seat                                         | Seat released; the event and paid seats stay      |
| Anything paid, a free trial already scheduled, or an order unsettled | Unchanged; a paid request can still be placed     |

Each ending gives back what checkout used (credits, code use, organisation engagement). The learner reads "<expert> isn't taking bookings right now, so your request was closed. No payment was taken.", or "If you were charged, the money is refunded automatically." when a gateway order existed. Neither says why, and the history reason is the neutral `EXPERT_UNAVAILABLE`, because learners read it. A free rebook after a platform incident is left alone. Cached pages are purged, and a shared webinar or class plan lasts at most 60 seconds. Explore topic and language counts still include every plan.

**If it does not finish**, the action row already says the ending is owed, and the moderation enforcement retry sweep (`retryUnpaidSalesEnding`) runs it again once the marker is 5 minutes old, within its attempt and age budget. Anything left unsettled is reported once (`REJECT_SALES_UNSETTLED`); a capture on a closed order is picked up by the payment reconciler's 72-hour window.

## 7. Extra sessions

A host may add a free session after a sale. It is its own booking (`EXTRA_SESSION`), linked by `extraOf`, with no payment, refund or earning. Its doors are `lib/booking/extra-session-doors.ts`. See [rescheduling](./07-rescheduling-flow.md) and [cancellation](./08-cancellation-flow.md).

| Rule              | What holds                                                                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Who and on what   | The plan's expert, or an organisation operator on its plan. A published or completed class with at least one learner; an approved or completed mentorship with no dispute hold or full refund                                                                      |
| How many          | One for every four sold sessions, rounded up. A cancel before the start gives the place back, never the number (`extraSessionUse()`)                                                                                                                               |
| When              | On the half hour, at least 24 hours ahead, at most 14 days after the class's last sold session or the plan's end                                                                                                                                                   |
| Length            | Half-hour steps, no longer than most sold sessions (`usualSessionMinutes()`)                                                                                                                                                                                       |
| Moving one        | The old and new time must both be 24 hours ahead. The row, number and allowance stay, with no limit on how often. `movedAt` stays empty on purpose: that stamp opens a class seat's free leave                                                                     |
| Whose time        | Inside every host's and co-host's published hours and free for all, with no override. A class learner's clash is counted, never blocking; a mentorship learner's refuses. It stays busy time after the parent completes, and it is outside the two-a-day class cap |
| Who may join      | Whoever holds the seat on the class or mentorship when they join; when that place ends they leave the extra's room too. Each confirmed learner also holds a row that only marks them busy (`syncExtraSeats()`)                                                     |
| Room and the rest | A class-shaped or 1:1 room, extended as its parent's sessions are; the live bell goes to class seats. Reminders, recordings, support, erasure and freezes follow the parent                                                                                        |
| Parent ends       | Cancelling or expiring the class or plan cancels the extras still ahead in the same transaction; completing it leaves them                                                                                                                                         |
| After it ends     | Closes as completed whether anyone came or not. Nothing is reported, voided or made up                                                                                                                                                                             |

**Example.** Grace's mentorship sold twelve sessions. Hannah may add three extras. She adds one for Saturday 16 January 2027 at 11:00 IST and cancels it on Wednesday, so three places are free again and the next one is "Extra 2".

## Where in code

- Plans and limits: `schemas/plans.ts`, `schemas/trial-length.ts`, `lib/payments/pricing/price-bounds.ts`, `app/api/plans/`
- Sale gates: `lib/payments/checkout/pricing.ts`, `lib/booking/booking-rule-error.ts`, `lib/booking/class-enrolment.ts`, `lib/booking/webinar-sale.ts`
- Visibility and publishing: `lib/api/plans/visibility.ts`, `lib/booking/transitions.ts`, `lib/offerings/delete-guard.ts`
- Events: `app/api/bookings/{webinars,classes}/crud-with-plan/route.ts`, `lib/booking/{editor-event-times,event-time-rules}.ts`, `lib/events/capacity.ts`
- Unverified experts: `lib/booking/expert-standing.ts`, `lib/booking/unverified-expert-sales.ts`, `lib/profiles/public-profile.ts`

## Deprecated & Superseded Approaches

- A required first session in the class editor and organisation form. The route still accepts a `startDate` from other callers.
- Draft editor times stored tentative and unchecked; such a draft is checked when published.
- Trials as free, fixed 30-minute sessions that the expert approves.
- Class totals counted from calendar weeks, and a mentorship cycle measured from the last held session.
