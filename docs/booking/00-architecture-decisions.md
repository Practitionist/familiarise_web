---
title: Booking overview
type: explanation
audience: engineers who change booking and want the parts and the rules on one page
status: live
last-reviewed: 2026-12-24
---

# Booking overview

What are the parts of booking, and which rules always hold? A learner buys an expert's time, the platform records the sessions, and no expert is promised to two learners at once. Booking runs inside the one Next.js application with one Postgres database, one Redis instance and one scheduled ticker. The version without code is [the booking system HLD](../start-here/01-booking-system-hld.md).

## 1. Words and products

| Word        | Meaning                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------- |
| Appointment | The wrapper of one purchase. A plan or a class has one, however many sessions it holds      |
| Occurrence  | One session, with a start, an end and a completion status (`AppointmentOccurrence`)         |
| Participant | A person on an appointment: expert, learner or collaborator (`AppointmentParticipant`)      |
| Seat        | A learner's participant row on a webinar or class                                           |
| Atom        | A 30-minute step on the half hour. Locks and arithmetic count atoms                         |
| Tentative   | An occurrence that holds a time but is not confirmed, such as an unpaid checkout or a move  |
| Hold        | A time or a seat kept for a buyer until a deadline                                          |
| CAS         | An update whose `WHERE` names the expected current status, so a stale writer changes no row |
| Sweep       | A scheduled job that finishes or cleans up what a request did not                           |

| Product            | Sold as                              | Status lives on       |
| ------------------ | ------------------------------------ | --------------------- |
| Consultation (1:1) | Paid at checkout, or after approval  | `Consultation.status` |
| Mentorship (plan)  | Paid at checkout, placed by the week | `Mentorship.status`   |
| Webinar            | One seat per learner                 | `Webinar.status`      |
| Class              | One seat per learner, many sessions  | `Class.status`        |
| Trial              | One per learner and expert           | `Trial.status`        |
| Extra session      | Free, on a sold class or mentorship  | its occurrence only   |

The status words, and who may move them, are in [state machines](./18-state-machines.md).

## 2. The parts

Look for what crosses each boundary. Only Postgres holds booking truth. Redis holds short locks, rate limits and switches.

```mermaid
flowchart TB
  accTitle: Booking parts
  accDescr: Learners, experts and staff use the Next.js app, which keeps every booking row in Postgres and short locks in Redis. The ticker calls the sweeps. The app creates orders and receives payment events from Razorpay, and opens rooms and reads attendance from Stream.
  Buyer["Learner"]
  Host["Expert, co-host,<br/>organisation operator"]
  Staff["Staff and admin"]
  Ticker["Netlify ticker"]
  App["Next.js app:<br/>routes and lib/booking"]
  PG[("Postgres: bookings,<br/>status history")]
  Redis[("Redis: locks,<br/>limits")]
  Razorpay["Razorpay"]
  Stream["Stream video"]
  Buyer -->|"pick, pay, move, cancel"| App
  Host -->|"publish hours, place times"| App
  Staff -->|"back-office doors"| App
  Ticker -->|"cleanup routes"| App
  App <--> PG
  App <--> Redis
  App <-->|"orders out,<br/>captures in"| Razorpay
  App <-->|"rooms out,<br/>attendance read"| Stream
```

| Part                                   | Page                                                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modules, the allocator, the write path | [Detailed design](./01-architecture.md), [tables](./21-schema-reference.md)                                                                                                                                               |
| What an expert can sell, and when      | [Offerings](./02-event-types-and-validation.md), [published hours to bookable times](./03-interval-math-and-calculations.md)                                                                                              |
| Buying and requesting                  | [Checkout](./10-checkout-payment-integration.md), [requests and approval](./11-requests-and-approval.md), [trials](./09-trials.md), [organisation-funded](./17-org-funded-checkout.md)                                    |
| After the sale                         | [Lifecycle](./06-booking-lifecycle.md), [rescheduling](./07-rescheduling-flow.md), [cancellation](./08-cancellation-flow.md), [plans and classes](./16-recurring-events-journey.md), [late joiners](./24-late-joiners.md) |
| Races and sweeps                       | [Concurrency and locking](./12-concurrency-and-locking.md), [cron jobs](./13-cron-jobs-and-background-tasks.md)                                                                                                           |
| Money                                  | [The money map](../finance/00-overview/01-money-map.md)                                                                                                                                                                   |

## 3. The guards, in order

A write that makes an expert's time busy passes up to four guards. Look for where each refusal leaves.

```mermaid
flowchart TD
  accTitle: The guards on a time
  accDescr: A request takes a Redis lock on its half hours, then Postgres advisory locks inside the transaction, then writes with a compare-and-set, and finally the database refuses a confirmed overlap.
  W["Write request"] --> R{"Redis lock<br/>on the atoms"}
  R -->|"held"| B["409, time busy"]
  R -->|"Redis down"| U["503, nothing written"]
  R -->|"taken"| A{"Advisory try-locks<br/>in the transaction"}
  A -->|"held"| B2["409, time taken"]
  A -->|"taken"| C{"Status CAS"}
  C -->|"0 rows"| S["409, illegal move"]
  C -->|"1 row"| X{"Overlap<br/>constraint"}
  X -->|"overlap"| T["409, time taken"]
  X -->|"clear"| OK["Committed"]
```

The advisory locks and the constraint are the database's guarantee. Redis only keeps the common race away from it ([concurrency and locking](./12-concurrency-and-locking.md)).

**Example.** Charlotte and Grace both pick Hannah's Monday 11 January 2027, 10:00 to 11:00 IST, listed at ₹1,000.00 (100,000 paise). Each asks for the 10:00 and 10:30 atoms together. One gets both and commits. The other gets neither and is told the time is busy before any money moves.

## 4. Rules that always hold

| Rule                                                                                          | Enforced by                                               |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| One appointment per purchase, one occurrence per session, never one row per atom              | unique event ids on `Appointment`, `createAppointments()` |
| `AppointmentParticipant` is the only roster                                                   | `recordParticipants()`, `transitionParticipant()`         |
| A booking status moves only from a listed status, through one of seven helpers                | `lib/booking/transitions.ts`                              |
| One expert never has two confirmed sessions at the same time                                  | constraint `occurrence_no_confirmed_overlap`              |
| Tentative holds, co-host seats and class seats are guarded by the app, not by that constraint | advisory locks, slot locks, the seat recount              |
| Nothing a payment points at is deleted. A time is freed by status and `deletedAt`             | `Payment.appointment` `onDelete: Restrict`                |
| Money returns only through the refund doors                                                   | [refunds](../finance/30-refunds-disputes/01-refunds.md)   |
| Every status move appends one history row, which cannot be edited                             | the helpers, trigger `booking_status_history_immutable`   |
| Every booking list names its organisation scope                                               | `lib/api/scope/parse.ts`, `assertNeverScope()`            |
| A job has one implementation and runs on the ticker                                           | `lib/cron/cleanup-registry.ts`, `lib/cron/schedule.ts`    |

The full rule table, with a test and a repair for each, is [the checklist](./15-checklist.md) and [rules after the sale](25-rules-after-the-sale.md).

## 5. Decisions

Code comments and tests cite these ids, so they keep their numbers.

### ADR B1: Thirty-minute atoms

**Enforced by** `SCHEDULING_INTERVAL_MS` (`lib/appointments/occurrences.ts`), a constant, so no caller can pass another step. A one-hour session is two atoms to the validator, the allocator and the locks, and one occurrence row in the database. Variable-length slots sized to each product were rejected, because availability, conflicts and limits would each need a special case. The cost is that a half hour is the finest step.

### ADR B2: Calendar weeks start on Sunday

**Enforced by** `ScheduleCalculationService.countWeeks()` and `weekKey()`. Taking a month as four weeks was rejected, because a six-month plan spans about 26. Calendar weeks size a period that states no session count and bucket the browser's guards and the auto search. A mentorship's weekly limit is its own plan week, counted from the plan start. A class has two sessions a day at most (`utils/scheduling-engine/sessionCaps.ts`). A hand pick and the validator give it no weekly limit; auto-scheduling also caps it at `sessionsPerWeek` per calendar week (`hasRoomOn`).

### ADR B3: Three layers of validation

Zod checks the shape, `ScheduleValidationService` checks the business rules and Postgres gives the guarantee. One place for all of it was rejected, because each layer fails for a different reason and a bug in one must not remove another.

### ADR B4: A weekly row is the expert's local day

A row stores the day and minutes the expert published, in the expert's IANA zone, and every date is projected from those columns by `utils/schedule/weekly-projection.ts`. Storing the UTC day was rejected: it loses what the expert meant as soon as the offset changes. The stored offset column comes from the profile zone, defaulting to IST, and a caller's value that contradicts it is answered 400 (`UTC_OFFSET_CONFLICT`). See [time zones](./19-dst-and-timezone-posture.md).

### ADR B5: A sweep releases unpaid tentative holds

**Enforced by** `scripts/appointments/cleanup-tentative-occurrences.ts`, which frees a hold still unpaid 24 hours after its last write and skips a session being moved or a live trial. It reads age and payment state, not the clock hour, so a skipped or doubled run does no harm.

### ADR B6: A dead hold frees its time at once

**Enforced by** `isOccupiedByLiveAppointment()` and its SQL twin `buildDeadHoldFilter()`, read by both the validator and the allocator. A hold whose payments are all dead occupies nothing, even before a sweep runs. Two separate expiry checks were rejected, because the validator accepted times the allocator still treated as booked.

### ADR B7: Redis locks remove contention, constraints back them up

**Enforced by** `utils/appointmentlock.ts` and the constraints in `prisma/migrations/`. Relying on either alone was rejected. An allocation also takes an `Idempotency-Key`, stored once on `Appointment.allocationIdempotencyKey`, so a double submit replays that batch. The booking row carries the latest batch's key, so a later plan week, an add or a re-plan whose answer was lost replays too, and a batch that is no longer the latest does not. The screens spend a key on every known answer and keep it only after a lost one or a 5xx, so next week's click never replays this week's. A re-plan that keeps nothing of the old plan clears the key, unless a payment points at the appointment.

### ADR B8: Jobs run on one ticker

**Enforced by** `netlify/functions/cron-tick.mts`, which reads `lib/cron/schedule.ts` every five minutes. A second scheduler and a managed queue were rejected: the jobs are safe to repeat over database rows, so lateness costs delay, not correctness. See [cron jobs](./13-cron-jobs-and-background-tasks.md).

### ADR B9: Limits bucket by the event's scheduling time zone

**Enforced by** `ScheduleCalculationService.dayKey()` and `weekKey()`, with `schedulingTimezone` on the mentorship or class (default `Asia/Kolkata`). The browser's guards, the server validator and the allocator use the same keys. The screen still draws days in the viewer's zone, so a refusal says "this day", never a date. Bucketing by UTC was rejected as wrong for an Indian day. Bucketing by the browser's zone was rejected because two tabs would disagree.

**Example.** Priya's mentorship is scheduled in `Asia/Kolkata`. A session at 01:00 IST on Tuesday 12 January 2027 counts towards Tuesday, although it is still Monday in UTC.

### ADR B10: A fresh allocation refuses an already allocated event

**Enforced by** `assertNoConfirmedSlots()` (`lib/booking/allocation/guards.ts`), checked under the locks and again in the transaction, answering 409 `ALREADY_ALLOCATED`. A consultation must always be unscheduled, whatever the client sends. A mentorship with confirmed sessions is appending a week, so it ignores the flag. A webinar or class honours it. Relying on the locks alone was rejected, because a second tab would replace the first tab's times.

### ADR B11: One lock namespace for one resource

Every direct writer locks `slot-booking:<expertProfileId>:<atom>`, one key per atom, sorted, all or none (`tryLockSlotBatch()`). A private namespace for trials was rejected, since it never met checkout. A key on the start instant was rejected, since 10:00 to 12:00 and 11:00 to 12:00 held different keys. If Redis cannot answer, the door refuses with 503.

### ADR B12: The allocator takes the earliest time that fits

A consultation or webinar takes the earliest block. A mentorship or class gets a spaced pass first (a free day between sessions), a class then a one-a-day pass, before packing (`sweepPeriod`). There is no other fragmentation or balancing term, and `sessionsPerWeek` is a ceiling, not a target. The reason is on [earliest-fit](./23-allocator-objective-earliest-fit.md).

### ADR B13: Postgres decides, Redis hurries

Locks are taken in one order (event checkout, appointment, approval, one expert tier, learner, slot atoms) and fail closed when Redis is down. Redis is never the correctness guarantee. See [lock order and failure posture](./12-concurrency-and-locking.md#lock-order-and-failure-posture-adr-b13).

### ADR A9: The participant row is the roster

`AppointmentParticipant` holds the role, seat status and payment of each person, unique on `(appointmentId, userId)`, and every capacity read goes through it. Inferring people from a link between sessions and users was rejected: it cannot say what a seat paid or whether it was released.

### ADR A11: Booking rows carry no version column

The status CAS already guards the field that moves money. A version column would only guard two people editing text, and nothing has needed it. Look again when a field that is not a status needs protection from a last write.

### ADR A12: The transition helpers write the history

Each helper reads the status, moves it, and appends one `BookingStatusHistory` row in the same transaction. A database trigger was rejected, because the helper already knows the actor and reason, and the lifecycles use different status enums. A lost race can record a stale "from" status, never a wrong state. A new booking's first row reads `CREATED`. `UNKNOWN` means the read before the write missed the row, and is reported. `appointmentId` is empty only when there is no live appointment to name, such as a legacy trial. Restoring a moved booking and measuring an expert's response rate read this table, so a row cannot be edited, and is deleted only after three years (`prune-audit-logs`).

### Why Postgres holds correctness and no broker or workflow engine runs

**Enforced by** the conditional writes in the transition helpers, `withSerializableRetry()` (`lib/db/serializable-retry.ts`) for rules that span rows, and a `SystemJobExecution` lease for jobs (`withCronLock()`). A side effect is a row written in the same transaction and drained by a job.

| Considered        | Why not                                                                      |
| ----------------- | ---------------------------------------------------------------------------- |
| Kafka or RabbitMQ | Long-lived consumers do not fit serverless functions, and the volume is tiny |
| Temporal          | A cluster to run or a per-action bill, for flows of two to four steps        |
| Inngest or QStash | A hosted control plane between the triggers and the money flows              |

**Look again when** a flow runs to about five steps with waits of hours, or the sweeps start copying an engine's orchestration. The queue triggers are on [why no message broker](../jobs/05-outboxes-and-owed-work.md#why-no-message-broker).

### Why screens share status words and the stored statuses stay

**Decided** 13 November 2026 by the owner. **Enforced by** `bookingStatus()` (`lib/appointments/booking-status.ts`).

Every screen reads the same words, such as Requested or Being moved, from one function over the four stored state machines. Renaming the stored values to those words was rejected, a change of several hundred files through money code. Changing only the screens was also rejected, because it would have kept stored values that nothing writes.

**Example.** A held seat that is confirmed reads Registered, while a confirmed consultation reads Confirmed.

### Why nothing is placed on a calendar unless a person clicks

**Decided** 19 November 2026 by the owner. **Enforced by** `reconcile-occurrence-availability`, which places nothing: it clears stale tentative flags, detects double bookings and reports appointments with no live participant.

A job that placed weeks for plans once scheduled with Auto was rejected: it put a second session beside a make-up the host owed, and filled a class its host was scheduling by hand. Keeping it for Auto plans only, or with a rule against replacing a cancelled session, was also rejected.

**Example.** Priya's plan is under way, and on Monday 11 January 2027 a new plan week starts with three sessions to place. At 09:00 IST her expert Hannah gets a reminder that leads to a one-tap "Auto-schedule this week". If Hannah does nothing, she is reminded again and nothing is placed.

### Why a 1:1 reaches at most 90 days ahead

**Decided** 19 November 2026 by the owner. **Enforced by** `MAX_BOOKING_HORIZON_DAYS` (`lib/booking/lead-time.ts`), read by the grid, checkout, requests, trials, reschedule and the allocator. It does not limit plan weeks, webinars or classes. A limit of 180 days and no limit were both rejected.

**Example.** At 10:00 IST on Monday 11 January 2027 the latest 1:1 start is 10:00 IST on Sunday 11 April 2027. A later time is refused with `SLOT_TOO_FAR`.

### Why one lead-time contract

**Decided** 3 November 2026. **Enforced by** `leadMsFor()` and `isTooSoonFor()`. A checkout needs 15 minutes. A request or an allocation needs 15 minutes when the booking is settled and 2 hours when it is unpaid. A one-sided reschedule needs 24 hours. The grid and the writers read the same function, so a time painted free is not refused for being too soon. An automatic schedule takes one clock reading for its search, its checks and its save, so a time picked at 07:44:59 for 08:00 is kept when the save runs at 07:45:00; a time a person picks is judged when it is checked.

**Example.** At 12:00 IST Grace cannot request a priced session that starts at 14:00 IST, but she can request one at 14:30 IST.

## Where in code

- `lib/booking/transitions.ts`, `lib/booking/participants.ts`, `lib/booking/lead-time.ts`
- `utils/appointmentlock.ts`, `lib/booking/allocation/host-time-locks.ts`
- `lib/cron/schedule.ts`, `lib/cron/cleanup-registry.ts`, `netlify/functions/cron-tick.mts`
- `prisma/migrations/0_baseline_04_booking_guards`

## Deprecated & Superseded Approaches

- GitHub Actions cron for booking jobs, and a script, route and workflow file for each job. The ticker replaced both.
- Participation as an implicit join between sessions and users (`_AppointmentParticipant`).
- Bucketing limits by the browser's or the server's local day (`toDateString()`).
- Locking one start instant, a per-day expert key, or a private trial lock namespace.
- Several half-hour rows per session.
