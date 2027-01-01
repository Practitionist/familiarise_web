---
title: Booking state machines
type: reference
audience: engineers who write or read a booking status
status: live
last-reviewed: 2026-12-24
---

# Booking state machines

Which status may become which, and who moves it? The maps in the code are the only source of legality, and this page is a reading of them: where the two disagree, the code is right. What each screen calls a booking is a separate, smaller set of words ([lifecycle](./06-booking-lifecycle.md#5-what-each-side-reads)).

## 1. How a status moves

A map is keyed by the **target** state: `ALLOWED_FROM[to]` lists the only states a row may be in. The move is one `updateMany` whose `WHERE` carries that list, so a capture racing a cancel changes no row instead of corrupting it. The same transaction appends one `BookingStatusHistory` row ([why](./00-architecture-decisions.md#adr-a12-the-transition-helpers-write-the-history)).

| Machine              | Column                                   | Map                                                           | Helper                                                | History entity               |
| -------------------- | ---------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------- |
| Consultation request | `Consultation.status`                    | `REQUEST_ALLOWED_FROM`                                        | `transitionConsultationRequest`                       | `CONSULTATION`               |
| Plan request         | `Mentorship.status`                      | `MENTORSHIP_ALLOWED_FROM`                                     | `transitionMentorshipRequest`                         | `MENTORSHIP`                 |
| Event                | `Webinar.status`, `Class.status`         | `EVENT_ALLOWED_FROM`                                          | `transitionWebinarEvent`, `transitionClassEvent`      | `WEBINAR`, `CLASS`           |
| Session              | `AppointmentOccurrence.completionStatus` | `OCCURRENCE_COMPLETION_ALLOWED_FROM`                          | `transitionOccurrenceCompletion`                      | `OCCURRENCE`                 |
| Trial                | `Trial.status`                           | `TRIAL_ALLOWED_FROM`                                          | `transitionTrial`                                     | `TRIAL`                      |
| Move proposal        | `RescheduleRequest.status`               | `RESCHEDULE_ALLOWED_FROM`                                     | `transitionRescheduleRequest`                         | `RESCHEDULE_REQUEST`         |
| Seat                 | `AppointmentParticipant.status`          | `PARTICIPANT_ALLOWED_FROM`                                    | `transitionParticipant`                               | `SEAT` (event learners only) |
| Waiting lists        | `status` on both interest tables         | none: each write names its from-set (`interest/lifecycle.ts`) | `lib/booking/backup-interest.ts`, `event-waitlist.ts` | none                         |

The booking maps and helpers are in `lib/booking/transitions.ts`, and no other door writes these statuses after creation. A caller may narrow or widen one call's from-set with `fromIn`, and may add predicates to the `WHERE` (a payment state, an age, no parked session).

A move that matches no row throws `IllegalTransitionError`, answered 409 `ILLEGAL_TRANSITION`, and rolls the transaction back. Two helpers treat zero rows as normal: a session sweep that passes `allowZero`, and `transitionParticipant`, which returns a count. A new booking's first history row reads `CREATED`, because creating moves nothing.

## 2. Consultation and plan requests

One enum, `AppointmentStatus`, and two maps. Read a row as "to reach this state, the request must be in one of these".

| To                         | Consultation may come from                        | Mentorship may come from |
| -------------------------- | ------------------------------------------------- | ------------------------ |
| `PENDING`                  | `APPROVED_PENDING_PAYMENT`                        | nothing                  |
| `APPROVED`                 | `PENDING`, `APPROVED_PENDING_PAYMENT`             | `PENDING`                |
| `APPROVED_PENDING_PAYMENT` | `PENDING`, `APPROVED`                             | never                    |
| `COMPLETED`                | `APPROVED`                                        | `APPROVED`               |
| `REJECTED`                 | `PENDING`, `APPROVED_PENDING_PAYMENT`             | `PENDING`                |
| `CANCELLED`                | `PENDING`, `APPROVED`, `APPROVED_PENDING_PAYMENT` | `PENDING`, `APPROVED`    |
| `EXPIRED`                  | `PENDING`, `APPROVED_PENDING_PAYMENT`, `APPROVED` | `PENDING`, `APPROVED`    |

The consultation picture is on [requests and approval](./11-requests-and-approval.md#3-the-requests-states), and the plan picture on [plans and classes](./16-recurring-events-journey.md#how-a-plan-ends). A plan is paid at checkout, so it never awaits payment: the expert's answer door and the allocator refuse an unpaid one with 409 `MENTORSHIP_UNPAID`.

Some doors widen or narrow the map:

| From-set                                                                                     | Who uses it                                                                                                                        |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ALLOCATION_APPROVABLE_FROM` (`PENDING`, `APPROVED_PENDING_PAYMENT`, `APPROVED`)             | The allocator, because placing times approves. The `APPROVED` self-edge is legal only here, and each later plan week takes it      |
| `[APPROVED]`                                                                                 | The sponsoring organisation's allocate route, so a sponsor can never approve a request                                             |
| The status just read, to `PENDING`                                                           | The reschedule route, for a consultation or a whole plan release. A release of single plan sessions leaves the plan's status alone |
| `[PENDING]`, back to the status recorded at release                                          | `restoreRescheduledBooking`, on decline, withdrawal or expiry                                                                      |
| `[COMPLETED]` to `APPROVED`                                                                  | The free rebook after a [declared platform incident](./26-session-outcomes.md)                                                     |
| `RESCHEDULABLE_FROM` (`PENDING`, `APPROVED`, `APPROVED_PENDING_PAYMENT`), `CANCELLABLE_FROM` | Which bookings may be moved or cancelled                                                                                           |

A restore with no recorded origin status writes nothing rather than guess `APPROVED`, which could confirm an unpaid booking.

### Who moves a request

| To                         | Written by                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `APPROVED`                 | The capture of a consultation, the expert's approval, the allocator                                                                                                                                    |
| `APPROVED_PENDING_PAYMENT` | Approval of an unpaid consultation, by the expert or the allocator                                                                                                                                     |
| `REJECTED`                 | The expert's decline, and a moderation reject for the expert's unpaid sales                                                                                                                            |
| `CANCELLED`                | The cancel and abandon doors, a newer checkout replacing an order, a moderation cancel, the maintenance freeze, the expert withdrawing an approval, the parked-consultation sweep, a confirmed no-show |
| `EXPIRED`                  | `expire-stale-requests`, the unpaid-approval writers below, the abandoned-payments sweep, a failed payment that leaves no live session, a capture after the first session started                      |
| `COMPLETED`                | `auto-complete-appointments` (every 30 minutes), and a plan's end settlement                                                                                                                           |

The deadlines are [on the requests page](./11-requests-and-approval.md#5-expiry). A plan moves to `APPROVED` only when its sessions are placed, not at capture.

### Who can expire an unpaid approval

Most doors share one body, `lapseApprovedRequest`. Its `WHERE` carries the unpaid predicate, it expires the open order and returns what that order consumed, and it releases the tentative times. The reason picks the ending.

| Door                                     | History reason        | Ends as     | Extra guard                                                                                          |
| ---------------------------------------- | --------------------- | ----------- | ---------------------------------------------------------------------------------------------------- |
| 24 h pay-link sweep                      | `PAYMENT_LAPSED`      | `EXPIRED`   | Asks Razorpay first, and no order may still be live at the write, so a reissued link stays payable   |
| 7-day backstop                           | `PAYMENT_LAPSED`      | `EXPIRED`   | The row has not been written for 7 days, repeated in the `WHERE`                                     |
| Pay window too close to open             | `TOO_CLOSE_TO_PAY`    | `EXPIRED`   | None beyond the shared one                                                                           |
| "Request again"                          | `REQUESTED_AGAIN`     | `EXPIRED`   | The learner's order is expired first, once the gateway holds no live payment; no notice              |
| Moderation: the expert takes no bookings | `EXPERT_UNAVAILABLE`  | `EXPIRED`   | The open order must be safe to close                                                                 |
| Expert withdraws the approval            | `WITHDRAWN_BY_EXPERT` | `CANCELLED` | `CANCELLED`, because a party ended a link that was still payable. `EXPIRED` is a window that ran out |

Three other writers use their own compare-and-set with a different payment outcome:

| Writer                                                        | What differs                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cleanupAbandonedPayments`                                    | Acts only with no confirmed session and no successful payment on the wrapper                                                                                                                                                                                                   |
| `closeStartedBeforePayment` (`payments/webhooks/handlers.ts`) | No money predicate, because the capture is refunded in full after the commit. Reason `PAID_AFTER_SESSION_STARTED`                                                                                                                                                              |
| `cleanupFailedPaymentAppointment` (same file)                 | Moves a `PENDING`, unpaid or `APPROVED` request only when no live session remains, after the failure handler has returned credit, code use and engagement. A mentorship holds no session, so `endUnpaidMentorship` ends it `EXPIRED` once none of its payments is paid or open |

A referral credit returned without a refund stays spent if it had already expired ([referral credits](../finance/20-ledger/07-referral-credits.md)).

## 3. Webinar and class events

`ScheduledEventStatus`. Look for the one way out of `DRAFT` that is not a cancel.

```mermaid
stateDiagram-v2
  accTitle: Webinar and class event states
  accDescr: A draft is published once to scheduled, or cancelled. A scheduled event completes or is cancelled.
  [*] --> DRAFT: created
  [*] --> SCHEDULED: created published
  DRAFT --> SCHEDULED: publish
  DRAFT --> CANCELLED: cancel
  SCHEDULED --> COMPLETED: sessions over
  SCHEDULED --> CANCELLED: cancel
```

| Move                      | Rule                                                                                                                                                                                                              |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Publish                   | `EVENT_PUBLISHABLE_FROM` (`DRAFT`), and only from the editor. Publishing is one-way; withdrawing is `archivedAt`, so anything once buyable keeps a stable identity                                                |
| `SCHEDULED` self-edge     | Re-time and allocation re-stamp it. It is deliberately not reachable from `DRAFT`, so a re-stamp can never publish an offering. The allocator leaves a draft a draft                                              |
| `COMPLETED`               | Once every placed session ended more than an hour ago. A class must also pass `classIsFinished` ([plans and classes](./16-recurring-events-journey.md#missed-sessions-and-completion)), or be ended early by host |
| `CANCELLED`               | The cancel route, a moderation cancel or the maintenance freeze. A draft with placed sessions is cancellable, so its host is never stuck                                                                          |
| Any write outside helpers | Refused. The detail `PUT` routes answer 409 `USE_CANCEL_ROUTE` to a body carrying `status`, so cancelling always refunds and writes history                                                                       |

A class that is cancelled takes its extra sessions still ahead with it, in the same transaction; a completed class keeps them. A plan does the same when it ends `CANCELLED`, `EXPIRED` or `REJECTED`.

## 4. Sessions

One `AppointmentOccurrence` row is one session. `isTentative` is a separate flag: a tentative row holds a time that is not confirmed. A row freed by status also takes `deletedAt`.

```mermaid
stateDiagram-v2
  accTitle: Session completion states
  accDescr: A scheduled session can be released by a move proposal and restored, cancelled, completed, voided or left unverified. Operators can change unverified, completed and voided sessions.
  [*] --> SCHEDULED: placed
  SCHEDULED --> RESCHEDULED: released
  RESCHEDULED --> SCHEDULED: restored or moved
  SCHEDULED --> COMPLETED: held
  SCHEDULED --> VOIDED: missed
  SCHEDULED --> UNVERIFIED: unclear
  SCHEDULED --> CANCELLED: cancelled
  RESCHEDULED --> CANCELLED: replaced
  UNVERIFIED --> COMPLETED: operator
  UNVERIFIED --> VOIDED: operator
  UNVERIFIED --> CANCELLED: no-show claim
  COMPLETED --> UNVERIFIED: maintenance drain
  COMPLETED --> VOIDED: incident or operator
  VOIDED --> COMPLETED: operator
```

| Edge                                               | Written by                                                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `SCHEDULED` to `RESCHEDULED`                       | The reschedule route (a party releases only `SCHEDULED`; an operator may release a `RESCHEDULED` row again), a planner time edit |
| `RESCHEDULED` to `SCHEDULED`                       | The restore of a lapsed or refused proposal, and a trial move confirmed in place                                                 |
| `SCHEDULED` to `SCHEDULED` (moved in place)        | Webinar re-time, class move, extra-session move. These pass their own `fromIn`; the map has no self-edge                         |
| `SCHEDULED` to `COMPLETED`, `VOIDED`, `UNVERIFIED` | The outcome pass, once, plus `detect-expert-no-shows`, which parks a consultation's expert no-show as a proposal                 |
| Any live state to `CANCELLED`                      | Cancels, sweeps, lapses, the dispute freeze. A host's single class cancel sets `hostCancelledAt` and no `deletedAt`              |
| `VOIDED` to `CANCELLED`                            | Only a missed webinar's new date (`placeNewDate`)                                                                                |
| `COMPLETED` to `VOIDED`, `UNVERIFIED` to `VOIDED`  | The platform incident pass, or an operator                                                                                       |
| `VOIDED` to `COMPLETED`                            | An operator overturning a void, until it is made up, settled or refunded                                                         |

No cancel edge leaves `VOIDED`, so a void stays a miss until it is made up or paid. The outcome decides the status, and [session outcomes](./26-session-outcomes.md) says who may confirm it:

| Outcome                                       | Status       |
| --------------------------------------------- | ------------ |
| `HELD`, `LEARNER_ABSENT`                      | `COMPLETED`  |
| `CUT_SHORT`, `PLATFORM_OUTAGE`, `HOST_ABSENT` | `VOIDED`     |
| `NOBODY_JOINED`, `INCONCLUSIVE`, `OFFLINE`    | `UNVERIFIED` |

### What a session counts as

"Used" decides what a cancel's quote and the expert's earning treat as delivered (`isCompletedOccurrence`). Money is in [cancellation](./08-cancellation-flow.md) and [leaving and freezes](./27-leaving-removal-and-freezes.md).

| Word                | In the data                                                                         | Used?                                                                          |
| ------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Booked              | `SCHEDULED`, not tentative                                                          | No                                                                             |
| Not booked          | Plan allowance with no row yet                                                      | No                                                                             |
| Held                | `COMPLETED`, outcome `HELD` or `LEARNER_ABSENT`                                     | Yes                                                                            |
| Unverified          | `UNVERIFIED`                                                                        | Yes for a cancel quote and earnings; the plan end waits for the ruling instead |
| Void                | `VOIDED`; proposed until `outcomeConfirmedAt` is set                                | No                                                                             |
| Returned or dropped | `CANCELLED`, history reason `RETURNED_TO_PLAN` or `DROPPED_BY_EXPERT`, no tombstone | No: it goes back to the plan's allowance                                       |

### A parked session holds its booking

A past session is **parked** when it is `UNVERIFIED` and waits for a person (`AWAITING_HUMAN` in `lib/booking/misses.ts`): its outcome is `INCONCLUSIVE` or `HOST_ABSENT`, its room was cut by maintenance, or nobody joined a paid booking. A free booking's no-join is not parked and completes.

**Every write that completes a booking repeats the guard** (no `AWAITING_HUMAN` session) in its `WHERE`, for webinar, class, consultation, plan and trial, and runs under the appointment lock the operator's outcome door also holds. A session parked between the sweep's read and its write therefore leaves the booking open for the next run, and no completion notice is staged. A busy lock does the same. The staff Completed tab leaves such bookings out (`buildStatusWhere`). While it waits, the booking page does not prompt for a rating (that prompt comes with a completed booking, though a session that counts as held keeps its rating row), its timeline ends in "Our team decides what happened" and its completed count leaves out the parked sessions.

**Why the lock as well as the `WHERE`.** Under READ COMMITTED a compare-and-set reads the snapshot taken when it started, so a park committing while it runs is invisible to it. **Why not a row lock on the sessions:** it would lock sessions before the parent, the reverse of the cancel doors, and a job and a user request could deadlock.

**Example.** Priya pays ₹1,500.00 (150,000 paise) for a consultation on Monday 23 November 2026, 10:00 to 11:00 IST. Nobody joins. At 17:15 IST the outcome pass parks the session `UNVERIFIED`, outcome `NOBODY_JOINED`, so a completion run that had read the booking earlier writes nothing, and the booking reads "Waiting on a decision" until an operator sets the outcome.

## 5. Trials

The picture and the two doors with their own edges (`COMPLETED` back to `SCHEDULED` after an incident, `COMPLETED` or `SCHEDULED` to `CANCELLED` when a free trial never happened) are on [trials](./09-trials.md#2-the-states).

| To          | Map allows from                 |
| ----------- | ------------------------------- |
| `SCHEDULED` | `AWAITING_PAYMENT`              |
| `COMPLETED` | `SCHEDULED`                     |
| `CONVERTED` | `COMPLETED`                     |
| `CANCELLED` | `AWAITING_PAYMENT`, `SCHEDULED` |

`AWAITING_PAYMENT` has no edge into it. Moving a trial leaves it `SCHEDULED` and moves only its session.

## 6. Move proposals

A proposal is one question with one answer: there is no counter-round.

```mermaid
stateDiagram-v2
  accTitle: Reschedule proposal states
  accDescr: A proposal opens awaiting review. It is accepted automatically, accepted or declined by the other side, withdrawn by its opener, or expires.
  [*] --> PENDING_REVIEW: opened
  PENDING_REVIEW --> AUTO_ACCEPTED: times already free
  PENDING_REVIEW --> ACCEPTED
  PENDING_REVIEW --> DECLINED
  PENDING_REVIEW --> WITHDRAWN
  PENDING_REVIEW --> EXPIRED
```

- `PENDING_REVIEW` is the only open state (`RESCHEDULE_OPEN_STATUSES`). Every other state is terminal.
- `AUTO_ACCEPTED` has an empty from-set in the map, because one door writes it: when a learner's proposed times sit in the expert's published hours and both calendars are free, the confirming move closes the new proposal from `PENDING_REVIEW` (`closeConfirmedProposal`; [rescheduling](./07-rescheduling-flow.md) has the notice rule).
- Reaching a terminal state clears `openForAppointmentId`, which is unique, so one booking has at most one open proposal.
- A confirming move and the proposal's close commit together: the allocator flips the row inside its own transaction, and if it is no longer open the whole move rolls back with 409 `RESCHEDULE_NO_LONGER_OPEN`. Placing times also closes every other open request on the same sessions: `ACCEPTED` if it named no times, `DECLINED` if it named other ones.
- `expiresAt` is fixed when the proposal opens. An accept after it is refused (`PROPOSAL_EXPIRED`), and `reschedule-proposals` (every 15 minutes) expires the row.

## 7. Seats

`ParticipantStatus` on the roster row. Look for the one way a released seat comes back.

```mermaid
stateDiagram-v2
  accTitle: Participant seat states
  accDescr: A seat is held or confirmed at entry. A held seat is confirmed, a confirmed one is marked attended, live seats can be cancelled or refunded, and a cancelled seat can be refunded or bought again.
  [*] --> HELD: checkout
  [*] --> CONFIRMED: free or settled
  HELD --> CONFIRMED: capture
  CONFIRMED --> ATTENDED: seen in a held session
  HELD --> CANCELLED
  CONFIRMED --> CANCELLED
  ATTENDED --> CANCELLED
  HELD --> REFUNDED
  CONFIRMED --> REFUNDED
  ATTENDED --> REFUNDED
  CANCELLED --> REFUNDED
  CANCELLED --> HELD: bought again
  REFUNDED --> HELD: bought again
```

- `HELD`, `CONFIRMED` and `ATTENDED` are live (`LIVE_PARTICIPANT_STATUSES`). `ATTENDED` means at least one completed session, and the outcome pass writes it for each learner Stream saw.
- The helper ANDs the from-set onto the caller's `WHERE` and never merges it, so a sweep cannot rewrite a `REFUNDED` seat back to `CANCELLED`. `REFUNDED` is terminal in the map; `CANCELLED` to `REFUNDED` is legal, because a refund can land after a cancel.
- A released seat bought again is revived by `recordParticipants`, to `HELD` or, when the purchase settles at once, to `CONFIRMED`. It widens the from-set itself and takes the new payment and payer organisation. A removed seat (`removedByUserId` set) is never revived ([late joiners](./24-late-joiners.md), [leaving](./27-leaving-removal-and-freezes.md)).
- A webinar or class learner seat writes a `SEAT` history row with a reason (`registered`, `self_leave`, `organiser_removal`, `conduct_removal`, `rejoined`, `refunded` and the rest in `lib/booking/seat-history.ts`). A 1:1 seat writes none. `SEAT` rows stay out of booking-level history reads (`BOOKING_HISTORY_ENTITIES`), so one attendee leaving never reads as the booking ending.

## 8. Waiting lists

"Notify me" on a sold-out event (`AppointmentWaitlist`) and backup interest in a held 1:1 window (`WindowBackupInterest`) share one lifecycle. Neither reserves anything.

```mermaid
stateDiagram-v2
  accTitle: Waiting list row states
  accDescr: A row waits, is notified when space frees, is marked booked by the learner's own capture, or expires. Registering again revives a settled row.
  [*] --> WAITING: register
  WAITING --> NOTIFIED: space freed
  WAITING --> BOOKED: own capture
  NOTIFIED --> BOOKED: own capture
  WAITING --> EXPIRED
  NOTIFIED --> EXPIRED
  EXPIRED --> WAITING: register again
  BOOKED --> WAITING: register again
```

A release path stages the notice inside its own transaction. A `NOTIFIED` row can be notified again, and the claim repeats the status and cooldown test, so a row hears at most once per 12 hours. A row expires when the learner leaves it, when its window has passed (backup interest) or when the event has ended, been cancelled or has no session ahead (waitlist). A published class still waiting for its dates is not expired. `expire-stale-requests` does the expiry and deletes settled rows 30 days later. The caps are 3 open windows and 5 open events per learner.

## Where in code

- `lib/booking/transitions.ts`, `lib/booking/participants.ts`, `lib/booking/seat-history.ts`
- `lib/booking/interest/lifecycle.ts`, `lib/booking/backup-interest.ts`, `lib/booking/event-waitlist.ts`
- `lib/booking/lapse-approved-request.ts`, `lib/booking/misses.ts`, `scripts/appointments/auto-complete-appointments.ts`
- `lib/enterprise/transitions.ts` (`IllegalTransitionError`)
- Tests: `__tests__/db/booking/awaiting-decision.db.test.ts`, `__tests__/appointments/booking-status-surfaces.test.ts`

## Deprecated & Superseded Approaches

- A `COUNTERED` proposal state for a counter-offer that nothing ever built.
- Stored values `IN_PROGRESS` on events, a trial awaiting the expert's answer, and `AppointmentStatus.SCHEDULED`.
- A learner-callable allocate route, and an event `PUT` that could write `status`.
- Closing a proposal in a second transaction after the move, and restoring an unknown origin to `APPROVED`.
- Attendance judged from Stream join and leave webhooks, and a class completed one hour after its last placed session.
- Guarding parked sessions in the completion job's cohort read only.
