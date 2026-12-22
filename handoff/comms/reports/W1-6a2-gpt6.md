# W1-6a2: outside review round 6 on PR #3627

**PR #3627**, branch `claude/comms-cycle-settle`.
- Reviewed head: `593f84cd3`.
- New head: `53e18d3a8030d89296a5dfccce9f09407a9f07dd`. The remote branch is already at this head: when I pushed it answered "Everything up-to-date", so it was pushed by someone else. It is the head every check below ran on.
- `origin/dev` `44dcf9453` was merged on 19 December (`353ccd4d1`). `16d74386d` was merged on 21 December (`2c0e4388c`), cleanly, with no schema change. The re-checks against it are below.

**Commits this round:**
- `cabe42561`: the tests, written first. It also exports `RETRO_SELECT`, which the stale-snapshot test needs.
- `21e54bc15`: the fix and its docs.
- `41a05d5bc`: the incident cases' seat and payment are backdated to the booking.
- `53e18d3a8`: the cycle notice uses `dev`'s `placeableNow`, with its unit test (from re-check 2).

Each claim below is marked "ran" or "read".

## Per finding

### 1. P1: the incident path acts on a stale snapshot

**Class: legit.**

**Evidence (read):**
- `voidForIncident` decided `settled` (`settledParent`) and the remedy rows (`remedyRowsFor` → `MENTORSHIP_EXTEND`) from the scan's `RETRO_SELECT` row, read before its transaction (`lib/booking/platform-incidents.ts`).
- It took no booking lock.
- The worker's `applyInTx` stamped `doneAt` even when `extendPlanForIncident` returned false (`scripts/appointments/settle-platform-incidents.ts`).

**Fix (`21e54bc15`):**
- `voidForIncident` takes the appointment lock (`withAppointmentLock`, the sweep's retry bounds). A busy or unreachable lock returns `lost`, and the next run retries the session.
- Inside the transaction it takes the plan's tranche lock first, then reads the session again under both locks (`RETRO_SELECT`, live rows only). The skip check, `settled` and the remedy rows all come from that read, so a plan the learner cancelled after the scan gets the settled-plan cash remedy (`REFUND_NOW` with its owed marker).
- The worker turns an extension that `extendPlanForIncident` refuses into a rolled-back step and a counted retry (`PlanNotExtendableError`), never a done stamp. Retries are reported once per run, and the remedy is dead-lettered for an operator after the usual attempts.

**Fixing the class (read):**
- Every other remedy step already decides under a lock or a compare-and-set: the refund step re-reads under the appointment lock, and `freeTrialPair` uses a CAS.
- The prepared class email is still rendered from the scan's row, which is only an optimisation: the stager renders inside the transaction when the prepared copy does not fit.
- The live-overrun "pending" skip in `enumeratePage` only defers.

**Tests (database tier):**
- "an incident voiding a plan session the learner cancelled after the scan read it owes the session in cash, never a plan extension". On the reviewed code, with the seat booked before the session: `MENTORSHIP_EXTEND` recorded instead of `REFUND_NOW`, which reproduces the review (log `/tmp/claude-0/s/560398072242/scratchpad/logs/W1-6a2/r6-red2.log`). Before the seed was backdated, the reviewed code recorded no remedy at all, because the seat had been created after the session started. After the fix: passes (ran).
- "the incident worker never marks a plan extension done on a plan that can no longer be extended". On the reviewed code: the remedy was stamped done with 0 attempts. After the fix: not done, 1 attempt (ran).
- `__tests__/booking/platform-incidents.test.ts` now feeds the void its re-read, and pins "no write" on the skip path instead of "no transaction".

### 2. P2: a session parked before the claim, ruled delivered, sends no notice

**Class: legit.** The ops door's delivery ruling called `stampRuledTranches`, which stages nothing (read).

**Fix (`21e54bc15`):**
- `setSessionOutcome` runs the claim-aware `settleSubscriptionCycle` on a status move to `COMPLETED` on a plan, in the ruling's transaction, and flushes its bell and email after commit.
- A required email that does not render refuses the ruling (503 `NOTICE_UNPREPARED`) with nothing written.
- `stampRuledTranches` is deleted, since it has no other caller.

**Tests:**
- New: "a session parked before the week's claim existed, ruled delivered, sends exactly one bell and one email". On the reviewed code it saw no email (ran). It passes after (ran).
- Kept: "a parked verdict on the plan's last scheduled session sends the cycle notice; ruling it held later dates the week and sends nothing more" still passes. The claim makes the ruling idempotent.

### 3. P2: the notice claims sessions are complete while the last is unverified

**Class: legit** (read: `emails/booking/TrialAndSubscriptionEmail.tsx`, and the bell body in `lib/novu/templates/b2c.ts`).

**Fix (`21e54bc15`):** one sentence that is true in both cases, with no second template.
- Email: "**{plan}** is ready for its next sessions: {consultant} can now schedule your next N sessions (R remaining)."
- Bell: "{plan} is ready for its next sessions: {consultant} can now schedule your next N sessions (R left)."
- The bell template's description and comment now state the current event.
- The Novu payload carries fields only, no sentence, so it is unchanged.

**Test:** the unit "words the cycle notice as the next batch being ready to book, with no completion or week claim" (`subscription-cycle-bell`). It failed on the reviewed code and passes after (ran).

**No preview fixture exists** for this email (`grep -rln "PreviewProps\|preview" emails` shows none for `TrialAndSubscriptionEmail`). The rendered-copy test above is the fixture.

## Re-checks against dev `16d74386d`

### 1. Lock order (read)

`dev` changed `utils/appointmentlock.ts` (`requestLockTiers(until)`) and the cancel route (a per-request budget), and added the request-budget section to `concurrency.md`. The global order is unchanged:

| Door | Order |
| --- | --- |
| Cancel | `requestLockTiers(until)` → `withAppointmentLock` → `bookingTransaction` (Mentorship, earnings stamp, session rows) |
| Sweep plan verdict | appointment lock → tranche lock → rows |
| Ops door | appointment lock (`overturnSessionOutcome`) → tranche lock → rows |
| Incident void | appointment lock → tranche lock → re-read → rows |
| Plan completion | appointment lock (`completeUnderLock`) → tranche lock → rows |
| Ban | unchanged |

The cancel takes no tranche lock. Every tranche writer holds the same appointment lock, so they never overlap. The concurrency reference needed no change beyond this PR's own text. The race test's cancel now waits up to its request budget's lock deadline (`lockWaitUntil`, 2 s before the 22 s deadline); the test opens the verdict as soon as the first refusal is seen.

### 2. One notice per plan week, "no notice when nothing can be booked", and "Schedule remaining sessions" (read and ran)

**"Schedule remaining sessions"** (`0702e530f`) is a UI entry to the existing allocate page (`placeableNow` in the mappers). It stages no notice: no `notify*`, `stageBell` or email stager in its diff. Allocation and approval send no renewal-style notice; approval sends the separate `SUBSCRIPTION_STARTED`. So nothing doubles the cycle notice.

**One gap found and fixed (`53e18d3a8`).** `dev` defines what can be booked now as `placeableNow`: the open week's batch, but 0 while a released session awaits its new time. The cycle notice used `cycle.nextBatch`, so it would have promised a batch while the allocate page would first re-place the released session.
- The guard now uses `placeableNow(entitlement) > 0`. The tranches are still dated, and the week's claim is not consumed, so a later close in that week can still send.
- Unit test: "stages no cycle notice while a released session waits for its new time, which the allocate page places first". It failed before the change (a bell and an email were staged) and passes after (ran).
- Docs: `06-booking-lifecycle.md`, `notifications/02` and the notifications skill.

### 3. The incident fix against the reworked cancel (read)

The cancel still holds the appointment lock around the whole transaction that cancels the plan, stamps the tranches and cancels the sessions. Its post-commit refund drive and revocation run after the lock is released, but they change no data the incident's re-read uses to choose the remedy (`Mentorship.status`, the seats, the succeeded payments).

So the incident either waits for the lock, returns `lost` and retries next run, or acquires it after the cancel committed, and then re-reads `CANCELLED` and owes cash. The stale-snapshot test drives the real cancel route on the merged code (ran, in the final database tier).

## Checks on the final head

All ran once, on `53e18d3a8`, under `flock /tmp/fw-heavy.lock`.

- **Pre-push** (`scripts/dev/pre-push-checks.sh`, scratchpad copy): every step rc=0.
  - `prisma generate`; cold `tsc` (184 s); eslint `--max-warnings=0`; Prettier; the archaeology guard; the session-link check.
  - Whole jest: 2206 of 2206 suites, 23937 of 23937 tests.
- **Database tier** (`scripts/dev/db-tier-local.sh <log> __tests__/db/booking/ __tests__/db/stream/`): 200 of 200 suites, 1429 of 1429 tests.
- **Statement counts:** closing 23, open 13, consultation 8, unchanged from round 5.
- **Red runs:**
  - `cabe42561`: 3 of 3 new database cases failed. The incident case then recorded no remedy, because of the seed.
  - The same with the seed backdated: 2 of 2 incident cases failed as the review describes.
  - The two unit copy and guard cases failed before their fixes.
- **Before the pause:** a database tier on `41a05d5bc` passed (197 of 197 suites, 1414 of 1414 tests). One of my database runs on `21e54bc15` was stopped by me, because I had found a seed fault, and its container was removed.
- **Shared Prisma client:** regenerated from `/home/user/familiarise_web` under the lock, rc=0.

## Docs, skills, agent files, AGENTS.md and comments

**Changed:**
- `docs/booking/06-booking-lifecycle.md`, `docs/notifications/02-workflows-and-api.md` and `.claude/skills/notifications/SKILL.md`: the `placeableNow` rule (from re-check 2).
- `docs/booking/12-concurrency-and-locking.md`: a new entry, the incident void takes the booking lock and decides from its read.
- `.claude/skills/booking/references/concurrency.md`: the incident order, and `stampRuledTranches` removed from the writer list.
- `docs/finance/40-payouts/02-earnings-lifecycle.md`: the ruling now runs `settleSubscriptionCycle` (the paragraph and the table row).
- `docs/booking/06-booking-lifecycle.md`: the ruling runs the same settle.
- `docs/notifications/02-workflows-and-api.md`: the new copy and the ruling's notice.
- `docs/email/README.md`: the copy wording.
- `docs/start-here/01-booking-system-hld.md`: the quoted copy.
- `.claude/skills/notifications/SKILL.md`: the ruling runs the settle.

**Code comments:**
- New: the incident void's lock and re-read comments, the worker's refusal, the ruling's settle, and the email copy comment.
- Rewritten: the `subscription-cycle.ts` module header.
- Replaced: the history comment on the `subscription-renewed` bell template.

**Agent files and nested `AGENTS.md`: none needed.** `grep -rln "settleSubscriptionCycle\|stampRuledTranches\|voidForIncident\|MENTORSHIP_EXTEND" .claude/agents lib/*/AGENTS.md AGENTS.md` returned nothing.

**Owner action:** the bell copy reaches Novu only when the owner runs `npm run novu:sync` (never run here).

## Needs decision

None.

Noted, not built (outside this PR): the booking card's "Week done · the next N to be scheduled." (`lib/booking/batch-cards.ts`) also counts an `UNVERIFIED` session as done. That is the same wording class as finding 3, but it is UI copy, not a notice.

## Not verified

- A deployed preview with the real Upstash lock and a pool of 1, and live Novu and Resend.
- The new bell copy in Novu, until `novu:sync` runs.
- An incident walk racing a live cancel. The stale-snapshot test reads the snapshot, commits the cancel, then voids. It does not pause a running walk.
- The `#3604` × `#3627` conflict in `__tests__/db/booking/harness-edges.ts` is not resolved here, as you instructed: #3604 merges first, then this branch merges `dev`.
