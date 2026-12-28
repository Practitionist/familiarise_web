---
title: In the room
type: reference
audience: engineers who change what people can do during a call
status: live
last-reviewed: 2026-12-26
---

# In the room

What people can do during a call, and who may do it. Call roles are on [rooms and calls](01-rooms-and-calls.md#what-each-person-may-do).

## The screen

The room is three rows: the title, recording sign and time left; one coloured line; the picture with one bar of controls under it, each with its word. Chat, Questions, People and More open beside the picture, or in its place on a phone held upright. A phone keeps five controls on the bar and lists the rest under More.

The line says only the most important thing that is true: waiting to start, the room about to close, a weak connection (with **Use less data**, one step down in received video), a request to speak, the time near and past the end, your own raised hand, video Stream has paused, or that you are on stage. In a class it also says, for ten seconds, how the room is when you arrive and each time a host locks or opens it.

In a webinar or class only people who can be seen or heard get a tile, and always the host and co-presenters (`canBeSeenOrHeard`, passed to Stream's `filterParticipants`), so silent viewers cannot push the host out of sight. Audio is not filtered. A class opens with everyone the same size; other rooms open with the speaker large. A shared screen always takes the speaker layout. Each row of the same-size grid gets an equal share of the height, so no tile covers the bar.

## Backstage and Go Live

A webinar or class room starts in backstage. Attendees see "We start when your expert is ready" (with the expert's first name), and the host presses **Start the webinar** or **Start the class** (`POST …/live`, `403 not_host` for anyone who is not a host or co-presenter). A co-presenter gets the button at the booked start time; before it the line names who can start and from when they can, and the route answers `403 before_start` with `startsAt` ([the rule](../../collaborators/02-permissions-and-roles.md#what-each-role-may-do)). When the host's first join succeeds, the browser also calls `POST …/host-live`, which rings the paid seats once for the session: it is for the plan's host, not a co-presenter, and a repeat rings nobody.

A voice that arrives mid-session (on stage, or to a host or speaker who has just allowed the recording) does not publish by itself: the SDK publishes a device only when it is switched on or at join. So the room switches the microphone off and says to turn it on.

## Going on stage

In a class, a learner may also turn on their own microphone and camera while the room is open ([open and locked class rooms](#open-and-locked-class-rooms)). Everywhere else, and in a locked class room, a viewer asks a host first.

A webinar or class viewer asks to speak with **Raise hand**, and a host answers with **Let them speak** or **Not now**, on the line or in People. Look for where the answer on recording is checked: a person on stage of a session that may be recorded must first say yes.

```mermaid
flowchart TB
  accTitle: A viewer asks to come on stage
  accDescr: Raising a hand asks for consent first if the session may be recorded. A host's approval is checked against the seat and the consent before and after Stream grants publishing.
  H["Raise hand"]
  C{"Recording possible<br/>and no yes yet?"}
  A["Ask: allow<br/>recording?"]
  N["Stays a viewer"]
  R["Request reaches<br/>every host"]
  Y["Host approves:<br/>POST stage"]
  K{"Seat or team place<br/>and consent still hold?"}
  X["403 or 409,<br/>grant taken back"]
  G["May publish audio<br/>and video"]
  H --> C
  C -->|"yes"| A
  A -->|"keep watching"| N
  A -->|"allow"| R
  C -->|"no"| R
  R --> Y
  Y --> K
  K -->|"no"| X
  K -->|"yes"| G
```

The host's page sends `{ targetUserId, action: "grant" \| "revoke", permissions? }` to `POST …/stage`. `permissions` is a list from `send-audio`, `send-video` and `screenshare`; a grant defaults to audio and video, and a revoke to all three. The grant sits on top of the `viewer` role, survives a rejoin and ends when a host takes the person off or the call ends. `GET …/stage` lists who is on stage.

| Refusal                      | When                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------- |
| `403 not_host`               | the caller is not a host or co-presenter                                              |
| `400`                        | the room is a 1:1                                                                     |
| `403 target_is_host`         | a revoke aimed at the plan owner, the session host or a presenter                     |
| `403 target_not_participant` | the person has no live seat or team place                                             |
| `409 target_not_ready`       | the person has not allowed recording                                                  |
| `409 room_changed`           | a class room was locked meanwhile, or another grant to the person is still on its way |
| `429`                        | more than 60 a minute                                                                 |

The host never learns that consent is what is missing; the person is asked when they raise a hand. The grant is checked again after Stream accepts it, so a seat that ended or a no given meanwhile takes it back. Every change sends the room event `familiarise.stage.changed` with the `action`, which drops that person's raised hand from every host's list; on a `revoke`, the person who is waiting is told "Not now". Lowering your own hand calls `DELETE …/stage`, which sends the same event with `action: "lower"` and changes no right: a viewer may not send call events, so the server does. Raised hands live in each host's open page only, so a host who reloads loses them. **Take off stage** in People sends a revoke; the person stays as a viewer and may ask again.

The list of who is on stage lives in Redis (`lib/meetings/stage-holders.ts`) and expires after 24 hours. It decides who is offered **Take off stage** and whose yes a recording waits for. It gives nobody a right: Stream enforces the grant.

**Example.** At 18:20 IST Grace raises her hand in Hannah's class, which may be recorded. She has not answered, so she is asked first. She allows it, Hannah approves, and Grace can speak. At 18:40 Hannah takes her off stage.

## Open and locked class rooms

Learners join a class as `viewer` and cannot be heard, like everyone in a webinar. In an open class room our server gives a learner audio and video as soon as they ask. In a locked one the same press raises their hand. A webinar and a 1:1 have no lock and answer `400 not_a_class`. An extra session of a class is a class room.

| Route          | Who                    | Sends                 | Answers                                                                                |
| -------------- | ---------------------- | --------------------- | -------------------------------------------------------------------------------------- |
| `POST …/speak` | a learner with a seat  | nothing               | `{ outcome: "granted", permissions }` or `{ outcome: "raise_hand" }`                   |
| `GET …/lock`   | anyone admitted        | nothing               | `{ locked }`                                                                           |
| `POST …/lock`  | a host or co-presenter | `{ locked: boolean }` | `{ locked, changed, stillHeard }`: `stillHeard` lists learners Stream has not silenced |

On `raise_hand` the page raises the hand. Support crew always get `raise_hand`, because they hold no seat. Screen share is never given here: only a host gives it.

| `speak` refuses with           | When                                                                        |
| ------------------------------ | --------------------------------------------------------------------------- |
| `409 not_live`                 | no host has started the class yet (the call is in backstage), or it is over |
| `409 recording_consent_needed` | the class may be recorded and this person has not said yes                  |
| `403`, or `403 access_ended`   | they have no live seat in this session, or lost it during the request       |
| `400 heard_by_role`            | a host, co-presenter or speaking crew member, who can speak already         |
| `429`                          | more than 60 a minute, or their earlier request may still be on its way     |

**The lock** is `Meeting.isRoomLocked`. While it is null, the seats decide: a class with more than 30 seats (`OPEN_ROOM_MAX_SEATS`, counted with `effectiveMaxParticipants`) is locked and a smaller one is open. A host's lock or unlock settles it, also when it only repeats what the seats say, and so does the first learner who speaks. A later change of seats then changes nothing. `changed`, and the room event, tell only of a room that went from open to locked or back. A reopened room keeps its lock.

**Locking** takes the microphone, camera and screen of every learner, also of one a host brought on stage before, and tries again anyone an earlier lock or **Take off stage** left unconfirmed. Whoever only the Redis stage list names is taken too; a list that cannot be read holds up no lock, and a second lock reads it again. Hosts, co-presenters and speaking crew keep theirs. A host may bring a learner on stage after the lock, and a second lock leaves that learner alone. A learner whom a lock could not silence and a host then lets only share their screen loses sound and picture with that grant. **Unlocking** gives nobody a voice. The room event `familiarise.room.lock_changed` carries `locked`. Someone who joins later, or whose connection dropped, reads `GET …/lock`.

### What people see

Everyone in a class sees **Room open** or **Room locked** beside the number of people here. The buttons follow the lock.

| Who                          | Room open                                                                    | Room locked                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| a learner                    | **Unmute** and **Camera**: each asks `speak`, then turns on only that device | **Raise hand** in their place                                                       |
| a learner who was speaking   | their microphone and camera as in any call                                   | both go off at once, and the line says the host locked the room and to raise a hand |
| the expert and co-presenters | **Lock room**, on the bar or under More on a phone                           | **Unlock room**, lit; the line names anyone in `stillHeard` with **Try again**      |

**A lock whose answer is lost** may be saved without the host knowing whom it silenced. The line then says "The room is locked, but we couldn’t confirm that everyone is muted" with the same **Try again**. It locks again and never opens the room. Both warnings stay until the server answers or the room opens. A name leaves the line earlier only when that person lost all three rights or a host gave them sound, which the `permissions` in `familiarise.stage.changed` say. Refusing a shared screen silences nobody.

**A raised hand when the room opens.** It stays, for its owner and every host, until its owner speaks or lowers it, or a host answers. Beside it a learner gets **Unmute** and **Camera**; on a phone **Lower hand** then moves to More. Taking hands down would lose those of support crew, who still need a host.

A lock asks the host first only when a learner is sending sound or video, and names them. Before the class starts a learner has none of these buttons, and a host can already lock the room.

A press shows **Turning on…** until Stream's own `call.permissions_updated` arrives, because the SDK refuses to publish before it. A second press on the same button does nothing, and one on the other device joins the same request, also when the right has come before the answer. A press belongs to the lock version it was made under (`lockVersion` in `useRoomLock.ts`), also through the recording question. Any word of a lock voids every earlier press for good, even if the room is open again or the word came late. `stands` is the one check, before and after a device starts. If the learner leaves meanwhile, nothing turns on. When recording needs a yes, the question opens and the same device goes on after **Allow**. Every other refusal is a short message, and the button stays for another try.

The page reads `GET …/lock` on joining, after a reconnect, after each lock event and when a voice is lost, and tries again by itself when that fails. An event shows at once, and the read after it corrects two hosts' events that arrive out of order. An event always outranks an older read, and so does the answer to this host's own lock, unless another event came after it was sent. After such an answer the page reads the lock once more. While the lock is unknown the learner may press and the server decides. The words are in `class-room-copy.ts`.

### How a lock and a voice never cross

Postgres decides and Stream follows (`lib/meetings/class-voice.ts`). `Meeting.speakingUserIds` lists the learners who may be heard. Look for the second look at that list, after Stream has answered.

```mermaid
sequenceDiagram
  accTitle: A learner speaks while a host locks the room
  accDescr: The learner is listed in Postgres before Stream grants the voice. A host's lock empties the list and silences the learner. The request then looks at the list again, finds the learner gone, and takes the voice back.
  participant L as Learner's request
  participant DB as Postgres
  participant S as Stream
  participant H as Host's lock
  L->>DB: owe a voice check, then join the list if the room is open
  H->>DB: lock the room and empty the list
  H->>S: silence everyone who was on it
  L->>S: grant audio and video
  L->>DB: still on the list?
  DB-->>L: no
  L->>S: take the voice back
```

| When                                           | What happens                                                                                                                   |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| The lock is saved first                        | the learner cannot join the list, and gets `raise_hand`                                                                        |
| The voice is confirmed first                   | the lock finds the learner on the list and silences them                                                                       |
| Stream refuses the grant                       | the voice is taken back, and the learner may ask again                                                                         |
| Stream refuses the silence                     | the room stays locked and `stillHeard` names the learner; a second press tries again, and the job below does if nobody presses |
| A newer grant to the same learner stands       | an older request's cleanup, or the job, leaves it alone                                                                        |
| A second request while the first is on its way | it is refused and writes nothing, so each order has one owner                                                                  |
| The request dies between grant and answer      | the check it wrote first stays owed, even if a lock came in between                                                            |

The check is a `CLASS_VOICE_CHECK` row in `StreamRevocationOutbox`, written in the one statement that lists the learner and settled after the second look. A grant that has not gone out within 5 seconds of it (`GRANT_START_MS`) is dropped, and while it is open and younger than 20 seconds (`GRANT_IN_FLIGHT_SECONDS`: those 5 and the 15 we wait for Stream), no other grant to that learner is taken. A confirmed grant settles it, so nothing waits after a yes. The same wait follows a silence Stream refused, since that leaves the same row. A lock writes one for each learner it silences, and **Take off stage** writes one with the learner's removal from the list. The `drain-vendor-revocations` job takes every voice still owed after five minutes, except from someone heard by their role. It runs every 30 minutes, so a second lock is faster.

A silence that is already on its way to Stream when a host invites the learner again can land after the invitation. The learner is then silent, and the host invites them once more.

**What `stillHeard` can miss.** We stop waiting after 15 seconds, but Stream may still carry the grant out later. If a second grant and a lock both finished in between, that learner is heard in a locked room without being named. **Take off stage** silences them.

**Recording.** A start and a no look at the stage list in Redis and at `speakingUserIds`, since a silence that crosses a new grant can drop the learner from the first. Whoever only the second names, without a yes, is silenced before the recording starts.

**Rolling back.** Code from before the migration `20261226183001_class_room_lock` cannot act on a `CLASS_VOICE_CHECK`, so let the open ones drain first.

**Example.** Hannah's class has 12 seats and starts at 18:00 IST. At 17:58 Grace has no microphone button. At 18:01 Hannah has started the class, Grace presses **Unmute** and is heard at once. At 18:10 Hannah locks the room: Grace goes silent, and Daniel sees **Raise hand** instead of a microphone. He raises it and Hannah lets him speak. At 18:30 she unlocks the room, and Grace has to press again to be heard.

## Questions and room chat

`GET` and `POST …/qa` back the room's Q&A, pinned banner and chat. **A free trial has none** (`403 trial_chat_disabled`), so it cannot be used to swap contact details before buying.

| Action                                                 | Who                    |
| ------------------------------------------------------ | ---------------------- |
| `ask`, `toggle_upvote`, `send_chat`, `toggle_reaction` | anyone admitted        |
| `answer`, `reopen`, `pin`, `unpin`                     | a host or co-presenter |

The route stamps the author's name and role from the database, so a browser cannot claim to be someone else. It sends each change to the room with the app's key, which Stream does not check against call roles, so a viewer (who cannot send events) can still take part. A question holds up to 280 characters, a chat message 1,000 and an answer 500, and reactions are one of six emojis. Pinning writes the question onto the call, so a late joiner sees it too.

Everything lives in Redis for 24 hours. Losing Redis loses only this live state. A chat message, and a written answer, are also copied into the session's [chat channel](../10-chat/01-channels-and-membership.md) (the pair's DM or the event chat) when that channel exists and is open, so the record outlives the room. The copy is best effort.

**React** on the bar sends Stream's call reactions, which every call role may send.

## Controls

| Control                | Who                           | What it does                                                                                                                                                                                           |
| ---------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mute everyone          | a role holding `mute-users`   | in People; asks to confirm, then mutes all microphones; people can unmute themselves                                                                                                                   |
| Screen share           | where the browser can capture | hidden where it cannot, such as iOS Safari; it is a feature check, not a browser check                                                                                                                 |
| Incoming video quality | anyone                        | what this person receives: auto, 1080p, 720p, 480p or audio only; the room starts at 480p in a 1:1 and 720p in a webinar or class ([costs](../40-platform/05-costs-and-limits.md#how-video-is-billed)) |
| Weak connection line   | anyone                        | warns the person whose own connection is poor, offers **Use less data**, and names videos Stream has paused                                                                                            |
| Extend                 | host or co-presenter          | [extending a session](03-ending-reopening-and-attendance.md#extending-a-session)                                                                                                                       |
| Record                 | the session's expert          | [consent and control](../30-recordings/01-consent-and-control.md)                                                                                                                                      |
| Report a problem       | anyone, in every room         | under More; opens this booking's support request page in the person's own dashboard, in a new tab                                                                                                      |
| Leave                  | anyone                        | asks first; a host chooses between leaving and ending it for everyone                                                                                                                                  |

The recording control keeps the last known state through a server error, a rate limit or a network failure and retries with a growing delay, up to 30 seconds. A `404` or a refusal is a verdict and clears it. After a start or stop, the button stays busy until Stream's recording event arrives, and after 15 seconds the page reads the call again.

After leaving, or when the room ends, one page offers what comes next: join again or reopen, the booking with its rating, files and recordings, booking again, and support.

## Removing an attendee for conduct

In a webinar or class room, hosts see **Remove** beside each attendee, with a reason. It posts to `POST …/remove`, which runs the same rule and transaction as the roster's and the event chat's removal: the seat ends and a support case opens. The route also admits platform staff and the plan organisation's operators. An extra session's room holds no seat, so it offers no removal.

The removed person loses chat, and every open room of the booking kicks and blocks them; if support overturns the removal they are unblocked ([access revocation](../10-chat/03-access-revocation.md)). The contract gives no role in a call the power to kick or block, so every removal goes through this reviewed route.

## Where in code

- `app/api/meetings/[meetingId]/live/`, `host-live/`, `stage/`, `speak/`, `lock/`, `qa/`, `remove/`, `support/`
- `lib/meetings/class-voice.ts`, `room-events.ts`, `stage-qa.ts`, `stage-holders.ts`, `mirror-room-chat.ts`, `host-live.ts`
- `app/meetings/[id]/components/MeetingRoom.tsx`, `ControlBar.tsx`, `CallLayout.tsx`, `RoomLine.tsx`, `useStageControls.ts`, `useRoomLock.ts`, `useLockControl.ts`, `useLockNews.ts`, `useClassVoice.ts`, `LockRoom.tsx`, `class-room-copy.ts`, `AttendeeModeration.tsx`, `StageQaDrawer.tsx`, `StageChatDrawer.tsx`, `MorePanel.tsx`, `CallEnded.tsx`; styles in `app/meetings/room.css`
- `app/meetings/[id]/hooks/useMeetingRecording.ts`, `lib/stream/incoming-video.ts`, `lib/stream/conduct-call-block.ts`

## Deprecated & Superseded Approaches

- A browser that granted or revoked a permission itself. Stage changes go through the server route.
- Muting webinar learners with a revoke written by the join route. They join as `viewer`, which cannot publish.
