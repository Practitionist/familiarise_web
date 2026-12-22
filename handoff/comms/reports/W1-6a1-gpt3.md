# W1-6a1, outside review round 3 (#3610)

## Setup

- Base head: `e63274c0e`.
- `origin/dev` (`c26912aae`) merged cleanly as `1ae5141bf`. There was no schema change.
- Verdicts below were written before any code change. [R] means confirmed by a test or command I ran; [I] means inferred from reading the code.

## Verdicts

### 1. A large class's cancel or confirm exhausts its transaction staging mail: real (FIX NOW)

Each staged email costs two statements:
- `stagePreparedEmails` (`lib/email/send-to-recipients.ts:169`) loops `stage()` once per message.
- `stage()` (`lib/email/deliver.ts:206`) runs one `findSuppression` read and one `emailOutbox.create` per message.

So staging inside the transaction costs 2 statements per seat. For 200 seats:
- The seats' cancellation email alone is 400 statements.
- The exit-right email doubles that on the first trip, because it uses the same path.

Callers and their transaction budgets:
- `cancelClassSession` (`class-sessions.ts:330`): default interactive transaction.
- `confirmClassVoid` (`session-outcome-sweep.ts`): default transaction.
- The ops confirm door: default transaction.
- The slot void: 15 s timeout.

The bulk path already exists. `screenForStaging(messages, type, db)` (`deliver.ts:310`) does one suppression read and accepts a client. `stageScreened(tx, …)` (`deliver.ts:334`) does one `createManyAndReturn`.

### 2. Subscription cycle's required email is still sent after commit: real (HOLD)

The email is staged after commit, as the review says. The fix it proposes is not safe as written; analysis and options are in the HOLD section.

### 3. The required missed-recording email is lost when the recording becomes ready after the verdict: real (HOLD)

What happens today:
- `missedRecordingAudience` returns null when no READY or AVAILABLE recording exists at the verdict.
- The verdict is a compare-and-set from SCHEDULED, so it never runs again for that session.
- `stageAndSendRecordingReadyNotifications` (`lib/stream/recording-handlers.ts:~460`) then sends only the optional `RECORDING_READY` to every attendee.

### 4. An unpaid HELD seat gets the mandatory missed-recording email: real (FIX NOW)

- `missedRecordingAudience` selects `role: "LEARNER", ...liveParticipant()`.
- `LIVE_PARTICIPANT_STATUSES` includes HELD (`lib/booking/participants.ts:205`).
- `paidParticipant()` (`participants.ts:227`) is the entitlement predicate the group room and chat use.
- The session-held rule is `seatHeldSessionWhere` (`lib/booking/seat-session.ts:36`), the same rule the recording reader's late-join floor uses.
- The same list feeds the missed-recording bell, so the bell was also reaching an unpaid hold.

### 5. The void email omits the make-up window and blames the host for an outage: real (FIX NOW)

- `stageVoidMakeUpNotice` builds `APPOINTMENT_CANCELLED` with `cancelledBy: hostName`, and no `voided` flag and no make-up date.
- The bell beside it carries `voided: true` and `makeUpBy` (`class-sessions.ts` around 558).
- The class-session template already has the void copy and the deadline: `ClassSessionEmail` with kind `CANCELLED` and `voided` reads "did not run long enough to count as held … has until <date> to schedule a make-up".

## HOLD 1: subscription cycle's required email after commit

### Verdict: real, but the reviewer's fix is not safe as written

**Where the bell is staged.** The `subscription-renewed` bell is staged by `settleSubscriptionCycleWithNotice` (`lib/booking/subscription-cycle.ts:460`, `notifySubscriptionRenewed(…, { tx })`). It runs inside the per-plan transaction that `settleCycleBells` opens (`scripts/appointments/auto-complete-appointments.ts:~1208`): `prisma.$transaction` at the default isolation level, with no retry wrapper.

**Locks, in order:**
1. `lockPlanTranches`: `pg_advisory_xact_lock(hashtextextended('plan-tranches:<appointment>'))`.
2. One joined read of the plan: wrapper, subscription, payments, occurrences.
3. `stampMaturedTranches` takes row locks on `ExpertEarnings` and `OrganizationEarnings` through `updateMany`.
4. The bell upsert on `NotificationOutbox`, keyed by `sub:<id>:cycle:<n>`.

**What the email needs that is unknown before that transaction:**
- The fact the cycle just closed (`scheduled === 0 && remaining > 0`).
- `remainingSessions`, `nextBatch` and the cycle ordinal.

All of these come from `deliveredTranches` over the read in step 2. They can be recomputed from a pre-read, but only by duplicating the settlement's read and calculation outside the lock.

**Why "stage it in the settlement transaction, dedupe by the cycle ordinal" is not enough:**
- **Rollback couples money to email.** A failed email write would roll back the earnings-hold stamps, which are money writes, together with the bell.
- **Nothing retries it.** `settleCycleBells` runs only for plans whose session was decided in the same run (`auto-complete-appointments.ts:~1306`). That decision committed earlier in its own transaction, so the next run does not revisit the plan. The stamps wait for a later decision or the plan's completion, and the renewal notice is still lost. Once the next cycle is scheduled, `scheduled === 0` no longer holds, so it is never sent.
- **No dedupe signal.** The bell's dedupe is an outbox upsert that does not report whether the row is new, so the email needs its own claim. `IdempotencyRecord` on `sub:<id>:cycle:<n>`, through the existing `claimAndStagePrepared`, would provide it.

### Options

- **A (M), recommended. Settle the cycle inside the slot decision's own transaction.** In `writeSlotOutcomeTransaction`, for a plan session, call `settleSubscriptionCycleWithNotice(tx)` after the occurrence's compare-and-set and stage the email there.
  - The decision, stamps, bell and email then commit together. A failed write leaves the slot SCHEDULED, and the sweep retries all of it.
  - Lock order would be: occurrence row (`FOR NO KEY UPDATE`), meeting row, then the plan-tranches advisory lock. That is the same order the ops door already uses: `setSessionOutcome` runs `transitionOccurrenceCompletion`, then `stampRuledTranches`, which takes `lockPlanTranches`.
  - Cost: the outcome write grows by one joined read and the stamp writes (its 15 s timeout has room). The renewal email renders inside the transaction once per cycle, which the "only known after the write" rule allows. `settleCycleBells` and its wrapper set are deleted. This still needs a lock-order review across every tranche writer.
- **B (S). The reviewer's fix plus a per-cycle claim.** Stage the email in the settlement transaction behind an `IdempotencyRecord` claim on the cycle key. This closes the "worker stops between commit and stage" window. But a failed email write would roll back the earnings-hold stamps with nothing retrying them soon, and the email would still be lost.
- **C (M). A sweep arm that re-runs settlement.** Re-run settlement for any plan whose latest closed cycle has no claim. This is durable without moving locks, but it adds a selection query and a second trigger for one notice.

**Recommendation: A.** It is the only option where one compare-and-set makes the money and the notice true together and the existing sweep retries them.

## HOLD 2: required missed-recording email lost when the recording is ready after the verdict

**What the email says today:** subject "Recording ready from your session: <plan>", body "Sorry we missed you in the <time> session of <plan>. The session recording is ready for you to watch." (`emails/booking/ClassSessionEmail.tsx`, kind `MISSED_RECORDING`).

**Why it is required mail:** `CLASS_SESSION_MISSED_RECORDING` is service mail (`SERVICE_EMAIL_LABEL`, "session updates"), and `buildClassSessionEmail` passes every recipient through `serviceSpec(attendeeUserIds)`, so it ignores the person's switches.

**What happens today:**
- The verdict stages it only if a READY or AVAILABLE recording exists at that moment.
- The ready handler (`stageAndSendRecordingReadyNotifications`, `lib/stream/recording-handlers.ts`) sends the optional `RECORDING_READY` bell and email to every attendee. That email has a category, and is claimed per recording and recipient.

### Options

- **(a) (M). Stage when both facts exist, from whichever comes second.** Key it by occurrence and recipient (an `IdempotencyRecord` claim, or the bell's `no-show:<occurrence>:<user>` key).
  - Cost: the ready handler must read the occurrence's decided verdict, its absent paid seats (presences and seat rule) and the plan's recording flag. It then stages a second required email inside its own claim transaction. That couples the Stream handler to outcome logic, and gives two writers to one notice.
  - A person who misses a session whose recording arrives late gets both the required missed-recording email and the optional recording-ready email, with nearly the same words, a few minutes apart. That already happens today when the recording is ready first.
- **(b) (S). The verdict alone stages one required absence email.** The verdict's own compare-and-set already dedupes it. The email would say, for example, "the session was held and you were marked absent; its recording, when there is one, appears on your booking". The ready handler keeps its optional notice.
  - Cost: a copy change (owner's wording). The required email no longer claims the recording is ready.
  - A person gets one required absence email at the verdict, plus at most one optional "recording ready" email later. Each says something different.
- **(c) (S).** Drop the required email and rely on the ready handler's optional notice. This reverses the owner's service-mail decision; listed for completeness only.

**Recommendation: (b).** It is simpler (one writer, one compare-and-set, no cross-handler claim), it is durable by construction, and the two emails a person can receive say different things.

## Owner decisions applied

- **HOLD 2, option (b), done in this PR.** The held verdict stages one required absence email (`CLASS_SESSION_MISSED_RECORDING`) for each absent seat that holds a paid entitlement and held the session. It is staged when the plan records, whether or not a recording is ready yet.
  - Subject: "You missed your session: <plan>".
  - Body: "The <time> session of <plan> was held and you were marked absent. Its recording, when there is one, appears on your booking."
  - The button reads "Open your booking" and goes to the client's appointments.
  - The kind name stays `MISSED_RECORDING`. Renaming it would change a stored email type, the service-mail label, docs and tests, so it is not cheap.
  - The ready handler is untouched.
  - **The bell follows the same audience (paid absent seats), but still waits for a ready recording.** Its Novu copy (`lib/novu/templates/b2c.ts`, `session-missed-recording`: "— here's the recording", redirect `recordingUrl`) hands the recording over. Changing that copy needs a template edit and your `novu:sync`, which this session must not run. If you want the bell at the verdict too, the follow-up is that template edit plus the sync (size S).
- **HOLD 1, option A, not in this PR.** It is recorded under "Known follow-ups" in the PR body.

## The two inline threads posted at 08:22 UTC

### Thread 4974815754 (P1, `trial-completed-notice.ts:116`, "Roll back when a required email cannot be rendered"): partly real. Not implemented; Needs decision.

What the reviewer says: a failed render leaves an empty prepared list, the trial commits COMPLETED, and the retry skips it.

What the code actually does with a required email:
- The spec sets `traceRenderFailure`.
- `prepareRecipientEmails` records the failure as `unrendered` (`lib/email/send-to-recipients.ts:126-163`).
- `stageScreenedEmails` writes a body-less `DEAD_LETTER` row with `lastError` `review:render_failed` in the same transaction (`send-to-recipients.ts:217`, `deliver.ts:374`). The dead-letter gauge and the ops-chat summary surface it, and replay refuses it ("fix the template, never replay").
- So the person does not get the email, but the miss is recorded with the change, not lost.

Why I did not implement the proposed fix:
- Aborting the state change on a required render failure is exactly the behaviour decision 15 of `docs/decisions/2026-11-06-notification-single-preference-owner.md` removed: "Notifications never roll back a money or moderation write". It lists `stageSpecRequired`, "which threw on a render failure so the dunning claim rolled back", as superseded.
- `docs/email/README.md` and the notifications skill state the same rule ("A notice's render failure never rolls back the business write").
- Reinstating it is a policy change.

Options:
- **(a) (S), recommended. Keep decision 15.** Add an alert that names the change whose required email could not be rendered: a standing finding from the dead-letter tick on `review:render_failed` rows with an `appointment:`/`trial:` reference, once per run. A template bug then costs one missed email per affected change, flagged for a person.
- **(b) (M). The reviewer's fix.** A required recipient's render failure throws and rolls back the change, and the sweep or request retries. A template bug then blocks every cancel, void, completion or trial completion of that type until a fix is deployed. Sweeps would retry the same rows every tick; requests would answer 500. It also reverses decision 15 for these doors, and the money doors would be inconsistent unless they changed too.
- **(c) (M).** Roll back only request doors (cancel, trial PATCH), where a person can retry and sees the error, and keep sweeps traced.

The thread is left unresolved, with no reply.

### Thread 4974815777 (P2, `session-outcome-sweep.ts:748`, missed recording when the recording is late)

This is the finding the owner decided as option (b). The behaviour is now implemented, as above. The thread is left unresolved for you to answer.

## Red run (failing first) [R]

Run on the pre-fix code (`a49634aff`, with the final class suite copied in):
- **5 of 5 new pins failed:**
  - Cancel statements: 1 seat 30, 200 seats 1,224.
  - Ops confirm statements: 1 seat 28, 200 seats 426.
  - The void email's copy (still the host-cancellation email).
  - The unpaid hold (got the email).
  - The absence email with no recording yet (none staged).
- **`event-release-doors-batch`:** passed with the shared counter (flat counts, unchanged).

## Takeover outcome (round 3 finished, 18 December)

Head pushed: `4cd3ba56d` (`origin/dev` `0f8526336` merged). PR #3610, 42 changed files. [R] = ran here.

### Per finding
1. P1, 200-seat cancel or void, 2 statements per seat: real, closed. The bulk path was already in `5db275be0`, but its pin counted the whole run, and the cancel's attempts after commit made it fail at that head (30 statements for one seat, 826 for 200) [R]. The pin now counts the door's own transaction, BEGIN to COMMIT (`largestTransactionOf`, `__tests__/db/booking/harness-statements.ts`). With per-message staging restored: cancel 22 then 420, ops confirm 28 then 426 (failed) [R]. At the head: 22 and 22, 28 and 28 [R].
2. P1, unpaid HELD seat: real, closed in `5db275be0`/`38462b187` (`paidParticipant()` and `seatHeldSessionWhere`, the bell follows); the database case passes [R].
3. P1, void copy: real, closed in `5db275be0` (`CLASS_SESSION_CANCELLED` void variant with `makeUpBy`); the database case reads the subject and body [R].
4. P1, absence email at the verdict: closed in `38462b187` with the owner's wording; both database cases pass [R]. The orchestrator owns the thread.
5. P1, required render failure (inline thread `trial-completed-notice.ts:116`): partly real (the change committed with a trace row), closed per the owner's decision. `defineRequiredLifecycleStager` (`lib/email/senders/shared.ts`) throws when a recipient the email is required for did not render. It covers `stageClassSessionEmails`, `stageClassExitAvailableEmails`, `stageSessionOutcomeEmails` and `stageAppointmentCompletedEmails`, plus the new `stageAppointmentCancelledEmailOrAbort` and `stageTrialLifecycleEmailOrAbort` for the class cancel and trial completion. Other callers of the shared cancellation and trial stagers (money, webhook, expiry) keep decision 15.
   - Tests: the commit harness can make every template throw; the write fault now also fires on bulk `stageScreened`. Each failed-write case has a render twin; all 8 failed on `312f1ed23`'s code [R]. Two unit pins: required throws, optional stays traced.
   - The database tier's jest cannot run React Email (dynamic import), so `__tests__/db/setup.ts` now renders every email to a fixed body; without it, 10 suites failed with the new throw [R].
   - Thread resolved, with no reply.
6. P1, mentorship cycle email: not done (owner's decision). The PR body has it under "Known follow-ups"; the old Needs-decision block was removed.

### Checks on `4cd3ba56d` [R]
- Pre-push copy, one lock hold: generate, cold tsc, eslint (37 files), prettier (42 files), archaeology, session-links all rc=0. Jest 2177/2177 suites, 23545/23545 tests.
- Full database tier: 296/296 suites, 2349/2349 tests.
- `prisma generate` was re-run from the main checkout afterwards (it is at `c26912aae`).
