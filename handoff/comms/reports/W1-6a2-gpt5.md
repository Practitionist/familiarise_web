# W1-6a2: outside review round 5 on PR #3627

**PR #3627**, branch `claude/comms-cycle-settle`. Reviewed head `d60f5851d`. New head: `593f84cd3eef2fd34a42e182e32c41b2abf5fb8e`, pushed.

**Commits this round:**
- `d6aeb97f3`: the tests, written first.
- `703afe3c5`: the fix for findings 1, 3, 4 and 5, with its docs.
- `5532fdb2e`: the statement pin.
- `14a4d8f25`: the per-week claim tests, written first.
- `593f84cd3`: the per-week claim, built after the owner's answer, with its docs.

Each claim below is marked "ran" or "read".

## Per finding

### 1. P1: ops ruling skips the cycle notice

**Class: partly legit.**

**Not a bug: the ruling path sending nothing.**
- A plan session the sweep parks `UNVERIFIED` already settles the cycle in the parking verdict's transaction, on this branch.
- The reason: the entitlement counts `UNVERIFIED` as completed (`lib/booking/entitlement.ts:81`, `COMPLETED_STATUSES`), and the sweep settles after every moved plan verdict (`lib/booking/session-outcome-sweep.ts`, `writeSlotOutcomeTransaction`). So the parking verdict on the last scheduled session already staged the bell and the required email.
- An ops ruling to `COMPLETED` (`HELD`, `LEARNER_ABSENT`) changes neither `scheduled` nor `remaining`. A ruling is only reached from `COMPLETED`, `UNVERIFIED` or `VOIDED` (`lib/backoffice/session-outcomes.ts:120`, `DECIDED`), so it never newly closes a cycle.
- Routing the ruling through the notice, as the review proposes, would therefore send a second required email for the same closure on every parked-then-ruled session. That is finding 2's class.
- The parent completion pass at `auto-complete-appointments.ts:873` skips a plan with sessions owed by design.
- Proof: the test "a parked verdict on the plan's last scheduled session sends the cycle notice; ruling it held later dates the week and sends nothing more" passes on the reviewed head (ran).

**Legit: the lock order.** The ops door took the plan's tranche lock after its session compare-and-set (`moveStatus` → `stampRuledTranches` / `redateTranchesAfterVoid`).
- Fix: the lock is taken right after the door's plain read and before any write (`setSessionOutcome`).
- Test: "the ops door's ruling of a parked session takes the plan's tranche lock once, before any row lock or write". It fails on `d6aeb97f3`'s code: `beforeRows: false` (log `/tmp/claude-0/s/560398072242/scratchpad/logs/W1-6a2/r5-red.log`). It passes after (ran).

**What remains is not built.** A cycle closed by an ops void, or by an incident void that is later un-voided, sends no notice. That is the "other doors" follow-up the owner already decided to keep out of this PR (answer 4 of the original brief). See "Needs decision" item 4.

### 2. P2: two closures in one plan week, two emails (built after the owner chose one notice per plan week)

**Class: legit, reproduced (ran).**
- Setup (uncommitted reproduction file, run once on the database tier): a plan of 2 sessions a week and 4 in total. Session 1 is held and decided; session 2 is placed in the same plan week, held and decided.
- Result: `{"emails":2,"bells":1}` (log `/tmp/claude-0/s/560398072242/scratchpad/logs/W1-6a2/r5-red.log`). Two `SUBSCRIPTION_RENEWED` emails and one `subscription-renewed` bell.
- The bell is deduplicated by its key `sub:<id>:cycle:<week of last delivered session>`. The email's `entityRef` is `subscription:<id>` with no claim.
- It still happens with the round-5 batch guard: after session 1, `nextBatch` is 1 (week capacity 2, filled 1).

**Built (`593f84cd3`):**
- Inside the verdict's transaction and before either is staged, the settle claims an `IdempotencyRecord` on the tx client only: scope `subscription-cycle-notice`, key `sub:<id>:cycle:<plan week of the last delivered session>` (the bell's key), `userId` the subscriber, expiring 14 days after the plan's end.
- A lost claim returns no bell and no email, and is not an error. The tranches are still dated.

**Tests:**
- Database: "two closures in one plan week send one renewal notice; a closure in a later week sends the next". It replaces the reproduction. On `14a4d8f25` it failed with 2 emails instead of 1 (log `/tmp/claude-0/s/560398072242/scratchpad/logs/W1-6a2/r5-red2.log`); it passes after (ran).
- Unit (`subscription-cycle-bell`): "a closing verdict whose plan week's notice another verdict already claimed stages no bell and no email, and still settles the tranches". It failed on `14a4d8f25` and passes after (ran).

**Statement count for a closing verdict:** 22 before the claim (`14a4d8f25`), 23 after (`593f84cd3`), ran.

### 3. P2: a renewal notice promising "the next 0 sessions" (guard built; copy is an ASK)

**Class: legit.**
- `nextBatch` is 0 at a cycle close only when the scheduling window has ended (`windowEnd <= windowStart` in `lib/booking/entitlement.ts:576-579`).
- A close means nothing is scheduled, so the next plan week has capacity. Only a passed plan end, or a last week ending now, gives 0.

**Built:** `settleSubscriptionCycle` still dates the tranches, but stages the bell and email only when `entitlement.cycle.nextBatch > 0`.
- Test: "a verdict after the plan's scheduling window ended dates the week and promises no next batch". It fails on `d6aeb97f3`: one email row was staged. It passes after (ran).

**Copy, decided by the owner:** nothing more is sent. The plan-end settlement's refund notice is the message, and this is stated in `docs/booking/06-booking-lifecycle.md` and `.claude/skills/notifications/SKILL.md`.

### 4. P2: incident lock order, and the redundant second advisory call

**Class: legit.**
- The incident void took the occurrence row (its compare-and-set) before `redateTranchesAfterVoid`'s advisory lock (`lib/booking/platform-incidents.ts`, `commitIncidentVoid`).

**Built:**
- **The rule.** Every transaction that dates a plan's tranches takes `lockPlanTranches` once, before any row lock or write. That covers four transactions:
  - the sweep's plan verdict (already did);
  - the ops door (new);
  - the incident void (new, the first statement of its transaction);
  - `completeSubscriptions` (new, the first statement of its transaction).
- **The tranche writers** (`settleSubscriptionCycle`, `stampRuledTranches`, `redateTranchesAfterVoid`) no longer take it themselves. This removes the reentrant second call in the sweep, and the same redundant call that the ops door and the incident would otherwise have made. Each function's doc comment says the caller holds the lock.
- **Comments and docs.** The order is stated in the code comment at each door, in `.claude/skills/booking/references/concurrency.md` (the exception paragraph is replaced by the rule) and in `docs/booking/12-concurrency-and-locking.md`.

**Tests:**
- One test with three rows (sweep verdict, ops ruling, incident void of a delivered session): "%s takes the plan's tranche lock once, before any row lock or write". It reads every transaction's SQL through a new `transactionsOf` helper in `harness-statements.ts`.
- On `d6aeb97f3`: the sweep took the lock twice (`taken: 2`), and the ops ruling and every incident void took it after a row write (`beforeRows: false`). All pass after (ran).
- The unit test in `subscription-cycle-hold` now pins that the writers take no lock themselves.
- `plan-void-vs-completion` now models the caller-held lock.

**Statement counts, before → after (ran, `largestTransactionOf`):**

| Verdict transaction | Before | After |
| --- | --- | --- |
| Closing | 23 | 22 (23 with finding 2's claim) |
| Open | 14 | 13 |
| Consultation | 8 | 8 |

### 5. P3: unconfigured Novu raises Sentry per cycle

**Class: legit** (`lib/novu/service.ts:113`, `:142`: `reportNotConfigured` captures one Sentry message per call in production).

**Built:**
- The cycle bell is staged through `stageBell` (transaction only: the policy read and the outbox upsert, with no configuration check and no attempt). The transaction id is the same as before, so the bell's deduplication is unchanged.
- The sweep reports a staged cycle bell with Novu unconfigured in production once per run, through the run's `RunFailureReporter` (op `session-outcome-sweep.novu-unconfigured`, warning level). The reporter sends one Sentry event per op per run.

**Tests:**
- `subscription-cycle-bell` "stages the bell in the settling transaction alone, with no Sentry message, while Novu is not configured" failed on the reviewed head (no bell returned) and passes after (ran).
- `session-outcome-sweep` "a cycle bell staged while Novu is not configured in production goes to the run's reporter, not to Sentry per plan" failed on the reviewed head and passes after (ran).

The ops door and the plan completion attempt their bells after commit with no run reporter. With Novu unconfigured the attempt keeps the row `PENDING` quietly (`attemptTrigger`), so nothing is reported per call there either (read).

### Fixing the class

I grepped for the tranche writers' callers: `stampRuledTranches`, `redateTranchesAfterVoid` and `settleSubscriptionCycle` across `lib`, `app` and `scripts`. The callers are:
- the sweep;
- the ops door (`moveStatus`);
- the incident void;
- `completeSubscriptions`.

All four now take the lock first. `stampTranchesOnCancel` takes no advisory and runs under the cancel's appointment lock, unchanged.

## Checks on the final head

All ran on `593f84cd3`, with `origin/dev` `c2d8ca36f` merged.

- **Pre-push** (`scripts/dev/pre-push-checks.sh`, scratchpad copy, under `flock /tmp/fw-heavy.lock`): every step rc=0.
  - `prisma generate`; cold `tsc` (221 s); eslint `--max-warnings=0`; Prettier; the archaeology guard; the session-link check.
  - Whole jest: 2185 of 2185 suites, 23637 of 23637 tests.
- **Database tier** (`scripts/dev/db-tier-local.sh <log> __tests__/db/booking/ __tests__/db/stream/`): 197 of 197 suites, 1411 of 1411 tests.
- **Statement counts:** closing 23, open 13, consultation 8.
- **Red runs:**
  - `d6aeb97f3`: 4 of 16 failed, as described per finding. The finding 1 proof passed there, as triaged.
  - `14a4d8f25`: 2 of 16 failed (the per-week test and the statement pin).
- **The first pre-push attempt** was stopped by the 2-hour background limit while queued for the lock, before it started. It was re-run to completion.
- **Shared Prisma client:** regenerated from `/home/user/familiarise_web` under the lock, rc=0.

## Docs, skills, agent files, AGENTS.md and comments

**Changed:**
- `.claude/skills/booking/references/concurrency.md`: the rule, with the exception removed.
- `docs/booking/12-concurrency-and-locking.md`
- `docs/finance/40-payouts/02-earnings-lifecycle.md`: the paragraph and the table row.
- `.claude/skills/finance/references/doctrine.md`
- `docs/email/README.md`
- `docs/notifications/02-workflows-and-api.md`
- `docs/booking/06-booking-lifecycle.md`
- `.claude/skills/notifications/SKILL.md`

**Code comments:**
- New: the lock comments at the ops door, the incident void and `completeSubscriptions`.
- Rewritten: the `lockPlanTranches` doc, the caller-holds notes on the three writers, and the settle's close condition.

**Agent files and nested `AGENTS.md`: none needed.** `grep -rln "settleSubscriptionCycle\|lockPlanTranches\|tranche lock\|SUBSCRIPTION_RENEWED\|subscription-renewed" .claude/agents lib/*/AGENTS.md prisma/AGENTS.md docs/AGENTS.md AGENTS.md` returned nothing. `lib/booking/AGENTS.md` item 2's order (advisory, then rows, then CAS) already matches.

## Needs decision

None. The owner answered all three items on 19 December:
1. **One notice per plan week:** built (`593f84cd3`).
2. **Plan ended with sessions owed:** nothing more; the guard is kept and the rule documented.
3. **A staff void, or an incident void that is later undone:** not in this PR. The PR body's follow-up line points at "a follow-up issue", and no code comment names it.

## Not verified

- A deployed preview: the real Upstash lock, a pool of 1, live Novu and Resend.
- The production Sentry path: the run report is unit-tested with `NODE_ENV` forced to production.
- A forced interleaving of a stale sweep snapshot against an incident void. The order is pinned by the statement test, not by a race.
