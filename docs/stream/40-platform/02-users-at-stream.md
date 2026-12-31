---
title: Users at Stream
type: explanation
audience: engineers who change what Stream learns about a person, or what a ban or erasure does there
status: live
last-reviewed: 2026-12-24
---

# Users at Stream

What Stream knows about a person, and what happens to it on a ban, a removal and an erasure.

## What Stream is told

Stream returns a user's stored fields to every member of a shared channel, so it is told four things and no more. `toStreamUser()` (`lib/stream/user-payload.ts`) is the only builder:

| Field   | Value                             |
| ------- | --------------------------------- |
| `id`    | the Familiarise user id           |
| `name`  | the display name, else the id     |
| `image` | the avatar, left out when empty   |
| `role`  | always `user` (`mapRoleToStream`) |

No email, phone or other contact data is sent. Platform staff are plain Stream users too: Stream's `admin` role bypasses channel permissions, so staff act through server routes that record what they do, and no role is exempt from minting tokens only for itself.

A few Stream users have no `User` row, never log in and never get a token:

| Id                       | Used for                                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `system-video`           | owns every video call; never a member ([rooms and calls](../20-video/01-rooms-and-calls.md))                                      |
| `familiarise-support`    | the visible member staff post as during a support intervention ([support chat](../../support/06-chat-access-and-intervention.md)) |
| `system-booking-context` | authored retired booking cards, which are hidden                                                                                  |

## When a user is written

A user is upserted when their browser connects to chat, and before the server names them in a channel or a call. Someone who never opens chat is still written by those two server paths, and the video client sends their current name and avatar each time it connects, so what others see stays fresh. Recent writes are remembered in memory for five minutes. From the browser a person can write only themselves, staff and admins may write others, and a banned account is refused.

- **Consent.** Without `STREAM_DATA_PROCESSING` consent nobody is written. A batch leaves them out and writes the rest.
- **A deleted or deactivated account** makes Stream refuse the whole batch and name it. It is taken out, the rest are sent again, and the run reports it once. A single connect for such an account is answered as `account-disabled`, and a person without consent as `consent`. Both are returned values, not errors: production hides the text of an error a server action throws, so the browser could not tell them apart.
- **Search never creates a user.** Only an action that needs the person at Stream does.
- The result's `droppedIds` lists everyone not written, and a caller building a member list leaves them out.

To check an app that was configured before staff became plain users, query Stream for users whose role is `admin`. There should be none; set any to `user` and revoke their tokens.

## Ban and suspension

A moderation action commits the ban, the session revocation and the rest in one transaction. The Stream step runs after, and its outcome is written on the action (`ModerationAction.sideEffects.stream`) so that it can be seen and retried.

```mermaid
flowchart TB
  accTitle: The Stream step of a moderation action
  accDescr: After the commit the Stream step runs. Success is recorded. Failure is recorded, shown to the moderator and retried by a job until it lands, the ban is lifted, or it gives up and alerts.
  C["Action committed"]
  T{"Action"}
  B["Revoke tokens and<br/>deactivate the account"]
  S["Revoke tokens"]
  M["Soft-delete the<br/>reported message"]
  O{"Stream<br/>answered?"}
  OK["stream: ok"]
  F["stream: failed,<br/>moderator warned"]
  J{"Job: still<br/>applies?"}
  K["stream: skipped"]
  G["gave_up,<br/>error alert"]
  C --> T
  T -->|"ban"| B
  T -->|"suspension"| S
  T -->|"remove message"| M
  B --> O
  S --> O
  M --> O
  O -->|"yes"| OK
  O -->|"no"| F
  F --> J
  J -->|"ban lifted or over"| K
  J -->|"yes, retry"| O
  J -->|"6 attempts or 72 h"| G
```

| Action                      | At Stream                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Permanent ban               | tokens issued before now stop working, and the account is deactivated; history stays                                            |
| Suspension                  | tokens issued before now stop working. A token minted after the suspension ends works, because every token carries an issued-at |
| Removing a reported message | soft delete: the text stops being served and the evidence survives an appeal                                                    |

- The retry job is `drain-vendor-revocations`, every 30 minutes (`scripts/cleanup/retry-moderation-enforcement.ts`). It also retries a failed collaborator revocation from the same summary, and a failed restore after a ban is lifted.
- An account Stream does not hold has no token to revoke. A deleted one is settled at once, because it can never connect. One Stream has never seen stays owed for the hour a token lives plus five minutes, because its first connect would create it; then the job settles it. Neither is reported to Sentry. A member removed from an organisation follows the same rule (`lib/stream/account-gone.ts`).
- A failed Stream step shows the moderator that the person's existing chat token still works, and the queue marks the report as incompletely enforced.
- **Lifting a ban** (`POST /api/staff/moderation/reports/[reportId]/unban`, admins only) clears the ban and always calls `restoreStreamAccess`, which clears the token revocation and reactivates the account, even if the database was already clear.
- Calls and rooms of a banned person are removed by [access revocation](../10-chat/03-access-revocation.md), as is an organisation member's removal.

## Erasure

The erasure's Stream step is recorded on `VendorErasureOutbox` and is the only thing that deletes an erased person at Stream (`runStreamDeletionStep`, `lib/compliance/erasure/stream-deletion.ts`).

1. Revoke the person's tokens and freeze their one-to-one chats, so the other person can read but not post. Either failure fails the step, and the freeze is tried even when the revoke fails. One attempt freezes at most 100 chats; the step then fails and its retry freezes the rest.
2. Record that a delete is being issued, then ask Stream to hard-delete the user and their messages.
3. Wait for Stream's task. `completed` settles the step. A failed task is deleted again on the next attempt. A task Stream no longer knows, or a delete whose task id was lost followed by "no such user", fails the step for a person to confirm at Stream.

Until the step settles, the daily sync below leaves the person's Stream user alone ([erasure and a direct message](../10-chat/02-channel-lifecycle.md#erasure-and-a-direct-message)).

## The daily sync

`stream-sync` (`scripts/stream/stream-sync.ts`) walks Stream's users and reconciles them with the database. It runs at 08:50, 09:50 and 10:50 UTC, five pages of 100 a run, and remembers where it stopped ([jobs](../40-platform/03-webhooks-and-jobs.md)).

| Stream user                                                                                                | What happens                |
| ---------------------------------------------------------------------------------------------------------- | --------------------------- |
| in the database, not erased                                                                                | kept                        |
| not in the database                                                                                        | soft-deleted                |
| erased, with no unfinished erasure request                                                                 | hard-deleted, with messages |
| `system`, the support user, ids starting `system-` or `recording-egress-`, or `STREAM_SYNC_EXCLUDED_USERS` | never deleted               |

- Deletes go 100 at a time and at least 10 seconds apart, which is Stream's limit. An accepted delete is not a finished one.
- On each page it also removes any `email` that an older version stored on a Stream user. Deleted users are skipped. A failed scrub fails the run and replays that page next time.

`stripStreamUserEmails` still removes `email` from what the server returns to a browser. Removing it once no Stream user holds an email is **(planned)**.

## Why Stream is sent an allowlisted user

**Decided** 5 November 2026 by the owner. **Enforced by** `toStreamUser()` and `__tests__/stream/user-actions.test.ts`, which assert the exact object.

Every member of a shared channel can read a Stream user's fields, so anything sent there is visible to co-members. Chat needs a name, an avatar and a role, and nothing reads more back.

| Considered                         | Why not                                                       |
| ---------------------------------- | ------------------------------------------------------------- |
| A one-off script to clean old data | Needs a person to run it, and does nothing if a field returns |
| A second job for the cleanup       | It would walk the same users `stream-sync` already pages      |
| Stop sending and wait              | Users never written again would keep the old field            |
| Strip it only from our responses   | The browser talks to Stream directly                          |

**Example.** Priya joins a class chat. Charlotte's browser receives Priya's name and avatar, and no contact detail.

## Why ban state is one row and two phases

**Decided** 11 July 2026. **Enforced by** `User.banned` and `User.banExpires`, and `lib/moderation/side-effects.ts`.

The ban, the sessions and the holds must not half-apply, so they commit together. A call to another service cannot join that transaction, so it runs afterwards and records its result.

| Considered                                    | Why not                                          |
| --------------------------------------------- | ------------------------------------------------ |
| Separate `suspendedAt` and `bannedAt` columns | The action log already records who, when and why |

## Why the recorded outcome is the retry queue

**Decided** 30 August 2026. **Enforced by** `sideEffects.stream` and the retry job.

A ban once reported success while Stream was unreachable and the person's token still worked. The record on the action is now read by the moderation screen and by the job, so it cannot say one thing and do another.

| Considered                           | Why not                                         |
| ------------------------------------ | ----------------------------------------------- |
| A second outbox table for moderation | Two records of one fact to keep in step         |
| Hard-delete a reported message       | It destroys the only copy of what was moderated |

**Example.** A ban at 10:00 IST finds Stream down: the screen says the token still works, and the job revokes it at the next half hour.

## Where in code

- `lib/stream/user-payload.ts`, `actions/stream/chat/user.action.ts`, `lib/stream-cache.ts`, `lib/user.ts`
- `lib/stream/system-users.ts`, `lib/stream/support-user.ts`
- `lib/moderation/side-effects.ts`, `app/api/staff/moderation/reports/`
- `lib/compliance/erasure/stream-deletion.ts`, `lib/compliance/erasure/scrub-user.ts`, `scripts/stream/stream-sync.ts`

## Deprecated & Superseded Approaches

- Mapping accounts, then staff and admins, to Stream's `admin` role, with staff able to mint tokens for others.
- Sending `email` in the user upsert.
- A second per-person revocation row beside the erasure's `STREAM` step.
- A `searchUsers` function, and a user search that also listed unrelated people and created them at Stream.
