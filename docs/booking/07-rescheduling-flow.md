---
title: Moving a booking
type: explanation
audience: engineers changing how a sold session is moved, or who must agree
status: live
last-reviewed: 2026-12-24
---

# Moving a booking

Who may move or add a session, when, and what does it cost the other side? A move keeps the booking, its id and its payment: nothing is charged or refunded and no new invoice is written. Cancelling is [another flow](./08-cancellation-flow.md).

## 1. Which door

| What moves            | Who may                                             | Door, under `/api/appointments/[appointmentId]/` | What the other side gets                    |
| --------------------- | --------------------------------------------------- | ------------------------------------------------ | ------------------------------------------- |
| 1:1 or plan sessions  | The learner, the expert, either side's organisation | `reschedule`                                     | A proposal to answer, or the new time       |
| A trial               | Its learner and expert, once each                   | `reschedule` ([trials](./09-trials.md))          | The same                                    |
| A webinar             | The expert or an operator of the host organisation  | `retime`                                         | A notice, and may leave with a refund       |
| A class series        | The same                                            | `retime-series`                                  | The same                                    |
| Chosen class sessions | The same                                            | `move-sessions`                                  | A notice, and may take those shares back    |
| A free extra session  | The expert or an organisation operator of the plan  | `extra-sessions/[extraId]/move`                  | A notice ([extras](./28-extra-sessions.md)) |

A co-host moves nothing. A learner can also [return a plan session](./16-recurring-events-journey.md#changing-and-ending-sessions) to the plan, and the expert [can drop one](./08-cancellation-flow.md).

## 2. Notice, and who must agree

For a 1:1 or a plan session, look at two times: when the old session starts and when the new one would.

```mermaid
flowchart TD
  accTitle: Who must agree to a one-to-one move
  accDescr: A started session cannot move. Within 24 hours a move needs proposed times and the other side. With more notice an expert's proposal waits for the learner, a learner's free time confirms itself, a learner's release with no times waits for the expert, and an expert's cannot then be placed on a paid booking.
  S{"Session already<br/>started?"} -->|"yes"| X["refused"]
  S -->|"no"| N{"Times<br/>proposed?"}
  N -->|"no"| H{"Old session under<br/>24 h away?"}
  H -->|"yes"| W["409 RESCHEDULE_WINDOW"]
  H -->|"no, learner"| R["released: the expert<br/>places a time"]
  H -->|"no, expert"| P["released, but placing it on<br/>a paid booking answers<br/>409 PROPOSE_TIMES_REQUIRED"]
  N -->|"yes"| E{"Who<br/>proposed?"}
  E -->|"expert side"| L["learner accepts<br/>or declines"]
  E -->|"learner side"| SN{"Old or new time<br/>under 24 h away?"}
  SN -->|"yes"| K["expert accepts<br/>or declines"]
  SN -->|"no"| A{"Time open<br/>and free?"}
  A -->|"yes"| C["confirms at once"]
  A -->|"just taken"| T["409 TIMES_TAKEN,<br/>nothing changes"]
  A -->|"no"| R
```

| Branch              | What happens                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Confirms at once    | A learner's time inside the expert's published hours with both calendars free. Publishing hours is the expert's consent                       |
| Waits for an answer | An expert's proposal, and every short-notice one. Being free is not the learner's consent to be moved                                         |
| Expert places it    | "Any time works", or a learner's time the allocator refused for good. After a lock or a timeout the proposal keeps its times and waits        |
| Expert's time fails | The allocator checks it at once, as the learner's accept would. A failing proposal is withdrawn with 409 `TIMES_TAKEN` or `TIME_NOT_BOOKABLE` |

A trial always names its new time, and both its times must be at least 24 hours away. A proposed 1:1 or plan time needs only the lead its acceptance needs: 15 minutes, or 2 hours while the booking is unpaid.

A start exactly 24 hours away counts as short notice here and for a webinar (`isTooSoonFor("reschedule", …)`). The class doors, extra sessions and `rescheduleReleasable` still allow exactly 24 hours.

## 3. Releasing a session

`POST …/reschedule` takes, all optional: `slotIds` (plan sessions; omitted releases every live one), `proposedSlots` (30-minute atoms that cover exactly as much time as was released), `reason`, `preferredTimeOfDay` and `preferredDays` (scored by the allocator, never a filter). The new window keeps the length the booking was sold at, read from the session it holds (`bookedSessionMinutes`), whatever the plan says today. A `slotIds` list of the wrong shape answers 400 `INVALID_SLOT_IDS`, so a bad list never releases the whole booking. The answer names what happened in `outcome` (`AUTO_CONFIRMED`, `RELEASED`, `AWAITING_ANSWER`, `NOT_PLACEABLE`, `PROPOSAL_CLOSED`) and how much moved in `rescheduleType` and `sessionsAffected`.

In one transaction, under the appointment lock:

- Each released session goes to `RESCHEDULED` and tentative. It keeps its old time and is never tombstoned.
- A consultation, or a whole plan, goes back to `PENDING`. A release of single plan sessions leaves the plan's status alone; one that nobody touches for 30 days is cancelled and goes back to the plan.
- A party's release opens a `RescheduleRequest`: the sessions, the status they came from, any proposed times and a deadline. A booking has at most one open (the unique `openForAppointmentId`).
- Unpaid-out earnings wait longer: the usual hold, counted from the later of 7 days after the released sessions and the last proposed time. A restore puts the old date back; a confirmed move recounts from the new last session. A plan's earnings by plan week are left alone.

| Refused                                                               | Answer                                                      |
| --------------------------------------------------------------------- | ----------------------------------------------------------- |
| A payment dispute is open                                             | 409 `DISPUTE_ACTIVE`                                        |
| A webinar or class                                                    | 400 `USE_RETIME`, `USE_SESSION_CANCEL`                      |
| A proposal is already open                                            | 409 `RESCHEDULE_ALREADY_OPEN`                               |
| Unpaid, with a pay link or checkout still live                        | 409 `PAY_LINK_LIVE`                                         |
| Cancelled or completed, or no confirmed session to release            | 409 `NOT_RESCHEDULABLE`, `NO_RESCHEDULABLE_SLOTS`           |
| A named session is not live on this booking                           | 404                                                         |
| Inside 24 hours with no times, or a trial or operator inside 24 hours | 409 `RESCHEDULE_WINDOW`                                     |
| A proposed time too soon, or a 1:1 or trial over 90 days ahead        | 400 `PROPOSAL_TOO_SOON`, `SLOT_TOO_FAR`                     |
| Proposed time of the wrong length, or no time left to answer          | 400 `PROPOSAL_COUNT_MISMATCH`, `PROPOSAL_WINDOW_CLOSED`     |
| Sessions from two plan weeks, which could not be placed back          | 409 `RELEASE_ONE_WEEK`                                      |
| The side's cap for a session is used                                  | 422 `MAX_RESCHEDULES_EXCEEDED`, 409 `EXPERT_RESCHEDULE_CAP` |
| Held by another action, or not committed within the request budget    | 423 `APPOINTMENT_BUSY`, nothing changed                     |

**Caps.** Each side moves each session, by its number, at most twice, and a trial once. A request that moved nothing costs nothing: withdrawn, restored, or closed by a dispute freeze (`countedReleases`). On a 24-session plan, an expert who has moved session 3 twice can still move session 12, and is pointed to "I can't make this session" for session 3.

**Who is which side.** On an organisation's plan the named expert acts only while an active member, and an operator with `catalog.manage` acts as the expert side. An operator of the organisation that funds the booking acts as the learner side; its page releases without times, one plan week at a time, never inside 24 hours. A learner suspended in the funding organisation is refused. A trial takes only its two parties (403 `TRIAL_PARTY_ONLY`).

**Platform operators** who are not a party are refused (403 `PLATFORM_RESCHEDULE_DOOR_REQUIRED`) and use `POST /api/staff/appointments/[appointmentId]/reschedule`, which needs step-up and a typed reason and writes one audit row. It opens a request with the role `OPERATOR` and no times. The expert places a new time or keeps the original one, and if nobody acts the expiry puts the original time back where it is still free. It counts against neither side's limit and releases only confirmed sessions. The parties read that support asked for a new time; the typed reason stays in the audit log and the staff timeline.

A repeated `Idempotency-Key` replays the first answer. After a crash, a retry 44 seconds later finishes the first move (`committed-release.ts`). One user may make 10 booking changes a minute, and 5 moves of one booking in 10 minutes. Locks and time budgets are on [concurrency](./12-concurrency-and-locking.md#request-budgets).

## 4. Answering a proposal

```mermaid
sequenceDiagram
  accTitle: One proposal and its four endings
  accDescr: One side releases a session and proposes a time. The other accepts, which places the new time, or declines, or the proposer withdraws, or nobody answers and the ticker expires it. All but accept restore the original time.
  participant I as Proposer
  participant A as App
  participant D as Postgres
  participant O as Other side
  participant T as Ticker
  I->>A: reschedule with times
  A->>D: release, request PENDING_REVIEW
  A->>O: proposal and deadline
  alt accept
    O->>A: respond accept
    A->>D: new time and ACCEPTED, one commit
  else decline
    O->>A: respond decline
    A->>D: DECLINED, restore
  else withdraw
    I->>A: withdraw
    A->>D: WITHDRAWN, restore
  else no answer
    T->>D: EXPIRED, restore
  end
```

**Deadline** (`computeProposalExpiry`). The earlier of 72 hours from now and 24 hours before the first released session. A proposal opened inside those 24 hours lapses when the join window opens, 15 minutes before the start, so the original can still be joined early.

**Accept and auto-confirm** run the allocator, so published hours, caps and both calendars are checked again; a trial moves its one session in place. The proposal closes in the same transaction, with its deadline in the `WHERE`. If it was answered or expired meanwhile, the whole move rolls back (409 `RESCHEDULE_NO_LONGER_OPEN` or `PROPOSAL_EXPIRED`). An accept is also refused during a dispute, or when a lock or the request budget runs out (409 `LOCK_CONTENTION`, the proposal stays open). A booking held by another action answers 423 `APPOINTMENT_BUSY`, and an unreachable lock service 503 `BOOKING_LOCK_UNAVAILABLE`.

**Only the other side may respond**, and everyone else gets the same 404. The proposer may withdraw. When an organisation actor opened the move, anyone acting for that side may withdraw too.

**Restore** (`restoreRescheduledBooking`) puts each session back as it was: confirmed, or still an unpaid hold unless it was paid meanwhile. The booking returns to its recorded status; an unknown origin writes nothing and is reported once, because guessing `APPROVED` could confirm an unpaid booking. Showing such a booking as parked is undecided. If a dispute has frozen the booking, the released sessions are cancelled instead, which returns them to a plan's allowance. A lapsed proposal is settled on the spot by the join gate and the booking page, lists already show it restored, and `reschedule-proposals` (every 15 minutes) writes the rest.

**When the original time has been taken**, the overlap constraint refuses the restore:

| Ending   | What happens                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------- |
| Withdraw | Rolls back whole: 409 `ORIGINAL_TIME_TAKEN`, the proposal stays open                                  |
| Decline  | `DECLINED` still commits, the answer reads `RELEASED`, and a system event asks for a person           |
| Expiry   | `EXPIRED` commits without the restore (`proposalsExpiredUnrestored`); only the system event is raised |

After a decline or expiry the booking is **parked**: the request goes back to its origin status, so it is not taken for a paid booking that was never scheduled, and the sessions stay released in the expert's queue. On an approved plan, a released session left for 30 days goes back to the plan (`staleRescheduledHoldWhere`). A paid consultation left parked is cancelled with a full refund 7 days after the park or 48 hours after the old start, whichever is first ([sweeps](./13-cron-jobs-and-background-tasks.md)), with a strike only if the expert started the move.

A whole-booking move is listed by who answers next: the proposer under Waiting, the other side under Needs you ("Answer the new time"). A single plan session being moved leaves its plan under Upcoming.

## 5. Placing a released session

With no proposal to accept, the expert places the time on the allocate page or by auto-schedule.

- Only the released sessions are replaced, on the same booking, so links and history survive. A released session is tentative, `RESCHEDULED` and live; counting `isTentative` alone would count fresh unpaid holds too.
- The new time needs 24 hours' notice without an accepted proposal (409 `NEEDS_ACCEPTANCE`).
- While the expert's own proposal waits, placing other times is refused (409 `PROPOSAL_AWAITING_CLIENT`). After an expert's release with no times on a paid booking, it cannot be placed at all (409 `PROPOSE_TIMES_REQUIRED`); it expires back.
- "Use requested times" is refused, because a released row still holds the time being given up.
- Placing closes every open request on those sessions: `ACCEPTED` if it named no times, `DECLINED` if it named others.
- A second tab is refused when the released rows no longer match what its page counted.

A 1:1 with a confirmed session cannot be allocated at all (409 `ALREADY_ALLOCATED`); only a reschedule moves it. Turning that allocation into a reschedule was rejected: that door asks nobody. Every placement records who made it, and a staff placement writes a `booking.allocate` row in the same transaction.

Changing published hours never moves a booking. Before saving, the settings page lists the bookings the new hours would no longer cover, counts the custom dates a weekly save removes, and links to reschedule or cancel them only after the save.

## 6. Webinars and classes

A sold event is moved by its host at once; learners are told, not asked.

```mermaid
flowchart TD
  accTitle: Moving a sold webinar or class
  accDescr: A webinar or a class series move is refused after two sold moves, otherwise it moves and opens a free leave. A single class session moves once, with no free leave, and buyers may take its share back.
  M{"What moves?"}
  M -->|"webinar or<br/>class series"| T{"Sold, and moved<br/>twice already?"}
  T -->|"yes"| X["409 MOVE_LIMIT_REACHED:<br/>cancel instead"]
  T -->|"no"| V["move, stamp movedAt"]
  V --> F["free leave up to 7 days,<br/>never past the new start"]
  M -->|"chosen class<br/>sessions"| O{"Moved this<br/>way before?"}
  O -->|"yes"| Y["409: cancel and<br/>make it up"]
  O -->|"no"| Z["move, no free leave:<br/>share may be taken back"]
```

|                          | Webinar            | Class series                           | Chosen sessions                       |
| ------------------------ | ------------------ | -------------------------------------- | ------------------------------------- |
| Old and new time         | Over 24 hours away | 24 hours or more; nearer sessions stay | 24 hours or more                      |
| How often                | Twice, once sold   | Twice, once sold                       | Once per session, up to ten at a time |
| Counts towards the limit | Yes                | Yes                                    | No                                    |
| Free leave for the event | Yes                | Yes                                    | No                                    |

In all three:

- Starts are on the half hour. The session keeps its length, number, room and recordings. A move is never a host miss.
- The host and every accepted co-host must be free, and each co-host must have published the time (409 `SCHEDULE_CONFLICT`, `COHOST_OUTSIDE_HOURS`). The host's own hours only warn on the screen.
- A learner who is busy at the new time is told and never blocks the move.
- A class keeps its two-a-day cap. A make-up cannot be moved one session at a time.
- Every seat holder gets one required notice with the old and new times, staged with the move.

An organisation operator picks a webinar's new time only from the expert's published hours. Platform staff get 403 and cancel instead. A removed or suspended expert gets 404 `RETIME_HOST_ONLY` on a webinar and 403 on a series move. Moving chosen sessions of a class with no seat sold is refused in favour of Set times (409 `USE_TIMINGS`); a series move is not refused. A session the series move already moved may still be moved once on its own. The move's notice offers a share back only while the payment holds money and no dispute is open. What a learner may take back is on [leaving and freezes](./27-leaving-removal-and-freezes.md). The `GET` routes answer how many moves are left, and the screens say to cancel when none is.

### Why a missed webinar gets one new date

**Decided** 24 December 2026 by the owner. **Enforced by** `readMissedWebinar()` and `placeNewDate()` (`lib/booking/webinar-new-date.ts`).

Once the host's absence is confirmed, they have 3 days to set one new date through the same `retime` door, at most 14 days after the confirmation. Most buyers would rather have the webinar than the money, and earlier buyers who would not may leave with a full refund until it starts. The missed session is kept as `CANCELLED` and a new one takes its number, so it can be sold again; marking it `RESCHEDULED` was rejected, because earnings and cancels read that as a session still owed. It is not one of the two moves, though moving the new date later is. With no new date, or a second absence, [everyone is refunded](./08-cancellation-flow.md). A webinar cut short or lost to an outage gets no new date.

**Example.** Hannah's absence is confirmed on Monday 11 January 2027 at 12:00 IST. She has until Thursday 14 January at 12:00 to set a start no later than 25 January.

## 7. Adding a session

A host of a sold class or mentorship may add free sessions, one for every four sold, rounded up. They change no refund or earning: see [extra sessions](./28-extra-sessions.md).

## 8. One move, start to end

Priya paid ₹1,000.00 (100,000 paise) for Hannah's consultation on Thursday 14 January 2027, 18:00 to 19:00 IST.

| When              | What happens                 | Stored afterwards                                                          |
| ----------------- | ---------------------------- | -------------------------------------------------------------------------- |
| Tue 12 Jan, 10:00 | Hannah proposes Friday 11:00 | Session released, consultation `PENDING`, answer due Wednesday 18:00       |
| Tue 12 Jan, 20:00 | Priya accepts                | Friday 11:00 confirmed on the same booking, `APPROVED`, request `ACCEPTED` |

Priya's payment is still ₹1,000.00, and Hannah has used one of her two moves for this session.

- **Silence** until Wednesday 18:00 restores Thursday and costs Hannah no move.
- **Priya** proposing Friday on Tuesday, with Hannah free, would confirm at once.

## 9. Decisions

### Why a released session keeps its row and time

**Enforced by** the release writing only a status and a flag, so a restore flips two values back. Deleting the row was rejected: it loses the time to restore to.

### Why an expert's move needs the learner's yes

**Decided** 14 November 2026 by the owner. **Enforced by** `resolveConsumedPreferenceRequests()` and an expert picker that offers no "Any time works". Only telling the learner, with or without a free exit, was rejected.

**Example.** Hannah releases Priya's paid session with no time, then tries to place it herself: 409 `PROPOSE_TIMES_REQUIRED`.

### Why a move inside 24 hours is agreed, not refused

**Decided** 14 November 2026 by the owner. **Enforced by** `needsOtherSideAcceptance()`, checked again in the confirming transaction, so a lock wait cannot carry a move inside 24 hours unaccepted.

| Considered                                     | Why not                                  |
| ---------------------------------------------- | ---------------------------------------- |
| Refuse everything inside 24 hours              | An agreed emergency move goes to support |
| Agreed moves plus one free expert move a month | Not chosen                               |
| Let an unanswered proposal lapse at the start  | It keeps the early join window closed    |

**Example.** At 09:00 Priya asks to move tonight's 18:00 to Saturday. It happens only if Hannah accepts by 17:45.

### Why an expert may drop one plan session

**Decided** 12 December 2026 by the owner. **Enforced by** `dropSessionToPlan()` and CHECK `mentorship_sessions_dropped_by_expert_range`.

An expert who could not make one session could only propose another time, cancel the whole plan or not show up. A drop returns the session to the plan and moves the plan end 7 days, at most twice per plan, so a paid plan cannot be stretched for months. Inside 24 hours it is a strike, so short notice stays costly. The door is on [cancellation](./08-cancellation-flow.md).

### Why a sold webinar or series moves only twice

**Decided** 23 December 2026 by the owner. **Enforced by** `claimEventMove()`, which counts the history rows carrying `SOLD_MOVE_REASON` by their instant, so eight sessions moved together count once. Changing that text would reset every count.

Each move reopens a full refund for every buyer, and without a limit a host could move for ever. Only moves made while a learner holds a confirmed seat count, and none made before the limit, and a move to the time the event already has is refused, so a repeat cannot use one up. In the same decision the host's own hours stopped blocking any move; a co-host's still do.

**Example.** Hannah has moved her sold webinar on two days. A third move answers 409, and she cancels, refunding everyone.

### Why one session of a sold class can move on its own

**Decided** 22 December 2026 by the owner. **Enforced by** `moveClassSessions()`; the move is that session's history row, which carries the old start.

A class that shifts from Tuesday to Wednesday once should not have to re-pattern the series or count a miss. Only that session's share may be taken back, under the session's own refund key, so no number is refunded twice.

| Considered                      | Why not                                                     |
| ------------------------------- | ----------------------------------------------------------- |
| Open the whole-class free leave | One changed date would let every learner leave, refunded    |
| Wait until learners accept      | The host decides, and an absent learner gets the share back |
| A column that records the move  | The history row already has the session and both instants   |

**Example.** Hannah moves session 5 by a day. Priya, who bought before, may take back that session's price and keep the rest.

## Where in code

- `app/api/appointments/[appointmentId]/{reschedule,retime,retime-series,move-sessions}/`, `app/api/staff/appointments/[appointmentId]/reschedule/route.ts`
- `lib/booking/{reschedule-proposals,reschedule-caps,reschedule-restore,reschedule-respond,reschedule-withdraw}.ts`
- `lib/booking/{reschedule-auto-confirm,reschedule-lapse,trial-reschedule,released-sessions,lead-time}.ts`
- `lib/booking/{event-retime,class-retime,class-move,class-session-move,event-move-limit,webinar-new-date}.ts`, `lib/booking/allocation/preference.ts`
- `scripts/appointments/expire-reschedule-proposals.ts`, `lib/booking/parked-consultation-sweep.ts`
- Tests: `__tests__/db/booking/reschedule-lifecycle.db.test.ts`, `__tests__/booking/event-move-limit.test.ts`

## Deprecated & Superseded Approaches

- Webinars and classes moved through `reschedule`, or re-planned by Set times after a sale.
- Every 1:1 move inside 24 hours refused.
- The proposal closed in a second transaction, an unknown origin restored to `APPROVED`, an expired proposal left released, and a decline that reported success but did not save.
- Reschedules detected by counting tentative rows.
- An expert cap per booking, which let a long plan's expert move only two sessions ever.
- Every open move listed as a request, and only the initiator able to withdraw.
- A re-plan that deleted the booking row and gave it a new id.
- Unlimited moves of a sold event, and the host's own hours blocking a one-session move.
