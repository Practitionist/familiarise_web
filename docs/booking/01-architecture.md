---
title: Booking detailed design
type: explanation
audience: engineers changing allocation or the write path of a booking
status: live
last-reviewed: 2026-12-24
---

# Booking detailed design

Who calls whom when times are picked and written? One server function, `allocate()`, places the times of a consultation, mentorship, webinar or class, and every other door that writes a time takes the same locks around it. The rules that hold across booking are in [the overview](./00-architecture-decisions.md), and the tables are in [the schema reference](./21-schema-reference.md).

## 1. The modules

Look for the single entry point and the one place each mode writes.

```mermaid
flowchart TD
  accTitle: Allocation modules
  accDescr: The allocate routes and the reschedule accept path call allocate, which routes to auto, manual or requested mode. Auto mode searches, every mode validates, and one write transaction commits and stages notices.
  R["Allocate routes,<br/>org allocate route"]
  P["Reschedule accept<br/>and auto-confirm"]
  A["allocate()<br/>allocate.ts"]
  Au["autoAllocate()"]
  M["manualAllocate()"]
  Q["useRequestedSlots()"]
  S["findAvailableSlots()"]
  V["ScheduleValidation<br/>Service"]
  C["createAppointments()<br/>or confirm held rows"]
  N["updateEventStatus()<br/>and staged notices"]
  R --> A
  P --> A
  A --> Au
  A --> M
  A --> Q
  Au --> S
  Au --> V
  M --> V
  Q --> V
  Au --> C
  M --> C
  Q --> C
  C --> N
```

| Area              | Files under `lib/booking/allocation/`                                                                                                                         | What it does                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Entry             | `index.ts`, `allocate.ts`, `classify.ts`, `budget.ts`, `types.ts`                                                                                             | The public `allocate`, the mode router, error codes, the deadline     |
| Modes             | `modes/auto.ts`, `modes/manual.ts`, `modes/use-requested.ts`                                                                                                  | Each owns its locks and its write transaction                         |
| Search            | `search/find-available-slots.ts`, `search/window-walk.ts`, `search/blocks.ts`, `search/recurrence.ts`                                                         | Walks published hours day by day                                      |
| Commit            | `commit/release-tentative.ts`, `commit/create-appointments.ts`, `commit/number-class-sessions.ts`, `commit/reconnect-enrolled.ts`, `commit/mentorship-cap.ts` | Frees replaced rows, writes occurrences and participants, debits caps |
| Event and people  | `event-data.ts`, `identity.ts`, `counts.ts`, `preference.ts`, `collaborators.ts`, `schedule-choice.ts`                                                        | Loads the event, counts held sessions, checks co-hosts                |
| Guards and replay | `guards.ts`, `idempotency.ts`, `slot-batch.ts`, `host-time-locks.ts`, `coverage.ts`, `refusal-copy.ts`, `notify.ts`                                           | Stale-tab guards, replay, the time locks, user copy, notices          |

The pure sums (session counts, weeks, day keys) are in `utils/scheduling-engine/ScheduleCalculationService.ts`, and the checks in `ScheduleValidationService.ts`; neither writes.

## 2. Entry points

| Door                                                                     | Who may                                                           | Note                                                                                             |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `PATCH /api/bookings/<kind>/[id]/allocate`                               | The plan's expert, staff, or the plan's organisation operator     | `handleAllocate()` (`lib/scheduling/allocate-route.ts`); a learner gets 403 `ALLOCATE_FORBIDDEN` |
| `PATCH /api/organizations/[orgId]/appointments/[appointmentId]/allocate` | A sponsoring organisation operator                                | Only a booking the expert already approved, else 409 `EXPERT_APPROVAL_REQUIRED`                  |
| `acceptProposal()`, `tryAutoConfirmProposal()`                           | The accept of a proposal, or times inside the expert's free hours | Manual mode, excluding the proposal being confirmed; `checkProposalPlaceable()` checks only      |
| `POST /api/bookings/<kind>/[id]/validate`                                | The same parties                                                  | Names each problem time, then answers what a save would, writing nothing (§5)                    |

An operator may neither `override` the published hours nor use `allowPartial` or `topUp`; only the expert and staff may. The allocate route also takes the header `Idempotency-Key`.

## 3. The write path of a manual allocation

Look for where each lock is taken and where a busy or slow answer leaves. The modes share this envelope; `lockPickedSlots()` never waits.

```mermaid
sequenceDiagram
  accTitle: Manual allocation with its locks
  accDescr: The mode takes the expert key, validates, takes the learner key and the half-hour batch, then writes in one transaction that first takes advisory locks. A busy lock, a lost grant or a spent budget ends the request with nothing written.
  participant R as Allocate route
  participant M as manualAllocate
  participant L as Redis
  participant D as Postgres
  R->>M: times, idempotency key
  M->>D: replay of this key, confirmed overlap probe
  M->>L: expert key auto-allocate
  alt expert key busy
    L-->>R: 409 lock contention
  else taken
    M->>D: load event, validate the times
    M->>L: learner key, 1 to 1 only
    M->>L: slot batch, every busy profile
    alt an atom is held
      L-->>R: 409 TIMES_TAKEN, names the times
    else all taken
      M->>L: renew learner key and batch
      M->>D: advisory locks on the atoms
      M->>D: guards, conflict recheck, write
      alt out of the request budget
        D-->>R: 409, nothing was changed
      else committed
        D-->>M: appointments
        M->>L: release the keys
        M-->>R: result
      end
    end
  end
```

| Branch                             | The person sees                                 | What is written | How it recovers           |
| ---------------------------------- | ----------------------------------------------- | --------------- | ------------------------- |
| Expert key held by another run     | "Another change to this booking is in progress" | Nothing         | Retry                     |
| Redis unreachable                  | 503, booking briefly unavailable                | Nothing         | Retry when Redis answers  |
| Picked atom held                   | 409 `TIMES_TAKEN` with the taken starts         | Nothing         | Pick those sessions again |
| Lost a race inside the transaction | 409 `SLOT_TAKEN` or `RESCHEDULE_STATE_CHANGED`  | Nothing         | Reload                    |
| Past the 22 s request budget       | "We ran out of time before saving", 409         | Nothing         | Retry                     |
| Same key, different picks          | 422 `IDEMPOTENCY_KEY_REUSE`                     | Nothing         | Send a new key            |

A held expert key is answered after about 0.9 s of retries (`ALLOCATOR_LOCK_RETRY_CONFIG`). All grants live 30 s (`ALLOCATION_GRANT_TTL_MS`), which outlives any write they protect.

The order around the whole envelope is set by `allocate()`: a webinar or class takes its event checkout lock first, so no seat is sold mid-plan, then any booking that already has an appointment takes that appointment's lock, then the mode runs.

## 4. Auto allocation

Auto mode takes the expert key, searches outside any transaction and then asks for the half-hour batch. Look at what happens when the batch is refused.

```mermaid
sequenceDiagram
  accTitle: Auto allocation search
  accDescr: The mode searches and validates, asks for the batch of half hours, and if another writer holds some of them excludes those and searches again at most twice before giving up.
  participant M as autoAllocate
  participant S as Search
  participant L as Redis
  participant D as Postgres
  M->>L: expert key
  M->>D: load event, held rows, preference
  loop at most two re-searches
    M->>S: find times, skip held starts
    S-->>M: times, or a shortage
    M->>D: validate
    M->>L: learner key, then batch
    L-->>M: taken, or the held starts
  end
  alt batch taken
    M->>D: one write transaction
  else still held or search budget spent
    M-->>M: 409 ALLOCATION_RACE, retry after 5 s
  end
```

| Outcome                                    | Code                    | Meaning                                                                                          |
| ------------------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------ |
| Fewer sessions fit than owed               | 400 `SLOT_SHORTAGE`     | Carries how many whole sessions fit; with `allowPartial` those are placed and the rest stay owed |
| Search hits its time budget (10 s ceiling) | 503 `SEARCH_TIMEOUT`    | The calendar was not fully searched; try again or pick by hand                                   |
| Times taken between search and write       | 409 `ALLOCATION_RACE`   | Safe to retry                                                                                    |
| Nothing left to place                      | 409 `ALREADY_ALLOCATED` | A top-up instead answers success with `noChange`                                                 |

A consultation or a webinar takes the first block that fits. A mentorship or class is spread across its period with a free day between sessions where possible, then packed, so spacing never costs a placement. A learner's stated preference from a reschedule only orders equally legal candidates.

## 5. Requested allocation

`useRequestedSlots()` confirms the times the learner stored. It refuses a webinar or class, refuses a booking with released sessions (their stored times are the ones being given up), checks that the stored rows cover exactly the requested atoms, and flips them from tentative to confirmed. It takes no `override`, because a held time was checked against published hours when it was requested.

### What a check answers before the save

`POST …/validate` names the problem on each time (`conflicts`, `outsideAvailability`, `tooSoon`), then runs the manual allocator with `checkOnly` (`settleWithAllocator()`, `lib/booking/validate-final-answer.ts`). That run is the last word:

| `refusal`                                        | What the caller may offer                                                                                                         |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `null`                                           | Save. `outsideAvailability` may still name a stored time the expert has since closed; it saves                                    |
| `{ message, errorCode }`, as a manual save gives | No save. With no time named, the whole set is refused and `validSlots` is empty                                                   |
| A 503 instead                                    | Try again: the run met another change or a busy service (`LOCK_CONTENTION`, `BOOKING_LOCK_UNAVAILABLE`) and says nothing on times |

- **Stored times** of a 1:1 request are sent as session starts and checked for the whole session. They pass at any count, because `useRequestedSlots()` confirms them so; newly picked times must fill the plan week.
- **A client's open proposal** is checked as its accept is, so it may start within 24 hours.
- **Not covered:** what only the write reads, such as the booking's status, an unpaid plan, an organisation's limit or a sold webinar or class (`USE_RETIME`).

#### Why the check runs the allocator

The routes had their own rules, which missed the session count, the booking horizon and the 24-hour notice. The requested-times dialog called a time free, and the save then refused it.

**Example.** Grace asks Hannah for 10:00 to 11:00, and Hannah has a session at 10:30. Only 10:00 was checked, so it read "Free". Now it reads "Conflict".

## 6. Inside the write transaction

The transaction holds guards and writes only; reading and searching happen before it, under the Redis locks. In order:

1. Advisory try-locks on every atom the write makes busy (and a learner's own, for a 1:1).
2. The event's advisory lock, the replay check, the dispute freeze (1:1 and mentorship) and, for a fresh allocation, the already-allocated check.
3. A lock on the plan row, then the seat guard for a sold webinar or class (409 `USE_RETIME`).
4. The conflict recheck, the published-hours recheck (409 `AVAILABILITY_CHANGED`) and the co-host checks.
5. Delete only the released rows, then write one occurrence per session on the booking's existing appointment, which keeps its id.
6. Participant rows, class numbering, the event status (`updateEventStatus()`, which leaves an unpaid consultation `APPROVED_PENDING_PAYMENT` with tentative times), reschedule requests answered, earnings hold and the notices.

After the commit, `handleAllocate()` creates the pay link for an unpaid consultation. A failed link answers 502 `PAYMENT_LINK_FAILED` and the request stays awaiting payment ([approval payments](../finance/10-money-in/05-approval-payments.md)).

## 7. What the validator checks

Every writer that uses `ScheduleValidationService.validate()` runs these, in this order.

| Check                 | Rule                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| Lead time             | Every start is past the lead for the purpose, 15 minutes by default (`TOO_SOON`)                 |
| Horizon               | A consultation starts at most 90 days ahead (`TOO_FAR`)                                          |
| Published hours       | Each atom is inside a weekly or custom row, unless the expert overrides (`OUTSIDE_AVAILABILITY`) |
| Conflicts             | No overlap with the expert, the learner or an accepted co-host (`CONFLICT`)                      |
| Co-hosts              | Webinar and class times are inside every co-host's published hours and free, override or not     |
| Scheduling period     | Each atom ends inside the event's period                                                         |
| Consultation, webinar | Exactly the session's atom count, back to back; a session may cross midnight                     |
| Mentorship            | Inside the open plan week, within its room and the plan's total                                  |
| Class                 | Whole sessions, back to back within a day, at most two a day                                     |

Refusals reach people as plain copy from `refusalCopyFor()`; the tagged detail goes to logs only.

## 8. Writers that do not go through `allocate()`

Each takes `tryLockSlotBatch()` or `lockSlotBatch()` and the matching advisory locks, so all writers meet on the same keys ([concurrency](./12-concurrency-and-locking.md)).

| Writer                                                       | Through                                  |
| ------------------------------------------------------------ | ---------------------------------------- |
| Checkout and the request door                                | `lockSlotBatch()`, `lockHostBatchInTx()` |
| Trials (book and move)                                       | `lockTrialPickInTx()`                    |
| Event editors, re-time, series move, make-up, extra sessions | `withHostSlotBatch()`                    |
| Co-host accept, meeting extension                            | `withHostSlotBatch()`                    |
| Platform incident free rebook                                | `lockSlotBatch()`                        |

## 9. The browser

`useEventSlotAllocation` (`hooks/scheduling/useScheduling.ts`) holds the picked cells and blocks illegal picks. `useCalendarData` loads availability and polls it every 60 seconds while the tab is visible. Auto mode posts `isAuto: true` and the server picks; manual and requested modes go through `lib/scheduling/allocationAlgorithms.ts`, which only pre-checks and submits. The browser is never an authority.

## Where in code

- `lib/booking/allocation/`, `lib/scheduling/allocate-route.ts`, `lib/booking/validate-final-answer.ts`, `lib/api/request-budget.ts`
- `utils/scheduling-engine/ScheduleCalculationService.ts`, `ScheduleValidationService.ts`, `availabilityCoverage.ts`, `intervals.ts`
- `utils/appointmentlock.ts`, `lib/booking/host-slot-batch.ts`, `utils/mentorshipValidation.ts`

## Deprecated & Superseded Approaches

- The `SchedulingService` class held the mode router, the search and the writes in one file of about 6,000 lines. The module above replaced it.
- A 60-second transaction around reads, search and writes. Reads now run before the write, inside the request budget.
- A client-side auto-allocation engine with its own scoring. The server picks.
- A per-day expert key for manual one-off allocations. One expert-wide key now serves every mode.
- The `/api/events/*` paths and per-row availability write routes.
- A validate route that ran its own rules and gave no answer for the whole set.
