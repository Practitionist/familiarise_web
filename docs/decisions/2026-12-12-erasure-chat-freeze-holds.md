# ADR: The erasure freeze of one-to-one chats holds

- **Status**: Accepted by the owner on 12 December 2026.
- **18 December 2026**: the dormant-chat sweep is retired; the chat reconciler and the erasure's `USER` chat mark now hold the freeze, as `docs/stream/17-channel-lifecycle.md` describes.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: `docs/compliance/02-dpdp-and-privacy.md` (the Stream step of an erasure); `docs/jobs/03-job-machinery-catalog.md` (`stream-sync`); `.claude/skills/stream/SKILL.md`; issue #3430 "Erased person's chats: the DM sweep can reopen one, and stream-sync can delete the Stream user before the freeze"

## Context

When a person is erased, the Stream step of the erasure (`eraseStreamPrincipalFootprint`) freezes every one-to-one chat they are in (`freezeOneToOneChats`), so the other person can read the chat but cannot post to it, and then deletes the person's Stream user. Two jobs could undo or defeat that freeze.

- The dormant-chat sweep (`jobs/stream/expire-event-channels.ts`) loads its pairs once and later unfreezes the pairs whose booking is active again. An erasure that stamped `erasedAt` and finished its freeze between that read and the unfreeze was undone, and nothing froze the chat again, because the erasure's freeze step had already succeeded.
- `stream-sync` (`scripts/stream/stream-sync.ts`) hard-deleted the Stream user of every person with `erasedAt` set. The freeze finds the chats through that user's channel membership, so a sync run between a failed freeze attempt and its retry left the retry with nothing to find, and those chats stayed open.

## Decision

1. The erasure freeze of one-to-one chats must hold. No new column or state is added: both jobs read the erasure facts the database already records.
2. After every unfreeze, the dormant-chat sweep re-reads both people of each pair (`closedSinceLoad`), beside the organisation check it already made. A pair with an erased member is frozen again and keeps its frozen ledger, exactly as a pair whose organisation was deactivated meanwhile. A pair whose member was erased before the sweep read it was already never unfrozen (`staysFrozen`).
3. `stream-sync` skips an erased person while any of their erasure requests is open or owes a step (`UNSETTLED_ERASURE_WHERE` in `lib/compliance/erasure/request-completion.ts`, the same predicate that keeps a request from completing). The erasure's own Stream step freezes the chats and then deletes the user. Once the request is completed, every step including the freeze has been confirmed, and `stream-sync` may delete a Stream user that is still there. An erased person with no erasure request is deleted as before.
4. No second job is added; both changes live in the existing registry jobs.

**Worked example.** Charlotte Brown's consultation chat with Grace Anderson went dormant and was frozen by the sweep. Charlotte books Grace again, and the session ends on Monday 11 January 2027, so the pair is active again and Grace holds no open booking. On Tuesday 12 January the sweep run at 09:00 UTC loads the pair while neither is erased. At 09:00:05 UTC Grace's erasure commits `erasedAt` and freezes the chat. At 09:00:10 UTC the sweep unfreezes it, then reads both people, finds Grace erased, freezes the chat again and keeps the ledger stamped. If Grace's freeze attempt had failed at Stream instead, her request would stay `IN_PROGRESS` with its `STREAM` step owed, and the 10:50 UTC `stream-sync` run would leave her Stream user in place until the retry sweep froze the chat and deleted the user.

## Alternatives considered

- **Accept the sweep's window.** It needs a booking returning to life during an erasure and lasts one sweep run, but nothing would ever close a chat it reopened.
- **Find the chats from the database instead of Stream membership.** `freezeOneToOneChats` could derive the channel ids from the person's consultations and subscriptions, so it would work after the Stream user is gone. It removes the ordering dependency, but changes the freeze itself and can miss a chat the database no longer links to the person.
- **A new column recording that the freeze was confirmed.** The erasure request and its vendor steps already record it.

## Consequences

An erased person's Stream user can outlive the scrub until the request completes, which is how long a failed Stream step already kept it. A chat re-frozen by the sweep receives the same archive notice that a deactivated organisation's chat receives.
