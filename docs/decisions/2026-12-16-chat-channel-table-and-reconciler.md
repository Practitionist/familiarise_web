# ADR: One ChatChannel table and one reconciler own chat membership, read-only state and deletion

- **Status**: Accepted by the owner on 16 December 2026.
- **Date**: 2026-12-16
- **Author**: Platform engineering
- **Related**: `docs/stream/17-channel-lifecycle.md` (the table, the marks, the job, the rules); `docs/stream/06-channel-management.md`; `.claude/skills/stream/SKILL.md`; issues #2774 "A host direct-message channel with no members is never repaired, so the learner has no conversation with the host", #2649 "Classify pool timeouts in the post-payment chat step and let the sweep re-add paid buyers", #2884 "Keep a team chat membership another rule still grants; re-check a seat after the revocation's room write", #3445 "chat sync's collaborator rechecks and DM reads, and the soft-deleted occurrence rule"

## Context

Chat membership at Stream was written by many paths, each with its own reading of who belongs: the post-payment step, a login-time sync in the browser, the approval routes, the collaborator accept, the daily membership sweep (which skipped every DM, because a hashed `dmo-` or `dmh-` id does not name its pair) and the daily expiry slice that froze and deleted chats. Nothing recorded which channels should exist, so an emptied DM was never repaired, a pool timeout after payment left a buyer out of chat, and one rule removed a person another rule still admitted.

## Decision

1. **One table.** `ChatChannel` holds one row per managed channel (`DIRECT`, `EVENT`, `PLAN_TEAM`) with its owner, the pair and scope of a DM, its read-only state and its reconcile state. Members are never stored; `desiredChatChannelStates` derives them each time.
2. **One reconciler.** `reconcile-chat-channels` is the one writer of chat membership, read-only state and deletion at Stream. Users cannot create channels.
3. **Marks in the transaction.** A second, append-only table `ChatChannelDirtyMark` takes a mark in the transaction that changed access (a statement-level trigger on `BookingStatusHistory`, and `markChatDirty` in the other doors). An insert with no shared key means two Serializable payment transactions for one webinar never conflict. Money paths gain only the mark; their amounts, statuses, ordering and isolation are unchanged.
4. **Who belongs.** Every booking of a pair cancelled or refunded removes both from the DM. A DM from a webinar or class needs a paid seat (or a confirmed free or sponsored seat); an unpaid hold does not qualify. Leaving or being removed from an organisation loses that organisation's chats. Soft-deleted sessions do not count.
5. **Read-only.** A DM goes read-only 30 days after the pair's last session and reopens on a new booking; a paid subscription keeps it open until 30 days after its paid period ends. Event and team chats go read-only 7 days after the last session; a team chat reopens when a new session is scheduled.
6. **Deletion.** A channel is deleted 180 days after its last session, and never while a message is younger than 180 days. It is recorded as deleted (`purgedAt`) only once Stream's delete task completes; until then the row stays due with its task id. One number replaces the 90-day, 365-day and per-organisation retention; `Organization.chatRetentionDays` stops being read. No Stream retention policy is set, and no dispute or support hold delays deletion.
7. **Leave.** "Leave" is removed from managed chats in the UI; "Hide" stays. No Stream grant changes.
8. **Two pull requests.** The first adds the tables, the reconciler and the doors, and removes the old writers. The second drops the columns nothing reads any more (`chatFrozenAt`, `chatChannelEnsuredAt`, `chatRetentionDays`, `StreamRevocationOutbox.counterpartUserId`), moves the erasure chat step onto the reconciler and removes the backfill script.

**Worked example.** Charlotte Brown pays for Hannah Clark's webinar on Monday 4 January 2027. The payment transaction writes an `APPOINTMENT` mark; after the commit, the scope pass creates the `EVENT` row and Charlotte's DM row with Hannah and adds Charlotte to both. The webinar's only session ends on Saturday 9 January. The event chat goes read-only on Saturday 16 January, the DM on Monday 8 February. Charlotte books a consultation with Hannah on Wednesday 10 February; the mark moves the DM's last session forward and the reconciler reopens it. Nobody writes again after the consultation on Friday 19 February, so the DM is deleted on Wednesday 18 August 2027.

## Alternatives considered

- **Keep the writers and repair the sweep.** The sweep cannot name a DM's pair from a hashed id, and every writer would still need the same rules kept in step by hand.
- **A member table.** It records what should be true, which the bookings already record; a history of who could read a thread on a past date needs an append-only access log, a separate decision.
- **A dirty flag on the booking rows.** Two buyers of one webinar would write the same row inside Serializable transactions and one would retry.
- **Stream's retention policy.** It deletes by message age per channel type and cannot keep a channel whose pair still books.

## Consequences

A chat change reaches Stream within the after-commit pass or the next run, not inside the request; a Stream outage delays it and never loses it. The ticker carries one more target, every 90 minutes, because no tick at 5 to 60 minutes has room on every day. Before the first run, the owner runs the backfill (marks only, no Stream call), and the first day runs at 10 channels a run.
