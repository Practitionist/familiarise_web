---
title: Access revocation
type: explanation
audience: engineers who change a path that ends a seat, a booking, a role or an account
status: live
last-reviewed: 2026-12-24
---

# Access revocation

When a seat, a booking or a role ends, how chat and call access is removed. Postgres decides who may be in a channel or a room, and Stream is made to match without waiting for the person's browser.

Chat is also kept right by [the reconciler](02-channel-lifecycle.md), but a removal is done here too, at once.

## Intent first

A door that ends access records what Stream is owed in a `StreamRevocationOutbox` row. Most doors write it in the transaction that ends access, before any Stream call, so a function killed right after the commit still leaves the debt on record. Organisation member removal and the room sweep for a ban, suspension or erasure record it after the commit, as does one sweep that cancels parked consultations and leaves the removal to the job. Look for the three places the work can be finished.

```mermaid
sequenceDiagram
  accTitle: Revoking access when a seat ends
  accDescr: The door writes an intent in the same transaction that ends the seat, then drives the removal at Stream inside the request. A scheduled job drives whatever the request left.
  participant A as Cancel or leave
  participant D as Postgres
  participant S as Stream
  participant J as drain-vendor-revocations
  A->>D: end the seat and write the intent, one transaction
  A->>D: re-read who is still admitted and who is staff
  A->>S: remove from event chat, DMs, then every room (8 s)
  alt every removal landed
    A->>D: intent SENT
  else Stream failed or time ran out
    Note over A,D: the request still succeeds, the intent stays owed
    J->>D: every 30 minutes, take due intents
    J->>S: redo what is still owed (20 s a row)
    J->>D: SENT, or count an attempt and set the next time
  end
```

A fresh intent is held back from the job for two minutes, so the two never race. Its `nextRetryAt` also names its **generation**: a writer settles only the generation it wrote, so a row another writer has re-armed stays owed. A second door for the same person and target re-arms the open row instead of adding one (`stream_revocation_retry_open_key`).

### Who writes what

| Kind                                      | Written by                                                                                                                                                                                                     | `planId` holds | What a drive does                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------- |
| `SEAT_ACCESS_REVOKE`                      | appointment cancel, leaving or being removed from an event, an expert no-show, a lost bank dispute, a conduct removal, account ban, suspension or erasure, the chat job for a learner it finds still in a room | appointment    | removes the person from the event chat, the DMs they no longer share, and every room of the booking |
| `REFUND_ACCESS_REVOKE`                    | a refund that ends a seat                                                                                                                                                                                      | `Refund` row   | turns each refunded seat into a seat intent and drives it                                           |
| `CONDUCT_CALL_BLOCK`                      | a removal for conduct, or a decision that overturns one                                                                                                                                                        | appointment    | kicks and blocks the person in every open room, or unblocks them once overturned                    |
| `COLLAB_REVOKE`                           | a collaboration that ends or is suspended                                                                                                                                                                      | plan           | gives each open room the role they still hold, else viewer for a paid seat, else removes them       |
| `ERASURE_REVOKE`                          | the erasure of a collaborator                                                                                                                                                                                  | plan           | as above                                                                                            |
| `ORG_REVOKE`                              | an organisation member removal that did not fully land                                                                                                                                                         | organisation   | repeats the organisation removal                                                                    |
| `RECORDING_STOP`, `RECORDING_START_CHECK` | recording consent ([consent and control](../30-recordings/01-consent-and-control.md))                                                                                                                          | meeting        | stops a recording, or checks a start                                                                |
| `CLASS_VOICE_CHECK`                       | a class learner who asks to speak, one taken off stage, and a lock ([open and locked class rooms](../20-video/04-in-the-room.md#open-and-locked-class-rooms))                                                  | meeting        | takes the microphone, camera and screen of a learner Stream has not confirmed                       |
| `EVENT_CHANNEL_REMOVE`, `DM_REMOVE`       | nothing writes them                                                                                                                                                                                            |                | settled at once: chat membership is the reconciler's                                                |

The database requires an erasure request on `ERASURE_REVOKE` rows and a user on every other row (`stream_revocation_retry_owner`).

A refund owes nothing when it keeps the seat, or when it is partial and the booking's rule keeps the seat while money remains. A gateway refund decides only when it settles; a refund that fails never ends the seat. A seat that already has an open seat intent is not written twice.

A webinar or class seat bought again while its removal is in flight is put back in its rooms, and a holder of a place on the plan's team gets that team role back (`restoreReadmittedSeats`, `restoreTeamPlaces`). A removal that lands late re-arms the intent, so the sweep repairs it (`rearmReadmittedSeats`).

## The life of an intent

```mermaid
stateDiagram-v2
  accTitle: States of a revocation intent
  accDescr: An intent starts pending, is sent when the removal lands, and otherwise retries with backoff. After several failures some kinds stop and page a person, and the others retry daily.
  [*] --> PENDING
  PENDING --> SENT: removed, or Postgres re-granted it
  PENDING --> RETRY: failed
  RETRY --> SENT: removed
  RETRY --> RETRY: fails again, next slot
  RETRY --> DEAD_LETTER: gives up, some kinds
  SENT --> [*]
```

- **Backoff** is 1, 5, 30 minutes, 2 and 8 hours. After that, some kinds retry once a day and never give up, and others stop as `DEAD_LETTER` and page a person; `lib/stream/revocation-retry-policy.ts` says which.
- **A re-grant settles it.** If Postgres admits the person again (a seat bought again, a collaborator re-accepted, a member who rejoined), there is nothing to remove.
- **Missing Stream keys** spend no attempt; the rows stay due.
- **Alerts.** A row still owed at six attempts is reported once; a recording stop is reported at its first miss. The ops digest counts them, and every owed collaborator revocation with its age, under Access revocations.
- **The sweep's budget.** It starts no row after 16 seconds of its run, and no seat, refund, conduct, collaborator or recording row with under 5 seconds left, so a sliver of time never spends an attempt.

## What a seat removal does

`revokeEndedSeatAccess` (`lib/stream/access-revocation.ts`) removes, in this order: the webinar or class chat; each DM with the plan owner or a presenter that the pair no longer shares in that scope; then every room the booking provisioned, including its extra sessions'. Chat gets at most half of the time, so a slow chat API never starves the rooms.

- **Staff are never removed:** the plan owner, every accepted collaborator and each session's host, even if one also holds a seat. Someone their organisation has barred from hosting is not staff.
- **Room progress is saved.** A class with many rooms resumes after the last confirmed one (`resumeAfter`); buying the seat again restarts the scan.
- **A room that refuses the removal** is excused only if Stream says it has ended.

## A join that races a removal

A join that passed its check just before a cancellation committed could add the person back after the removal ran. So every path that adds a member re-checks afterwards: the join route, the pre-add after a payment, and provisioning and reopening.

```mermaid
flowchart TB
  accTitle: The check after adding someone to a room
  accDescr: After writing membership the seat is read again. A lost seat is revoked and the join refused. An unreadable seat is queued for the sweep, and only a host is still admitted.
  W["Member written<br/>to the call"]
  F{"Seat re-read"}
  OK["Admitted"]
  L["Revoke again,<br/>403 BOOKING_ENDED"]
  U["Write seat intents,<br/>report once"]
  H{"Caller is host?"}
  E["503 SEAT_UNVERIFIED"]
  W --> F
  F -->|"still admitted"| OK
  F -->|"seat ended"| L
  F -->|"cannot read"| U
  U --> H
  H -->|"yes"| OK
  H -->|"no"| E
```

A collaborator gets the same check on their row, with `403 COLLABORATION_ENDED` or `503 COLLABORATION_UNVERIFIED`. If a new room cannot be saved, the members just added to its call are taken out again, since removals find rooms only through `Meeting` rows.

## Organisation member removal

`revokeMemberStreamAccess` (`lib/stream/org-access-revocation.ts`) runs when a member is removed. It revokes their Stream tokens issued before the removal, removes them from the organisation's webinar, class and organisation-scoped DM channels, and removes them from its live and upcoming calls. An incomplete pass says so and queues `ORG_REVOKE`. A retry uses the time the removal was recorded as the token cut-off, so it never revokes a token the person got after rejoining. A removed member who has rejoined is skipped. More open calls than one pass covers (100) counts as incomplete.

The browser then asks for a new token when Stream refuses the old one, and gets one only if the server still allows it ([clients and tokens](../40-platform/01-clients-and-tokens.md)).

## Why revocation is driven by the server and retried from a record

**Enforced by** the `persist…InTx` writers, `UNCAPPED_REVOCATION_KINDS` and `settleRefundSeatTx`.

Postgres knows who is entitled, so the door that ends an entitlement pushes that to Stream and leaves a row behind for whatever does not land. Some kinds retry for ever, so that a removal is not abandoned. A refund decides its seat once, when it settles.

| Considered                                                         | Why not                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Rely on the person's own browser to sync                           | It waits on the very person who is losing access                               |
| Six attempts for every kind, then list what was left               | A person would keep access until someone read the list and acted               |
| Never give up on any kind                                          | The owner named the kinds that never give up                                   |
| Decide a refund's seat when the refund is only reserved            | It counts money still at the gateway as returned, and that refund may yet fail |
| Write the intent just after the commit, where a transaction exists | The record would not commit with the change that owes it                       |

**Example.** Charlotte's refund is reserved at 10:00 IST and settles at 10:20. Her seat is decided at 10:20.

## Organisation wind-down completion

`wind-down-deactivated-orgs` (`jobs/stream/wind-down-deactivated-orgs.ts`) finishes a deactivated or deleted organisation. It runs at 03:55, 04:55 and 05:55 UTC, and each run takes at most 2 organisations and 10 recently removed members, in turn, within 5 minutes.

1. **Calls and chats.** It ends the organisation's live calls. It writes `STREAM_ORG_WOUND_DOWN` only when there was no error and every chat tagged with the organisation reads read-only or deleted with nothing pending. The deactivation marked those chats; the reconciler freezes them, and this job never freezes one itself.
2. **Recordings.** At the organisation's retention (90 days by default) it claims recordings as `EXPIRED` and deletes the files, 10 at a time. It writes `STREAM_ORG_RETENTION_COMPLETE` only when retention has passed and nothing is left: a full batch, an active transfer, a lost claim or a failed delete all withhold it.
3. **Removed members** of the last 72 hours have their removal repeated, with the same token cut-off.

## Worked example

Charlotte and Priya hold seats in Hannah's class. On Monday 11 January 2027 at 10:00 IST Hannah cancels the class. The cancel route writes one seat intent each for Charlotte and Priya in its transaction. The drive removes both from `class-<id>`. Priya also has a paid consultation with Hannah, so she stays in their DM; Charlotte does not and is removed. Stream answers with an error on the second room. The cancel still succeeds, Charlotte's and Priya's rows stay owed, and at the next half hour the job finishes that room and marks them `SENT`.

## Where in code

- `lib/stream/access-revocation.ts`, `revocation-intents.ts`, `revocation-retry-policy.ts`, `lib/retry/backoff.ts`
- `lib/stream/conduct-call-block.ts`, `collaborator-access.ts`, `org-access-revocation.ts`, `event-channel-service.ts`
- `scripts/cleanup/retry-moderation-enforcement.ts`, `jobs/stream/wind-down-deactivated-orgs.ts`
- `lib/booking/seat-leave.ts`, `lib/payments/operations/booking-refund.ts`, `lib/collaborators/ending.ts`
- `app/api/meetings/[meetingId]/join/route.ts`, `lib/meetings/seat-call-members.ts`

## Deprecated & Superseded Approaches

- Revocation that waited for the affected person's browser to run a channel sync. Every door now writes an intent.
- Removing a chat member from a request without an intent for the rooms.
- The kinds `EVENT_CHANNEL_REMOVE` and `DM_REMOVE`, and `counterpartUserId`, which nothing writes.
