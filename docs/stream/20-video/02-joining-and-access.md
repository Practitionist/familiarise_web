---
title: Joining a room
type: explanation
audience: engineers who change who may enter a video room, when, and what they see if they may not
status: live
last-reviewed: 2026-12-26
---

# Joining a room

Who may enter a video room, when, and what a person sees if they may not. How the room was made and what each call role may do is on [rooms and calls](01-rooms-and-calls.md).

## When a room is open

The window is the same for every kind of booking: **from 15 minutes before the start until 30 minutes after the room end**. The room end is the booked end (`AppointmentOccurrence.endsAt`) plus any extension (`Meeting.extendedSeconds`, `resolveRoomEndsAt`). Past the window the room still opens while Stream reports people in a call that has not ended.

| Time, for a session 10:00 to 11:00 IST | What a join gets                               |
| -------------------------------------- | ---------------------------------------------- |
| before 09:45                           | `403 TOO_EARLY`, with the start time           |
| 09:45 to 11:30                         | admitted, if the person passes the check below |
| after 11:30, people still in the call  | admitted                                       |
| after 11:30, nobody in the call        | `403 SESSION_ENDED`                            |

Dashboard and calendar Join buttons use the booked end, since their 30 minutes already cover a 15 minute extension.

The constants are `LEARNER_JOIN_WINDOW_MS`, `EXPERT_JOIN_WINDOW_MS` and `REJOIN_GRACE_MS` in `lib/appointments/occurrences.ts`. A tentative, cancelled or moved session is refused at any time, and a room whose [end reason](03-ending-reopening-and-attendance.md#end-reasons-the-decision-table) does not allow a rejoin answers `SESSION_ENDED` to everyone.

## Who is admitted

One function answers for the join route and every other room route: `resolveMeetingAccess` (`lib/meetings/access.ts`). It reads the database each time and never trusts a role the browser sends.

```mermaid
flowchart TB
  accTitle: Admission to a room
  accDescr: The session's expert is admitted as host, an accepted collaborator by their role, and a person with a seat as a participant. Each then passes the booking, consent and time checks.
  U["Signed-in person<br/>asks for a meeting"]
  E{"Session or plan<br/>expert, may host?"}
  C{"Accepted webinar<br/>or class collaborator?"}
  S{"Holds a<br/>learner seat?"}
  N["403 not authorized"]
  H["Host"]
  P["Co-presenter:<br/>host<br/>Others: participant"]
  L["Participant"]
  G{"Booking, consent,<br/>time and end rules"}
  OK["Admitted"]
  R["403 with a code"]
  U --> E
  E -->|"yes"| H
  E -->|"no"| C
  C -->|"yes, may host"| P
  C -->|"no"| S
  S -->|"yes"| L
  S -->|"no"| N
  H --> G
  P --> G
  L --> G
  G -->|"all pass"| OK
  G -->|"one fails"| R
```

| Check, in this order                            | Refusal                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| The meeting exists                              | `404`                                                                     |
| Booking confirmed or completed, and not deleted | "This session is not confirmed yet" or "This booking is no longer active" |
| `STREAM_DATA_PROCESSING` consent                | `CONSENT_REQUIRED`                                                        |
| The session is live and the time fits           | `TOO_EARLY`, `SESSION_ENDED` (with `canReopen` for a host)                |

"May host" is `mayHostSession`: on an organisation's plan the expert must still be active there, and a suspended collaborator is refused. An expert's own row on a 1:1 booking is never a learner's seat. Platform staff and admins are not admitted to a room.

For an extra session the rules are read from its class or mentorship: its seats, its team and its plan.

### The seat

A 1:1 seat needs only be live (`HELD`, `CONFIRMED` or `ATTENDED`), because the booking's own status is checked too. A webinar or class room has no per-buyer booking status, so its seat must hold a **fulfilled entitlement** (`paidParticipant`, `lib/booking/participants.ts`):

| Seat status             | Admitted when                                                                                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONFIRMED`, `ATTENDED` | the seat has no payment, or its payment is `SUCCEEDED`                                                                                                                       |
| `HELD`                  | its payment is `SUCCEEDED`, owes no refund, has no pending or settled refund, and its description carries none of the settle-elsewhere markers of `notSettledElsewhereWhere` |
| `CANCELLED`, `REFUNDED` | never                                                                                                                                                                        |

A collaborator's own participant row is history and opens nothing. A webinar or class seat whose payment is under a bank dispute is suspended until the bank decides; the session goes on for every other seat.

A class session the seat got back in full, or is owed, is closed to it: "This session was refunded to you, so its room is closed for you. Your other sessions are not affected." The answer is by session number (`readSessionsReturnedToSeats`, `lib/booking/session-number-refunds.ts`), the one every refund door reads, so the make-up's room is closed too, whether the learner gave the session up, a make-up was skipped or never came, a platform problem or staff refunded it, or the host [ended the class early](../../booking/08-cancellation-flow.md#a-class-its-host-ends-early). The seat is also left out when paid seats are added to open calls (`addSeatHoldersToOpenCalls`). These leave the room open: a part returned, a refund that failed at the bank, and a session returned in credit, whose refund names no session. The host, co-hosts and the class's extra sessions are not affected. Pinned in `__tests__/db/stream/refunded-session-room.db.test.ts`.

**Example.** A learner takes ₹1,000.00 back for session 3 of eight. The make-up's room refuses them, and sessions 4 to 8 admit them as before.

**Example.** A buyer is charged ₹99.99 for a ₹100.00 seat and the automatic refund call fails. The payment reads `SUCCEEDED` with the description `Auto-refund pending: …`, and the seat stays out of the room until the booking is recovered.

The same seat rule decides who keeps a class's recordings ([who may watch](../30-recordings/03-who-may-watch.md)).

### Why a group seat needs a fulfilled entitlement

**Decided** 2 November 2026 by the owner. **Enforced by** `paidParticipant`, in the one query that reads the seat. Its cases are pinned in `__tests__/booking/paid-participant.test.ts`.

`SUCCEEDED` says the gateway took money, not that the money bought a seat: a capture refused for a wrong amount, a released hold or a full event is still `SUCCEEDED`. Seat status alone is not enough either, because a confirmed seat can point at a failed payment in inconsistent data.

The two arms differ on purpose. A confirmed seat ignores refund-owed markers, because a platform incident refunds one session of a class and the seat must keep opening the rest; that one session is refused by its number, above. It also ignores the manual-recovery marker, since an admin who recovers a booking confirms the seat. A confirmed seat with no payment is admitted, because re-seated learners and free seats have none. A held seat is admitted only for a capture that is still being applied.

| Considered                                                    | Why not                                                                                                                                                               |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A database trigger that `CONFIRMED` implies a settled payment | A `CHECK` cannot read a second table, so it needs triggers on both, and every production writer already keeps it true. The gate costs nothing and covers bad data too |

**Look again when** a writer needs the database to enforce it.

### Why the access check hands back what it read

**Decided** 13 August 2026. **Enforced by** the discriminated union `MeetingAccess` in `lib/meetings/access.ts`.

The check must load the meeting, the session and the plan to decide. Returning them means callers do not load the same row twice, and a union makes "present only when the meeting exists" something the compiler checks. A separate loader and optional fields with `!` assertions were the rejected shapes.

## What the join does

`POST /api/meetings/[meetingId]/join` runs the shared guard (sign-in, 10 a minute for each person, Stream configured, the access check), then:

1. Writes the person at Stream (`upsertUsersToStream`).
2. Adds them to the call under their [call role](01-rooms-and-calls.md#what-each-person-may-do). In a group room it asks Stream for their current role first and skips the write if it is already right, because a membership write is broadcast to the whole room.
3. Keeps a voice silent while a recording they have not allowed is running (`settleVoice`, [consent and control](../30-recordings/01-consent-and-control.md)).
4. Reads the seat or team place again, because a cancel or refund that committed meanwhile found nothing to remove.

| Refusal                                                                | When                                                              |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `409 ROOM_NOT_PROVISIONED`                                             | Stream says the call does not exist                               |
| `403 BOOKING_ENDED`, `403 COLLABORATION_ENDED`                         | the seat or place ended while the join ran                        |
| `503 SEAT_UNVERIFIED` (not for a host), `503 COLLABORATION_UNVERIFIED` | the re-read failed; an unread check never admits                  |
| `503`                                                                  | Stream is down, its circuit breaker is open, or it answered `429` |
| `500`                                                                  | anything else                                                     |

The route never creates a call. It answers `callType`, `callId` and `role`.

The sequence below shows the three cases a person meets most.

```mermaid
sequenceDiagram
  accTitle: A join, a missing room and an outage
  accDescr: A join that is too early is refused. A missing room is provisioned once by the browser and joined again. An outage is retried with backoff.
  participant B as Browser
  participant J as Join route
  participant S as Stream
  B->>J: join before the window
  J-->>B: 403 TOO_EARLY, start time
  B->>J: join inside the window
  J->>S: add member
  S-->>J: no such call
  J-->>B: 409 ROOM_NOT_PROVISIONED
  B->>B: provision the room once
  B->>J: join again
  J->>S: add member
  alt Stream down
    J-->>B: 503
    B->>B: retry with backoff, up to 4 times
  else added
    J-->>B: call id and role
  end
```

### When the room is missing

On `409 ROOM_NOT_PROVISIONED`, or a `404` for a link of the form `occurrence-<sessionId>`, the browser calls `provisionAppointmentMeeting` and joins once more (`useGetCallById`). The first refusal of a meeting is logged; a second within two minutes means the heal did not work and is reported to Sentry, at most once a meeting.

## What a person sees

A typed refusal (`401`, `403` or `404`) is a **verdict** and shows the gate card. Anything else is a **failure** and can be retried.

| Verdict            | The gate card (`MeetingLobbyGateCard`)                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TOO_EARLY`        | the start in the viewer's zone and a countdown to 15 minutes before it, then an automatic retry, three times at most, five seconds apart. The browser's clock may run ahead of the server's. After that, **Check again** |
| `SESSION_ENDED`    | "This session has ended", with **Reopen the room** for a host while `canReopen` is true ([reopening](03-ending-reopening-and-attendance.md#reopening-a-room))                                                            |
| `CONSENT_REQUIRED` | its own page, "We need your yes for live video", whose **Agree and continue** records consent and joins again                                                                                                            |
| any other refusal  | "We can't let you in" with the server's message, **Use another account** and **Get help**                                                                                                                                |

### When the join fails

`classifyJoinFailure` (`app/meetings/[id]/join-failure.ts`) sorts each error into one of four faces (`JoinFailureCard`):

| Kind                   | What causes it                                                                                                                                      | Retry                                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `provider_unavailable` | status `429` or `502` and above, a network failure, the video client not arriving within 45 seconds, or a media server error other than a full room | automatic, up to 4 times, delay `min(2 s × 2ⁿ, 30 s)` scaled by 50 to 100 %; **Try now** restarts the budget |
| `room_full`            | Stream's participant limit (`CALL_PARTICIPANT_LIMIT_REACHED`, or a message naming it)                                                               | **Try again** only                                                                                           |
| `maintenance`          | our own reduced-service mode refusing the join (`503` with `phase: "DEGRADED"`)                                                                     | **Try again** only                                                                                           |
| `unknown`              | anything else, including a `500` and a room that could not be healed                                                                                | **Try again** only                                                                                           |

The failure card stays up while a retry runs. An outage is logged as a warning, so automatic retries do not spend Sentry quota. The server has no "room is full" refusal: the participant limit is only checked when the browser connects to Stream's media server.

The lobby classifies a failed `call.join()` with the same function and shows the card in place of the Join button.

### The lobby

- **A webinar or class viewer** cannot publish until brought on stage, so the lobby opens no microphone, hides the microphone and camera controls and says they will join to listen and watch. A host or speaker kept silent by a running recording gets the same lobby, which tells them to allow recording to be heard.
- **If the call ends while someone waits,** the Join button gives way to "This room has closed" (`LobbyEndedPanel`). The page runs the join once for that call, and the server's answer decides. It offers **Check again** and, to a host, **Reopen the room**.
- **A connection that dies for good** says so in place of the picture, with **Join again**, which runs the join route again with a new call handle and restores the microphone and camera as they were. **Leave** is always offered, so a person is never stuck. Every page that refuses or ends a session links to a named dashboard page, so it works when the room was opened from an email.

## Where in code

- `app/api/meetings/[meetingId]/join/route.ts`, `validate-access/route.ts`
- `lib/meetings/access.ts`, `route-guard.ts`, `duration-cap.ts`
- `lib/appointments/occurrences.ts`, `lib/booking/participants.ts`
- `app/meetings/[id]/hooks/useGetCallById.ts`, `app/meetings/[id]/join-failure.ts`, `app/meetings/[id]/components/MeetingLobbyGateCard.tsx`, `JoinFailureCard.tsx`, `LobbyEndedPanel.tsx`, `ConnectionStateScreen.tsx`

## Deprecated & Superseded Approaches

- A browser creating or querying calls itself, which could mint a call before the access check.
- Group admission on seat status alone, or on any `SUCCEEDED` payment beside a held seat.
- One "Meeting Error" screen for every failure, and unbounded retries after `TOO_EARLY`.
- Different join windows for each kind of booking.
