# W2-6 outside review round 5: PR #3629 (support operating fixes)

Branch `claude/comms-support-ops`. It moved from `48372b91f` to `8e44d2682`, which is pushed. `origin/dev` is `c2d8ca36f` and was already merged, so no merge was needed.

Commits:
- `770b2a76f`: the tests (red on the parent).
- `53846e336`: the fixes.
- `8e44d2682`: the docs and skills.

## Findings

| # | Finding | Class | Evidence | Fix | Test |
| --- | --- | --- | --- | --- | --- |
| 1 | P2. A PATCH that repeats status RESOLVED moves `resolvedAt` and erases a pending follow-up. | Legit | `buildLifecycleUpdateData()` passed `input.status` to `buildStatusDatesPatch()` (case-service.ts:1745), which stamps on every call. The reopen clocks were keyed on `input.status` too. Red run: `resolvedAt` moved from 2026-11-19 to 2026-12-19. | `53846e336`. Stamps use `moved = input.status !== existing.status`. `resolvedAt`, `closedAt`, the banked pause and `reopenedClockPatch()` move only on a real transition. | Unit: "leaves the lifecycle stamps alone when a patch repeats status RESOLVED/CLOSED" (`__tests__/support/lifecycle-case-service.test.ts`, 2 red). Database: "keeps a follow-up pending when staff repeat the resolved status, so the resolution time stands" (`operating-fixes.db.test.ts`, red). |
| 2 | P2. Two concurrent identical complaint submits: one answers 500 and reports to Sentry. | Legit | The intake-key lookup ran only in the precheck, outside the transaction. Red run: the statuses were `[201, 500]` for the same complaint and `[201, 500]` for a different one. | `53846e336`. `recordStaffComplaintTx()` takes `pg_advisory_xact_lock` on `staff-complaint:<owner>:<intakeKey>`, then re-reads the key on `tx` (`refuseRecordedIntake()`, shared with the precheck; `sameComplaint()` now takes a db argument). The later submit throws `OpsRefusal`: 200 `ALREADY_RECORDED` or 409 `INTAKE_KEY_REUSED`. The transaction rolls back, so there is no audit row, and `withOpsAction` answers a refusal without Sentry. | Database: "answers two submits of one intake key racing each other with one case, when the second is the same complaint / another complaint" (both red). The test asserts one case, one ops-log row, and that `reportSentryError` was not called. |
| 3 | P2. An outside complainant confirms their address while staff resolve, and the note is lost. | Legit (by ordering; reproduced) | `confirmExternalRequesterEmail()` took no case-row lock, and the resolve is Read Committed, so SSI could not catch the write skew. Red run: 0 emails carried the note, in both orders. | `53846e336`. The confirmation's first statement is `SELECT … FROM "SupportCase" … FOR UPDATE`. The resolve's compare-and-set takes the same row before `stageExternalRequesterEmail()` reads the confirmation. Lock order (case row first) is stated in the code comment, the support skill's Gotchas, and `references/invariants.md`. Resolve first: the confirmation waits, gets 40001 under Serializable, `withSerializableRetry` retries it, and the digest carries the note. Confirmation first: the resolve waits, then reads "confirmed" and emails the note. The link's `case` parameter is now `z.string().uuid()`, so a malformed id cannot reach the raw lock. | Database: "sends the resolution note once when an outside complainant confirms their address while staff resolve, the resolve first / the confirmation first" (both red). The test holds the first writer at its email to the complainant through a passthrough mock of `stage`. |
| 4 | Stale comment at `evidence-retention.ts:7` ("each stage runs once per case"). | Legit | — | `53846e336`: "a stage is due while its content remains". | n/a |

## Class sweep

**Finding 1.** I read every writer of `resolvedAt`, `closedAt`, `reopenedAt`, `acknowledgedAt` and `receivedAt` in `lib/` and `app/`. Each writer below already guards on its prior status, so none needed a change:
- the auto-close (`status: "RESOLVED"`);
- the conduct-removal close (`status: decided.status`, `closedAt: null`);
- the problem cascade (`status: inc.status`);
- the reopen in `appendSupportCaseTurn` (`reopening`);
- the hand-offs (`handoff`).

`acknowledgedAt` from a resolution note is gated by `resolutionNoteOf()`, which needs a transition.

The other side effects of a status PATCH are also gated on a real transition:
- the audit row (`statusAuditRow`);
- hold release and the chat-grant end;
- the CSAT prompt;
- `notifyStatusChange` (`previousStatus !== status`).

One effect of the fix: a DECIDE on an already-resolved case (`case-actions.ts:1147`) now keeps `resolvedAt` instead of restamping it.

**Finding 2.** No other staff door creates a case from a client intake key.

**Finding 3.** The other outside-address senders all go through `stageExternalRequesterEmail()` inside their own case writes:
- the staff reply;
- the decision;
- the cascade.

Each of those writers updates the case row first. The resolve was the reported pair.

**Finding 4.** I grepped `lib/support`, `app/api/support`, `app/api/contact` and `components/dashboard/backoffice/support` for "once per case", "runs once", "marker", "fails open", "before the transaction opens" and "before any audit row". Every remaining hit states the current rule: the conduct-removal "once per case" is a real one-shot, and "marker" refers to the callback and removal markers. The `prepareStaffComplaint()` docblock is still accurate.

## Checks on `8e44d2682`

**Red runs** (on the tests commit `770b2a76f` plus parent code):
- Unit: `jest __tests__/support/lifecycle-case-service.test.ts` gave 2 failed, 33 passed.
- Database: `scripts/dev/db-tier-local.sh logs/W2-6-gpt5/red-db.log __tests__/db/support/operating-fixes.db.test.ts` gave 5 failed, 12 passed out of 17.

**Targeted unit run:** `jest __tests__/support/lifecycle-case-service.test.ts __tests__/support/external-requester.test.ts` passed 2/2 suites, 47/47 tests.

**Pre-push** (`W2-6-prepush.sh logs/W2-6-gpt5/prepush`, under the lock):
- generate, tsc (cold, 186 s), eslint, prettier, archaeology and session-links: all rc=0.
- jest: 2,186/2,187 suites and 23,635/23,635 tests passed. One suite failed to load: `__tests__/booking-algorithm/weekly-day-semantics.test.ts`, with `z.nativeEnum(MeetingEndReason)` receiving undefined. Another builder rewrote the shared Prisma client during the run (`node_modules/.prisma/client/index.js` changed at 11:16, mid-run). Run alone on the same head it passed 1/1 suite, 24/24 tests. The total is therefore 2,187/2,187 suites and 23,659 tests.

**Database tier:** `FW_HEAVY_LOCK=/tmp/fw-heavy.lockdir flock /tmp/fw-heavy.lock scripts/dev/db-tier-local.sh logs/W2-6-gpt5/green-db.log __tests__/db/support/` passed 9/9 suites, 54/54 tests, on a disposable Postgres with 45 migrations.

The Prisma client in the shared `node_modules` was regenerated by the pre-push step and the database-tier step from this worktree. Its schema is the same as dev's.

## Docs, skills, agents, comments

- `docs/support/02-case-lifecycle.md`: the same-status PATCH changes no stamp, plus a superseded note.
- `docs/support/01-intake-and-flows.md`: racing staff-complaint submits, plus a superseded note.
- `docs/support/10-notifications.md`: the confirmation's case-row lock and how it pairs with the resolve, plus a superseded note.
- `.claude/skills/support/SKILL.md`:
  - the status line: stamps only on a transition;
  - the complaint line: the advisory lock and re-read;
  - Gotchas: the lock order on a case.
- `.claude/skills/support/references/invariants.md`: three rows (stamps, one complaint per intake key, lock order).
- Code comments:
  - `buildLifecycleUpdateData()`;
  - the advisory lock in `recordStaffComplaintTx()`;
  - the lock order in `confirmExternalRequesterEmail()`;
  - the `refuseRecordedIntake()` docblock;
  - `evidence-retention.ts:7`.
- `.claude/agents/*.md`: none needed. Grep for "staff complaint", "external-verify", "confirmExternal" and "resolvedAt" found nothing.
- Nested AGENTS.md: none exists under `lib/support` or `app/api/support`.
- PR body: four round-5 rows added to "Review rounds".

## Needs decision

None.

## Not verified

- The real confirmation link from an email, clicked while staff resolve on a preview. The database test drives `confirmExternalRequesterEmail()` and `patchCaseAndNotify()` directly, with `stage` held by a passthrough mock.
- Two "Record a complaint" submits from two browser tabs on a preview. The test calls the route handler twice behind a lock.
- No email was sent. Outbox rows were checked only.

## Stacked branches

`claude/comms-case-copresenter` (PR A) merged `8e44d2682` locally as `2a25aba8b`. It is not pushed yet.

Conflicts and how each was resolved:
- The support skill's follow-up line: kept PR A's version, without presenters.
- The skill's complaint line: took round 5's.
- The `02-case-lifecycle.md` resolve paragraph: kept round 5's new paragraph and PR A's resolve text.
- `operating-fixes.db.test.ts`: kept round 5's new test and dropped the presenter follow-up test that PR A deletes.

## Addendum: wider database tier and the suite that failed to load (head `8e44d2682`, no new commit)

All of the following ran in one `flock /tmp/fw-heavy.lock` session from `/home/user/worktrees/comms-support-ops`, in this order:

1. `node_modules/.bin/prisma generate`: rc=0. This is my own generate, inside the lock.
2. `node_modules/.bin/jest __tests__/booking-algorithm/weekly-day-semantics.test.ts --coverage=false --maxWorkers=2`: 1/1 suite, 24/24 tests. This proves the single suite only; I did not repeat the whole-suite run. The whole-suite line on this head is therefore:
   - 2,186/2,187 suites and 23,635/23,635 tests in the pre-push run;
   - plus this suite, 24/24, re-run inside the lock;
   - 2,187 suites and 23,659 tests in all.
3. `FW_HEAVY_LOCK=/tmp/fw-heavy.lockdir scripts/dev/db-tier-local.sh logs/W2-6-gpt5/db26.log $(cat logs/W2-6/db-files.txt)`: 26/26 suites, 256/256 tests. These are the same 26 suites that ran on `48372b91f` (251 tests); the extra 5 are the round-5 database tests.

I also updated the PR body's Checks section to this head with these numbers.
