# W2-6 outside review round 6: PR #3629 (support operating fixes)

Branch `claude/comms-support-ops` moves from `8e44d2682` to `7c65a9451`. `dev` `16d74386d` is merged.

Commits:
- `ab3afd029` — test: a presenter reply loses to a close that commits between its read and its write.
- `80d7596eb` — fix: every public turn writes only in the status it read.
- `63b081298` — merge of `dev` `44dcf9453`.
- `654a3f60e` — merge of `dev` `16d74386d`.
- `7c65a9451` — privacy policy: Turnstile also runs on Contact Us and the demo request. This came from the owner's preview check.

## Finding 1 (P2, reproduced on PostgreSQL): a presenter reply commits after a concurrent close

**Class: legit.**

**Evidence.** In `applyTurnStateUpdate()` (`lib/support/case-service.ts`, 1055 at `8e44d2682`), the presenter arm's `updateMany` matched only `{ id }` when the case was not RESOLVED. A reply that read the case as OPEN therefore still incremented `messageSeq` and inserted its message after a close committed.

**Reproduction.** Test: "follow-ups stay visible › refuses a presenter's reply when staff close the case between its read and its write" (`__tests__/db/support/operating-fixes.db.test.ts`).
- The test holds the case row `FOR UPDATE`, starts the presenter reply (which reads OPEN and queues on the row), closes the case in the holding transaction, then commits.
- Red on `ab3afd029` with the parent's code: 1 failed and 17 passed of 18 (`logs/W2-6-gpt6/red-db.log`). The reply returned `ok: true` on the closed case.

**Fix** (`80d7596eb`).
- `observedCaseWhere(existingCase)` = `{ id, status: <observed>, deletedAt: null }`. Every public turn arm spreads it into its compare-and-set.
- A lost update returns `appendTurnConflictTx()`, which answers 409 `CONFLICT` (or 409 `NEW_CUSTOMER_MESSAGE` for a staff reply that crossed a customer message). No message is inserted, because the insert runs only after the conditional update succeeds, inside the same transaction.
- The read now answers 404 for a soft-deleted case. Before, the read did not refuse it; the new `deletedAt: null` predicate would have turned that into a misleading 409.

### Reply and append paths: what each write is conditional on

| Path | Where | Before | After |
| --- | --- | --- | --- |
| Customer turn (USER, including reopen and guided hand-off) | `advanceUserTurnState()` | id, observed status, `activeChannel`, `awaitingUserSinceAt`, `pausedSeconds` (+ `resolvedAt`, `priority` on a reopen) | the same + `deletedAt: null` |
| Staff public reply (AGENT, public) | `advanceAgentPublicTurnState()` | id, observed status, `updatedAt`, `awaitingUserSinceAt`, `lastMessageAt <= expectedLastMessageAt` | the same + `deletedAt: null` |
| Presenter reply (the finding) | presenter arm of `applyTurnStateUpdate()` | **id only** on an unresolved case; status RESOLVED + `awaitingUserSinceAt` on a resolved one | observed status + `deletedAt: null` (+ `awaitingUserSinceAt` on a resolved case) |
| Public SYSTEM or BOT line through `appendSupportCaseTurn()` | last arm of `applyTurnStateUpdate()` | **id only**, and it returned success whatever the count | observed status + `deletedAt: null`; a lost update answers 409 |
| Internal note (any sender) | last arm | id only | id + `deletedAt: null`. Notes stay allowed on a CLOSED case, so status is deliberately not matched |
| External requester (an outside complainant without an account) | none in `case-service` | They have no in-app reply. Their address confirmation (`external-requester.ts`) writes an event, not a message, under the case-row lock from round 5 | unchanged |
| The read that starts a turn | `executeAppendTurnTx()` | `findUnique` by id; a deleted case was not refused | a deleted case answers 404 |
| Message insert | `executeAppendTurnTx()` | runs only after the arm's update succeeded, in the same transaction | unchanged; now conditional through every arm |

These message writers outside `appendSupportCaseTurn()` were checked and left unchanged:
- **Guided turns** (`lib/support/service.ts` `runSupportTurn` and the hand-off): compare-and-set on `updatedAt`, `deletedAt: null`, `closedAt: null`.
- **The PATCH's notes** (`writePatchMessagesTx()`): run after the PATCH compare-and-set on `updatedAt` and the status guard.
- **The problem cascade:** compare-and-set on the incident's observed status.
- **The conduct-removal case writers** (`lib/support/conduct-removal-case.ts`: `postCaseMessageTx()`, the join of an undecided case). These are system writers, outside the reply paths named in this finding. The lapse path locks the case row `FOR UPDATE` first. I did not trace the join and close paths' locking in this round.

**Unit pin updated:** `__tests__/support/case-service-and-sla-sweep.test.ts`. The presenter follow-up's expected `where` now includes `deletedAt: null`.

**Against `dev` `16d74386d`.** Dev's 8 commits (booking and scheduling) touch no file under `lib/support`, `app/api/support`, `app/api/contact` or the privacy page. The turn compare-and-sets, the round-5 locks (the advisory lock on the intake key; case row first for confirm against resolve) and the readers are unchanged by the merge. The whole database tier below ran on the merged head.

## Owner's preview check (21 December)

**Fix.** The Privacy Policy's Turnstile lines in §4.2 (the service providers list) and §6 (Cookies and Tracking Technologies, the third-party list) named only sign-up, password reset and code resend.
- Both now also name Contact Us and the enterprise demo request. The demo form posts to `/api/contact` and runs the same check (`app/enterprise/demo/DemoForm.tsx`).
- `POLICY_DATES.privacyLastUpdated` is now 21 December 2026.
- The processor table in `docs/compliance/02-dpdp-and-privacy.md` matches, with `app/api/contact/route.ts` added as evidence.

**Other enumerations checked:**
- `lib/auth/captcha.ts`: its log lines already name the contact form.
- `lib/auth.ts:593`: its comment covers the auth plugin only, which is correct.
- The self-serve export's vendor name "Cloudflare, Inc. (R2 Storage & Turnstile)": it lists no forms.
- Older decision records (history) are left as written.
- The compliance skill: no mention of Turnstile.

**Confirmed by the owner, not changed:** the retention table, the support-case erasure section and the general retention section agree (files 1 year, case text 3 years). The public contact form reaches "Security check complete".

## Checks on `7c65a9451`

All ran under `flock /tmp/fw-heavy.lock`, once on the final head.

- **Pre-push** (`W2-6-prepush.sh logs/W2-6-gpt6/final/prepush`):
  - prisma generate (regenerated in this worktree first), cold tsc (195 s), eslint, prettier, archaeology and session-links: all rc=0.
  - Whole jest: 2,208 of 2,208 suites, 23,958 of 23,958 tests.
- **Database tier:** `scripts/dev/db-tier-local.sh logs/W2-6-gpt6/final/db26.log <the 26 support and compliance suites in logs/W2-6/db-files.txt>` gave DBTIER.
  - My first run of it was queued behind other builders and hit the 2-hour background limit while waiting for the lock. It never started. I restarted it once.
- **While iterating** (before the dev merge): the affected unit suites (`__tests__/support/` plus moderation, security and backoffice-gate suites, 121 suites) showed 1 failure, the presenter pin above. After updating that pin its suite passed 27/27.

## Docs, skills, agents, comments

- `docs/support/02-case-lifecycle.md`:
  - step 4 of "Writing a turn": every public turn matches the observed status and `deletedAt: null`; an internal note matches only `deletedAt: null`; a loser answers 409 with no message; a deleted case answers 404;
  - superseded: "A presenter's reply on a case closed under it".
- `.claude/skills/support/SKILL.md`: the status-move line states the turn compare-and-set.
- `.claude/skills/support/references/invariants.md`: a row for `observedCaseWhere()` in `applyTurnStateUpdate()`.
- Privacy policy (`app/(pages)/privacy/page.tsx`, `app/(pages)/constants.ts`) and `docs/compliance/02-dpdp-and-privacy.md`: Turnstile forms.
- Code comments:
  - `observedCaseWhere()`: "A turn's write holds only while the case is live and still in the status the turn read."
  - the internal-note line: "An internal note may land on any live case; a public line needs the status it read."
- `.claude/agents/*.md`: none needed. A grep for `applyTurnStateUpdate`, "turn" compare-and-set and Turnstile forms found nothing.
- Nested AGENTS.md: none exists under `lib/support`, `app/(pages)` or `docs/compliance`.

## Stacked branches

- **#3649** (`claude/comms-case-copresenter`):
  - Merged `63b081298`, then `7c65a9451`; head `30c621c1c`.
  - Conflicts resolved to PR A's side: `case-service.ts` drops the presenter arm, which PR A deletes; `case-service-and-sla-sweep.test.ts` and `operating-fixes.db.test.ts` drop the presenter tests, including the new race test, because presenters have no reply path there.
  - In PR A the docs' lists say "customer, staff, a system or bot line", without presenter, and the presenter superseded line is dropped.
  - `observedCaseWhere()` covers the remaining arms.
- **#3650** (`claude/comms-support-followups`): merged #3649 with no conflicts; head `aa862f358`.
- Both stay parked as drafts. Affected suites: STACKCHECKS.

## Needs decision

None.

## Not verified

- **On the preview:**
  - the verifier-unavailable response (503 `VERIFICATION_UNAVAILABLE`);
  - staff resolution notes reaching the customer;
  - follow-up queue behaviour;
  - the background deletion job (purge) against real storage.
- The presenter race on the real pages. The database test drives `appendSupportCaseTurn()` directly with a held row lock.
- The conduct-removal join and close writers' locking (outside this finding's reply paths).
- No email was sent.
