---
title: Booking lifecycle
type: explanation
audience: engineers who want one booking's whole path and the words people see
status: live
last-reviewed: 2026-12-24
---

# Booking lifecycle

What happens to a booking from purchase to completion, and what does each side read? One purchase is one `Appointment`, each session is one `AppointmentOccurrence`, and the people are `AppointmentParticipant` rows. Which status may become which is [state machines](./18-state-machines.md).

## 1. Four journeys

Look for where the products differ: how the time is chosen. Once the sessions are on the calendar they share one path.

```mermaid
flowchart TD
  accTitle: Four booking journeys
  accDescr: A 1:1 is paid at checkout or requested and approved, a plan is paid and then placed by the expert, a webinar or class seat is bought, and a trial is picked by the learner. All end with sessions that are judged and completed.
  B{"What is bought?"}
  B -->|"1:1"| C["checkout, or request<br/>then approval"]
  B -->|"plan"| P["checkout, then the expert<br/>places each week"]
  B -->|"webinar or<br/>class seat"| E["checkout for<br/>one seat"]
  B -->|"trial"| T["learner picks the time,<br/>free or paid"]
  C --> H["sessions on the calendar"]
  P --> H
  E --> H
  T --> H
  H --> O["outcome judged<br/>after the end"]
  O --> D["completed, then the<br/>expert's money matures"]
```

|                                 | 1:1                                       | Plan (mentorship)                                     | Webinar or class seat                                                                                        | Trial                                          |
| ------------------------------- | ----------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| Can be a request                | Yes, with a review-first expert           | No                                                    | No                                                                                                           | No                                             |
| Pay window                      | 30 minutes, or a pay link of 24 hours     | 30 minutes                                            | 15 minutes                                                                                                   | 24 hours, closing 15 minutes ahead             |
| Expert's first move             | Answer a request within 48 hours          | Place cycle 1 within 48 hours                         | Publish                                                                                                      | None                                           |
| Learner gives it up             | 100, 50 or 0 % by notice                  | The same ladder over the sessions sold                | Webinar: full outside the host's window (default 24 hours), refused inside. Class: per session on the ladder | The ladder                                     |
| Expert cancels or does not come | Full refund                               | Undelivered sessions refunded, or one returns to plan | A cancel refunds every seat. A missed webinar gets one new date first, a class session a 14-day make-up      | Full refund; a paid no-show is a person's call |
| Earnings held after delivery    | 48 hours                                  | 7 days, week by week                                  | Webinar 48 hours, class 24 hours                                                                             | 7 days                                         |
| Read more                       | [requests](./11-requests-and-approval.md) | [plans and classes](./16-recurring-events-journey.md) | [checkout](./10-checkout-payment-integration.md), [late joiners](./24-late-joiners.md)                       | [trials](./09-trials.md)                       |

The ladder is 100 % with 24 hours' notice or more, 50 % from 2 hours, and nothing inside 2 hours. Who may cancel and what goes back is [cancellation](./08-cancellation-flow.md).

## 2. One 1:1 from end to end

Priya buys Hannah's one-hour consultation, listed at ₹1,000.00 (100,000 paise), for Monday 11 January 2027 at 10:00 IST. Look for who writes each state.

```mermaid
sequenceDiagram
  accTitle: One consultation from purchase to payout
  accDescr: Checkout writes a tentative booking, the capture confirms it, reminders and the session follow, the outcome pass judges the session and completes the booking, and the earning is released after its hold.
  participant L as Priya
  participant A as App
  participant D as Postgres
  participant G as Razorpay
  participant T as Ticker jobs
  L->>A: Sun 09:00, pay for Monday 10:00
  A->>D: PENDING, tentative, payment PENDING
  A->>G: order, hold ends 09:30
  G->>A: Sun 09:12, captured
  A->>D: APPROVED, confirmed, earning held
  T->>L: reminders at 24 h, 1 h, 15 min
  Note over L,D: Mon 10:00 to 11:00, the session
  T->>D: after 17:00, read attendance, HELD
  T->>D: session and consultation COMPLETED
  T->>L: completion notice
  T->>D: Wed 11:00, earning READY
```

| Step            | What is stored                                                                         | What Priya reads                             |
| --------------- | -------------------------------------------------------------------------------------- | -------------------------------------------- |
| Checkout        | `Consultation` `PENDING`, one tentative occurrence, seats `HELD`, payment `PENDING`    | Awaiting payment                             |
| Capture         | Payment `SUCCEEDED`, consultation `APPROVED`, time confirmed, earning written          | Confirmed                                    |
| Monday 09:45    | Nothing: joining opens 15 minutes early                                                | Confirmed                                    |
| 11:00 to ~17:00 | Nothing: Stream's record is stored at least six hours after the room last did anything | Confirmed, "We're confirming what happened." |
| Verdict         | Session `COMPLETED` with outcome `HELD`, consultation `COMPLETED`                      | Completed                                    |
| Wed 13 January  | The 48-hour hold is over, so `release-earnings` marks the earning `READY` for payout   | Completed                                    |

The capture is applied by one writer, and a second delivery changes nothing ([capture and webhooks](../finance/10-money-in/02-capture-confirmation-and-webhooks.md)). Paying an approved request confirms only its live sessions, never a released one: a `RESCHEDULED` row keeps the time the learner asked to leave.

**What if.** Had Priya cancelled on Saturday, more than 24 hours ahead, the full ₹1,000.00 would go back. Had she not paid, the time would be free at 09:30, and a later capture would be confirmed or refunded ([from hold to booking](./10-checkout-payment-integration.md#3-from-hold-to-booking)). Had Hannah never joined, the verdict would only be proposed until confirmed ([session outcomes](./26-session-outcomes.md)).

## 3. Ways a booking ends early

| Situation                               | Door                                                          | Read                                                                                |
| --------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Unpaid, and the buyer walks away        | `POST /api/bookings/[bookingId]/abandon`, or cancel the order | [What releases a hold](./10-checkout-payment-integration.md#4-what-releases-a-hold) |
| Request unanswered, or pay link unpaid  | The clock, then `expire-stale-requests`                       | [Requests](./11-requests-and-approval.md#5-expiry)                                  |
| Cancelled                               | The cancel route                                              | [Cancellation](./08-cancellation-flow.md)                                           |
| Moved                                   | Reschedule, re-time or move                                   | [Rescheduling](./07-rescheduling-flow.md)                                           |
| Leaving a seat, removal, ban or dispute | Leave, organiser removal, moderation, dispute freeze          | [Leaving and freezes](./27-leaving-removal-and-freezes.md)                          |
| Paid back in full                       | The refund that returns the last of the money                 | [Below](#a-full-refund-ends-a-11-booking)                                           |
| Session missed                          | The outcome pass                                              | [Session outcomes](./26-session-outcomes.md)                                        |

### A full refund ends a 1:1 booking

A refund that ends the learner's place on a consultation, mentorship or trial also ends the booking, in the transaction that records the bank's confirmation (`endPaidBackBooking`, `lib/booking/paid-back-booking-end.ts`). It applies on every rail, credit included, once nothing paid for the booking is left with the platform; a refund still pending changes nothing. After goodwill of the whole price the expert keeps the share of the sessions already held ([goodwill](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#goodwill-is-the-platforms-own-cost)).

The booking becomes `CANCELLED`, its sessions still to come are released, an open reschedule proposal is closed, people waiting for those times are told, and the expert gets a bell and an email. The learner's refund notice says the booking is over. The expert takes no strike, and the learner may book that expert's trial again. Sessions that have started stay as they are, so a consultation whose session has begun, or a plan with every session used, is not cancelled. A booking another door ended is left alone. A class or webinar goes on for its other learners.

There is no "unschedule" action, on purpose: a learner moves a session, or returns a plan session. Parallel requests for one time, with automatic decline, were deferred.

The abandon door answers one 404 for a missing booking and for someone else's, and refuses a paid one with `ALREADY_PAID`.

## 4. What the buyer and expert are told

| Moment                                        | Who hears                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------- |
| A request is sent                             | The expert, with the answer deadline                                            |
| An unpaid request is approved                 | The learner, with the pay link, and a reminder near hour 12                     |
| Confirmation by capture or a free booking     | Both. A plan's expert hears that sessions need scheduling                       |
| 24 hours, 1 hour and 15 minutes before        | Both, paid seats only                                                           |
| The host joins the room                       | Paid learners                                                                   |
| Completion                                    | Both for a 1:1, plan or trial; a webinar or class sends none unless ended early |
| A plan week is used up and more can be placed | The learner, once per plan week                                                 |
| A full refund ends a 1:1 booking or plan      | The expert; the learner gets the refund notice                                  |
| A proposed negative verdict                   | Both, with the close of the report window                                       |

A booking's notices are staged in the transaction that makes the change, so a committed booking has them owed and a replayed `Idempotency-Key` sends nothing. A plan's "week done" notice is claimed per plan week in the verdict's transaction, and is not sent when nothing could be placed. Events and templates are in [workflows and API](../notifications/02-workflows-and-api.md).

## 5. What each side reads

The stored statuses belong to four different machines, so one function, `bookingStatus` (`lib/appointments/booking-status.ts`), turns a booking into the same words for learner, expert, organisation and staff ([why](./00-architecture-decisions.md#why-screens-share-status-words-and-the-stored-statuses-stay)). It adds one reason line for the viewer, with deadlines in their zone.

| Word                              | When                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| Requested                         | A request nobody has answered                                                          |
| Awaiting payment                  | An open pay window: a checkout, a pay link, a trial or a held seat                     |
| Confirmed (Registered for a seat) | A live booking, and a paid plan still waiting for its sessions to be placed            |
| Being moved                       | An open reschedule proposal; the line names both times and who must answer             |
| Waiting on a decision             | A past session is parked for a person, on a booking that is over or stored `COMPLETED` |
| Completed                         | Stored `COMPLETED` or `CONVERTED`, or every session over                               |
| Missed                            | The session of a completed or confirmed one-off was voided; the line says why          |
| Cancelled                         | Cancelled, declined, expired or lapsed; the line says which                            |
| Partly refunded, Refunded         | An ended booking where some, or all, of what was paid has come back                    |

- A live plan or class with a parked session keeps its word and names the parked sessions in its line. A host's own webinar or class keeps the event words, except Waiting on a decision and Missed.
- A plan is stored `COMPLETED` as soon as nothing is left to deliver. Before that, the word read from its placed sessions waits for the plan's end.
- "Approved" appears only in a timeline, when an expert really approved.
- A plan's header counts the sessions that hold a place, so a voided one is not counted beside its replacement. A class counts by session number.
- Times are formatted in the user's saved zone, falling back to the scheduling zone and then UTC, with a zone label only when it is not their own ([time zones](./19-dst-and-timezone-posture.md)).

### The expert's Requests inbox

One read, `readRequestsInbox` (`lib/data/requests-inbox.ts`), feeds the expert's Requests page, `/api/bookings/inbox` and Home's preview, so they agree; an organisation's Requests page shows the same component, scoped to that organisation's rows, to the expert who delivers them. It has a tab each for consultations, mentorships and trials, chips to narrow it (Answer today, Awaiting payment, Next cycle, Declined) and four buckets: **Answer today** (under 24 hours left or overdue), **This week**, **Later** and **Waiting on the client**, where the next step is the other side's. A deleted order is left out, so a row never shows its amount. The refetch names the account the page was opened for, and is refused once another account signs in.

A row's main action mirrors the detail page. A request offers Approve or the allocate page, with Decline behind a confirmation, and rows that need no dialog can be approved in a batch. An unpaid approval offers **Remind** only while a live pay order exists, once in 24 hours (429 `REMIND_RATE_LIMITED`, else 409 `NOT_AWAITING_PAYMENT`), and **Withdraw approval** always. A trial never waits on the expert, so only an unpaid paid trial is listed.

## 6. Decisions

### Why the booking is written before the money

**Enforced by** `commitCheckout` and the capture's compare-and-set. The card and the calendar live in different systems and cannot commit together. Writing a tentative booking first means the capture knows exactly which rows to confirm, another buyer sees the time taken, and an unpaid hold is freed by the clock. Charging first was rejected: the time could be gone after the money was taken.

### Why a 1:1 keeps the price it was asked at, and stores no length

**Decided** 12 November 2026 by the owner. **Enforced by** `agreedConsultationPricePaise()`, `agreedTrialPricePaise()` and `bookedSessionMinutes()`; a CHECK keeps a stored price from being negative.

A request or trial holds its time from creation, so the held session already records its length, and a stored copy would be a second value nothing keeps equal. The price is stored because no payment exists yet. A plan edit changes what new buyers pay. A row older than the column reads the plan until the next price edit stamps it, so an old request's price is not proof of what was first shown.

| Considered                                | Why not                                      |
| ----------------------------------------- | -------------------------------------------- |
| Refuse plan edits while requests are open | One request would freeze an expert's pricing |
| Re-price and tell the buyer               | The buyer agreed to one amount               |
| Store the length too                      | Nothing keeps it equal to the session        |

**Example.** Priya asks for Hannah's one-hour 1:1 at ₹500.00 (50,000 paise). Hannah then makes it ₹2,000.00 and 30 minutes. Priya's link is priced on ₹500.00, and her booking stays 60 minutes through every later move.

### Why a 1:1 may cross midnight

**Decided** 12 November 2026 by the owner. **Enforced by** the contiguity and exact-length checks in `validateConsultation` and in the browser. A session from 23:30 to 00:30 IST is one session. A same-day rule, judged in India time or in the host's zone, was rejected: contiguity already does its job.

### Why published hours are checked only when a request is made

**Decided** 12 November 2026 by the owner. **Enforced by** `assertSlotsStillPublished` at the request door and `heldSlotStarts` in the validator. A held request keeps its time if the expert later shrinks their hours, for every approver. Re-checking at approval was rejected: the expert would be asked to confirm against hours they changed on purpose. Leaving the door unchecked was rejected: a buyer could ask for a time never offered. See [sending a request](./11-requests-and-approval.md#2-sending-a-request).

## Where in code

- `lib/payments/checkout/commit/`, `lib/payments/webhooks/handlers.ts`
- `lib/appointments/booking-status.ts`, `lib/dashboard/money-state.ts`, `lib/data/requests-inbox.ts`
- `lib/booking/sold-terms.ts`, `lib/booking/abandon.ts`, `lib/booking/transitions.ts`
- `scripts/appointments/auto-complete-appointments.ts`, `lib/meetings/settle-attendance.ts`
- Tests: `__tests__/appointments/booking-status-surfaces.test.ts`, `__tests__/booking/request-mode-blocks-direct-checkout.test.ts`

## Related issues

#1778 (parallel requests for one time).

## Deprecated & Superseded Approaches

- Inbox rows that showed a deleted order's amount, and refetches that named no account.
- A pending request priced from the live plan, and published hours re-checked at approval.
- A plan approved before payment, with its own pay link, and a placeholder appointment per plan session.
- A trial the expert accepted or declined.
- Status words decided separately by each screen, and seven words with a parked session counted as held.
- Booking jobs on GitHub Actions schedules.
