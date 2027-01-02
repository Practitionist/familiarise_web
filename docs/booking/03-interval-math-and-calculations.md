---
title: From published hours to bookable times
type: explanation
audience: engineers changing availability, the grid, or any count of sessions
status: live
last-reviewed: 2026-12-24
---

# From published hours to bookable times

How do an expert's published hours become times that a learner can book? Published rows are turned into instants, cut into half hours, marked with what is already taken, and then grouped into windows of the session's length. The validator checks the same rows again when something is written, so the screen offers only what a write will accept.

| Word    | Meaning                                                                                |
| ------- | -------------------------------------------------------------------------------------- |
| Row     | One published stretch of hours (weekly or custom)                                      |
| Atom    | A 30-minute step on the half hour. Locks and arithmetic count atoms                    |
| Window  | As many atoms in a row as the session is long                                          |
| Session | One `AppointmentOccurrence` row with a start and an end. One booked session is one row |

## 1. What an expert publishes

An expert is on one of two schedule types (`ExpertProfile.scheduleType`), and only that type's rows are read.

| Type   | A row means                                                                                         | Stored in                  |
| ------ | --------------------------------------------------------------------------------------------------- | -------------------------- |
| Weekly | A local day and time, every week, in one IANA zone ([time zones](./19-dst-and-timezone-posture.md)) | `AvailabilityWindowWeekly` |
| Custom | One absolute range, which may span days                                                             | `AvailabilityWindowCustom` |

Every save is checked by one contract (`lib/scheduling/availability-contract.ts`): a row is 30 minutes to 12 hours, starts and ends on the hour or half hour, overlaps no other, has not already ended, and the set is not empty. A zone whose offset is not a multiple of 30 minutes (Asia/Kathmandu) cannot publish weekly hours. Rows that touch are merged into one on save, up to the 12-hour row bound. The rules of each save path are in [the availability contract](../onboarding/03-availability-contract.md).

**A row is not a boundary.** A time is bookable when every one of its atoms lies inside some row of the expert's (`findUncoveredAtom()`). So a two-hour plan fits a two-hour block made of two rows. A soft-deleted expert publishes nothing.

## 2. From rows to what a learner sees

Look for the two places time is removed: what is taken, and what the reader may not book.

```mermaid
flowchart LR
  accTitle: Rows to cells to windows
  accDescr: Weekly rows are projected into instants and custom rows are clipped to the range. The server cuts them into half-hour cells and marks each with what is taken and why it cannot be booked. The browser groups free cells into windows of the session length.
  W["Weekly rows"] -->|"one local date<br/>at a time"| I["Instants"]
  C["Custom rows"] -->|"clipped to<br/>the range"| I
  I -->|"server: cut on the<br/>UTC half hour"| A["30-minute cells"]
  O["Sessions and<br/>live holds"] -->|"overlap"| A
  A --> F["Status and<br/>flags per cell"]
  F -->|"browser: group by<br/>session length"| P["Windows offered"]
```

The server answers from `GET /api/scheduling/availability-with-allocation/[expertId]`. A range wider than 32 days is refused (400 `WINDOW_TOO_WIDE`). The browser builds its windows with `windowsForDay()` (`lib/scheduling/booking-windows.ts`). A window is offered only when every atom under it is wholly free, not too soon or too far ahead, inside every co-host's hours and under any plan limit (`isBookableWindow()`).

| Cell flag or status                             | Meaning                                                                                             |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `available`, `partially-booked`, `fully-booked` | How much of the cell live sessions and holds cover. A partly booked cell is refused by every writer |
| `tooSoon`                                       | Starts at or before now plus the purpose's lead ([the overview](./00-architecture-decisions.md))    |
| `beyondHorizon`                                 | A 1:1 start more than 90 days ahead                                                                 |
| `limitReached`                                  | A mentorship's plan limit leaves no room                                                            |
| `outsideCoHostHours`                            | A co-host of this webinar or class has not published the half hour                                  |
| `outsidePublishedHours`                         | A session of the expert's own that no row covers now. Only for a viewer who may see details         |
| `onHold`                                        | Held for an unconfirmed booking. Only for a viewer who may see details                              |

A booked time stays painted even if the row behind it was edited away. Another party's busy time (a learner's or a co-host's) shows as busy with no title or name.

**Who else is busy.** The same occupancy definition is used by the grid and every writer (`OCCUPYING_OCCURRENCE_WHERE`, `isOccupiedByLiveAppointment()`), so a lapsed unpaid hold frees its time at once. Names and titles go only to the expert and platform staff (`includeAppointmentDetails`); an organisation operator gets the busy times without them.

### Merging and alignment

Cells always start on the absolute UTC half hour, whatever the viewer's zone, and each is filed under the viewer's day on which it starts. Where the browser joins cells into longer runs, it joins only cells that are exactly adjacent (`mergeConsecutiveSlots()`). A tolerance would offer a time whose seam no row publishes, and checkout would refuse what the screen showed.

**Example.** Hannah (Asia/Kolkata) publishes Monday 10:00 to 11:00 and 11:00 to 12:00. On Monday 11 January 2027 the server marks the cells 10:00, 10:30, 11:00 and 11:30 IST free. A 2-hour session fits from 10:00. If Charlotte's session covers 10:30 to 11:00, no 2-hour time is offered that day.

## 3. Sessions

A booking stores one `AppointmentOccurrence` per session, with `startsAt`, `endsAt`, an `ordinal` and a completion status. Its length is rounded up to whole atoms when it is built (`buildOccurrence()`), and locks and the validator count those atoms. A row that is deleted, `CANCELLED` or `RESCHEDULED` holds nothing (`isDeadOccurrence()`).

Because a session is one row, everything about a session hangs off that row:

- **Room.** The Stream call id is `occurrence-<occurrenceId>` (`lib/stream/call-cid.ts`). A rebuilt room adds a suffix.
- **Join.** The button opens 15 minutes before the start and stays usable until 30 minutes after the end. A tentative or dead row can never be joined, and a host who closes the room ends it early. The surface also needs the booking to be `APPROVED` or `SCHEDULED`: an unpaid or closed booking has no Join, and a surface that cannot join shows a label, never a dead button. The server's own check is on [rooms and calls](../stream/20-video/01-rooms-and-calls.md).

`NEXT_PUBLIC_ENABLE_DEV_TOOLS` adds a separate "Join (Dev)" button for local work. It is off unless set, and it never changes the real Join.

## 4. Counting sessions and limits

Every daily and weekly limit buckets instants in the event's scheduling time zone (default Asia/Kolkata), with `ScheduleCalculationService.dayKey()` and `weekKey()`. The browser, the validator and the allocator share the keys, so they cannot disagree ([ADR B9](./00-architecture-decisions.md)).

- **A pick across local midnight is one session**, counted once on the day it starts (`sessionDayKeys()`).
- **A week starts on Sunday.** A period from Friday 1 to Thursday 28 January 2027 spans five calendar weeks, not four. Calendar weeks size a period only when the plan gives no session total. A mentorship's weekly limit is its own plan week, counted from the plan start ([plans and classes](./16-recurring-events-journey.md)).
- **Required atoms** for a session are its length divided by 30 minutes, rounded up. For a plan or class it is the sessions owed times that.
- **A duration is checked before any arithmetic** (`validateDuration()`): 30 minutes to 24 hours, positive and finite. A longer one throws.
- **The browser counts whole sessions, not atoms**, and picking the first atom of a session selects the rest when they are free.
- **A consultation or webinar must be one consecutive block** of its exact length (within a one-second tolerance), and may cross midnight. The other rules per type are in [the detailed design](./01-architecture.md#7-what-the-validator-checks).

## 5. Projecting weekly and custom rows

`weeklyRowIntervalsInRange()` (`utils/schedule/weekly-projection.ts`) is the only weekly projection. The grid, the allocator, checkout, trials, the validator and the co-host filter all go through it, and it has no fallback. A row whose local columns are missing is refused and reported once. Daylight-saving rules are in [time zones](./19-dst-and-timezone-posture.md).

The allocator walks a period one day at a time, so it cuts a custom row into one slice per calendar day of the plan's scheduling zone (`customRowDaySlices()`), with each cut rounded up to the UTC half hour. A row that began before the period still offers its tail. A Friday 18:00 to Monday 10:00 row therefore offers Friday evening, both weekend days and Monday morning. A candidate block may still span a cut, because it is checked against the merged availability. Each row yields at most 50 candidate starts (`MAX_CANDIDATE_STARTS_PER_ROW`). The search's order is [earliest-fit](./23-allocator-objective-earliest-fit.md).

## 6. Switching between Weekly and Custom hours

Narrowing or removing hours is never refused because of a booking. Existing sessions keep their times, and the save answers with `uncoveredUpcoming`, the upcoming sessions now outside the hours (`lib/scheduling/uncovered-upcoming.ts`). Locking such hours was rejected, because one stuck booking would freeze the expert's calendar. A save that leaves bookings outside, or removes custom dates, first lists them and asks for confirmation (`AvailabilitySaveConfirm.tsx`). Only a change of type is refused.

Switching deletes every row of the old type, so the settings save refuses while any booking still needs those hours.

```mermaid
flowchart TD
  accTitle: The Weekly or Custom switch
  accDescr: A save that changes the schedule type is refused if the page is stale or a booking still needs the hours. The check runs again inside the transaction, where the type is also compared and swapped, and only then are both tables replaced.
  S["Save with the<br/>other type"] --> D{"Page's hours<br/>still current?"}
  D -->|no| R1["409 AVAILABILITY_CHANGED"]
  D -->|yes| B{"Any booking still<br/>needs the hours?"}
  B -->|yes| R2["400 SCHEDULE_SWITCH_BLOCKED,<br/>says what"]
  B -->|no| T["Serializable write:<br/>re-check, swap the type"]
  T -->|"type changed<br/>in another tab"| R3["409 SCHEDULE_SWITCH_CONFLICT"]
  T --> W["Replace both tables"]
```

| Blocks the switch                                                                                                             | Does not                                             |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| A 1:1 or plan in `PENDING`, `APPROVED` or `APPROVED_PENDING_PAYMENT` with a session ahead, or approved or paid and not placed | One whose sessions are all past, whatever its status |
| A `SCHEDULED` class with a session ahead or none placed                                                                       | A class whose sessions are all past                  |
| A `SCHEDULED` webinar with a session ahead                                                                                    | A past webinar                                       |
| A trial `SCHEDULED` or `AWAITING_PAYMENT`, an open reschedule request, an accepted co-host seat on an event ahead             |                                                      |

**Enforced by** `checkActiveAppointments(id, db, "scheduleSwitch")` (`lib/booking/active-appointments.ts`), as a pre-flight and again inside the transaction. `GET /api/user/experts/[id]/can-switch-schedule` is the owner-only pre-flight the settings page uses. Profile deletion and account erasure ask `hostedBookingsForUser` (`lib/booking/hosted-bookings.ts`): the same function with `"removal"`, which counts open requests, classes, trials and reschedules by status alone, because a delivered booking can still owe money, plus sessions under way, ended ones whose attendance is not settled, and open extra sessions.

### Why only bookings that still need hours block the switch

**Decided** 19 November 2026 by the owner. Counting by status alone was rejected: a consultation delivered last week, not yet marked completed, blocked the switch, and the message called it "pending".

**Example.** Read from the shared database on 19 November 2026, Hannah was told she had 16 pending consultations. Fifteen were approved and paid with every session in the past. She now reads "1 consultation with a session ahead or still to be placed".

**Look again when** a booking can need an expert's hours in a way this list does not count.

## Where in code

- `utils/schedule/weekly-projection.ts`, `utils/scheduling-engine/{intervals,availabilityCoverage,ScheduleCalculationService}.ts`
- `app/api/scheduling/availability-with-allocation/[expertId]/route.ts`, `lib/scheduling/{booking-windows,availability-contract,availability-digest}.ts`
- `lib/appointments/{occurrences,status}.ts`, `lib/stream/call-cid.ts`, `lib/booking/active-appointments.ts`
- `lib/booking/allocation/search/{recurrence,window-walk,constants}.ts`, `app/api/user/experts/[id]/route.ts`

## Deprecated & Superseded Approaches

- A session stored as several half-hour rows, joined back into "runs" by a helper. One row per session replaced both.
- A room keyed to `slot-<id>`, a 10-minute learner join window, and a booking status of `IN_PROGRESS` counting as confirmed.
- Sizing a plan from the calendar weeks between two dates when the plan states its total.
- Cutting a generated block at the viewer's local midnight, and matching a custom row only on its start day.
- Dropping custom rows longer than 24 hours from the grid.
- Blocking the Weekly or Custom switch by status alone, with the words "pending consultations".
