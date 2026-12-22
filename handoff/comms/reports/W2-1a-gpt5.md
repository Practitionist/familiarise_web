# W2-1a: outside review round 5 on #3604

New head: `96fde0cc3` (pushed). It contains dev `c2d8ca36f`.

## Commits

- Tests: `b43e2269e`, `0e42916c7`.
- Fixes and docs: `c284ce471`, `b5b3874f2`.
- Docs and test (audit-row retention): `96fde0cc3`.

## Findings

### 1. P1 sponsor departure before erasure revived by it: legit

Evidence (`88621cd41`): `withoutDepartedSponsors` (desired-state.ts) dropped erased learners from the departure lookup, so a learner removed from their sponsor before the erasure kept the seat. The scrub (`scrub-user.ts:1424`) rewrites `PENDING`, `ACTIVE` and `SUSPENDED` to `ERASED` and is the only writer of `ERASED`; nothing on the membership row (no transition stamp) survives that write.

Fix:
- `c284ce471`: the lookup covers every sponsored learner again.
- `b5b3874f2`: the scrub's existing per-organisation `USER_ERASURE_PROCESSED` audit row now sets `targetOrgMembershipId` (an existing indexed column) and `details.previousStatus` (the status the erasure replaced, from the membership read the webhook payload already uses). `erasedWhileActive` reads those rows; a seat counts for an erased learner only when its membership is `ERASED` and the audit says it was `ACTIVE`. No schema change. An erasure recorded before this change (none exist: prod and dev have 0 erased users) has no `previousStatus` and fails closed (the seat does not count).

| Status before the erasure | What the scrub writes | Treated now | Test |
| --- | --- | --- | --- |
| `ACTIVE` | `ERASED`, audit `previousStatus: ACTIVE` | the seat counts: DM read-only, survivor kept | "stays read-only with the other person in it: a seat an organisation paid for, on another organisation's webinar" (and "…on a personal webinar") |
| `SUSPENDED` | `ERASED`, audit `previousStatus: SUSPENDED` | departure: the seat does not count, both leave | "takes both people out when the pair had no link of its own: a sponsored seat whose learner the sponsor suspended before the erasure" (failed first on `0e42916c7`) |
| `PENDING` | `ERASED`, audit `previousStatus: PENDING` | does not count, both leave | "…a sponsored seat whose learner's membership was still pending" (failed first on `0e42916c7`) |
| `REMOVED` | unchanged (`REMOVED`) | departure, as before the erasure | "…a sponsored seat whose learner the sponsor removed before the erasure" (failed first on `b43e2269e`) |

Residual: the status is the one read just before the scrub's transaction (as for the webhook); a suspension committing during those seconds is recorded as `ACTIVE`.

## 2. P2: a never-accepted invitation counted as a presenter link — legit

**Evidence.** The erasure branch of `PRESENTER_PLACE` did not require `acceptedAt`. `endCollaborationsForUser` ends both `PENDING` and `ACCEPTED` places as `REMOVED` with a null actor.

**Fix.** The erasure branch now requires `acceptedAt`.

**Tests.** Two shapes of the same test:
- "a co-presenter invitation never accepted" failed first.
- "a co-presenter a moderator removed before the erasure" passed before and after. A ban records the moderator in `endedByUserId` (`endCollaborationsAsModeration`, `lib/moderation/side-effects.ts:519`), so it is excluded. The round-4 known limit ("banned then erased still counts") was wrong; I withdrew it in the PR body.

**Remaining edge.** If the moderator's own account is later deleted, `endedByUserId` is set to null, and that place would count again.

### 3. P2: the DM stayed writable until the inline freeze, which ran late, and nothing showed a pending freeze — legit

**(a) Freeze first.**
- **Before:** the freeze ran inside `settleStreamDeletion`, after the session stamps, the team revocations and the cohost emails.
- **Now:** `scrubUser` calls `prepareStreamPrincipalDeletion` (revoke the person's tokens, freeze their one-to-one chats) as the first call after the commit, when an erasure request exists.
- It is best effort: the `STREAM` step repeats it and owns the retry and the failure report.
- Test: `erasure-stream-principal-leg.test.ts` "freezes them first after the commit, before the team revocations". It failed first.

**(b) Visible to operators.**
- `erasedChatsAwaitingFreeze()` in `reconcile.ts` counts `DIRECT` rows that are created and not purged, have an erased side, and whose `frozenReason` is not `MEMBER_ERASED`.
- Each run records the count in its summary as `erasedAwaitingFreeze`. When the count is above zero, the run records the standing finding `chat-channel-erased-unfrozen` in the admin system events, at most once a day. Sentry is not paged.
- I did not add a gauge, and did not touch `pending-ages.ts` or `betterstack-telemetry.ts`.
- Tests:
  - `chat-channel-reconcile.test.ts` "reports, once a run, the chats of erased people not yet read-only" (failed first);
  - `chat-channel-erasure.db.test.ts` "are counted from the erasure's commit until the reconcile makes them read-only" (failed first; this one runs the real query).

## Same class elsewhere

- I grepped for `endedByUserId: null`. The only predicate that relies on it is `PRESENTER_PLACE`. The other null-actor ending is expiry, which writes `EXPIRED`, not `REMOVED`.
- `withoutDepartedSponsors` is the only place that special-cases erased people's departures. For the survivor, `applyPeopleAndOrgs` checks departure from the chat's own organisation, unchanged.
- No other post-commit freeze exists.

## Checks on `b5b3874f2`, under the heavy lock

- **Pre-push copy:** generate, cold tsc, eslint, prettier, the archaeology guard and the session-link check all passed (rc=0).
- **Whole jest:** 2179/2179 suites, 23491/23491 tests passed.
- **Database tier.** Ran:
  ```
  scripts/dev/db-tier-local.sh … '__tests__/db/(stream/|booking/|enterprise/|.*erasure|.*compliance|.*chat|self-service-deletion)'
  ```
  220/220 suites, 1649/1649 tests passed; the migration gate passed (46 migrations).
- **Red runs:**
  - `/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt4/red5-db.log`: 3 failed out of 13 tests.
  - `/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt5/red6-db.log`: 2 failed out of 15 (suspended, pending).
  - `/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt4/red5-freeze-first.log`
  - `/tmp/claude-0/s/560398072242/scratchpad/logs/W2-1a-gpt4/red5-run-report.log`
- **Prisma client:** regenerated from `/home/user/familiarise_web`.

## Docs, skills, comments

- `docs/enterprise/40-compliance-and-data/02-deletion-policy.md`: the erasure audit row carries `targetOrgMembershipId` and `details.previousStatus`, read by the chat reconciler.
- `docs/stream/17-channel-lifecycle.md`: which links the erasure ends and still count (only an `ACTIVE` membership the erasure ended); freeze-first; the count and the standing finding.
- `docs/enterprise/50-operations/03-monitoring.md`: new `erasedAwaitingFreeze` summary field, and what a non-zero value means.
- `docs/compliance/02-dpdp-and-privacy.md`: the scrub freezes first after the commit.
- `.claude/skills/stream/SKILL.md`: which links count; the operator signals.
- `.claude/skills/compliance/SKILL.md`: freeze first after the commit; the audit row's membership and prior status.
- Code comments: `PRESENTER_PLACE`, `departures`, `withoutDepartedSponsors`, `erasedChatsAwaitingFreeze`, and the scrub's freeze-first comment, each stating the current rule.
- Agents and nested AGENTS.md: none needed. I ran `grep -rln erased .claude/agents lib/stream/AGENTS.md lib/compliance/AGENTS.md` and nothing matched.
- PR body: an "Outside review 5" table; the writable-window paragraph corrected; the checks updated; no open Needs decision; the last line is the 🤖 line. The live body's footer had been replaced with "_Generated by…_"; I restored it.

## Audit-row retention (correction)

My earlier hand-back said the erasure audit row "has no updater or delete path in code". That was wrong.
- `scripts/cleanup/prune-audit-logs.ts` deletes `OrgAuditLog` rows by category.
- `USER_ERASURE_PROCESSED` is category `SYSTEM`, which is in `KEEP_2Y_CATEGORIES`, so the row is deleted two years after the erasure.
- The append-only trigger (`assert_org_audit_log_append_only`) allows a delete only after two years, or under the `familiarise.org_audit_purge` setting.

**Consequence:**
- The DM is due for deletion at most 180 days after the erasure, because no session or message can follow it. So the row outlives the chat by at least 18 months.
- Once the row is pruned, the seat stops counting (fails closed).

**Where this is now stated** (`96fde0cc3`):
- `docs/enterprise/40-compliance-and-data/02-deletion-policy.md` (which also had "stays past the erasure", now qualified "for its two-year retention");
- `docs/stream/17-channel-lifecycle.md`;
- both skills;
- the PR body's round-5 row;
- the `erasedWhileActive` comment ("or one whose row was pruned, does not count").

**New database case:** "takes both people out of a sponsored seat's DM once the erasure's audit row is pruned" in `chat-channel-erasure.db.test.ts`. It erases an `ACTIVE` sponsored learner, then deletes the audit row under the purge setting before the reconcile; both people are removed. Nothing pinned this before.

**Checks on `96fde0cc3`:**
- Pre-push copy: generate, cold tsc, eslint, prettier, the archaeology guard and the session-link check all passed (rc=0). Whole jest: 2179 of 2179 suites, 23491 of 23491 tests.
- Database tier on `__tests__/db/stream/chat-channel`: 3 of 3 suites, 34 of 34 tests.

## Needs decision

None.

## Not verified

- Stream is faked everywhere. I did not observe the early freeze against live Stream, nor how a cold start delays it.
- When the scrub runs without an erasure request (no `STREAM` step), there is still no inline freeze. The `USER` mark and the reconciler cover that path.
- Admin console: I did not view a recorded `chat-channel-erased-unfrozen` system event there.
