# W1-6a-2 — A mentorship cycle is settled, and its required email recorded, in the transaction of the session verdict that closes it

Worktree: `/home/user/worktrees/plan-cycle-settle` · Branch: `claude/plan-cycle-settle-in-tx` (from `origin/dev` at `218f645b2` or later) · Deliver: one DRAFT PR into `dev`, about 20 changed files.

Read first, and treat as binding: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md`, root `AGENTS.md`, `lib/booking/AGENTS.md`, `lib/payments/AGENTS.md`, `lib/cron/AGENTS.md`, `prisma/AGENTS.md`, `docs/email/README.md`, `.claude/skills/notifications/SKILL.md`, `.claude/skills/booking/references/concurrency.md`.

## Verdict on option A (read this first)

Option A is safe and fits one PR, with one addition the owner's wording does not name: **every verdict on a plan session must run under the appointment lock** (`withAppointmentLock`, Redis), not only a void as today. Without it, the move creates a new deadlock pair with the cancel route and the moderation ban:

- The cancel route, under the appointment lock (`app/api/appointments/[appointmentId]/cancel/route.ts:942`), locks the plan's `ExpertEarnings` rows first (`stampTranchesOnCancel`, `:1211`, when no refund is owed) and then every `SCHEDULED` session of the appointment, past undecided ones included (`transitionOccurrenceCompletion`, `:1280`; scope `{ appointmentId }`, `:158-160`). The ban does the same (`lib/moderation/cancel-user-engagements.ts:626` then `:627`/`:671`, under the lock at `:649`).
- After option A, the sweep's verdict would lock the session row (its compare-and-set) and then the same `ExpertEarnings` rows (the settle's hold stamp). Today it cannot deadlock, because the settle runs in a separate transaction that locks no session row (`scripts/appointments/auto-complete-appointments.ts:1208-1234`).
- The sweep takes the appointment lock today only for a void (`lib/booking/session-outcome-sweep.ts:586-597`). A held or unverified verdict on a plan session would run beside a cancel: session row then earnings, against earnings then session row. Postgres would detect it and abort one after about a second, so nothing hangs and nothing half-commits, but a learner's cancel could answer 500.

With the lock widened to every plan verdict, the sweep and every other door that writes a plan's earnings and sessions together (the cancel route, the ban, the ops outcome door, the plan-end settlement in `scripts/appointments/settle-cancelled-sessions.ts:926,1262`, auto-complete's plan completion at `auto-complete-appointments.ts:351-376`) take turns per appointment. That is the mechanism the sweep already uses for voids, so it is one changed condition, not a new mechanism.

Nothing else blocks it. The settle makes no vendor call and moves no money: it only dates `holdUntilAt` on earnings rows that are still unstamped, and stages an outbox row for the bell and one for the email. Novu and Resend are called after the commit. See "Money and vendors".

## Goal

When a session verdict closes a mentorship cycle (nothing left scheduled, sessions still owed), the verdict, the cycle settle (the tranche hold dates) and the learner's required `SUBSCRIPTION_RENEWED` email and bell commit together in one transaction, or none of them commit. A crash after the commit can then lose no required email, and a crash before it leaves the session undecided for the next run.

## Current flow on `origin/dev` (`218f645b2`)

What "the cycle" is. A plan's sessions are counted by `subscriptionEntitlement` (`lib/booking/entitlement.ts:511-597`): `scheduled` counts live `SCHEDULED` rows, `completed` counts `COMPLETED` and `UNVERIFIED` rows, a `VOIDED` session gives its place back. A cycle closes when `scheduled === 0 && remaining > 0` (`lib/booking/subscription-cycle.ts:435`). Settling it creates nothing: no tranche rows (minted at capture, one per cycle, only for a single-owner plan: `lib/payments/payouts/earnings-service.ts:1248-1251`), no sessions for the next cycle (the expert or the allocator places those later), no payment. "Opening the next cycle" is only the notice.

The settle, `settleSubscriptionCycleWithNotice` (`lib/booking/subscription-cycle.ts:358-489`):

1. `lockPlanTranches` (`:45-50`): `pg_advisory_xact_lock(hashtextextended('plan-tranches:<appointmentId>', 42))`.
2. One read of the appointment, its paid payments, the mentorship with plan, expert user and requester, and every session (`:370-412`). No `relationLoadStrategy`, so Prisma sends about eight statements.
3. Returns nothing unless the mentorship is `APPROVED` (`:413`).
4. `stampMaturedTranches` (`:137-185`): `stampConsultantHolds` (`lib/payments/payouts/earnings-hold.ts:104-134`: a distinct read, then per payee a new-expert hold read and one `updateMany`) on every tranche up to the highest matured one with `holdUntilAt IS NULL`; the plan's `OrganizationEarnings` rows once the last tranche matured.
5. If the cycle closed (`:435`) and there is a requester: stages the bell inside the transaction (`notifySubscriptionRenewed(..., 'sub:<id>:cycle:<planWeek>', { tx })`, `:463-475`; a `NotificationOutbox` upsert on its unique `transactionId`, `lib/novu/outbox.ts:303-316`) and returns the email's arguments, unstaged (`:476-488`).

`settleSubscriptionCycle` (`:491-499`) is the same, returning the bells only.

Callers, every one found (`grep settleSubscriptionCycle|stampRuledTranches|redateTranchesAfterVoid`):

| Caller | When | Transaction | Email |
| --- | --- | --- | --- |
| `settleCycleBells`, `scripts/appointments/auto-complete-appointments.ts:1208-1234`, called once per bite at `:1341` | After the slot pass decided sessions; one fresh transaction per plan appointment whose session moved (`decideOneSlot`, `:1257-1260`) | Its own `prisma.$transaction`, after the verdicts committed | **After commit**: `stageSubscriptionLifecycleEmail(prisma, emailArgs)` (`:1213-1221`), a non-required stager (`lib/email/senders/booking.ts:1290-1293`), inside `.catch(() => [])`. Then `flushNotificationsAfter` (`:1222-1232`). |
| `completeSubscriptions`, `auto-complete-appointments.ts:928-941` | A plan with nothing left owed is completed | Under the appointment lock (`:351-376`); settle, then `transitionSubscriptionRequest` (Mentorship row), then the completion email | None from the settle: `remaining === 0` there (`:884`), so the closure check never fires |
| Ops outcome door, `lib/backoffice/session-outcomes.ts:318-372` (`moveStatus`) | An operator rules a session | Under the appointment lock (`:843-851`); session CAS (`:326`), then `redateTranchesAfterVoid` (`:352`) or `stampRuledTranches` (`:359`) | None: these two do not notify |
| Incident void, `lib/booking/platform-incidents.ts:504-610` | A declared incident voids a session | No appointment lock; session CAS (`:531`), then `redateTranchesAfterVoid` only for a session that was delivered (`:566-571`) | None |

The Stream webhook no longer completes sessions (no `transitionOccurrenceCompletion` caller under `lib/stream` or the webhook routes); the module header at `subscription-cycle.ts:1-11` and `docs/booking/06-booking-lifecycle.md:1211` still say it does.

The verdict, `decideSlotOutcome` (`lib/booking/session-outcome-sweep.ts:477-603`) and `writeSlotOutcomeTransaction` (`:342-466`): reads Stream before any transaction; prepares a negative verdict's notices before it (`:530-554`, deferring as `notices-unprepared` with a 6-hour escalation when that fails); then one transaction (`:359`, `{ timeout: 15_000 }` at `:442`): `roomChangedSinceRead` (`Meeting ... FOR NO KEY UPDATE`, `:315-340`), the compare-and-set from `SCHEDULED` (`transitionOccurrenceCompletion`, `:372`), seats to `ATTENDED`, the proposed-verdict notices, the missed-recording notices, the class void. After commit, `flushNotificationsAfter` (`:444-464`). A void runs under the appointment lock (`:586-597`, `underAppointmentLock` `:606-635`); a held or unverified verdict does not.

What is lost today, and when. If the worker stops after a plan verdict commits and before `settleCycleBells` runs for its appointment (the rest of the bite runs in between), or if the settle transaction or the email stage fails: the session is decided, so no later run selects it, and nothing re-runs the settle. The learner's required `SUBSCRIPTION_RENEWED` email and bell are lost for good. The tranche hold dates are only late: the next verified session of the plan stamps every matured tranche still undated (`stampMaturedTranches` matches `holdUntilAt: null`, `cycleOrdinal <= matured`), and the plan-end settlement or a cancel stamps the rest. A failed email stage after a committed settle loses the email alone (the bell committed).

`SUBSCRIPTION_STARTED` has the same defect at approval (`app/api/bookings/subscriptions/[subscriptionId]/route.ts:532-562`, staged with the global client after the commit). Out of scope here; see the open questions.

## Target flow

In `writeSlotOutcomeTransaction`, for a session whose appointment has a `mentorshipId`:

1. Before the transaction: the whole write runs under the appointment lock, as a void's does today (change the condition at `session-outcome-sweep.ts:586-588` to "a void, or any session of a plan"). A busy or unreachable lock defers the session as `appointment-busy`, as today.
2. First statement in the transaction: `lockPlanTranches(tx, slot.appointmentId)` (export it). This is the documented order (`.claude/skills/booking/references/concurrency.md:153-157`, `lib/booking/AGENTS.md` item 2: advisory locks, then row locks, then compare-and-set writes).
3. The existing statements, unchanged: the room re-check, the compare-and-set, the seats, the proposed and missed-recording notices.
4. Only when the compare-and-set moved the row (`count > 0`): `settleSubscriptionCycle(tx, { appointmentId, now: ctx.now })`, which now stamps the holds, stages the bell and stages the learner's email with a new required stager, all on `tx`. Its own `lockPlanTranches` call is re-entrant in the same transaction (one more statement); do not add a parameter to skip it.
5. After the commit: the settle's bells and email rows join the existing `flushNotificationsAfter` call (`emailType: "SUBSCRIPTION_RENEWED"`). A failed attempt is not an error; the relay sends the staged rows.

The email is rendered inside the transaction, through `defineRequiredLifecycleStager` with no prepared copy (`stageBuiltSpecOrAbort`, `lib/email/senders/shared.ts:178-190`, which loads the recipient on `tx` and renders). Only the landed verdict says whether the cycle closed and with how many sessions left, the same reason #3610 renders the class exit-right email inside its transaction (`docs/email/README.md:278`). It happens only on the one verdict that closes a cycle. A forecast-and-prepare alternative is open question 2.

A required recipient whose email does not render throws `RequiredEmailRenderError` (`shared.ts:159-165`); the transaction rolls back, so the verdict, the hold dates and the bell do not commit. `decideSlotOutcome` catches that error class (export it, or an `isRequiredEmailRenderError` guard) and answers `{ kind: "deferred", reason: "notices-unprepared" }` with the same 6-hour `onNoticesStuck` escalation the negative-verdict path uses (`:540-553`), so a broken template is reported once per run and escalated, not retried silently forever. Any other throw propagates as today (pushed to the run's errors).

Delete `settleCycleBells`, the `wrappers` set threaded through `decideOneSlot` and `completeIndividualSlots`, and the `stageSubscriptionLifecycleEmail` import in auto-complete. Merge `settleSubscriptionCycleWithNotice` into `settleSubscriptionCycle`, returning `{ bells, emails }` (the `WithNotice` name has no other production caller once `settleCycleBells` is gone). `completeSubscriptions` keeps calling it and adds whatever it staged to its own flush (nothing, in practice). Keep `stageSubscriptionLifecycleEmail`: the approval route still uses it for `SUBSCRIPTION_STARTED`.

Convert the settle's wrapper read (`subscription-cycle.ts:370-412`) to `relationLoadStrategy: "join"` (it reads no `[0]`, so it needs no `orderBy`). It is now inside a transaction that holds the plan lock, the session row and the appointment lock, so its eight round trips become one. Leave `PLAN_DELIVERY_SELECT` reads (`stampRuledTranches`, `redateTranchesAfterVoid`) as they are unless the builder converts them in the same function shape; they are not on this path.

Rewrite the module header at `subscription-cycle.ts:1-11` to the current rule in two lines (who calls it, what it writes), without `#1766`, ADR numbers or the Stream webhook.

## Lock order, before and after

Before (`origin/dev`):

| Writer | Order |
| --- | --- |
| Sweep, void on any session | appointment lock (Redis) → `Meeting` row → session row (CAS) → seats → outbox inserts |
| Sweep, held or unverified | `Meeting` row → session row (CAS) → seats → outbox inserts (no Redis) |
| `settleCycleBells` (separate transaction) | plan advisory → `ExpertEarnings` rows → `OrganizationEarnings` rows → `NotificationOutbox`; then `EmailOutbox` outside any transaction |
| Ops outcome door | appointment lock → session row → plan advisory → earnings rows → (`Mentorship` row for an expert absence) → outbox |
| Incident void | session row → plan advisory (only if the session was delivered) → earnings rows |
| `completeSubscriptions` | appointment lock → plan advisory → earnings rows → `Mentorship` row → `EmailOutbox` |
| Cancel route, ban | appointment lock → `Mentorship` row → earnings rows (no refund owed) → every `SCHEDULED`/`RESCHEDULED` session row of the appointment |
| Plan-end settlement | appointment lock → session rows (claims) → earnings rows |
| Refund cascade, credit return | `Payment`/`Refund` rows → earnings rows, on a plan already `CANCELLED` or ended (the settle writes nothing for a plan that is not `APPROVED`) |

After (plan sessions only; every other session unchanged):

| Writer | Order |
| --- | --- |
| Sweep, any verdict on a plan session | appointment lock → plan advisory → `Meeting` row → session row (CAS) → seats → plan advisory again (re-entrant) → earnings rows → `OrganizationEarnings` rows → `NotificationOutbox` → `EmailOutbox` |

Why no deadlock or inversion is introduced:

- Against the cancel route, the ban, the ops door, the plan-end settlement and `completeSubscriptions`: all hold the same `appointment-lock:<appointmentId>` around their whole transaction, so none runs beside a plan verdict on the same appointment. Every lock the settle takes (the advisory key, the earnings rows of that plan's payments) is per appointment, so writers on other appointments share nothing but outbox inserts, which do not conflict. If Redis loses a lease (eviction), the only reachable cycle is cancel or ban against a held or unverified verdict; Postgres aborts one transaction within `deadlock_timeout`, and either side's retry (the next sweep run, the user's retry) is correct. That backstop is the same one every Redis-serialised door in the repo relies on.
- Against the incident void (no Redis lock): it locks one session row and, only for a session that was delivered, then the plan advisory. The sweep takes the advisory before any row. A cycle would need the incident to hold a row the sweep wants after the advisory: the sweep then wants only the `Meeting` row and the session it is deciding (`SCHEDULED`). An incident on that same session takes no advisory (the session is not delivered), so the sweep simply waits for the row, its compare-and-set then matches nothing, and it settles nothing. An incident on another, delivered session holds that session and waits for the advisory; the sweep holding the advisory never asks for that session. No cycle.
- The `Meeting` row: the Stream handlers and `settleOccurrenceAttendance` lock it and take no plan advisory and no earnings row. No cycle.
- Nothing holds the `Mentorship` row and then waits on the plan advisory (`completeSubscriptions` and `applyPlanNoShowTx` take the advisory first or not at all), and the sweep never locks `Mentorship`.
- The advisory wait is bounded by `statement_timeout` (about 5 s, `lib/prisma.ts:52,74`). Under the widened appointment lock its only possible holder is an incident void on the same plan, which is short.

Pre-existing, not changed here: the ops door and the incident void take the plan advisory after their session compare-and-set, against the documented order. It forms no cycle today or after this PR (argument above). Open question 6.

## Idempotency

- The verdict's compare-and-set from `SCHEDULED` (`transitionOccurrenceCompletion`, `fromIn: [SCHEDULED]`, `session-outcome-sweep.ts:372-396`) is the once-only gate: the settle and both notices run only when it moved the row, in the same commit. A re-run after a crash either finds the row still `SCHEDULED` (the transaction rolled back, nothing was written) and does it all once, or finds it decided and does nothing.
- The hold stamp is set-once in SQL: `stampConsultantHolds` and the organisation `updateMany` match `holdUntilAt: null` (`subscription-cycle.ts:166-182`), so a second settle over the same state changes no row.
- The bell has a database key: `NotificationOutbox.transactionId` is unique and `stageTrigger` upserts on it (`lib/novu/outbox.ts:303-316`), keyed `sub:<id>:cycle:<planWeek>`.
- The email has **no** database key: `EmailOutbox` has no unique on `entityRef` (`prisma/schema.prisma` model `EmailOutbox`, only `@@index([entityRef])`), and its `entityRef` is `subscription:<id>` for every cycle (`lib/email/senders/booking.ts:1266`). It rests on the compare-and-set alone, as every #3610 email does. Within one plan, only a verdict that takes the last `SCHEDULED` row to a decided state closes a cycle, and the sweep decides plan sessions one at a time (one cron lease, and now the appointment lock). Matching the bell's key with an `IdempotencyRecord` claim is open question 3.
- Two concurrent settles of one plan serialise on the plan advisory and each reads the other's committed sessions after taking it (READ COMMITTED), as today.

## Statement count and the transaction limit

Each statement is about 63 ms from the functions to the database. Counts below are from reading the code; the builder measures them on `origin/dev` first with `largestTransactionOf` (`__tests__/db/booking/harness-statements.ts`) and writes the measured numbers in the PR.

| Part | Statements |
| --- | --- |
| Today's held verdict on a plan session with a room and one present learner: BEGIN, `Meeting` lock, CAS (pre-read, update, history), seats (about 3), COMMIT | about 9 |
| Added on every moved plan verdict: plan advisory twice (2), settle read (1 with `join`, about 8 without), hold stamp (distinct read, new-expert read, `updateMany`: about 3; the organisation `updateMany` on the last tranche: 1) | about 7 with `join` (about 14 without) |
| Added on the verdict that closes a cycle: bell policy read and upsert (about 3), email recipient read with preferences (about 2), suppression read (1), outbox insert (1) | about 7 |
| Worst case after (closing verdict, with `join`) | about 23, about 1.5 s |
| Worst case after without `join` | about 30, about 1.9 s |
| A void with a proposed negative verdict on a plan, the largest existing shape, plus the above | under 45, under 3 s |

The transaction's own limit is 15 s (`session-outcome-sweep.ts:442`), each statement's 5 s, the appointment lock's lease 75 s (`utils/appointmentlock.ts:1125`). The worst case stays well inside all three. Plus one in-transaction React Email render of one message on the closing verdict (tens of milliseconds of CPU).

Across a run the database time is about the same as today: `settleCycleBells` already sent one transaction per moved plan appointment per bite with the same settle statements, plus BEGIN and COMMIT, plus the email stage outside it. Those go away. What is added is two Upstash calls (acquire, release) per held or unverified plan verdict, and the settle now runs per moved plan verdict instead of per appointment per bite (the same in the common case of one decided session per plan per bite).

## Money and vendors

- No money moves. The settle writes only `holdUntilAt` on `ExpertEarnings` and `OrganizationEarnings` rows that are still undated; `release-earnings` moves them to `READY` later. No `Payment`, `Appointment`, `Refund` or `Payout` status changes, so the conditional-`updateMany` status rule is not engaged by the settle (the verdict's own CAS is unchanged).
- No vendor call on the path. Inside the transaction: Postgres only (bell policy read and outbox upsert, `lib/novu/service.ts:123-152` returns before `attemptTrigger` when `tx` is passed; email recipient read, suppression read, outbox insert). Novu and Resend are called by `flushNotificationsAfter` after the commit. No Razorpay call anywhere in the settle. Stream is read before the transaction, as today.

## Repository rules that bind this PR

- Every helper inside `$transaction` receives and queries `tx`: the settle, the bell (`{ tx }`), the email stager (`stageBuiltSpecOrAbort` loads the recipient on `tx`). Nothing reads the global `prisma` inside (pool size 1 on Netlify).
- Status transitions by conditional `updateMany` with the prior status in `WHERE`: the verdict's CAS stays exactly as it is; the settle adds no status write.
- Row ids by `newId()`: the PR mints none directly; the outbox stagers already do.
- Every email through `stage()`/`attempt()`/`deliver()`: stage with the new required stager, attempt through `flushNotificationsAfter`.
- Sentry once per run: the deferral feeds the run's existing `notices-unprepared` reporter and `onNoticesStuck`; no per-row capture.
- No feature flag, env knob, back-compat export or second scheduler. Delete `settleCycleBells`, the `wrappers` plumbing and `settleSubscriptionCycleWithNotice` outright.
- Comments state the current rule in one or two lines, with no ticket numbers, no "owner decision", no history.
- `lib/booking/AGENTS.md` item 2 lock order: advisory before row locks, as above.

## Numbered work

1. Tests first (next section), shown failing on `origin/dev`.
2. `lib/email/senders/booking.ts`: add `stageSubscriptionLifecycleEmailOrAbort = defineRequiredLifecycleStager(buildSubscriptionLifecycleEmail)` beside the existing stager.
3. `lib/email/senders/shared.ts`: export what `decideSlotOutcome` needs to recognise a required render failure (the class, or a one-line guard). Nothing else changes there.
4. `lib/booking/subscription-cycle.ts`: export `lockPlanTranches`; merge the two settle exports into `settleSubscriptionCycle(tx, { appointmentId, now })` returning `{ bells, emails }`, staging the email with step 2's stager on `tx`; the wrapper read joins; rewrite the header.
5. `lib/booking/session-outcome-sweep.ts`: in `writeSlotOutcomeTransaction`, for a plan session take `lockPlanTranches` first and settle after a moved CAS; add the settle's rows to the existing flush. In `decideSlotOutcome`, run every plan verdict under `underAppointmentLock`, and turn a required render failure from the write into a `notices-unprepared` deferral with the existing escalation.
6. `scripts/appointments/auto-complete-appointments.ts`: delete `settleCycleBells`, its call, the `wrappers` set and parameter, and the unused imports; `completeSubscriptions` takes the new return shape and flushes it. Keep this file's diff small: open PR #3600 edits it.
7. Update the existing tests that call the old names or shapes (`__tests__/booking/subscription-cycle-bell.test.ts`, `__tests__/booking/subscription-cycle-hold.test.ts`, `__tests__/db/booking/plan-void-vs-completion.db.test.ts`, `__tests__/db/booking/plan-unverified-session-release.db.test.ts`, `__tests__/booking-algorithm/session-outcome-sweep.test.ts` where a plan slot's mocked transaction now needs `$executeRaw` and the settle's models, and any repro that mocks `settleCycleBells`' path, e.g. `__tests__/booking/repro/bk-06-auto-complete-drains-backlog.test.ts`).
8. Docs and skills (below).

If, on the base you branch from, the cancel route or the ban no longer holds the appointment lock around the transaction that stamps tranches and cancels sessions (open PR #3595 changes `cancel/route.ts` and `utils/appointmentlock.ts`), STOP step 5 and report under "Needs decision": the deadlock argument above depends on it.

## Tests to write first

Database tier, one new file `__tests__/db/booking/plan-cycle-notice-commit.db.test.ts`, reusing `seedPaidSubscription` and the plan seed shape of `plan-unverified-session-release.db.test.ts` (move that seed into `harness.ts` rather than copy it), `harness-email-commit.ts` (`expectEmailCommitsWithChange`, `EMAIL_FAULTS`, `emailRows`, `bellRows`, `seedFundingOrg`), `harness-edges.ts` (`stageFaultMock`, `markupEmailMock`) and `harness-statements.ts`. The plan: weekly sessions, two sold, the first past and `SCHEDULED` with a room whose record says both joined, nothing else scheduled. Drive `decideSlotOutcome` directly.

1. **A crash after the commit loses nothing.** Mock the post-commit attempt to do nothing (as a crash after commit would), run `decideSlotOutcome` alone, then read: the session is `COMPLETED`; one `SUBSCRIPTION_RENEWED` `EmailOutbox` row for the learner, `PENDING`, required (no unsubscribe link, `requiredFor` the learner); one `subscription-renewed` bell row keyed `sub:<id>:cycle:<n>`; the week's tranche `holdUntilAt` set. Fails today because `decideSlotOutcome` writes none of the three; `settleCycleBells` does, later, in another transaction. Passes after.
2. **A failed email write rolls back the verdict and the cycle settle** (`EMAIL_FAULTS` `write`). First run: the session stays `SCHEDULED`, the tranche stays undated, no bell row, no email row. Retry: all of them, once. Fails today because the verdict commits in its own transaction whatever happens to the email. Passes after.
3. **A required recipient's failed render rolls back** (`EMAIL_FAULTS` `render`). First run answers `{ kind: "deferred", reason: "notices-unprepared" }` (use the harness's `failed` hook), and leaves the session, the tranche and the bell as in test 2; retry writes all once. Fails today because the verdict commits and the email is staged later by a non-required stager that never throws. Passes after.
4. **A re-run settles no second cycle and stages no second email.** Run `decideSlotOutcome` twice with the same stale slot object, and then a whole `completeIndividualSlots`-driven run of `autoCompleteAppointments` for that plan: exactly one email row, one bell row, the tranche's `holdUntilAt` unchanged from the first run. Fails today because after `decideSlotOutcome` alone there are zero email rows, not one. Passes after.
5. **Organisation case.** The same plan funded by an organisation (`seedFundingOrg`, `Appointment.organizationId` set, an `OrganizationEarnings` row): the attending member is the only email recipient and it is required for them; the organisation row is dated in the same commit when the last tranche matures (use a one-session plan for that case). Fails today for the reasons in test 1.
6. **Collaborator case: none on this path**, and the test file says so in one line: a plan with tranches has one owner payee by construction (`earnings-service.ts:1248-1251`, tranches only when `splits.length === 0`), and the cycle email's only recipient is the subscriber.
7. **Not closing a cycle stages nothing.** A plan with a second session still `SCHEDULED`: the verdict stamps the matured tranche if any and stages no bell and no email. Passes today and after; it pins the closure check moving with the settle.
8. **Statement pin.** `largestTransactionOf` around the closing verdict: pin the exact measured count (expected about 23 with the joined read). Also pin that a consultation session's verdict transaction is unchanged from the `origin/dev` baseline you measured. Fails today because the closing verdict's transaction holds no settle (its count is the baseline, about 9).
9. **The cancel race.** Start a learner cancel of the plan (through the cancel route harness, `harness-cancel-route`) and a held verdict on its past `SCHEDULED` session at the same time, several rounds: no deadlock error, and either the cancel wins (the session is `CANCELLED`, no cycle email) or the verdict wins and the cancel runs after it. Today this cannot deadlock (no settle in the verdict); the test guards the new pairing and fails on the branch if step 5 does not widen the appointment lock.

Unit, in `__tests__/booking-algorithm/session-outcome-sweep.test.ts` (add cases; do not copy its mock block):

10. A plan session's verdict runs under `withAppointmentLock` whatever its verdict; a busy lock defers it as `appointment-busy`; a consultation's held verdict still takes no lock.
11. In a plan session's transaction the first statement is the plan advisory lock; the settle runs only when the CAS moved the row.

Update `__tests__/booking/subscription-cycle-bell.test.ts` for the new return shape and add: the email is staged on `tx` with the required stager, keyed `subscription:<id>`, for the subscriber only.

Run the booking, email-outbox and stream database suites that touch `decideSlotOutcome` (`__tests__/db/stream/outcome-fences.db.test.ts`, `settle-attendance.db.test.ts`, the class-session notice commit suite) through `scripts/dev/db-tier-local.sh`.

## Docs and skills to update, to the state after this PR

- `docs/email/README.md`: line 147's row (`SUBSCRIPTION_RENEWED` is staged in the verdict's transaction; `SUBSCRIPTION_STARTED` still after commit), the required-email paragraph at 278-279 (add the cycle email to the list and `stageSubscriptionLifecycleEmailOrAbort` to the stagers).
- `docs/notifications/02-workflows-and-api.md:208`: the bell and the email are both staged in the transaction of the verdict that closes the cycle, by `settleSubscriptionCycle`; the email has no key of its own and is once-only by the verdict's compare-and-set.
- `docs/booking/06-booking-lifecycle.md:1211`: the caller is the outcome sweep's verdict, not the Stream handlers.
- `docs/finance/40-payouts/02-earnings-lifecycle.md:68` and `:165`: the completion's stamp happens in the verdict's transaction; the advisory is taken first, under the appointment lock.
- `.claude/skills/notifications/SKILL.md:39`: add the cycle email to the required-with-its-commit list.
- `.claude/skills/booking/references/concurrency.md`: the appointment lock row (every plan verdict now takes it) and the in-transaction order note at 153-157.
- `.claude/skills/booking/references/money-boundary.md:792` and `.claude/skills/finance/references/doctrine.md:41`: check the wording still matches (`settleSubscriptionCycle` keeps its name); change only what is now wrong.
- Leave `docs/booking/research/*` as they are (dated research).

## Out of scope (list in the PR body, do not touch)

- `SUBSCRIPTION_STARTED` after approval (`app/api/bookings/subscriptions/[subscriptionId]/route.ts:532-562`), same defect class (open question 5).
- Other writers that can close a cycle without any notice today: an incident void of the last scheduled session, an ops ruling, a learner's or expert's drop, return or single-session cancel (open question 4).
- Moving the ops door's and the incident void's plan advisory ahead of their compare-and-set (open question 6).
- Who receives the cycle notice, its wording, the consultant-side "schedule the next cycle" notice the research docs propose.
- `PLAN_DELIVERY_SELECT` reads in `stampRuledTranches` and `redateTranchesAfterVoid`.

## Open questions for the owner

1. **Every plan verdict takes the appointment lock.** Recommended: yes, as specified. Reasoning: without it the move adds a deadlock pair with the cancel route and the ban (evidence at the top); the lock is the sweep's existing mechanism for voids and the one every other plan-money door holds. The Postgres-only alternative (lock the plan's earnings rows before the session row in the verdict) works without Redis but adds a locking read to every plan verdict and a new order to document. Cost of yes: a Redis outage defers plan verdicts until it is back, as it already does voids. Size S. Priority P1.
2. **Render the cycle email inside the transaction, or forecast and prepare it before.** Recommended: inside, on the closing verdict only. Reasoning: only the landed verdict says whether the cycle closed and the counts in the email; #3610 already renders the exit-right email inside for the same reason; a forecast needs one extra read before every plan verdict, a copy of the closure arithmetic before the transaction, and still falls back to rendering inside when it disagrees. Size S (inside) against M (forecast). Priority P2.
3. **Give the cycle email its own once-only key** (an `IdempotencyRecord` claim on the bell's `sub:<id>:cycle:<n>`, via `claimAndStagePrepared`). Recommended: not in this PR. Reasoning: the compare-and-set already makes it once per closing verdict, as for every #3610 email; the claim costs one statement and would also suppress a legitimate second closure in the same plan week, which the bell already suppresses today. Size S. Priority P3.
4. **Notify when a cycle closes by an incident void, an ops ruling, a drop, a return or a single-session cancel.** Recommended: a separate issue, decided with the consultant-side notice. Reasoning: product wording and who is told differ per door; none sends anything today, so this PR loses nothing there. Size M. Priority P3.
5. **`SUBSCRIPTION_STARTED` after approval is staged after the commit.** Recommended: the next PR (W1-6a-3), the same pattern: prepare before, stage on `tx` with a required stager in the approval transaction. Reasoning: it is a required email with the same loss window. Size S to M (the approval route's transaction must be found and may be Serializable). Priority P1.
6. **The ops door and the incident void take the plan advisory after their session compare-and-set.** Recommended: leave as is and record the exception in `concurrency.md`. Reasoning: it forms no cycle (argument in "Lock order"); moving it changes two money doors for no observed fault. Size S. Priority P3.
7. **A template that keeps failing for the learner holds back the plan's verdict and its hold date.** Recommended: accept, with the `notices-unprepared` deferral and its 6-hour escalation. Reasoning: that is the rule the owner chose for required booking emails (the change does not commit without its notice); the escalation makes it visible. Size S. Priority P2.

## Size and risk

Size: M. About 20 files: 5 production (`subscription-cycle.ts`, `session-outcome-sweep.ts`, `auto-complete-appointments.ts`, `senders/booking.ts`, `senders/shared.ts`), 1 new and about 6 edited test files plus one harness move, 7 to 8 docs and skills. Roughly 300 to 500 changed lines, most in tests.

Risk: medium-low. The money effect is unchanged (the same set-once hold stamp, now earlier and atomic with the verdict). The risks are throughput and locking: plan verdicts now wait on the appointment lock and the plan advisory, and a closing verdict's transaction grows by about 14 statements (about 0.9 s). Watch the slot pass's deferral count (`appointment-busy`) and the run's start budget in the first days after merge. Would-be conflicts: #3600 (`auto-complete-appointments.ts`, `senders/booking.ts`, the cancel route), #3595 (the cancel route and `utils/appointmentlock.ts`; re-check the cancel route's lock before step 5).

## Delivery

- Title: `fix(booking): a mentorship cycle's hold dates and required email commit with the session verdict that closes it`. Body: before and after flow, the lock-order table, the statement counts measured, the scope table (host expert, collaborator: not on this path, organisation owner or maintainer and member: not recipients, organisation-funded learner and individual learner: the only recipient, required), checks with numbers, would-be conflicts with #3595 and #3600, "Needs decision", "Not verified", `Part of #2767`, `Part of #3586`.
- Report once to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-6a2.md`: PR number, head SHA, changed-file count, measured statement counts, check numbers, conflicts, "Needs decision", "Not verified"; mark what you ran and what you inferred.
