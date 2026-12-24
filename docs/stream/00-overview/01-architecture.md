---
title: Chat and video architecture
type: explanation
audience: engineers who change chat, video calls or recordings
status: live
last-reviewed: 2026-12-24
---

# Chat and video architecture

Which parts make up chat and video, what each one stores, and which rules hold everywhere. Familiarise uses Stream (getstream.io) twice: Stream Chat for conversations and Stream Video for calls. The application's own database decides who may do what, and Stream holds a copy of that decision. The version without code is [the chat and video system HLD](../../start-here/06-chat-and-video-system-hld.md).

## 1. Words used on these pages

| Word              | Meaning                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- |
| Expert, learner   | The person who delivers a session, and the person who books it                                                       |
| Session           | One booked time slot, a row of `AppointmentOccurrence`                                                               |
| Meeting           | The room row of a session (`Meeting`), one per session. It holds the id of its Stream call                           |
| Call              | The room at Stream Video. A meeting can move to a new call id when it is reopened                                    |
| Call role         | What a person may do inside a call: `host`, `co_presenter`, `call_member` or `viewer`                                |
| Channel           | A conversation at Stream Chat                                                                                        |
| DM                | A one-to-one channel between an expert and a learner                                                                 |
| Event chat        | The group channel of one webinar or class                                                                            |
| Team chat         | The private channel of a webinar or class plan's owner and accepted collaborators                                    |
| Read-only         | A channel Stream has frozen. History stays readable and nothing new can be written. The schema calls it `frozen`     |
| Mark              | A row saying "the chats of this booking, plan, organisation or person may have changed" (`ChatChannelDirtyMark`)     |
| Reconciler        | The one job that reads the database and makes each Stream channel match it                                           |
| Revocation intent | A row saying "this person is owed a removal from Stream" (`StreamRevocationOutbox`), written before Stream is called |

## 2. The parts

Look for what crosses each boundary. Only Postgres holds the truth about bookings and rights.

```mermaid
flowchart TB
  accTitle: Parts of chat and video
  accDescr: The browser asks the Next.js routes and connects to Stream Chat and Stream Video. The routes read and write Postgres and Redis and command Stream. A Netlify ticker runs jobs that reconcile Stream with Postgres and copy recordings to Cloudflare R2.
  Browser["Browser"]
  App["Next.js routes and<br/>server actions"]
  Jobs["Netlify ticker and<br/>background functions"]
  PG[("Postgres")]
  Redis[("Upstash Redis")]
  Chat["Stream Chat"]
  Video["Stream Video"]
  R2[("Cloudflare R2")]
  Browser -->|"join, open, record"| App
  Browser <-->|"messages"| Chat
  Browser <-->|"audio, video,<br/>room events"| Video
  App <--> PG
  App <-->|"limits, room state"| Redis
  App -->|"calls, members, tokens"| Chat
  App -->|"calls, members, tokens"| Video
  Video -->|"signed webhooks"| App
  Chat -->|"signed webhooks"| App
  Jobs <--> PG
  Jobs -->|"repair and delete"| Chat
  Jobs -->|"end, check, remove"| Video
  Jobs -->|"copy recordings"| R2
```

| Store        | Holds                                                                                                                | Never decides or holds                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Postgres     | Bookings, seats, meetings, attendance, recording rows, consent, the channel ledger, marks, intents, webhook receipts | Message text                                    |
| Stream Chat  | Messages, read state, channel members, the read-only flag                                                            | Who has the right to be a member                |
| Stream Video | The call, its members and their call roles, live state, Stream's record of who was present, a 14-day recording copy  | Who has the right to join                       |
| Redis        | Rate limits, and a live room's questions, room chat and who is on stage, which expire after 24 hours                 | Any right. Losing it loses only that live state |
| R2           | The durable copy of each recording file                                                                              | Who may watch it                                |

## 3. The main rows

Look for what hangs off a meeting. The channel ledger, the marks, the intents and the webhook receipts stand alone and point by id.

```mermaid
erDiagram
  accTitle: Chat and video tables
  accDescr: A session has at most one meeting, which has recordings and settled presence rows. The channel ledger, dirty marks, revocation outbox and webhook receipts are separate tables.
  AppointmentOccurrence ||--o| Meeting : "has a room"
  Meeting ||--o{ Recording : "captured in"
  Meeting ||--o{ MeetingPresence : "settled stays"
  Meeting {
    string streamCallId UK
    datetime endedAt
    datetime attendanceSettledAt
  }
  Recording {
    enum status
    enum storageType
  }
  ChatChannel {
    enum kind
    string streamChannelId UK
    int revision
    datetime dueAt
  }
  ChatChannelDirtyMark {
    enum scope
    uuid scopeId
  }
  StreamRevocationOutbox {
    enum kind
    enum status
    datetime nextRetryAt
  }
  WebhookEvent {
    string eventId UK
    boolean isProcessed
  }
```

## 4. Rules that hold everywhere

| Rule                                                                                                                                                    | Enforced by                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Postgres decides who may do what. Stream is changed to match, never read back as the truth about a right                                                | `resolveMeetingAccess` for calls, `desiredChatChannelStates` for chats                    |
| The browser creates no call and no channel, and the contract gives no role the power to                                                                 | `CALL_ROLE_GRANTS` and `intendedChatTypeGrants` in `lib/stream/control-plane-contract.ts` |
| The contract gives no role a person holds the power to end or record a call, or remove or block someone                                                 | the same grants; those actions are server routes that act as Stream admin                 |
| A token is minted only for the signed-in person, never for a banned or erased one, and never without consent                                            | `assertCanMintToken` in `actions/stream/chat/stream.action.ts`; no role is exempt         |
| No chat or video without `STREAM_DATA_PROCESSING` consent                                                                                               | token minting, the join gate, and the user upsert, which drops people without it          |
| A status moves only from the status the writer read                                                                                                     | conditional `updateMany` on meetings, ledger rows and intents                             |
| Most doors record what is owed in the transaction that ends access, then call Stream; organisation member removal, for one, records it after the commit | the revocation outbox and the dirty marks, drained by jobs                                |
| A webhook is verified and stored before it is acknowledged                                                                                              | the webhook route and the unique `WebhookEvent.eventId`                                   |
| Attendance comes only from Stream's final participant record, stored once per meeting. No webhook writes it                                             | `settleOccurrenceAttendance`, by compare-and-set on `Meeting.attendanceSettledAt`         |
| Scheduled work takes a lease in Postgres, not a Redis lock                                                                                              | `withCronLock`                                                                            |
| A Stream outage never stops checkout or other bookings                                                                                                  | Stream has its own circuit breaker, apart from Redis's (`withStreamCircuitBreaker`)       |

Stream is called outside database transactions. The one exception is the chat reconciler, which holds a row lock across a Stream call so that a reopen, a delete and an erasure cannot run inside one another; a purge reads the channel and then asks for the delete under it ([lifecycle](../10-chat/02-channel-lifecycle.md)).

The intended settings of the Stream app (role grants, webhook hooks, message windows) are written down in `control-plane-contract.ts`. `scripts/stream/ensure.ts` applies them and the daily `stream-control-plane-drift` job (01:15 UTC) compares the app with them.

## 5. How the browser loads Stream

The Stream libraries are large and only some screens use them. `providers/StreamProvider.tsx` renders the page's content at once and imports the connector (`StreamProviderImpl.tsx`) only in the browser. The page keeps its place in the tree when the connection settles, so it is never remounted under the person. Sign-out closes the connections through `lib/stream/disconnect.ts`, which imports no Stream library. Details are in [clients and tokens](../40-platform/01-clients-and-tokens.md).

## 6. The pages of this folder

| Question                                                  | Page                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Which route does what, and who may call it?               | [Routes](02-routes.md)                                                                                                                                                                                                                                                                                                                                       |
| Which chats exist, who is in them, how long do they live? | [Channels and membership](../10-chat/01-channels-and-membership.md), [lifecycle](../10-chat/02-channel-lifecycle.md), [access revocation](../10-chat/03-access-revocation.md), [messages](../10-chat/04-messages.md)                                                                                                                                         |
| How does a call work, from room to attendance?            | [Rooms and calls](../20-video/01-rooms-and-calls.md), [joining](../20-video/02-joining-and-access.md), [ending and attendance](../20-video/03-ending-reopening-and-attendance.md), [in the room](../20-video/04-in-the-room.md)                                                                                                                              |
| What happens to a recording?                              | [Consent](../30-recordings/01-consent-and-control.md), [storage](../30-recordings/02-storage-and-retention.md), [who may watch](../30-recordings/03-who-may-watch.md), [screens](../30-recordings/04-library-and-details-page.md), [uploads](../30-recordings/05-uploaded-recordings.md), [transfer runbook](../30-recordings/06-transfer-worker-runbook.md) |
| Clients, users, webhooks, fixes, costs                    | [Clients and tokens](../40-platform/01-clients-and-tokens.md), [users at Stream](../40-platform/02-users-at-stream.md), [webhooks and jobs](../40-platform/03-webhooks-and-jobs.md), [troubleshooting](../40-platform/04-troubleshooting.md), [costs and limits](../40-platform/05-costs-and-limits.md)                                                      |

## Where in code

- `prisma/schema.prisma`, `lib/stream-client.ts`, `lib/stream/control-plane-contract.ts`
- `lib/meetings/access.ts`, `lib/stream/chat-channel/`, `lib/stream/access-revocation.ts`
- `app/api/stream/`, `app/api/meetings/`, `actions/stream/`
- `providers/StreamProvider.tsx`, `netlify/functions/`, `lib/cron/schedule.ts`

## Deprecated & Superseded Approaches

- A browser that created a call with `call.getOrCreate()` or ended it with `call.endCall()`. The server does both.
- One channel per booking (`consultation-…`, `subscription-…`). A pair now has one DM per scope.
- Recordings stored in Supabase Storage. Full recordings live in R2.
- NextAuth session helpers in any Stream path. Sessions come from Better Auth.
