---
title: Channels and membership
type: reference
audience: engineers who change who may chat with whom
status: live
last-reviewed: 2026-12-24
---

# Channels and membership

Which chats exist, who is in each, and who may open one. How a change reaches Stream, and when a chat closes, is [the channel lifecycle](02-channel-lifecycle.md).

## The three kinds of chat

The app keeps one `ChatChannel` row for every chat it manages. Members are never stored on it. They are worked out from bookings, collaborators and organisation memberships each time (`desiredChatChannelStates`, `lib/stream/chat-channel/desired-state.ts`).

| Kind        | Stream channel id                                        | Stream type | Created when                                                                 |
| ----------- | -------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------- |
| `DIRECT`    | `dmh-…` for a personal DM, `dmo-…` for an organisation's | `messaging` | a pair shares an eligible booking                                            |
| `EVENT`     | `webinar-<webinar id>`, `class-<class id>`               | `team`      | a booking of the webinar or class changes, unless it is a `DRAFT` or deleted |
| `PLAN_TEAM` | `collab-webinar-<plan id>`, `collab-class-<plan id>`     | `messaging` | the plan has an accepted collaborator, or someone who may enter opens it     |

Every id is built from database ids (`lib/stream-utils.ts`, `lib/stream-channel-ids.ts`), so the same pair or event always gets the same channel, and Stream's limit of 64 characters is never exceeded. The pair is ordered by plain code-unit comparison, never `localeCompare`, whose order depends on the runtime and would give one pair two ids, and a pair of one person is refused. A personal DM id is `dm-<a>-<b>` only when that fits. Two user ids of 36 characters do not, so it is `dmh-` and a hash of the pair.

These six prefixes (`webinar-`, `class-`, `collab-`, `dm-`, `dmo-`, `dmh-`) are **managed**: `isManagedChannel` says so, and only the reconciler adds people to them, apart from the Familiarise Support seat during an intervention (`lib/stream/support-intervention.ts`). Staff custom channels are not managed. [Revocation](03-access-revocation.md) also removes. Support channels, custom staff channels and old ids (`consultation-`, `subscription-`, `webinar_`, `class_`) have no row, and the reconciler never touches them.

## May these two have a DM

Look for the ways to "no". A DM is always between an expert and a learner, and it needs a booking in the DM's own scope.

```mermaid
flowchart TB
  accTitle: May two people have a direct message
  accDescr: Two different people may have a DM when one is the expert and the other the learner of an approved or completed consultation or mentorship that is not a trial or refunded, or when one holds a paid seat in a scheduled or completed webinar or class the other hosts or presents.
  A{"Two different<br/>people?"}
  B{"Consultation or mentorship<br/>APPROVED or COMPLETED?"}
  C{"Trial, or the seat<br/>refunded?"}
  D{"Paid seat in a webinar<br/>or class the other<br/>hosts or presents?"}
  Y["May have a DM<br/>in that booking's scope"]
  N["No DM"]
  A -->|"no"| N
  A -->|"yes"| B
  B -->|"yes"| C
  C -->|"no"| Y
  C -->|"yes"| D
  B -->|"no"| D
  D -->|"yes"| Y
  D -->|"no"| N
```

| Branch                   | What counts                                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Consultation, mentorship | `DM_ELIGIBLE_STATUSES` is `APPROVED` and `COMPLETED`. `PENDING`, `APPROVED_PENDING_PAYMENT`, `CANCELLED`, `REJECTED` and `EXPIRED` open nothing                                                      |
| Trial or refund          | `excludeNonDmDirectBooking` drops a trial, and a booking whose learner seat is `REFUNDED`, whatever its status says                                                                                  |
| Webinar, class           | The event is `SCHEDULED` or `COMPLETED` (`OPENABLE_EVENT_STATUSES`), the seat passes `paidParticipant()`, and the other person is the plan's owner or an accepted presenter collaborator of the plan |

A trial gives no chat at all: no event or DM row is created for it, it never keeps a DM alive, and the meeting room hides chat and questions (`isInCallChatAllowed`, `lib/meetings/room-ready.ts`).

When no booking in the scope qualifies any more, the reconciler removes both people. The channel and its history stay until [retention](02-channel-lifecycle.md#read-only-and-deletion) deletes them.

### One thread per scope

A pair has one DM for their personal bookings and one for each organisation that funded a booking. `bookingOrgId` picks the scope: the plan's organisation first, then the organisation that paid for that one seat, then the organisation on the appointment. An organisation DM carries `organization_id` on the channel.

`pairBookingContexts` (`lib/stream/dm-eligibility.ts`) answers which scopes a pair shares. The open route uses it, and so does [revocation](03-access-revocation.md).

## Participant sources

Who the reconciler adds, and who it only tolerates. A **required** person is added when missing. A **permitted** person stays if already there and is never added by the job.

| Chat       | Required                                                                                                                                                      | Permitted                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Event chat | the plan owner and `CO_HOST`, `CO_INSTRUCTOR` and `MODERATOR` collaborators, as moderators; other accepted collaborators; every learner seat that is paid for | platform staff; Familiarise Support while an intervention names the chat                                      |
| Team chat  | the plan owner, as moderator; every accepted collaborator                                                                                                     | active members of the plan's organisation whose role has `messaging.read` or `catalog.manage`; platform staff |
| DM         | both people, while they share an eligible booking in the channel's scope                                                                                      | the other person, when one side is erased                                                                     |

- **A seat is paid for** (`paidParticipant()`, `lib/booking/participants.ts`) when it is `CONFIRMED` or `ATTENDED` with a `SUCCEEDED` payment or none, or `HELD` with a captured payment that is not being returned. A `CANCELLED` or `REFUNDED` seat never is, whatever its payment says.
- **Leaving an organisation loses its chats.** A membership that is `SUSPENDED`, `REMOVED` or `ERASED` takes the person out of that organisation's channels, and out of any chat they were in only through a seat that organisation paid for. One exception: when the erasure itself ended an active membership, a DM from that seat stays, so the other person sees it read-only rather than losing it.
- **An erased person drops out** of group chats. Their DMs stay, read-only, with the other person in them.
- **A DM that rests on a presenter's place** survives the erasure of that presenter only if the place had been accepted: a never-accepted invitation, or a place a person such as a moderator removed, does not keep it. The open route no longer finds a shared booking for such a pair, so it answers `403` although the remaining person stays in the chat.
- **The sponsored-seat exception** is read from the erasure's audit row, which is pruned after two years; after that such a seat no longer counts.
- **Seats of a deleted appointment, or of one with no session left,** give no event membership.
- **Without messaging consent, or with a deleted or deactivated Stream account,** a person is left out and everyone else is still added. A DM with such a side and no channel yet answers `404`.

An event chat created with 100 or more people also gets a three-second slow mode.

## Opening a chat

The browser says who or what it wants, never a channel id. `POST /api/stream/channels/open` takes `{ kind: "dm", counterpartyUserId, organizationId }`, `{ kind: "event", eventType, eventId }` or `{ kind: "collab", webinarPlanId | classPlanId }`.

```mermaid
flowchart TB
  accTitle: Opening a chat
  accDescr: The route resolves the target from the caller's session, refuses a caller the chat neither requires nor permits, records the channel row, reconciles it at once and returns the channel only when it exists.
  A["Signed in, body valid,<br/>within the rate limit"]
  T{"Target exists and,<br/>for a DM, a shared<br/>scope?"}
  M{"Required or permitted?"}
  R["Insert the row,<br/>reconcile now"]
  S{"Channel exists and<br/>caller admitted?"}
  OK["Return type and id,<br/>unhide for the caller"]
  F["403, 404 or 423"]
  E["503 CHAT_UNAVAILABLE"]
  A --> T
  T -->|"no"| F
  T -->|"yes"| M
  M -->|"no"| F
  M -->|"yes"| R
  R -->|"Stream failed"| E
  R --> S
  S -->|"yes"| OK
  S -->|"no"| F
```

| Answer                 | When                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `400`                  | the pair shares several organisation scopes and no personal one, and the request names none                               |
| `403 FORBIDDEN`        | no shared booking, an organisation the pair does not share, or the caller is neither required nor permitted               |
| `403 ORG_DEACTIVATED`  | a deactivated organisation's team chat, for anyone but platform staff                                                     |
| `404 NOT_FOUND`        | the event is not `SCHEDULED` or `COMPLETED` or is deleted, the plan is missing, or too few people can be given an account |
| `423 CHANNEL_FROZEN`   | a team chat that is read-only. A read-only DM or event chat opens, so its history can be read                             |
| `503 CHAT_UNAVAILABLE` | Stream did not answer, or a delete of the old channel has not finished ([lifecycle](02-channel-lifecycle.md))             |

- Opening **repairs**: the inline reconcile adds every required person who is missing.
- With no `organizationId`, the personal scope wins when the pair has it, otherwise their only organisation.
- A permitted person joins a team chat in that same write. Platform staff may open any team chat, but no event chat or DM they hold no place in.
- A conversation the caller had removed from their list is shown again.

## Who may change a channel

Stream's server API skips Stream's own permission checks, so the app decides before it calls. The grants below are what the control-plane contract sets.

| Rule                                                                                                                                            | Enforced by                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| No person creates a channel, being its creator gives no power, and a moderator cannot change members, settings, slow mode or the read-only flag | `intendedChatTypeGrants` in `lib/stream/control-plane-contract.ts`                                                                                 |
| A moderator deletes any message and edits only their own, and cannot ban                                                                        | the same grants                                                                                                                                    |
| Nobody adds a person to a managed chat by hand, staff included                                                                                  | `addMemberToChannel` answers `DERIVED_CHANNEL_MEMBERSHIP` before any Stream call; it refuses every DM                                              |
| The channel dialog offers no **Add Members**, **Clear chat** or **Leave** there                                                                 | `components/chat/ChannelInfoAndManageDialog.tsx`; the job would put a required person back, and clearing wipes the thread for both. **Hide** stays |
| Only staff and admins create a custom channel                                                                                                   | `POST /api/stream/channels/create`                                                                                                                 |
| The channel-creation and service helpers cannot be called from a browser                                                                        | `actions/stream/chat/channel.action.ts` and `lib/stream/event-channel-service.ts` carry no `"use server"`                                          |

## Worked example

Charlotte books a consultation with Hannah for Monday 11 January 2027 at 10:00 IST.

| When (IST)        | What happens                                             | The DM                                                |
| ----------------- | -------------------------------------------------------- | ----------------------------------------------------- |
| Sun 3 Jan, 18:00  | Charlotte sends the request; the booking is `PENDING`    | none, and the open route answers `403`                |
| Sun 3 Jan, 19:00  | Hannah approves and Charlotte pays; the booking confirms | a `DIRECT` row and a `dmh-` channel with both of them |
| Mon 11 Jan, 11:00 | The session ends                                         | open                                                  |
| Wed 10 Feb, 11:00 | 30 days pass with no new session                         | read-only, with an archive notice                     |
| Fri 19 Feb        | Charlotte books Hannah again                             | the same channel opens again                          |

If Hannah also hosts a webinar and Charlotte buys a seat, the same personal DM covers it, and Charlotte is also in `webinar-<id>`. Priya, another seat holder, is in that event chat too, but she and Charlotte can never have a DM.

## Why the browser never names a channel

**Decided** 15 August 2026. **Enforced by** `POST /api/stream/channels/open` and the grants above.

A channel id is computed from the two user ids, so anyone who can name a pair could name their channel. A browser that opened an id which did not exist would also create it, with the caller as its creator and not a member: a thread that accepted messages, showed no members and vanished on reload. So the client names the person or the event, and the server derives the id.

| Considered                                     | Why not                                                        |
| ---------------------------------------------- | -------------------------------------------------------------- |
| Let the client send the channel id             | Naming a pair would be enough to reach their channel           |
| Let the client create the channel on first use | It creates channels with the wrong members, and past the rules |

## Why chat opens only for a confirmed booking

**Decided** 15 August 2026, and narrowed since to `APPROVED` and `COMPLETED`. **Enforced by** `DM_ELIGIBLE_STATUSES`, which the reconciler, the open route and the search all read, so they cannot disagree.

A request the expert has not accepted, or a learner has not paid for, is not a relationship: counting it would let anyone open a channel with anyone by asking for a booking they never intend to pay. A completed booking still counts, because the talk about a session is often most useful after it.

**Example.** Charlotte's request on Sunday 3 January at 18:00 IST opens nothing. Her paid, confirmed booking an hour later does.

## Why learners cannot message each other

**Decided** 11 July 2026. **Enforced by** the eligibility rule above: every branch needs one expert and one learner.

Peer chat helps a marketplace only when moderation is already strong. Webinar and class chats already put learners in one shared, moderated room, and team chats cover experts who work together.

| Considered                            | Why not                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| Any two attendees of one event may DM | Attendee ids are visible in the event chat, so it would open peer DMs to all |

**Look again when** moderation can carry private peer chat.

## Why a pair has one thread per funding scope

**Enforced by** `getDmChannelId` and the unique index `chat_channel_one_per_pair_and_scope`.

Dashboards are split by organisation, so one merged thread would have no right place to live, and an organisation's sponsored conversations must stay separable for export and retention. Stream has its own multi-tenant field, but it is a paid-tier feature, and putting the scope in the channel id costs nothing.

## Why event membership follows seats, never payments

**Decided** 14 November 2026. **Enforced by** `paidParticipant()`, which the join gate and the reconciler both read.

A payment outlives the seat it bought: a refund is a separate row and the payment stays `SUCCEEDED`. A roster built from payments put a learner who had left a webinar back into its chat when the next person registered.

**Example.** Charlotte registers for Hannah's free webinar and leaves. Daniel registers a minute later. The chat holds Hannah and Daniel, and not Charlotte.

## Where in code

- `lib/stream/chat-channel/desired-state.ts`, `marks.ts`, `reconcile.ts` (`openChatChannel`)
- `lib/stream/dm-eligibility.ts`, `dm-eligibility-statuses.ts`, `lib/stream-utils.ts`, `lib/stream-channel-ids.ts`
- `app/api/stream/channels/open/route.ts`, `channels/create/route.ts`, `actions/stream/chat/member.action.ts`
- `lib/booking/participants.ts`, `lib/stream/control-plane-contract.ts`

## Deprecated & Superseded Approaches

- One channel per booking (`consultation-…`, `subscription-…`). Nothing creates them.
- A booking status of `SCHEDULED`, or an unpaid approval, opening a DM.
- Channel rosters built from payments or from unpaid holds.
- The browser calling `channel.watch()` on an id that did not exist.
- Server-posted booking cards in DMs (`system-booking-context`). Replaced by [the booking tag](04-messages.md#appointment-chat-sheet-and-booking-tag).
