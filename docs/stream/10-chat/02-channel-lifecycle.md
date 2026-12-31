---
title: Channel lifecycle
type: explanation
audience: engineers who change anything that changes who may chat
status: live
last-reviewed: 2026-12-31
---

# Channel lifecycle

How a booking change reaches Stream, and when a chat is closed or deleted. Who belongs in each chat is [channels and membership](01-channels-and-membership.md).

Stream holds the messages, the read state and the member list, and a deleted channel cannot be brought back. Postgres holds who booked what and when. So changes go one way: Postgres decides, and one job makes Stream match.

## How a change travels

Look for what still happens when Stream is down: the mark stays committed and the job finishes later. A request changes members of a managed chat only through the reconciler's own pass or through [revocation](03-access-revocation.md), apart from the Familiarise Support seat.

```mermaid
sequenceDiagram
  accTitle: A booking change reaching Stream
  accDescr: The transaction that changes access writes a mark. After the commit a short pass tries to apply it. The chat job applies whatever remains, and retries while Stream is down.
  participant A as Booking door
  participant D as Postgres
  participant P as After-commit pass
  participant J as reconcile-chat-channels
  participant S as Stream Chat
  A->>D: change the booking and write a mark, one transaction
  A->>P: schedule a pass for that scope
  P->>D: fold the marks into channel rows
  P->>S: add, remove or freeze, up to 10 rows in 5 s
  alt Stream is down or the pass runs out of time
    Note over P,D: the row stays due
    J->>D: every 90 minutes, take due rows, changed ones first
    J->>S: make each channel match
    S-->>J: error
    J->>D: add an attempt, retry after 5 min doubling, at most a day
  else it lands
    P->>D: settle the row at the revision it read
  end
```

### Marks

A mark is an insert with no shared key, so two Serializable payments for one webinar never conflict over it.

| Written by                                                                                                           | Covers                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the trigger `chat_mark_dirty_from_booking_history` on `BookingStatusHistory`, one `APPOINTMENT` mark per appointment | every guarded booking, seat and session transition, which all write a history row                                                                                                                                                   |
| `markChatDirty(tx, …)` in the same transaction as the change, where the trigger sees nothing                         | payment confirmation and checkout (a held seat becomes paid by the payment row alone), a refund, the webinar and class plan editors, a collaborator accept or ending, organisation and membership changes and role changes, erasure |

After its commit a door calls `scheduleChatPass`, which never throws. A pool timeout there is only a warning.

### The job

`reconcile-chat-channels` (`lib/stream/chat-channel/reconcile.ts`) is the one job that applies membership, read-only state and deletion at Stream. It alone adds people to managed chats, apart from the Familiarise Support seat, and it alone deletes them. Revocation also removes members, and an erasure also freezes that person's one-to-one chats. It holds a Postgres lease that fails closed, so two runs never overlap.

1. **Fold.** It reads up to 200 marks, works out which channels each names, creates missing rows, bumps each row's `revision`, marks it due, and deletes exactly the marks it read. A mark written meanwhile survives.
2. **Reconcile.** It takes up to 30 due rows, changed ones first. It reads the wanted state from Postgres for the whole batch, reads the batch from Stream, then creates, adds, removes, corrects roles and sets or clears read-only.
3. **Settle.** It writes the result only if the `revision` and the delete columns are still what it read. Otherwise it runs that row once more, then leaves it due.

| Limit or guard           | Value                                                                           |
| ------------------------ | ------------------------------------------------------------------------------- |
| Schedule                 | every 90 minutes on the ticker ([jobs](../40-platform/03-webhooks-and-jobs.md)) |
| Rows a run; marks a fold | 30; 200                                                                         |
| Read-only writes a run   | 100. A row beyond that stays due                                                |
| Pass after a commit      | 10 rows in 5 seconds                                                            |
| Failed row               | 5 min × 2^attempts, at most a day, never gives up                               |
| Stuck row                | 5 attempts or more is counted in the ops digest, under Access revocations       |
| Open channel audited     | at least daily; a read-only one every 30 days                                   |

- **A `429` or an open circuit breaker ends the run.** Rows not yet settled stay due. With the Stream keys missing, a run only folds marks and raises a standing finding.
- **The brake.** On an audit (no change marked), a run never removes more than half of a channel's people. A verdict like that is more likely a bad read, so the row is left alone and reported as `chat-channel-braked`.
- **Who is never removed:** platform staff, Stream's own `system-…` users, and Familiarise Support while an intervention names the channel.
- **Existing data.** `scripts/backfill/backfill-chat-channel-marks.ts` marks existing bookings and plans. It is a dry run unless given `--apply`, and the owner runs it. `--list-unmanaged` prints managed channels at Stream that have no row. The job never touches those.

## The row

`ChatChannel` holds one row per managed channel. Members are not stored.

| Columns                                                 | Meaning                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `kind`, `streamChannelId`                               | the kind and the unique Stream id; only the owner columns of that kind are set (`chat_channel_scope_matches_kind`)            |
| `webinarId`, `classId`, `webinarPlanId`, `classPlanId`  | the owner of an event or team row; set to null on delete, so the row stays long enough to delete the channel                  |
| `userLowId`, `userHighId`, `organizationId`             | a DM's pair, lower id first, and scope (null is personal); one row per pair and scope (`chat_channel_one_per_pair_and_scope`) |
| `revision`, `dirtyAt`, `dueAt`, `attempts`, `lastError` | what the job still owes                                                                                                       |
| `lastSessionEndsAt`, `frozenAt`, `frozenReason`         | what was last confirmed at Stream; the last two are set together (`chat_channel_frozen_has_reason`)                           |
| `purgeStartedAt`, `purgeTaskId`, `purgedAt`             | a delete in progress, and its confirmed end                                                                                   |

## Read-only and deletion

A row is in one of four states. Look for the two that a new booking can leave.

```mermaid
stateDiagram-v2
  accTitle: States of a managed chat
  accDescr: A chat is open until a read-only rule applies, reopens when the rule lifts, goes to delete started 180 days after its last session, and becomes purged when Stream confirms. A new booking revives a purged chat.
  [*] --> Open: created
  Open --> ReadOnly: a rule applies
  ReadOnly --> Open: rule lifts
  ReadOnly --> PurgeStarted: 180 days, no newer message
  PurgeStarted --> PurgeStarted: task running or failed
  PurgeStarted --> Purged: Stream confirms
  Purged --> Open: a new booking
  ReadOnly: Read-only
  PurgeStarted: Delete started
```

A **live session** is one that is not deleted, not tentative, and not `CANCELLED` or `RESCHEDULED`; future ones count. `lastSessionEndsAt` is the latest over every booking that ties the channel's people together in its scope. A paid mentorship counts until its paid period ends. A booking with no session counts from its request, and a class with none from its scheduling period's end.

| Reason, strongest first | When                                                                | Reopens                                  |
| ----------------------- | ------------------------------------------------------------------- | ---------------------------------------- |
| `MEMBER_ERASED`         | a side of a DM is erased or gone                                    | never                                    |
| `ORG_DEACTIVATED`       | the organisation is `DEACTIVATED` or deleted                        | when it is active again                  |
| `MAINTENANCE`           | a room of the event is frozen for maintenance and not yet recovered | on recovery                              |
| `EVENT_CANCELLED`       | the event is cancelled, deleted or gone                             | never                                    |
| `DORMANT`               | the chat's window has passed (below)                                | when a new session moves that date later |

How long a chat stays open is `CHAT_OPEN_DAYS` (`rules.ts`), counted from the last session:

| What ties the people together                           | Days |
| ------------------------------------------------------- | ---- |
| A one-off session                                       | 14   |
| A one-off booking with no session yet, from its request | 30   |
| A mentorship or pack                                    | 30   |
| A paid seat in a webinar or class, for its DM           | 30   |
| An event chat, or a plan's team chat                    | 7    |

Each booking of a pair gives its own closing date and the **latest date** wins, not the longest window. A mentorship that ended 40 days ago does not lengthen a one-off session from last week. When no booking is left to name a window, the short one applies. An open channel is audited at least daily, so a change to these numbers reaches existing chats within about a day.

The reason is written to the channel as `frozen_reason`, and `FrozenChannelNotice` tells the person which rule closed it. A DM that goes dormant also gets an archive notice, sent **before** the freeze: Stream accepts a send into a read-only channel and stores nothing, so no code may take a successful send as stored.

**Retention is 180 days** after the last session, for every kind and organisation, and never while the newest message is younger than 180 days. A recent message delays only the delete; members and read-only state are still applied. A dispute or a support case does not delay it.

## Deleting a chat

Stream hides a channel at once and deletes its messages in a background task, so an empty query proves nothing. The job therefore records the delete only when Stream confirms it.

1. The channel is read-only.
2. Eligibility is read again from Postgres.
3. Under the row's lock, the channel is read again from Stream. It must still be read-only, with no newer message.
4. Only then is Stream asked for a hard delete, and the task id is saved in the same transaction. `purgeStartedAt` is committed before that call, so a crash still leaves a delete to finish.

The next runs follow the task:

```mermaid
flowchart TB
  accTitle: Following a delete task
  accDescr: A running task or a recent attempt waits. A completed task confirms the purge. A failed task deletes again. An unknown task is settled by asking Stream what it still holds.
  A{"What does Stream say<br/>about the task?"}
  W["Wait, ask again<br/>in 5 minutes"]
  Y{"Attempt younger<br/>than 5 minutes?"}
  P["Write purgedAt"]
  R["Delete again,<br/>count a failure"]
  H{"Does Stream still<br/>hold the data?"}
  U["Delete again"]
  A -->|"running"| W
  A -->|"completed, channel gone"| P
  A -->|"anything else"| Y
  Y -->|"yes"| W
  Y -->|"no, task failed"| R
  Y -->|"no, unknown or lost"| H
  H -->|"yes"| U
  H -->|"no"| P
```

| Branch                    | What happens and why                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recent attempt            | The request can outlive the transaction that sent it, so a lost answer may still delete. Nothing is reopened or created before 5 minutes, even if the channel still shows |
| Failed, or an item failed | The delete is issued again under the lock and the row retries with backoff. An absent channel proves nothing after a failure                                              |
| Unknown or lost task      | A channel Stream still returns was not deleted and is reconciled as usual. Otherwise Stream is asked for its deleted channels: listed means the messages remain           |
| Stream cannot answer      | The row fails and nothing is recorded                                                                                                                                     |

Every reopen takes the same row lock, so nobody can reopen a channel between the final check and the delete. A pair that books again while a delete is unfinished gets its new channel only after the delete is confirmed, because a channel created under the same id could be deleted with the old one; until then the open route answers `503`. No Stream retention policy is set.

## Erasure and a direct message

An erased person's chats must stay closed, so a reopen and an erasure are ordered by the person's `User` row.

- Every unfreeze of a DM, and the creation of one, first locks both people's `User` rows (lower id first), then the channel row, and holds both across the Stream call. Either the erasure commits first and nothing is written, or the write lands first and the erasure's freeze follows it.
- After its commit the erasure revokes the person's tokens and freezes their one-to-one chats before any other vendor work. If that fails, the erasure step retries it and the next run of this job, within about 90 minutes unless a backlog is ahead, applies `MEMBER_ERASED`. Group chats stay open and lose the person.
- **The erasure finds those chats by the person's membership at Stream,** not from bookings, which could miss a chat the database no longer links to them.
- **The daily `stream-sync` job waits** while any erasure request of the person is unfinished. The freeze finds the chats through their Stream user, so deleting that user first would leave chats open.
- Every run counts DMs with an erased side that are not yet confirmed read-only, and raises `chat-channel-erased-unfrozen` while any remain.

## Stream's ceilings

`lib/stream/batch.ts` holds them.

| Ceiling                                                           | How it is met                                                                     |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `queryChannels` returns at most 30                                | page by the number returned; stop at offset 1000 and report the list as truncated |
| 100 users or members per request                                  | the first 100 go in the create, the creator first; the rest follow in hundreds    |
| `UpdateChannelPartial`, 300 a minute for the whole app            | 100 read-only writes a run, only when the state differs                           |
| `UpdateChannel`, `QueryMembers`, `UpdateUsers`, 300 a minute each | a `429` ends the run; the rows stay due                                           |
| `DeleteChannels`, 60 a minute                                     | one channel a row, so at most 30 a run                                            |

## Worked example

Charlotte pays for Hannah's webinar on Monday 4 January 2027 at 10:00 IST.

| When                 | What happens                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------- |
| Mon 4 Jan, 10:00 IST | The payment writes an `APPOINTMENT` mark; the pass creates the event row and Charlotte's DM row, and adds her |
| Sat 9 Jan            | The only session ends                                                                                         |
| Sat 16 Jan           | The event chat goes read-only                                                                                 |
| Mon 8 Feb            | The DM goes read-only, 30 days after the webinar, with its notice                                             |
| Wed 10 Feb           | Charlotte books a consultation with Hannah; the mark moves the DM's last session forward and it reopens       |
| Fri 19 Feb           | The consultation ends, and nobody writes again                                                                |
| Fri 5 Mar            | The DM goes read-only again, 14 days later                                                                    |
| Wed 18 Aug 2027      | The DM is deleted, 180 days later                                                                             |

## Why one ledger and one reconciler

**Decided** 16 December 2026 by the owner. **Enforced by** `reconcile-chat-channels`, the one job that derives who belongs.

Chat membership used to be written by many paths, each with its own reading of the rules. An emptied DM was never repaired, a pool timeout after payment left a buyer out, and one path removed a person another still admitted. A table of the channels that should exist, with members derived on demand, gives one reading and something to repair from. The cost is that a change reaches Stream in the pass or the next run, not inside the request. An outage delays it and never loses it.

| Considered                            | Why not                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Keep the writers and repair the sweep | A DM's id is hashed, so a sweep cannot name its pair, and the rules stay duplicated                      |
| A member table                        | It only repeats what bookings record. Who could read a thread on a past date needs a separate access log |
| A dirty flag on the booking rows      | Two buyers of one webinar would write one row inside Serializable transactions                           |
| Stream's own retention policy         | It deletes by message age per channel type and cannot keep a channel whose pair still books              |

## Why a delete counts only when Stream's task completes

**Enforced by** `followPurge` in `reconcile.ts` and `lib/stream/deletion-task.ts`.

Recording the delete when Stream accepted it left a failed task with the messages still at Stream and a row saying they were gone.

**Example.** A delete is accepted at 10:00 and the task fails. At the next run the row still shows no `purgedAt`, the delete is issued again, and the failure is counted.

## Why the erasure freeze holds

**Decided** 12 December 2026 by the owner. **Enforced by** the `User` row locks, `stream-sync`'s wait, and the `MEMBER_ERASED` reason.

The other person keeps the history and cannot post to someone who is gone. No new column records it: the erasure request and the database already hold the facts.

## Where in code

- `lib/stream/chat-channel/reconcile.ts`, `marks.ts`, `dirty-mark.ts`, `after-commit.ts`, `rules.ts`
- `lib/stream/deletion-task.ts`, `lib/stream/erased-user-chats.ts`, `lib/stream/batch.ts`
- `prisma/migrations/20261218230000_chat_channel/`, `20261222150000_chat_channel_purge_task/`
- `scripts/backfill/backfill-chat-channel-marks.ts`, `scripts/stream/stream-sync.ts`

## Deprecated & Superseded Approaches

- Creators on approval, payment and accept, a login-time sync in the browser, a daily membership sweep and a daily expiry job, each writing members. The ledger and reconciler replaced them.
- Retention of 90 or 365 days, or an organisation's `chatRetentionDays`. One 180-day rule replaced them. The unused columns (`chatFrozenAt`, `chatChannelEnsuredAt`, `chatRetentionDays`, `StreamRevocationOutbox.counterpartUserId`) are still in the schema; dropping them, and removing the backfill script, is **(planned)**.
- One 30-day window for every DM, whatever the pair had booked.
- Treating an accepted delete, or an empty query, as deleted.
- Unfreezing a team chat when it was opened.
