---
title: Collaborators — Stream chat
type: reference
status: live
last-reviewed: 2026-12-18
---

# Collaborators: Stream chat

A place on a plan's team opens two kinds of chat: the plan's private team channel and each session's channel. Stream holds a copy of that membership; Postgres holds the truth. This page describes which channels a collaborator is in, how the copy is granted and re-checked, and how it is taken back when a collaboration ends, including when Stream is unreachable.

## Channels

| Channel         | Id                                                                                                    | Stream type | Who is in it                                                                                                                                                 | Who moderates                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Team chat       | `collab-webinar-<planId>`, `collab-class-<planId>` (`collabChannelId` in `lib/stream-channel-ids.ts`) | `messaging` | The host and every accepted collaborator. On an organisation's plan, also its active members who may read messaging or manage the catalogue. Never learners. | The host                                                                                                                        |
| Session chat    | One per webinar or class event                                                                        | `team`      | The host, every accepted collaborator, and learners who hold a seat on that event.                                                                           | The host, the presenter and the `MODERATOR` role (`MODERATOR_COLLABORATOR_ROLES` in `lib/stream/chat-channel/desired-state.ts`) |
| Direct messages | One per pair of users                                                                                 | `messaging` | A learner with a seat and the host or the plan's presenter. Crew are not offered as a direct-message target.                                                 | Not applicable                                                                                                                  |

One function decides who belongs in every chat a collaborator touches: `desiredChatChannelStates` (`lib/stream/chat-channel/desired-state.ts`). The chat reconciler (`reconcile-chat-channels`) applies it, and the open route admits from the same state, so one cannot admit someone the other removes. On an organisation's plan, an active owner, maintainer or manager may stay in the team chat but is never added; a removed collaborator who still holds that role stays. A deactivated organisation's team chats stay closed to everyone but staff.

## Granting

An accept writes a plan dirty mark in its own transaction (`planChatMark`, `lib/collaborators/service.ts`), and `scheduleChatPass` reconciles the plan's chats after the commit: the team chat is created on the first accept, and the collaborator joins it and every session chat of the plan. When Stream is down at the accept, the accept still succeeds; the mark is committed, so the next reconcile adds them. The join route admits them to the room from the `Collaborator` row and calls `fenceCollaboratorGrant` (`lib/stream/access-revocation.ts`) after the grant:

- **Still accepted:** `{ verified: true, lost: false }`. The grant stands.
- **No longer accepted:** it calls `revokeCollaboratorAccess`, which records the revocation and drives it, and returns `{ verified: true, lost: true }`.
- **The row could not be read:** it records a revocation for the sweep to judge, reports once (throttled), and returns `{ verified: false }`.

## Revocation

An ending is different: nothing the former collaborator does afterwards would remove their access, so the obligation is written down.

```mermaid
sequenceDiagram
    participant A as Manager, collaborator or platform
    participant E as endCollaboration
    participant DB as Postgres
    participant P as afterCollaborationEnded
    participant ST as Stream
    participant J as drain-vendor-revocations job

    A->>E: remove, leave or lost standing
    E->>DB: begin transaction
    E->>DB: update the row where the status is the expected one
    Note over DB: the trigger stamps endedAt
    E->>DB: insert the COLLAB_REVOKE intent, if the row had been accepted
    E->>DB: stage the notices
    E->>DB: commit
    E-->>P: the ended row and the intent's generation
    P->>DB: is the user accepted on this plan again?
    alt not on the team
        P->>ST: leave the open rooms
        P->>DB: mark the intent done, only if it is still the generation this request wrote
    else on the team again
        P->>DB: mark the intent done without touching Stream
    end
    Note over P,ST: at most eight seconds, then the request returns
    J->>DB: every 30 minutes, read the intents still owed
    J->>DB: is the user accepted on this plan again?
    J->>ST: finish the removals
    J->>DB: mark the intent done, or record the error and retry later
```

Step by step:

1. **In the ending transaction.** `endCollaboration` (`lib/collaborators/ending.ts`) calls `persistCollaboratorRevocationInTx`, which inserts a `StreamRevocationOutbox` row of kind `COLLAB_REVOKE` for the user and the plan and returns its generation (a timestamp that identifies this writer's order). The status change and the intent commit or roll back together. A row that was never accepted held no access, so no intent is written and no Stream call is made.
2. **After the commit.** `afterCollaborationEnded` calls `revokeCollaboratorAccess(ref, userId, generation)`. It drives the removal inside a budget of eight seconds (`SYNC_COLLABORATOR_REVOCATION_BUDGET_MS`). It never throws; whatever is left stays owed.
3. **Postgres is re-read first.** `driveCollaboratorRevocation` checks whether the user is an accepted collaborator on the plan again (removed and then re-invited and accepted before the drive ran). If so, the drive gives them their team role in the open rooms instead of taking it, and the intent settles.
4. **The Stream work** is `driveCollaboratorRevocation` (`lib/stream/collaborator-access.ts`): it removes the user from the plan's open rooms, keeping a paid learner seat's place. After its writes it reads Postgres again; if the place changed meanwhile it makes another pass, three at most, and leaves a place that keeps changing owed. So a seat refunded during the write is caught by that second read, and one refunded later is taken out by the refund's own revocation, which starts after its commit. Their chats are the chat reconciler's: the ending transaction also writes a plan dirty mark, and the reconcile after the commit removes them from the team chat and the session chats. It returns the list of what is still owed, or null.
5. **Only the writer's own generation settles.** `settleIntents` marks the intent done only if the row is still at the generation this request wrote. If another ending re-armed it in the meantime, it stays owed.
6. **The sweep finishes.** The `drain-vendor-revocations` job runs every 30 minutes (`TARGET_EVERY_MINUTES` in `lib/cron/schedule.ts`) and re-drives every owed revocation through `redriveAccessRevocation`, with the same re-read first. `COLLAB_REVOKE` is one of `UNCAPPED_REVOCATION_KINDS` (`lib/stream/revocation-retry-policy.ts`): after the normal backoff's attempt cap it retries once a day and never gives up, because giving up would leave someone with access the database already took away.

### A seat keeps its own chat

A former collaborator may also hold, or later buy, a learner's seat on one of the plan's events. The reconciler keeps them in that event's chat, because a paid seat makes them a member there, and the room drive keeps their place in that event's room. Their team-chat membership still ends, unless they are an operator of the plan's organisation.

### When Stream is down at removal

The removal still succeeds. The row is `REMOVED` or `WITHDRAWN` in Postgres, the intent is committed with it, and from that moment every gate that reads the row refuses the user: the chat reconciler and the join route. The request's own drive fails or runs out of budget and logs "left owed". The job retries on its schedule until Stream answers. When Stream's keys are not configured at all, no vendor call is made and the intent stays owed until they are.

## Where in code

- `lib/stream/collaborator-access.ts`: `driveCollaboratorRevocation`.
- `lib/stream/access-revocation.ts`: `persistCollaboratorRevocationInTx`, `revokeCollaboratorAccess`, `fenceCollaboratorGrant`, `redriveAccessRevocation`.
- `lib/stream/revocation-retry-policy.ts`: the attempt cap and the kinds that never give up.
- `lib/stream/chat-channel/desired-state.ts`: who belongs in the team and session chats.
- `scripts/cleanup/retry-moderation-enforcement.ts`: the job.
- The general revocation machinery shared with seats and refunds: [channel lifecycle](../stream/10-chat/02-channel-lifecycle.md).

## Deprecated & Superseded Approaches

- **Revoke first, queue a retry on failure** (`enqueueCollaboratorRevocationRetry`). Replaced by the intent written in the ending transaction.
- **A capped `COLLAB_REVOKE`.** It retries daily past the cap.
- **Syncing chat from inside the accept transaction, then a best-effort grant after the commit** (`grantCollaboratorAccess`, `collabChannelAccess`, the session-channel sync and the daily membership reconciler). Replaced by a dirty mark in the accept or ending transaction and the one chat reconciler.
