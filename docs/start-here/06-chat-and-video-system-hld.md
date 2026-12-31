---
title: Chat and Video System — High-Level Design
type: explanation
band: index
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# Chat and Video System — High-Level Design

Who may be in a room or a chat, what is true when a vendor is down, and which job repairs it. Postgres is the source of truth and Stream is a projection of it: if the two disagree, Postgres wins and a retry or a job brings Stream back. The one thing Stream owns is message text.

Reference pages are in [docs/stream](../stream/README.md) and the decisions in [the Stream decision records](../stream/18-architecture-decision-records.md). A **CAS** (compare-and-set) is a conditional write whose `WHERE` states the expected prior value, so a late or repeated event changes nothing.

## 1. What the subsystem is for, and what it is not

| In scope                                                                                        | Why it is bounded this way                                                                                                     |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Text-only chat tied to bookings (direct, webinar, class and team channels) and an unread digest | A thread that supports a booking, not a messenger. File uploads are off, so there is no file storage to moderate               |
| 1:1 and group video rooms over WebRTC, up to 200 participants in a webinar or class             | Every attendee can ask a question or be brought on stage                                                                       |
| Recordings copied from Stream into Cloudflare R2, or uploaded by the host                       | Stream keeps its copy for 14 days only                                                                                         |
| Not in scope: HLS broadcast, 4K                                                                 | HLS adds 10 to 30 seconds of delay, which breaks Q&A. Cameras go up to 1080p and shared screens to 1440p; both default to 720p |
| Not in scope: a second recording store, or Stream pushing files into our bucket                 | Supabase caps objects at 50 MB; Stream documents no retry for a failed push, so pulling is the safe direction                  |

## 2. Who owns which fact

| Fact                              | Owner and writer                                                                              | What Stream holds                        |
| --------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Booking, host, sold start and end | `Appointment`, `AppointmentOccurrence`; no session rewrites `endsAt`                          | A copy on the call for the in-room clock |
| Room state and its end            | `Meeting` (`streamCallId`, `endedAt`, `endedReason`): the meeting routes and webhooks, by CAS | The call, sealed once ended              |
| The 15-minute extension           | `Meeting.extendedSeconds`, `extensionsUsed`: the extend route                                 | A mirror of the duration cap             |
| Who may be in a channel or call   | Bookings, seats, collaborators, memberships, read by the server only                          | Member lists and call roles              |
| Attendance and session outcome    | `MeetingPresence` (stored once) and `AppointmentOccurrence.outcome`                           | Participant sessions, which we read once |
| Recordings and their retention    | `Recording`: webhooks, the copy job, the expiry job                                           | A 14-day copy                            |
| Message text and unread counts    | Stream; the platform stores no message text                                                   | Everything                               |

Stream also holds id, display name, avatar and role for each user, built only by `toStreamUser()`. New upserts carry no email address, because every co-member of a channel can see a user's fields; the `stream-sync` job removes it from older users. No Stream call runs inside a Postgres transaction.

## 3. Component map

Look for which side of the webhook arrow writes what.

```mermaid
flowchart LR
  accTitle: Chat and video components
  accDescr: The browser asks server routes for tokens and rooms. Server code calls Stream through a circuit breaker. Stream sends signed webhooks back. Postgres holds the state and the recording pipeline copies files to R2.
  B["Browser: chat and<br/>meeting room"] --> RT["Token and<br/>meeting routes"]
  RT --> SC["Stream clients<br/>and breaker"]
  SC --> ST["Stream Chat<br/>and Video"]
  ST -->|"signed webhooks"| WH["Webhook route"]
  RT --> PG[("Postgres")]
  WH --> PG
  REV["Revocation and<br/>chat reconciler"] --> SC
  REV --> PG
  REC["Recording jobs"] --> PG
  REC --> ST
  REC --> R2["Cloudflare R2"]
  B -->|"media and messages"| ST
```

- **Clients and breaker** (`lib/stream-client.ts`): chat calls time out at 30 s and video at 15 s. A missing channel, a 429 or a billing refusal does not trip the breaker. When it is open, routes answer 503.
- **Tokens** live 3,600 s and the browser reuses one for 50 minutes. They are never minted for a banned or erased user, or one without communication consent.
- **Rooms** are created lazily by the server on the first entitled Join. The browser never creates or ends a call. One session has one `Meeting` and one active call id (`occurrence-<uuid>`, rotated when the host reopens).
- **Chat client**: connects only once a chat screen opens, because Stream bills each person who connects; a dropped socket keeps the chat surface mounted while it reconnects, and an unsent message shows as failed.
- **Video quality**: cameras and recordings follow the staff-edited `PlatformVideoConfig` row (an unreadable row falls back to the defaults), and the shared screen follows the plan. Both are applied when a room is created, reopened or extended.
- **Contract**: the webhook hooks, call-type grants and reminders live in the Stream app, outside the repository. `scripts/stream/ensure*.ts` writes them and a daily read-only drift job compares them.

## 4. State machines

### 4.1 Meeting

There is no status column: the state is read from `endedAt`, `endedReason` and the clock. Look for which ends a plain Join can undo and which need the host.

```mermaid
stateDiagram-v2
  accTitle: Meeting state
  accDescr: A session has no room until the first join. A live room ends in a way that a later join rebuilds, or in a sealed way that only a host reopen or nothing can undo.
  [*] --> NoRoom: session booked
  NoRoom --> Live: first entitled Join
  Live --> Rejoinable: inactivity timeout, or host ends before the start
  Live --> Sealed: host End, maintenance, org drain, Stream ends it, reconciler
  Rejoinable --> Live: next Join rebuilds the room
  Sealed --> Live: host Reopen with a fresh call id
```

The join window opens 15 minutes before the start and closes 30 minutes after the room end, which is the booked end plus any extension. `MeetingEndReason` is an enum, so the database refuses any other value, and `END_REASON_POLICY` answers per reason: a **deliberate** end (`call_ended`, `maintenance`, organisation closure) is never overwritten by a later webhook; the host may reopen only after `call_ended`, `maintenance` or `stream_ended`; `maintenance` counts as a platform outage for money and `call_ended` as the host's own close. The full table is in [rooms and calls](../stream/20-video/01-rooms-and-calls.md).

### 4.2 Recording

```mermaid
stateDiagram-v2
  accTitle: Recording state
  accDescr: A recording arrives ready or failed from Stream, or available when the host uploads it. A ready one is claimed and copied to R2. Expiry, deletion and erasure end it.
  [*] --> READY: recording_ready
  [*] --> FAILED: recording_failed
  [*] --> AVAILABLE: host upload
  FAILED --> READY: a later recording_ready
  READY --> TRANSFERRING: copy job claims it
  TRANSFERRING --> AVAILABLE: size-verified R2 copy
  TRANSFERRING --> READY: copy failed or claim stale
  READY --> EXPIRED: copy lapsed, deleted or declined
  AVAILABLE --> EXPIRED: retention, delete, decline, erasure
  EXPIRED --> [*]
```

Every move is a CAS on the previous status. A copy that finishes after an erasure or delete cannot publish, because publishing requires `TRANSFERRING`. The file pointers are cleared only after R2 and Stream confirm the delete. Retention: 90 days after a 1:1 session or a mentorship ends, 365 days after a webinar or a class's last session; an organisation can shorten it. Detail is in [who may watch a recording](../stream/30-recordings/03-who-may-watch.md) and [the storage and retention decision](../decisions/2026-10-09-recording-storage-retention-visibility.md).

## 5. Joining, extending and recording

Look for the two checks: Postgres decides entry, then Stream is told the role.

```mermaid
sequenceDiagram
  accTitle: Joining a room
  accDescr: The lobby asks the server to create the room if needed, the join route checks the window, seat and consent, writes a call role in Stream, and the browser then mints a token and connects.
  autonumber
  participant B as Browser lobby
  participant S as Server
  participant P as Postgres
  participant V as Stream
  B->>S: press Join
  S->>P: check session, seat, consent
  S->>V: get or create the call
  S->>P: create the Meeting row
  B->>S: POST /api/meetings/[id]/join
  S->>P: resolveMeetingAccess
  alt refused
    S-->>B: 401, 403 or 404, a gate card
  else admitted
    S->>V: upsert user, set call role
    S-->>B: call type and id
    B->>V: connect with a minted token
  end
```

`resolveMeetingAccess()` decides who and when, and `guardMeetingRoute()` handles authentication and rate limit. A webinar or class attendee is admitted on the seat alone, so the seat must hold a fulfilled entitlement: paid, not refunded, not settled elsewhere. In a group room a learner is a view-only `viewer` and publishes only while a host has them on stage; a rejoin with the right role skips the membership write, which Stream would broadcast to the whole room.

**Ending and reopening.** Stream is told first and Postgres second. If Stream fails the route changes nothing; if the Postgres stamp fails, the `call.ended` webhook or the reconciler writes it. A reopen creates the new call first and rotates `streamCallId` by CAS, so a losing reopen leaves an unused call.

**Extension.** From 5 minutes before the booked end the host may add 15 minutes, once, if nothing is booked into that time (else 409 `SESSION_NOT_EXTENDABLE`). The booked end never moves, so leaving on time is never counted as cutting short. If Stream cannot be told, the answer is 503 `EXTEND_SYNC_PENDING` and a retry only re-mirrors. The overlap constraint sees booked ends only, so this route's conflict check is the only guard.

**Recording consent** is opt-in and a missing answer means no. A 1:1 needs a yes from every learner; a host or anyone else who can be heard is waited for only while in the room, and silenced until they say yes. If the app cannot confirm that everyone agreed, it stops the recording and owes the stop until Stream confirms it. A 1:1 learner's no, at or before a recording's end, discards that recording ([recording storage](../stream/30-recordings/02-storage-and-retention.md)).

## 6. Access: taking someone out

Entry is decided at join time. Leaving is the hard part, because Stream keeps a member until told otherwise. Look for the intent being committed before any Stream call.

```mermaid
sequenceDiagram
  accTitle: Revoking access
  accDescr: The cancel commits the seat end and an outbox row together, tries the removal within eight seconds, leaves failures to a half-hourly sweep, and a chat reconciler converges membership every 90 minutes.
  autonumber
  participant C as Cancel route
  participant P as Postgres
  participant V as Stream
  participant S as Retry sweep
  participant R as Chat reconciler
  C->>P: one commit: seat ended and outbox row
  C->>V: remove from channels, DMs and rooms
  alt Stream refuses or time runs out
    S->>P: pick due rows every 30 min
    S->>V: recheck eligibility, then remove
    S->>P: SENT, or RETRY with backoff
  end
  R->>P: desired members from Postgres
  R->>V: set members and read-only state
```

- A direct message stays if another booking between the same two people still justifies it. Staff are never removed.
- After writing a membership, `/join`, seat adds and room setup re-check the seat, so a grant racing a cancel cannot restore access. If that re-check cannot be read, a non-host gets 503 `SEAT_UNVERIFIED`.
- The waits between tries are 1 min, 5 min, 30 min, 2 h and 8 h. Six attempts give up as `DEAD_LETTER` with one Sentry error, except rows that would leave someone access they lost (seat, refund, erasure, collaborator, conduct block, recording stop), which then retry daily.
- A conduct removal blocks the person from the booking's rooms until it is overturned.
- **The reconciler** (`reconcile-chat-channels`, 30 channels a run) owns chat membership, read-only state (14 days after a one-off session, 30 after a mentorship or group seat, 7 for an event or team chat) and deletion (180 days, never while a message is younger). It refuses an audit that would remove more than half a channel's people. See [channel lifecycle](../stream/10-chat/02-channel-lifecycle.md).
- The browser takes no part in revocation.

## 7. Webhooks: durable receipt, then work

Stream gives a delivery about six seconds and may then drop it, which a cold instance cannot always beat. So the route does only what must be synchronous:

1. It checks headers, API key, body size and the HMAC signature.
2. It acknowledges and ignores a delivery older than 10 minutes or more than 2 minutes in the future.
3. It writes one `WebhookEvent` receipt; the unique `eventId` is the duplicate check. Stored payloads keep only the fields the handlers read. A failed write answers 503 so Stream retries.
4. It answers, then processes the event after the response.

A process that dies after step 3 leaves the row unprocessed; `sweep-stuck-webhook-events` reclaims receipts idle for more than 5 minutes, at most 5 times each. The handled events are listed once in `lib/stream/webhook-events.ts`: the four recording events, `call.ended`, `call.session_ended`, `call.session_participant_joined` (it reopens a room that resumed after a timeout), `call.stats_report_ready` and the unread reminder. Events for call types other than `default` are ignored. **No webhook writes attendance.**

The unread reminder becomes one digest per user per 30-minute window, naming people and session dates, never message text (unique `IdempotencyRecord`).

## 8. Attendance, outcomes and the Stream witness

Attendance is Stream's own settled record of the call, read once by `settleOccurrenceAttendance()` and stored once. The outcome sweep looks from an hour after the booked end, but reads nothing until **six hours** after the room's last activity, to let late data arrive. It accepts an answer only when every session has ended, is announced ready or corroborated, and the counts match exactly. Otherwise it stores nothing and retries. After 72 hours past the booked end it parks the session `UNVERIFIED` for ops, who can ask again until day 80.

`classifySessionOutcome()` voids a session when the minutes with no host-side person inside the booked window reach `min(15, booked / 2)`; up to 30 minutes spent together after the booked end are credited back. The outcomes are `HELD` and `LEARNER_ABSENT` (completed), `CUT_SHORT`, `PLATFORM_OUTAGE` and `HOST_ABSENT` (voided), and `NOBODY_JOINED`, `INCONCLUSIVE` and `OFFLINE` (left for a person). A negative verdict is only proposed at first: the parties have 48 hours to report. The money rules are in [session outcomes](../booking/26-session-outcomes.md).

## 9. Failure promises

| Failure                             | What the person sees                                                    | What recovers it                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Stream down or slow at join         | "Video provider unavailable" with retries; a full room has its own face | The route answers 503 without paging; a session lost to an outage can be `PLATFORM_OUTAGE`                       |
| A webhook never arrives             | A card may lag; a host's End still ends the room                        | `reconcile-orphaned-sessions`, the outcome sweep and the receipt sweeper                                         |
| Stream refuses a removal            | The person may stay in a chat for a while                               | The outbox retries, then the chat reconciler                                                                     |
| The R2 copy fails                   | Nothing: Stream's copy still plays until it lapses                      | Back to `READY`, retried after 15 min, 1 h, 6 h, 24 h, up to 12 attempts; a claim older than 15 min is reclaimed |
| Stream's copy cannot be deleted     | Nothing: the viewer plays R2                                            | The daily expiry job retries; erasure stays `IN_PROGRESS` until Stream confirms                                  |
| The extension cannot reach Stream   | "Saved, the room has not picked it up yet"                              | The retry re-mirrors without adding time twice                                                                   |
| The Stream app drifts from contract | A missing digest or webhook                                             | `stream-control-plane-drift` reports it once a day                                                               |

No service level is promised beyond the schedule below. The copy job runs one recording at a time, at most 96 a day, and sends one Sentry warning per run for copies that expire within 72 hours or have failed three times.

## 10. Scheduling truth

`lib/cron/schedule.ts` owns every cadence. The five-minute Netlify ticker is the only automatic owner of these jobs; no GitHub Actions workflow schedules one.

| Job                                                    | Cadence (UTC)       | How it runs                   |
| ------------------------------------------------------ | ------------------- | ----------------------------- |
| `transfer-recordings`                                  | every 15 min        | Background function, one copy |
| `sweep-stuck-webhook-events`                           | every 15 min        | HTTP sweep                    |
| `drain-vendor-revocations`                             | every 30 min        | HTTP sweep                    |
| `auto-complete-appointments`, `detect-expert-no-shows` | every 30 min        | Outcome sweeps                |
| `reconcile-sessions` (orphaned rooms)                  | :10 and :40         | At most five rooms            |
| `reconcile-chat-channels`                              | every 90 min        | On the ticker, 30 channels    |
| `stream-control-plane-drift`                           | 01:15 daily         | Read-only check               |
| `expire-recordings`                                    | 00:05, 01:05, 02:05 | Background function           |
| `reconcile-orphaned-recordings`                        | 00:25, 01:25, 02:25 | Background function           |
| `wind-down-deactivated-orgs`                           | 03:55, 04:55, 05:55 | Background function           |
| `stream-sync`                                          | 08:50, 09:50, 10:50 | Background function           |

A background job answers 202 on admission, which proves nothing: `/api/health/jobs` wants a completed run within a budget derived from each job's schedule. These background adapters are Netlify functions, so another active host needs equivalents first ([Stream webhooks and jobs](../stream/40-platform/03-webhooks-and-jobs.md), [the recording transfer runbook](../stream/30-recordings/06-transfer-worker-runbook.md)).

## 11. Worked example: one hour with an extension and a recording

Grace Anderson (expert) hosts Charlotte Brown (learner) on Tuesday 3 November 2026, 16:00 to 17:00 IST. The price is illustrative: ₹2,360.00 (236,000 paise).

| IST                  | What happens                                                                      | State afterwards                                            |
| -------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Tue 15:50            | Grace joins (window from 15:45); the call is created with a 6-person cap          | `Meeting` row; call cap 6,300 s (3,600 + 900 early + 1,800) |
| 15:58                | Charlotte joins and allows recording                                              | Stream keeps who is in the call                             |
| 16:03                | Grace starts recording                                                            | `isRecording` true                                          |
| 16:56                | Grace takes the extension offered from 16:55; nothing is booked until 17:15       | `extendedSeconds` 900; room end 17:15, cap 7,200 s          |
| 17:08 to 17:12       | Grace stops the recording and leaves, then Charlotte leaves                       | Stream's copy lapses 17 November 17:08                      |
| about 17:17          | The 300-second inactivity timeout ends the empty session                          | `endedReason` `session_timeout`, rejoinable                 |
| after 17:25          | `recording_ready` arrives, the next copy run claims it and verifies the R2 size   | `AVAILABLE` on R2                                           |
| Tue 23:45            | First sweep run after the six-hour wait: two stays, both covering the booked hour | `HELD`, `COMPLETED`; the extension changed nothing          |
| Thu 5 Nov 05:35      | The expiry job deletes Stream's copy, a day or more after the verified copy       | Stream holds nothing                                        |
| Tue 2 Feb 2027 05:35 | The 90 days from the session's end passed on Mon 1 February                       | `EXPIRED`, `RETENTION`; R2 objects deleted                  |

What if Grace had dropped for good at 16:40? Twenty booked minutes had no host, above `min(15, 30) = 15`, so the proposed verdict is `CUT_SHORT`. What if Stream had been unreadable that night? Nothing is stored, the next run tries again, and at 72 hours the session parks for ops.

## 12. Operator pointers, and what is open

- After a change to the Stream contract run `npx tsx scripts/stream/ensure.ts` (dry run), then `--apply --additive`; then `ensure-chat-text-only.ts --apply` after any restore and `ensure-webhook-subscription.ts` (`--check`, then `--apply`). `--routes-are-deployed` also removes grants, so use it only when no open call was created by a person ([setup](../stream/02-setup-configuration.md)).
- One Stream app serves development, preview and production until launch; production then gets a new one ([vendor separation](../deployment/vendor-environment-separation.md)). Keep the `streamio` MCP read-only.
- Symptoms and live checks are in [Stream troubleshooting](../stream/40-platform/04-troubleshooting.md).

**Open, not confirmed.** On 25 October 2026 a read-only settings read showed one video hook and `reminders_interval` of 300 seconds, not the contract's 1,800 with a chat hook, so the unread digest received no events. The code cannot show whether the owner has applied them since; the drift job reports it daily.

## 13. Glossary

- **Receipt:** the `WebhookEvent` row written before a webhook is acknowledged.
- **Breaker:** the circuit breaker that fails fast once Stream looks down.
- **Projection:** state Stream holds that is derived from Postgres.
- **Witness:** Stream's own participant sessions, the evidence for attendance.
- **Outbox:** a row that records work owed to Stream, written with the change that creates it.
- **Reconciler:** a job that compares Postgres with Stream and corrects Stream.

## Where in code

- `lib/stream-client.ts`, `actions/stream/chat/stream.action.ts`, `actions/stream/meetings/meeting.action.ts`
- `lib/meetings/access.ts`, `lib/meetings/call-provisioning.ts`, `lib/meetings/end-reasons.ts`, `lib/meetings/settle-attendance.ts`
- `app/api/meetings/`, `app/api/stream/webhooks/route.ts`, `lib/stream/webhook-receipt.ts`
- `lib/stream/access-revocation.ts`, `lib/stream/revocation-retry-policy.ts`, `lib/stream/chat-channel/reconcile.ts`
- `lib/stream/recording-consent.ts`, `lib/stream/recording-transfer-service.ts`, `lib/stream/recording-retention.ts`
- `lib/booking/session-outcome.ts`, `lib/booking/session-outcome-sweep.ts`, `lib/cron/schedule.ts`

Related issue: #2364.

## Deprecated & Superseded Approaches

- **Extending by moving `AppointmentOccurrence.endsAt`**, with a counter on the Stream call: replaced by `Meeting.extendedSeconds`.
- **Client-cooperative revocation** (a browser sync gate and session flag): replaced by server removal, the outbox and the reconciler.
- **Attendance mirrored from join and leave webhooks**, or presence closed at the end stamp: replaced by Stream's settled record.
- **Supabase as a recording destination**, and R2-only deletes that left Stream's copy: replaced by the pull model.
- **Browser-created or browser-ended calls**, and GitHub Actions schedules for Stream jobs, are gone.
- **`logWebhookEvent` as the Stream receipt writer**, and the dispatcher claiming rows for itself, were replaced by `recordStreamEventReceipt`.
