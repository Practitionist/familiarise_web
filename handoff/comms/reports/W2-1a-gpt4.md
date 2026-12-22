# W2-1a: outside review round 4 on #3604 (erasure chat state, commit 830287cc6)

New head: `88621cd41` (pushed). Dev `c2d8ca36f` merged (#3609 and #3625). The PR has 211 changed files on GitHub.

## Commits after `ebfb4cb0d` for the owner's reviewer

- `3bc511e05` tests: three link shapes the erasure ends; the race test that asserted the reopen now asserts none; a new in-flight erasure test. Seeds moved to `__tests__/db/stream/harness-chat.ts`.
- `7ba4c3e4e` fix: the DM's erased side comes from its pair; `requirePairLive` plus the lock order in `reconcile.ts`. Its `pairMembers` helper was replaced by `88621cd41`.
- `f3461e908` docs: lifecycle doc, stream and compliance skills, privacy doc.
- `a2ee857a0` merge of dev `ba3d8b538` (#3625).
- `181b0c5e7` test: a pair whose bookings were all cancelled before the erasure.
- `88621cd41` fix: the survivor stays only while a link stands, and the links the scrub ends still count.
- `1e4822bba` merge of dev `c2d8ca36f` (#3609). It sits below `181b0c5e7` in history.

## Verdicts

| # | Finding | Verdict | Evidence, then fix |
| --- | --- | --- | --- |
| 1 | P1: a fresh reconcile undoes the DM freeze when the erasure ended the pair's only link | legit | Evidence: `desired-state.ts` (old 438) added candidates only when a link survived. `memberErased` was set only in `applyPeopleAndOrgs` from candidates. A recent DM read `frozen: null`, and `reconcileLive` reopened it and removed both people. Fix: `draftDirect` reads `erasedAt` and sets `memberErased` from `userLowId`/`userHighId`. The links the scrub ends still count: the sponsor rule ignores an erased learner's `ERASED` membership, and `PRESENTER_PLACE` counts a place `REMOVED` with `endedByUserId` null whose presenter is erased. Survivor rule: both people are candidates while a link stands. The erased person then drops out as out of scope, and `finish` keeps the other one as permitted only (read-only). |
| 2 | P1: a reconcile that read the pair before the erasure can reopen the DM until the mark folds | legit | Evidence: `underRowLock` checked only the `ChatChannel` revision, and the PR's own race test asserted the reopen. Fix: `requirePairLive` (`reconcile.ts`) reads both `User` rows `FOR SHARE`, ascending id, inside the lock transaction and holds them across the Stream write. It covers every DIRECT unfreeze and also the DIRECT create, which is the same class because a new DM is writable. An erased or missing side throws `Moved`, so there is no Stream write and an immediate re-read; a second refusal leaves the row due. |

## Non-DIRECT kinds

Checked, no change: an erased seat or collaborator leaves an `EVENT`/`PLAN_TEAM` roster and the chat stays open. Their unfreeze takes only the `ChatChannel` lock. The existing unit cases and database case pass.

## Lock order

The pair's `User` rows (`FOR SHARE`, ascending id) come first, then the `ChatChannel` row (`FOR UPDATE`).
- The scrub's transaction updates `User` first, which takes FOR UPDATE because the unique email changes. It never locks `ChatChannel`.
- An account removal locks `User`, then cascades `SET NULL` onto `ChatChannel`.
- Inserts into `ChatChannel` take only `FOR KEY SHARE` on `User`, which is compatible with `FOR SHARE`.

So no new deadlock pair appears. The reverse order (`ChatChannel` first) would have deadlocked against an account removal.

## Worst-case time an erased person's DM stays writable

- After the erasure commits, no reconcile can reopen or create the DM.
- The DM stays writable for the other person only until the first of two events: the erasure's STREAM step freezes it (after the commit, retried by its outbox), or a reconcile of the row.
- With Stream healthy, that reconcile is the next job run, within 90 minutes, when fewer than 30 dirty rows and fewer than 200 marks are ahead.
- A backlog adds one 90-minute run per 30 rows ahead.
- A failing Stream call retries the row after 5 min × 2^attempts, at most a day apart, until Stream answers. A Stream outage is unbounded for both paths.

## Answer to the orchestrator's question 2 (survivor with no booked link)

**The rule.** At `7ba4c3e4e` the survivor stayed even with no link at all, which broke the owner's rule. That is fixed in `88621cd41`.

**What the scrub ends.**
- It marks the person's org memberships `ERASED`, which drops a seat that membership sponsored.
- It ends their collaborations `ACCEPTED`/`PENDING` → `REMOVED` with `endedByUserId` null (`endCollaborationsForUser`), and sets `expertProfile.deletedAt`, which drops a presenter link.
- It does not cancel bookings. Erasure is refused while any booking is active, and seats, consultation and mentorship statuses and plan hosts are untouched.

**Can the code tell the two cases apart?** Yes, cheaply. Both scrub-ended links are now counted. The booking-status filters still exclude a cancelled or refunded booking. So a pair whose bookings were all cancelled or refunded before the erasure has no link, and both people leave. The test "takes both people out when every booking of the pair was cancelled before the erasure" failed first, on `181b0c5e7`.

**Limit:** a presenter banned, which is also `REMOVED` by no one, and erased later still counts as linked. Their DM stays read-only with the other person in it instead of emptying.

## Scope per fix

| Person | Fix 1 | Fix 2 |
| --- | --- | --- |
| Learner on a seat paid by org A (B's or a personal webinar), erased | Host stays in the DM (scope B, or A), read-only `MEMBER_ERASED`; event chat drops the learner, stays open | No reopen after the commit |
| Sponsored learner, host erased | Stays read-only while the seat counts (still in A) or another booking links the pair in scope; out on leaving A with no other link, or leaving the DM's org | Same |
| Co-presenter erased | DM with a seat holder read-only, the learner kept; event and team chats drop them | Same |
| Personal pair | Read-only with the survivor while a booking stands; both leave if all were cancelled or refunded | Same |
| Host, co-host, moderator collaborator, org operators, staff, Support | Unchanged | A DM reopen or create may wait for an erasure's user-row write |

## Checks

On `88621cd41`, each under the heavy lock:
- **Prisma generate, cold tsc, lint, format, guards:** generate rc=0; cold tsc rc=0 (193 s); eslint and prettier on the changed files rc=0; archaeology rc=0. Log: `/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt4/merge-checks/summary.txt`.
- **Jest, `__tests__/stream`, `__tests__/chat` and `__tests__/reviews`:** 170/170 suites, 1760/1760 tests.
- **DB tier**, `scripts/dev/db-tier-local.sh … '__tests__/db/.*(chat-channel|erasure|review)'`:
  - 22/23 suites, 248/249 tests. Migration gate ok (46 migrations).
  - The failure was `chat-channel-schema` "two buyers of one webinar" (Serializable `TransactionWriteConflict`, unchanged test). It passed alone on the same head (1/1 suite, 8/8 tests, `rerun-schema.log`).
- **Cron reference:** `--check` matches.
- **Session trailers or links:** none.
- **Main checkout:** Prisma client regenerated from `/home/user/familiarise_web`.

On `a2ee857a0`:
- **Pre-push copy:** all steps rc=0; whole jest 2175/2175 suites, 23456/23456 tests.
- **Whole database tier:** 300/301 suites, 2392/2394 tests. The failure was `review-score-catch-up` at its 20 s transaction timeout under load; it passed alone (1/1 suite, 10/10 tests).

Red logs:
- `/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt4/red-db.log` (5 failed, each "reopened" true)
- `/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt4/red2-db.log` (the cancelled case: host not removed)

## Doc, skill and agent files touched

- `docs/stream/17-channel-lifecycle.md`: the erased side comes from the pair; which scrub-ended links count; the survivor rule; the lock order; the real writable bound replacing "next job run"; the test table row.
- `docs/compliance/02-dpdp-and-privacy.md`: the reopen waits on the user row; the survivor keeps the chat while a booking stands.
- `.claude/skills/stream/SKILL.md`: the erasure line now states the pair read, the share lock and the survivor rule.
- `.claude/skills/compliance/SKILL.md`: one sentence on the user-row ordering.
- No agent files: checked, none names this behaviour.

## Not verified

- No race against live Stream; Stream is faked in every test.
- The scrub's 20 s transaction can wait up to 15 s on a reopen's share lock if a Stream write hangs. A scrub that then times out rolls back for its door to retry. Not tested.
- Preview: erasing a learner whose only link is an org-funded seat leaves the host's DM read-only with the notice, and the host still in it.

## Needs decision

None.
