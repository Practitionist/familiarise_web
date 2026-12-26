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

The line says only the most important thing that is true: waiting to start, the room about to close, a weak connection (with **Use less data**, one step down in received video), a request to speak, the time near and past the end, your own raised hand, video Stream has paused, or that you are on stage.

In a webinar or class only people who can be seen or heard get a tile, and always the host and co-presenters (`canBeSeenOrHeard`, passed to Stream's `filterParticipants`), so silent viewers cannot push the host out of sight. Audio is not filtered. A class opens with everyone the same size; other rooms open with the speaker large. A shared screen always takes the speaker layout.

## Backstage and Go Live

A webinar or class room starts in backstage. Attendees see "We start when your expert is ready" (with the expert's first name), and a host or co-presenter presses **Start the webinar** or **Start the class** (`POST …/live`, `403 not_host` for anyone else). When the host's first join succeeds, the browser also calls `POST …/host-live`, which rings the paid seats once for the session: it is for the plan's host, not a co-presenter, and a repeat rings nobody.

A voice that arrives mid-session (on stage, or to a host or speaker who has just allowed the recording) does not publish by itself: the SDK publishes a device only when it is switched on or at join. So the room switches the microphone off and says to turn it on.

## Going on stage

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

| Refusal                      | When                                                              |
| ---------------------------- | ----------------------------------------------------------------- |
| `403 not_host`               | the caller is not a host or co-presenter                          |
| `400`                        | the room is a 1:1                                                 |
| `403 target_is_host`         | a revoke aimed at the plan owner, the session host or a presenter |
| `403 target_not_participant` | the person has no live seat or team place                         |
| `409 target_not_ready`       | the person has not allowed recording                              |
| `429`                        | more than 60 a minute                                             |

The host never learns that consent is what is missing; the person is asked when they raise a hand. The grant is checked again after Stream accepts it, so a seat that ended or a no given meanwhile takes it back. Every change sends the room event `familiarise.stage.changed` with the `action`, which drops that person's raised hand from every host's list; on a `revoke`, the person who is waiting is told "Not now". Lowering your own hand calls `DELETE …/stage`, which sends the same event with `action: "lower"` and changes no right: a viewer may not send call events, so the server does. Raised hands live in each host's open page only, so a host who reloads loses them. **Take off stage** in People sends a revoke; the person stays as a viewer and may ask again.

The list of who is on stage lives in Redis (`lib/meetings/stage-holders.ts`) and expires after 24 hours. It decides who is offered **Take off stage** and whose yes a recording waits for. It gives nobody a right: Stream enforces the grant.

**Example.** At 18:20 IST Grace raises her hand in Hannah's class, which may be recorded. She has not answered, so she is asked first. She allows it, Hannah approves, and Grace can speak. At 18:40 Hannah takes her off stage.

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

- `app/api/meetings/[meetingId]/live/`, `host-live/`, `stage/`, `qa/`, `remove/`, `support/`
- `lib/meetings/stage-qa.ts`, `stage-holders.ts`, `mirror-room-chat.ts`, `host-live.ts`
- `app/meetings/[id]/components/MeetingRoom.tsx`, `ControlBar.tsx`, `CallLayout.tsx`, `RoomLine.tsx`, `useStageControls.ts`, `AttendeeModeration.tsx`, `StageQaDrawer.tsx`, `StageChatDrawer.tsx`, `MorePanel.tsx`, `CallEnded.tsx`; styles in `app/meetings/room.css`
- `app/meetings/[id]/hooks/useMeetingRecording.ts`, `lib/stream/incoming-video.ts`, `lib/stream/conduct-call-block.ts`

## Deprecated & Superseded Approaches

- A browser that granted or revoked a permission itself. Stage changes go through the server route.
- Muting webinar learners with a revoke written by the join route. They join as `viewer`, which cannot publish.
