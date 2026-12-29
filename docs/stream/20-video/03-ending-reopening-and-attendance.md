---
title: Ending, reopening and attendance
type: explanation
audience: engineers who change how a session ends, restarts, runs longer, or how attendance is recorded
status: live
last-reviewed: 2026-12-24
---

# Ending, reopening and attendance

How a session ends, how a host starts it again or makes it longer, and how we know who came. The window in which a room can be joined is on [joining](02-joining-and-access.md#when-a-room-is-open).

## Leaving and ending

The room has one red button (`CallExitButton`). A learner who presses it leaves; the room stays open. A host or co-presenter gets two choices: **Leave call**, which drops only their own connection, or **End session for everyone**, which closes the room. With more than 10 minutes left in the slot the menu warns how many remain.

**Why one button:** two red buttons side by side made hosts end a session when they meant to step out, which disconnected paying learners and sealed the room.

### What ending does

`POST /api/meetings/[meetingId]/end` is for a host or co-presenter only (`403 not_host`). It ends the Stream call, then writes the end to `Meeting` **in the same request**, so the dashboard shows the session as over before Stream's webhook arrives.

| Result                                                  | Answer                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------- |
| stamped                                                 | `200 { ended: true, callId }`                                               |
| another end landed first (often this end's own webhook) | `200`, same shape                                                           |
| no `Meeting` for the call                               | `404 MEETING_NOT_FOUND`                                                     |
| Stream circuit breaker open                             | `503`                                                                       |
| the database write failed                               | `500`, so the host is not told it worked; the webhook still records the end |

The button waits at most 10 seconds for the route. If that fails or times out, the host still leaves, sees "Could not close room cleanly", and the room closes later.

A later call on a room that is already sealed never reaches the stamp: the access check refuses it with `403 SESSION_ENDED`. `callId` is the id that now stands for the room.

**Before the start time, an end is a device check.** It is stored as `ENDED_EARLY`, the row moves to a new call id, and the session stays scheduled. Both sides still see **Join**, and the next provisioning creates a clean call and clears the end.

### How two ends are settled

Several writers can end one room: the end route, the `call.ended` and `call.session_ended` webhooks, the maintenance drain, the organisation jobs and the orphan sweep. The end route and the two webhooks follow one set of rules (`lib/stream/session-handlers.ts`), with a conditional write on the call id and the end they read, decided again once if it missed:

- A **deliberate** end (a person or operations closed the room) is never replaced.
- A deliberate end replaces a non-deliberate one, even with an earlier time.
- A sealed, non-deliberate end such as `STREAM_ENDED` is replaced only by a deliberate one.
- Between two other non-deliberate ends, the later time wins.
- A non-deliberate end never stamps over a join that is newer than it (`Meeting.lastJoinedAt`).

**Example.** A room times out at 10:20 IST (`SESSION_TIMEOUT`). The host's end, stamped 10:15, is delivered late. It is deliberate, so the room reads `CALL_ENDED` at 10:15, and it cannot be rejoined.

### End reasons: the decision table

Every end has a reason, the Prisma enum `MeetingEndReason`, so the database refuses any other value. It is stored as a lowercase label (`call_ended`); a raw SQL read is mapped back with `endReasonFromStored`. `END_REASON_POLICY` (`lib/meetings/end-reasons.ts`) answers four questions for each:

| Reason                  | Deliberate | Join again | Host may reopen | Money        | Written by                                            |
| ----------------------- | ---------- | ---------- | --------------- | ------------ | ----------------------------------------------------- |
| `CALL_ENDED`            | yes        | no         | yes             | a host's end | the end route; `call.ended` for a person or no reason |
| `MAINTENANCE`           | yes        | no         | yes             | an outage    | the maintenance drain                                 |
| `ORG_DEACTIVATED`       | yes        | no         | no              | none         | the organisation wind-down job                        |
| `ORG_DELETED`           | yes        | no         | no              | none         | organisation hard delete                              |
| `SESSION_TIMEOUT`       | no         | yes        | no              | none         | `call.session_ended` (Stream's inactivity timeout)    |
| `ENDED_EARLY`           | no         | yes        | no              | none         | an end before the booked start                        |
| `STREAM_ENDED`          | no         | no         | yes             | none         | `call.ended` with any other Stream reason             |
| `RECONCILED`            | no         | no         | no              | none         | the orphan sweep, from Stream's end time              |
| `RECONCILED_NO_END`     | no         | no         | no              | none         | the orphan sweep, no end at Stream                    |
| `STREAM_NOT_FOUND`      | no         | no         | no              | none         | the orphan sweep, no such call                        |
| `STREAM_NOT_CONFIGURED` | no         | no         | no              | none         | the orphan sweep, no Stream keys                      |

A row that ended with no reason reads as deliberate and reopenable. A stored value outside the list reads as `STREAM_ENDED`. Stream's own reason text is only logged. "Money" is how the outcome classifier reads the end.

```mermaid
stateDiagram-v2
  accTitle: States of a room by how it ended
  accDescr: An open room can end in several ways. Timeouts and early ends can be joined again, host and Stream ends can be reopened by a host, and organisation and reconciled ends are final.
  [*] --> Open
  Open --> TimedOut: SESSION_TIMEOUT
  Open --> Early: ENDED_EARLY
  Open --> HostClosed: CALL_ENDED, MAINTENANCE
  Open --> StreamClosed: STREAM_ENDED
  Open --> Final: ORG or reconciled
  TimedOut --> Open: a join
  Early --> Open: next provisioning
  HostClosed --> Open: host reopens
  StreamClosed --> Open: host reopens
```

A sweep, `reconcile-sessions`, closes rooms that no event closed. Every 30 minutes it takes five meetings whose room end passed more than an hour ago and that have no end, asks Stream about each, leaves those with people still in them, and records the end it finds. Its write is skipped if a join or a new session was recorded while it asked.

## Reopening a room

Stream seals a call that was ended, so reopening gives the session a **new call**. `POST …/reopen` is for the plan owner, the session's host or an accepted presenter (who may still host), with consent, on a session that is not cancelled or moved, until 30 minutes after the room end, and only for a reason that allows it (`409` otherwise). A room that is not ended answers `{ reopened: false }` with its current id.

The order matters. The route creates the new call first (with the same builder as [provisioning](01-rooms-and-calls.md#how-a-room-is-made)) and only then moves the row, with a conditional write on the old call id, the old end time and `attendanceSettledAt` still empty. A Stream failure therefore changes nothing (`503` or `500`). A lost race answers `reopened: false` with the winner's id and leaves the new call unused. A room whose attendance has settled stays closed.

```mermaid
sequenceDiagram
  accTitle: Ending, reopening and a late webhook
  accDescr: The host ends the call, reopens it on a new call id, and late events for the old call either miss the room or still attach their recording to the session.
  participant H as Host
  participant A as Meeting routes
  participant D as Postgres
  participant S as Stream
  H->>A: end for everyone
  A->>S: end occurrence-1
  A->>D: endedAt, CALL_ENDED
  H->>A: reopen
  A->>S: create occurrence-1-r2
  A->>D: move to r2, clear the end
  S-->>A: late call.ended for occurrence-1
  A->>D: no room has that id, nothing changes
  S-->>A: late recording ready for occurrence-1
  A->>D: attach to the session's meeting
```

Look at the two late events: an old end must not close the new room, but an old recording must not be lost. So lookups are deliberately unequal:

| Event                                                                                           | Looks up                                   |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `call.ended`, `call.session_ended`, `call.session_participant_joined`, `call.recording_stopped` | the exact current call id only             |
| `call.recording_started`, `recording_ready`, `recording_failed`                                 | the call id, then the session inside it    |
| `call.stats_report_ready`                                                                       | either (its report belongs to the session) |

**Example.** Hannah ends by mistake at T+12 minutes and presses **Reopen Session Room**. The room moves to `…-r<…>`, Priya's email link still finds it, and the recording from the first call is filed under the same session when Stream finishes it.

## Extending a session

A host or co-presenter may add **15 minutes, free, once per meeting** with `POST …/extend`, offered in the room from five minutes before the booked end. The booked end never moves. The extension lives on `Meeting.extendedSeconds` and `extensionsUsed`, so a reopened room keeps it, and the Stream call is a copy of it.

| Refusal                                | When                                                                                                                                            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `409 SESSION_NOT_EXTENDABLE`           | the meeting ended, or the session is not scheduled or already has an outcome                                                                    |
| `409` with `hasConflictingNextBooking` | something else is booked into the extra minutes for the host, a presenter or, in a 1:1, the learner, or the time is being booked at this moment |
| `409 alreadyExtended`                  | the one extension is used and Stream already has it                                                                                             |
| `409` "couldn't be reserved"           | the host's time could not be held to the new end                                                                                                |
| `503 EXTEND_SYNC_PENDING`              | Postgres has the extension, Stream does not yet; pressing again copies it                                                                       |

The route holds the host's and presenters' slot locks up to the new end, then checks and claims in one transaction. The claim is one conditional write, so two presses cannot add 30 minutes. It then writes the cap, the room times and the participant limits to Stream, outside any transaction. Every value is derived from Postgres, never added to what Stream holds, so a retry converges.

The banner over the room appears five minutes before the booked end with the minutes left, then shows the grace window, and warns in the last two minutes before the room closes. The join window, reopening, the outcome sweep's wait for a live overrun and the orphan sweep read the room end; money, reminders, the outcome verdict and retention read the booked end.

**Example.** At 10:56 IST Hannah extends her 10:00 to 11:00 session with Priya. The room end becomes 11:15 and the cap grows from 105 to 120 minutes. The booked end stays 11:00, so if both leave at 11:00 the session is full length.

### Why the booked end never moves

**Enforced by** `resolveRoomEndsAt`, the one conditional write, and `Meeting.extensionsUsed`.

The booked end is what was sold: the outcome classifier, reminders, earnings and recording retention read it.

| Considered                                      | Why not                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Move `endsAt` and count the extension in Stream | Extending and then leaving on time lost 15 minutes, a reopen reset the counter, and a failed revert let a retry add time again |

The database's overlap guard `occurrence_no_confirmed_overlap` sees only booked ends, so the extra minutes are protected by the check, the slot locks and every later booking's own overlap read (`holdsTimeDuring`), not by a constraint.

## Attendance

No webhook writes attendance. `settleOccurrenceAttendance` (`lib/meetings/settle-attendance.ts`) is the only writer of `MeetingPresence`. It reads Stream's own record, once, after the calls are over, and stores it with `Meeting.attendanceSettledAt`.

```mermaid
sequenceDiagram
  accTitle: Settling attendance or parking it
  accDescr: Six hours after the last activity a caller reads Stream's record. A complete record is stored once. An incomplete one is retried until 72 hours after the booked end and then parked for a person.
  participant C as Caller
  participant S as Stream
  participant D as Postgres
  C->>D: room settled already?
  C->>S: calls, sessions, device stays
  alt record complete
    C->>D: stamp once, replace the rows
  else not complete yet
    C-->>C: store nothing, try later
    Note over C,D: 72 hours after the booked end, park UNVERIFIED
  end
```

- **Not before six hours** past the latest of the room end, the recorded end and the last join, nor while a session ended less than six hours ago.
- **Every call and session.** The current call id plus each call Stream lists for the session (`custom.occurrenceId`), and every device stay of every session.
- **Complete or nothing.** Every session ended and none live; each announced ready (`call.stats_report_ready`) or corroborated by our room-state events (stored in `attendanceCorroboratedSessionIds`); the session the call names listed; the rows equal to Stream's total, none repeated, and at least as many stays and people as its session counts.
- **One winner.** The stamp is a conditional write that also checks the call id, extension, end and sessions it read, so a room that changed meanwhile is judged again.
- **Typed answers.** `read`, `no-session`, `not-final`, `expired`, `unavailable` or `out-of-time`. A failed request is never an empty list.

| Who calls it                                     | When                                                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| the outcome sweep (`auto-complete-appointments`) | every 30 minutes, from an hour after the booked end; a declared incident needs no read; after a rate limit it stops asking for the run |
| the expert no-show detector                      | before it proposes a no-show                                                                                                           |
| the rating gate (`lib/reviews.ts`)               | on demand, when a learner wants to rate                                                                                                |
| operations                                       | from the needs-human queue, until day 80                                                                                               |

Stream keeps the detail for 90 days and then answers `404`. A session it cannot settle is parked `UNVERIFIED` 72 hours after the booked end, with no one blamed, for a person. What the verdict is and who is paid is on [the session state machines](../../booking/18-state-machines.md).

**Example.** Hannah and Priya meet 10:00 to 11:00 IST. Hannah joins at 10:02:10, Priya's connection drops from 10:20:10 to 10:23:12, and both leave just before 11:00. Nothing is read before 17:00 IST (six hours past the room end). The next pass finds one ready session with three device stays and stores them; Priya's two stays merge under the five-minute reconnect grace. Had Stream been unreachable until 72 hours later, the session would have parked instead of being guessed.

### Why Stream's participant record is the only attendance evidence

**Decided** 22 November 2026. **Enforced by** the single writer above and the unique stamp `Meeting.attendanceSettledAt`.

A live copy built from join and leave webhooks was tried. Stream does not promise to deliver them in order or at all: a lost leave stretched a host's presence to the room end, a late join from an old call landed on the new room, and with no rows the sweep once recorded that nobody came. Money follows this record, so a second copy that can disagree with Stream is not kept.

| Considered                            | Why not                                                 |
| ------------------------------------- | ------------------------------------------------------- |
| A webhook mirror, patched from Stream | Every patch added state that could disagree with Stream |

## Where in code

- `app/api/meetings/[meetingId]/end/`, `reopen/`, `extend/`
- `lib/stream/session-handlers.ts`, `call-presence.ts`
- `lib/meetings/end-reasons.ts`, `settle-attendance.ts`, `reconcile-orphaned-sessions.ts`, `duration-cap.ts`
- `lib/booking/session-outcome-sweep.ts`, `lib/booking/host-slot-batch.ts`
- `app/meetings/[id]/components/EndCallButton.tsx`, `useOverrun.ts`

## Deprecated & Superseded Approaches

- A browser ending a call with `call.endCall()`, and an end that returned `200` although the database write failed.
- Moving `AppointmentOccurrence.endsAt` to extend, or reading the extension count from Stream.
- Falling back to the session for end events, and free-text `endedReason` values.
- Attendance written by the join and leave webhooks (`MeetingAttendance`), or closing open presence rows at an end stamp.
