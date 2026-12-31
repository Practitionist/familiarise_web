---
title: Video rooms and calls
type: explanation
audience: engineers who change how a video room is made, who owns it or what a person may do in it
status: live
last-reviewed: 2026-12-31
---

# Video rooms and calls

How a video room is made, who owns it, and what each person may do in it. The words used here (session, meeting, call, call role) are defined in [the architecture overview](../00-overview/01-architecture.md#1-words-used-on-these-pages).

## One session, one meeting, one call

A session (`AppointmentOccurrence`) has at most one `Meeting` row (`Meeting.appointmentOccurrenceId` is unique), and the row holds the id of one Stream call at a time (`Meeting.streamCallId`, also unique). A weekly mentorship or a class with twelve sessions therefore has twelve rooms.

| Call id                       | When it is used                                                                |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `occurrence-<sessionId>`      | the first room of a session                                                    |
| `occurrence-<sessionId>-r<…>` | a rebuilt room: after an end before the start time, or after a host reopens it |

The column stores the bare id. Stream sends the full `default:<id>` form, and `toCallId` in `lib/stream/call-cid.ts` strips the prefix. A link may carry an old id, the meeting's own id or the current call id, so `resolveMeetingAccess` (`lib/meetings/access.ts`) looks the room up in three steps: by call id, then by meeting row id, then by the session id inside the call id. An email sent before a room was rebuilt therefore still opens the current one.

Every call uses Stream's `default` call type (`STREAM_CALL_TYPE`). The app creates no `livestream` call and uses no HLS. A call's type can never be changed, so hardening the grants of `default` also covers the calls that already exist.

### Why one call per session

**Enforced by** the two unique columns above.

| Considered                                 | Why not                                                                                                                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One permanent link per booking or per pair | A late departure from week 1 would mix with week 2's attendance, one end would seal the call for every later week, and recordings, consent and duration caps would not separate by session |

**Example.** Grace takes a weekly mentorship with Hannah. Her Monday 4 January 2027 session and her Monday 11 January session have different calls, so attendance and recordings stay apart.

## How a room is made

Only the server creates calls, through `provisionAppointmentMeeting` (`actions/stream/meetings/meeting.action.ts`). Dashboard join buttons reach it through `getOrCreateAppointmentMeeting` (`lib/meeting.ts`), and the room page reaches it when a join finds no room ([joining](02-joining-and-access.md#when-the-room-is-missing)). The join route never creates one.

Look for where a refusal stops the flow: everything above the create writes nothing at Stream.

```mermaid
flowchart TB
  accTitle: Provisioning a room
  accDescr: A request is refused before any Stream write if the caller is not entitled or the session cannot have a room. Otherwise the call is created, then the meeting row is saved, and a failed save takes the new members out again.
  R["Request a room<br/>for a session"]
  E{"Entitled<br/>caller?"}
  S{"Session may have<br/>a room?"}
  X["Refusal,<br/>nothing written"]
  C["getOrCreate the call<br/>as system-video"]
  M["Save the Meeting row"]
  F{"Saved?"}
  OK["Call id returned"]
  U["Take the new members<br/>out of the call"]
  R --> E
  E -->|"no"| X
  E -->|"yes"| S
  S -->|"no"| X
  S -->|"yes"| C
  C --> M
  M --> F
  F -->|"yes"| OK
  F -->|"no"| U
```

**Who is entitled** (`readSlotForCaller` in `lib/meetings/call-provisioning.ts`): a signed-in, not banned user who holds a live learner seat on the booking, or is the session's or plan's expert or an accepted webinar or class collaborator (support crew included) and may still host it (`mayHostSession`: on an organisation's plan the host must be an active expert there, and a suspended collaborator is refused), or is platform staff or an admin.

**What stops a room** (`refuseMeetingCreation`, same action):

| Refused when                                                                   | Note                                                                                |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| maintenance is on                                                              | only for a room that does not exist yet, so a running session keeps its room        |
| the session is tentative, cancelled or moved                                   | a move that lapsed unanswered is settled first (`settleLapsedProposal`)             |
| the booking is deleted, cancelled, rejected, expired, converted or unconfirmed | confirmed or completed bookings pass                                                |
| the room's end does not allow a rejoin                                         | [end reasons](03-ending-reopening-and-attendance.md#end-reasons-the-decision-table) |
| Stream is not configured                                                       |                                                                                     |

Then:

- A row that already exists is re-asserted: `getOrCreate` runs on its call id, so a row whose call is missing at Stream heals here.
- A room ended before the start (`ENDED_EARLY`) gets a new call id, and the row is moved to it with a conditional write on that end reason.
- Two people can provision at once. The unique column lets one insert win, and the other returns the winner's call id.
- If the row cannot be saved, the members just added to the call are removed (`releaseUnsavedRoom`), because revocation finds rooms only through `Meeting` rows.
- After the create, the people it named are checked against Postgres again (`fenceRoomGrant`): a cancellation or removal that committed while the room was being made found no room to clear ([access revocation](../10-chat/03-access-revocation.md)).

The host reopen route builds its call with the same function (`buildRoomCallPlan` in `lib/meetings/call-provisioning.ts`), so a reopened room is identical to a new one.

Stream answers an existing call as it was first created, so a room opened before its session moved would show the old time. When a join reuses a room, `keepCallOnTime` (`lib/stream/system-video-user.ts`) writes the current start and end if they differ. A failed write is reported and does not hold up the join.

### What the call is created with

Everything comes from Postgres. Nothing the browser sends reaches Stream.

| Field               | Value                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `created_by_id`     | the fixed Stream user `system-video`                                                                                                 |
| `members`           | every consented person of the host side, and in a 1:1 the learner, each under their call role (a person without consent is left out) |
| `starts_at`         | the session's start                                                                                                                  |
| `custom`            | title, description, booking and session ids, organisation id, the host and learner ids, the session times and the extension fields   |
| `settings_override` | duration cap, participant limit, backstage and audio for group rooms, and quality (below)                                            |

The room's shape follows `roomAppointmentType` (`lib/meetings/room-type.ts`): an extra session of a class is a class room and one of a mentorship is a 1:1 room. The call records the true type in `custom.appointmentType` and, when it differs, the room type in `custom.roomType`. A webinar or class room starts in Stream's backstage with microphones and cameras off; the host presses Go Live ([in the room](04-in-the-room.md#backstage-and-go-live)). An inactivity timeout of 300 seconds is a setting of the call type, not of one call (`TARGET_INACTIVITY_TIMEOUT_SECONDS`, applied by `scripts/stream/ensure.ts`).

A block sent in `settings_override` **replaces** the call type's block: a switch left out reads as off. Each block therefore carries every switch it needs.

### Caps on time and people

**Duration.** `max_duration_seconds` is the booked length plus 15 minutes of early joining and 30 minutes of grace, clamped between 45 minutes and 12 hours and counted from the room end (which includes any extension). A session whose end is not after its start gets a 2 hour fallback. A 60 minute consultation gets 105 minutes.

**People** (`resolveCallParticipantLimits` in `lib/meetings/room-ready.ts`):

| Room             | `max_participants`                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| 1:1              | 6: a host, a reassigned host and a client, each on two devices                                      |
| webinar or class | the effective capacity (instance override, else plan) plus 5; host and presenter roles do not count |

Stream does not document how the excluded roles are counted, so the headroom absorbs a difference. The database's seat count remains the limit on sales. A room that is full is refused by Stream's media server at join ([joining](02-joining-and-access.md#when-the-join-fails)).

### Why a 200 participant cap and no HLS

**Enforced by** `MAX_GROUP_SESSION_PARTICIPANTS` in `lib/events/capacity.ts`, which plan authoring (`schemas/plans.ts`) and the waitlist use.

Every attendee of an interactive room can ask a question or be brought on stage, and the cap bounds what a full room costs ([costs](../40-platform/05-costs-and-limits.md#the-200-seat-cap)).

| Considered                              | Why not                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Stream Live Streaming with HLS playback | It costs more for each viewer minute, adds 10 to 30 seconds of delay, and a viewer cannot go on stage |

**Look again when** a load test supports a higher cap.

## What each person may do

Look for the one role each person gets. `callRoleFor` (`lib/meetings/call-roles.ts`) is the only place that decides it, and provisioning, the join route and the payment pre-add all use it.

```mermaid
flowchart TB
  accTitle: Choosing a call role
  accDescr: A presenter collaborator gets co_presenter, any other host gets host, a webinar or class attendee who is not speaking crew gets viewer, and everyone else gets call_member.
  A["Admitted person"]
  P{"Accepted<br/>presenter?"}
  H{"Admitted<br/>as host?"}
  V{"Webinar or class,<br/>not speaking crew?"}
  CP["co_presenter"]
  HO["host"]
  VW["viewer"]
  CM["call_member"]
  A --> P
  P -->|"yes"| CP
  P -->|"no"| H
  H -->|"yes"| HO
  H -->|"no"| V
  V -->|"yes"| VW
  V -->|"no"| CM
```

`host` is the plan owner and the session's host. `co_presenter` is an accepted `CO_HOST` or `CO_INSTRUCTOR`. A 1:1 learner and speaking crew are `call_member`. Webinar and class learners and support crew are `viewer`.

| Role                   | The contract lets it                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| `host`, `co_presenter` | join, watch, react, send audio, video and screen, send events, join backstage, mute others, pin            |
| `call_member`          | join, watch, react, send audio, video and screen, send events                                              |
| `viewer`               | join, watch and react only                                                                                 |
| `user`, `guest`        | nothing: the join route gives a call role before the client reads the call, and guest user creation is off |

The exact lists are `CALL_ROLE_GRANTS` in `lib/stream/control-plane-contract.ts`. The contract gives no role a person can hold the power to end a call or join an ended one, record, transcribe, caption or broadcast, list recordings, kick or block, or change a call, its settings, permissions or members. Those actions are server routes that act with the app's secret.

There is no guest or magic-link entry and no per-call token. Every person signs in and holds `STREAM_DATA_PROCESSING` consent, and their video token is tied to their user, not to one call ([clients and tokens](../40-platform/01-clients-and-tokens.md#tokens)).

### A viewer on stage

A `viewer` publishes only with a per-user grant on top of the role, given by a host through [the stage route](04-in-the-room.md#going-on-stage), or by the server itself in an [open class room](04-in-the-room.md#open-and-locked-class-rooms). The grant survives a rejoin, so a dropped connection does not cost the stage, and it ends when a host takes the person off or the call ends. The plan owner, the session host and a presenter can never be taken off.

### When a role changes

- **Moving up** writes the higher role and, in a group room, a publish grant, which clears an older revoke.
- **Moving down** to `viewer` revokes publishing first and writes the role second, so a failed write is tried again on the next join. A role that could not be read counts as moving down.
- **A missing custom role** fails the write. Only a presenter falls back, to `call_member`. A learner is never given a publishing role because Stream lacks `viewer`, so a new Stream app is given the roles (`ensure.ts`) before the code runs on it.
- **Every role written from a database read is checked against the database again** once it has landed. Creating or reopening a room, the payment pre-add, a revocation, a join down to `viewer` and a stage change each do this; a place that ended is taken back and one that began is given back.

**Example.** Grace Anderson buys a seat on a running class at 18:05 IST. The payment adds her as `viewer`. A client that skips the lobby can watch and cannot be heard. At 18:20 she raises her hand, the host approves, and she holds `viewer` plus `send-audio` and `send-video`. Her connection drops at 18:25 and she is still on stage when she returns. At 18:40 a co-host takes her off.

Confirmed buyers are added as `viewer` to the calls already open for their booking right after payment (`addPaidSeatsToOpenCalls` in `lib/meetings/seat-call-members.ts`), except anyone who is also the host or on the team. This is best effort: with no call yet, the join adds them.

### Why the server owns every call

**Enforced by** `getOrCreateSystemCall` (`lib/stream/system-video-user.ts`), `buildRoomCallPlan`, and the grants above.

Stream gives a call's creator powers over it, so no person is one. `system-video` owns every call, is never a member and never gets a token, and the daily user sync leaves ids starting `system-` alone. A person's power in a room is their call role, written only by the server. `system-video` is written at Stream before any create or reopen and cached for 5 minutes; a create that Stream refuses on a cached owner is tried once more with the owner written again.

| Considered                                     | Why not                                                                                                                                                                                                               |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create the call in the browser                 | Whoever pressed Join first became the owner, the data that decides who may end the call was written by the browser, the entitlement check ran after the write, and creating a call opened the camera on the dashboard |
| Make the expert the creator                    | Only the creator could mute, so a second host could not, and a former host kept the power                                                                                                                             |
| Give learners `call_member` and revoke publish | A buyer added before joining could speak before any revoke existed                                                                                                                                                    |

**Look again when** a session can move to another expert: the former host would have to leave the open call.

**Example.** Before this, a learner who joined first owned Hannah's consultation room. Now `system-video` owns it, Hannah is `host` whoever opens it, and Priya is `call_member`.

## Video, screen share and recording quality

Camera and recording quality are one platform row, `PlatformVideoConfig` (`id = "singleton"`), that an admin edits on the back-office Video quality page (`videoConfig.manage`, `PATCH /api/admin/video-config`, with a reason). Each change writes one `OpsActionLog` row with the values before and after. A missing or unreadable row means the defaults, so a room is never refused over quality.

The shared screen is the plan's own choice, `screenShare` on each of the four plan types.

| What         | Set on   | Choices                          | Default | Stream field                                       |
| ------------ | -------- | -------------------------------- | ------- | -------------------------------------------------- |
| Camera       | platform | `480p`, `720p`, `1080p`          | 720p    | `video.target_resolution`                          |
| Recording    | platform | `720p`, `1080p`                  | 720p    | `recording.quality`, sent with `mode: "available"` |
| Screen share | the plan | `NONE`, `P720`, `P1080`, `P1440` | `P720`  | `screensharing.target_resolution` and `enabled`    |

`lib/stream/video-quality.ts` holds the choices and `buildCallSettingsOverride` applies them. A change reaches calls created, reopened or extended afterwards. An existing call keeps its settings until then. 4K is not offered anywhere.

- **`NONE`** turns `screensharing` off, access requests included. The Share button is hidden for everyone, hosts too, on the bar and under More. Someone who is sharing when an extension turns it off still sees **Stop sharing**.
- **An extra session** takes the choice of its class or mentorship (`withParentPlan`, `planScreenShareOf`). A booking with no plan gets 720p.
- **A trial** has a 480p camera, no screen sharing and recording `disabled`, whatever its plan says. The recording routes refuse it too (`isRecordingEnabledForAppointment`).
- **The plan form** offers the choice as "Screen sharing", and it raises the plan's lowest price ([numbers](../00-overview/03-rules-at-a-glance.md#5-minimum-prices-by-quality)).
- **`PlatformVideoConfig.screenshareTargetResolution`** is an unused column from the platform-wide setting. Nothing reads or writes it.

### What each person receives

The settings above limit what is sent. What a person receives is decided in their own browser (`lib/stream/incoming-video.ts`), and that is what Stream bills.

| Room             | Starts at | What the SDK asks Stream for                                     |
| ---------------- | --------- | ---------------------------------------------------------------- |
| webinar or class | Auto      | each camera at the size of its tile, again when the tile changes |
| 1:1              | 480p      | 480p for the one camera, however large the tile                  |

A fixed choice replaces the tile size for **every** camera, so a class held at 720p would send each small tile at full size. A shared screen ignores the choice and is always asked for at the size it is shown. Anyone can change theirs under More, Video you receive.

### Why camera and recording quality are platform settings

**Enforced by** the row above and the back-office surface.

Quality is the largest per-minute cost and changes with the plan and with what customers ask.

| Considered                                               | Why not                                               |
| -------------------------------------------------------- | ----------------------------------------------------- |
| Hard-code 720p in the group builder, leave 1:1 to Stream | A change needs a deploy and 1:1 and group rooms drift |
| Edit it in the Stream dashboard                          | No record of who changed it or why                    |
| An environment variable                                  | Same: no audit, and a redeploy to change it           |

**Example.** An admin raises recording to 1080p at 14:00 IST. A room made at 15:00 records in 1080p; one made at 13:00 keeps 720p. Costs are on [costs and limits](../40-platform/05-costs-and-limits.md#quality-and-money).

### Why screen sharing is the plan's choice

**Decided** December 2026. **Enforced by** the `screenShare` column and `buildCallSettingsOverride`.

A shared screen adds more pixels than any camera, so it decides what a session costs ([costs](../40-platform/05-costs-and-limits.md#how-video-is-billed)), and only the host knows whether they will share code, slides or nothing.

| Considered                                      | Why not                                                      |
| ----------------------------------------------- | ------------------------------------------------------------ |
| Keep the platform setting beside the plan's     | Two answers to one question                                  |
| Hide the host's camera while a screen is shared | Seeing the host is part of what was bought                   |
| Offer 480p sharing                              | Slide text and code are hard to read                         |
| Offer 4K sharing                                | A 4K screen with a camera passes Stream's top published tier |

## Where in code

- `actions/stream/meetings/meeting.action.ts`, `lib/meeting.ts`
- `lib/meetings/call-provisioning.ts`, `call-roles.ts`, `room-ready.ts`, `room-type.ts`, `seat-call-members.ts`, `duration-cap.ts`, `occurrence-meeting.ts`
- `lib/stream/call-cid.ts`, `system-video-user.ts`, `system-users.ts`, `control-plane-contract.ts`, `video-config.ts`, `video-quality.ts`, `incoming-video.ts`
- `lib/events/capacity.ts`

## Deprecated & Superseded Approaches

- A browser creating the call with `getOrCreate`, or one call for each booking or expert.
- Calls created by their expert, powers from Stream's creator grants, and learners muted by a per-user revoke. Delete any code that reads a call's creator to decide who hosts.
- One screen-share resolution for the whole platform, set by staff, and a fixed 720p for every camera received in a webinar or class.
- A `slot-` call id prefix. The parser still reads it, and new rooms use `occurrence-`.
