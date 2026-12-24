# Cron Jobs and Background Tasks

## Overview

The booking system relies on several cron jobs to maintain data integrity, expire stale records, and automatically transition appointment statuses. These background tasks handle situations that cannot be resolved synchronously during user interactions, such as:

- Completing appointments after sessions end
- Releasing slots held by abandoned booking flows
- Expiring unanswered requests
- Detecting and cleaning up duplicate or invalid records
- Reconciling slot availability after payment state changes

### Invocation Model

Every job follows one HTTP invocation pattern:

1. **Dynamic HTTP cleanup dispatcher (`app/api/cleanup/[job]/route.ts`)** -- Every cleanup job is registered in `lib/cron/cleanup-registry.ts` and exposed at `/api/cleanup/<job>`. `netlify/functions/cron-tick.mts` runs every five minutes and POSTs latency-sensitive targets (`auto-complete-appointments`, `detect-expert-no-shows`, `expire-unpaid-trials`, `reschedule-proposals`, `appointment-reminders`, `tentative-occurrences`, `expire-stale-requests`, `settle-cancelled-sessions`, and financial/outbox sweeps) on their configured cadence (`TARGET_EVERY_MINUTES`).

No GitHub Actions workflow schedules a job: the former daily, weekly and intra-day fleet workflows are deleted, and a job is run by hand through the admin Run door or `POST /api/cleanup/<job>` with the `CRON_SECRET` bearer. Every path calls the same core function exported from `scripts/appointments/` (or `scripts/payments/`, `scripts/trials/`), wrapped in `withCronLock` and `assertNotInMaintenance`.

---

## Schedule Overview

| Job                         | Cadence / Trigger                                                     | Source Script                                               | API Route (`app/api/cleanup/[job]`)              |
| --------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------ |
| Auto-complete appointments  | Netlify ticker every 30 min, 25-row bites until 16 s; no Actions twin | `scripts/appointments/auto-complete-appointments.ts`        | `/api/cleanup/auto-complete-appointments`        |
| Cleanup tentative slots     | Netlify ticker every 15 min, 200 rows                                 | `scripts/appointments/cleanup-tentative-occurrences.ts`     | `/api/cleanup/tentative-occurrences`             |
| Expire stale requests       | Netlify ticker every 15 min, 20 rows per arm                          | `scripts/appointments/expire-stale-requests.ts`             | `/api/cleanup/expire-stale-requests`             |
| Cleanup abandoned payments  | Netlify ticker every 15 min, bites of 4 + 3 + 3 until 16 s            | `scripts/payments/cleanup-abandoned-payments.ts`            | `/api/cleanup/abandoned-payments`                |
| Reconcile slot availability | Netlify ticker hourly at :30; clears stale flags, reports overlaps    | `scripts/appointments/reconcile-occurrence-availability.ts` | `/api/cleanup/reconcile-occurrence-availability` |
| Detect expert no-shows      | Netlify ticker every 30 min, 10-row bites until 16 s; no Actions twin | `scripts/appointments/detect-expert-no-shows.ts`            | `/api/cleanup/detect-expert-no-shows`            |
| Settle cancelled sessions   | Netlify ticker every 30 min, 10 sessions                              | `scripts/appointments/settle-cancelled-sessions.ts`         | `/api/cleanup/settle-cancelled-sessions`         |
| Settle platform incidents   | Netlify ticker hourly at :30, 10 remedies per bite; no Actions twin   | `scripts/appointments/settle-platform-incidents.ts`         | `/api/cleanup/settle-platform-incidents`         |

Every job in this document runs on the ticker, and a ticker target that is missing from `TARGETS` in `netlify/functions/cron-tick.mts` runs nowhere.

## Throughput of the session-outcome sweeps

`auto-complete-appointments` and `detect-expert-no-shows` run every 30 minutes (`TARGET_EVERY_MINUTES` in `cron-tick.mts`), and no workflow runs either job. The `limit` the ticker sends (25 and 10, `TARGET_LIMITS`) is a bite size, not a per-run cap. Inside one `withCronLock`, each run reads bite after bite until every pass reads a short cohort or `SWEEP_START_DEADLINE_MS` (16 seconds, `lib/cron/run-deadline.ts`) has passed since the request reached `/api/cleanup/[job]`. After the deadline no new row starts, so a Stream call report already in flight still finishes inside the ticker's 24-second abort for these two targets (`TARGET_TIMEOUTS_MS`). The extra room covers a cold boot of about 5 seconds, which happens before the job's clock starts, and still stays under Netlify's ~26-second edge cut. A row a bite read but left in the cohort (a deferred session, or a candidate Stream refused) is excluded by id from that run's later bites, so the loop always makes progress. Auto-complete runs its passes in rounds, slots first and then the five parent passes, so parents read decided sessions. Sentry reports stay once per run.

For example, a backlog of 100 ended sessions drains in one run at 25 per bite (four bites), provided the run finishes them within 16 seconds; measured on a deploy preview, about 3.3 s of setup plus about 0.31 s per session fits roughly 40 sessions in one run. A backlog it cannot finish is picked up oldest-first 30 minutes later.

`abandoned-payments` drains the same way. The ticker's `limit=10` is one round's bite, split 4, 3 and 3 across the job's three passes (abandoned holds, lapsed pay-links, pay-link reminders), and each pass reads bite after bite under its own lock until a bite is short or its share of the 16-second start budget is spent: the holds pass stops starting units at 9.6 s (`HOLDS_BUDGET_SHARE`), the lapsed-link pass at 13.6 s (`LAPSED_LINK_BUDGET_SHARE`) and the reminders at 16 s, so a backlog of holds cannot starve the two passes after it. A unit a bite read, whether it was cleaned, skipped or failed, is excluded by id from that run's later bites; the `updatedAt` rotation then orders the next run, which reads the units this run never reached first. The target's abort is 24 seconds because a unit started just before the deadline can spend 4 seconds on its gateway cancel before its transaction. By the clock a lapsed hold's time and seat are already free for readers; what waits for this sweep is what each unit gives back: the held seat row, referral credit, the discount use, the organisation's programme utilisation and the "a seat opened" notices.

Five other sweeps keep their cohorts moving past rows they cannot finish. `cleanup-abandoned-payments` loads only the lapsed PENDING payments of each appointment, releases a seat only HELD → CANCELLED and only when that payment's own PENDING → EXPIRED CAS won, and rotates a skipped or failed appointment by touching `updatedAt` (the cohort is `updatedAt asc`). `send-appointment-reminders` reads each window in pages of 25 until a page is short or the 16-second start deadline passes; its `WHERE` excludes the sessions already staged and every session an earlier page of the run read, so a session that stages no email row (nobody on it takes email) or fails never heads the next page. `expire-unpaid-trials` isolates each row, rotates a failed row by `updatedAt`, and runs its arms in separate `try` blocks. It stages the learner's cancel bell and email inside the transaction that cancels the trial (rendered before it, attempted after the commit), so a trial that has left the cohort always has its notice rows; a notice that cannot be staged rolls that trial's cancel back for the next run. `sync-payment-earnings` stamps a paged unaccruable payment with the `REQUIRES_MANUAL_RECOVERY:` prefix its cohort already excludes. `reconcile-occurrence-availability` clears a stale tentative flag on a paid 1:1 session, and only reports participant drift and double bookings, once per run through `reportStandingFinding`.

---

## Scheduling policy

`scripts/ci/check-workflow-hygiene.ts` checks every workflow at build time, and today it checks one thing: every `${{ secrets.NAME }}` a workflow references must be declared in `docs/enterprise/50-operations/07-required-secrets.md`, because a missing secret interpolates an empty string and the job reports success without its credential. Start-minute load on the database pool is no longer checked by CI. Keep the few remaining Actions schedules on distinct minutes by hand, and put any latency-sensitive sweep on the ticker instead.

---

## Per-Job Documentation

### a. Auto-Complete Appointments

| Field              | Value                                                                            |
| ------------------ | -------------------------------------------------------------------------------- |
| **Schedule**       | Netlify ticker every 30 minutes (no per-job workflow)                            |
| **Source**         | `scripts/appointments/auto-complete-appointments.ts`                             |
| **API**            | `/api/cleanup/auto-complete-appointments` (via `app/api/cleanup/[job]/route.ts`) |
| **GitHub Actions** | None                                                                             |
| **HTTP Methods**   | `GET`, `POST`                                                                    |

**Purpose**: Transitions appointments to `COMPLETED` status after their session time has passed. Enables downstream processes: feedback collection, payout processing, and reporting.

**Threshold**: 1 hour buffer after the last slot's `endsAt` timestamp (`COMPLETION_BUFFER_HOURS = 1`).

**Records affected**:

| Entity       | Source Statuses | Target Status | Criteria                                                                                                                       |
| ------------ | --------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Webinar      | `SCHEDULED`     | `COMPLETED`   | All slots ended > 1h ago                                                                                                       |
| Class        | `SCHEDULED`     | `COMPLETED`   | All placed slots ended > 1h ago, and every sold session is placed or the scheduling period has ended; stamps class-end refunds |
| Consultation | `APPROVED`      | `COMPLETED`   | All slots ended > 1h ago, unless the expert never joined (see below)                                                           |
| Mentorship   | `APPROVED`      | `COMPLETED`   | All slots ended > 1h ago and no session of the entitlement remains                                                             |
| Trial        | `SCHEDULED`     | `COMPLETED`   | All slots ended > 1h ago; also sets `completedAt`                                                                              |

**The expert no-show handoff (#1504).** A consultation that the expert never joined is not this job's to close. The only path that cancels such a booking and refunds the learner in full is the no-show detector described in section g, and that detector only considers bookings that are still `APPROVED` or `SCHEDULED`. Because this job's buffer is one hour and the detector's grace window is two, this job used to reach every unattended consultation first and mark it `COMPLETED`, which removed it from the detector's candidate set permanently; the platform's promised refund could therefore never fire in production.

Both jobs now read the same verdict: `classifySessionOutcome` over Stream's settled participant record of the session, stored by `settleOccurrenceAttendance` (`lib/meetings/settle-attendance.ts`). When the expert is in the record, this job completes the booking as it always did. When the verdict is `HOST_ABSENT` (the learner waited and the expert never joined), this job defers: it leaves the booking live for the detector until the handoff below. When there is no session at all, or nobody joined, the booking is not an expert-fault refund and is handled as a doubtful verdict for ops.

The deferral is bounded. The detector declines candidates it cannot decide — Stream's record of a judged session is not stored yet, or the run failed — and it leaves those bookings untouched. `NO_SHOW_HANDOFF_MINUTES` (the grace window plus two hours) is the point at which this job stops waiting, so that the detector, which runs every 30 minutes, has had about four runs in which the booking was visible to it. It does not complete the booking: the outcome sweep parks a session still `HOST_ABSENT` as `UNVERIFIED` for ops, and one whose Stream record stays unreadable defers and, 72 hours past its end, parks as `INCONCLUSIVE`. Either way the session waits in the needs-human queue (`AWAITING_HUMAN`), which keeps the consultation from completing and its earnings `PENDING` until an operator sets the outcome. A booking that neither job would ever claim would sit live forever, so ops own it instead.

**A class between batches is not completed.** A long class is scheduled a batch at a time, so "every placed session has ended" does not mean the class is over. `classIsFinished` (`lib/booking/class-completion.ts`) decides it: the class is finished when every sold session is placed, counted by ordinal so a session and its make-up count once and a host-cancelled session counts as answered for, or when its scheduling period has ended. The check runs inside the completing transaction, after the status compare-and-set holds the class row; a class that is not finished rolls back and stays `SCHEDULED`. For example, Hannah's 12-session class has sessions 1 to 4 placed and its period runs to 28 Feb 2027: after session 4 ends on Thu 3 Dec 2026 the class stays `SCHEDULED`, and it completes after session 12 ends, or on the first run after 28 Feb if some sessions were never placed.

**Class-end settlement.** The commit that completes a class also stamps, through `stampClassEndRefundsOwed` (`lib/payments/operations/event-refunds.ts`), a refund marker on every live paid seat that was sold sessions no row ever placed: those sessions' own prices, keyed `class-end:<classId>:pay:<paymentId>`. This job moves no money itself, but because it records refund obligations it is in `FINANCIAL_JOB_NAMES`, holds a fail-closed lock and pauses in DEGRADED maintenance. Each class completes in its own transaction of at most 6 seconds, which reads the whole roster's ledgers in a fixed five queries, and no class starts after the first 8 seconds of the run; a class not started waits for the next run. The `retry-auto-refunds` sweep, also a financial job, drives the markers, and each marker holds its payment's earnings until the refund settles. A seat whose payment already owes another door's refund refuses the completion, so the class waits for the next run. The rule is in `.claude/skills/booking/references/money-boundary.md` §14.

**Parked-session aging.** After the passes, the run records a standing finding for sessions parked for ops over 72 hours (`alertStaleNeedsHuman`) and escalates those parked over 7 days (`escalateAgedNeedsHuman` in `lib/booking/session-outcome-sweep.ts`, over `agedNeedsHumanWhere` in `lib/booking/misses.ts`): one `reportStandingFinding` row and one Sentry warning per new session id per day, naming how many hold an ended plan's settlement. No money moves.

**Safety**: Per-record `try/catch`. A failure on one record does not prevent processing of others. All errors are collected into a result array and returned. The activity log write for trial sessions has its own nested `try/catch` so a logging failure does not block the completion update.

**Trial sessions have no separate job.** A second endpoint, `/api/cleanup/auto-complete-trials`, used to complete trials on its own. It had no `jobs/` wrapper, no GitHub Actions workflow and no Netlify schedule, so nothing ever invoked it, and it completed a trial as soon as any one of its slot rows had ended, with no buffer. It was a redundant twin of the Trial row in the table above and was deleted in #1278. Trials are completed here, by this 30-minute job, which requires the full one-hour buffer and an `every` clause over the appointment's slots, so a multi-slot trial only closes once all of its slots have ended.

---

### b. Cleanup Tentative Slots

| Field              | Value                                                                       |
| ------------------ | --------------------------------------------------------------------------- |
| **Schedule**       | Netlify ticker every 15 minutes                                             |
| **Source**         | `scripts/appointments/cleanup-tentative-occurrences.ts`                     |
| **API**            | `/api/cleanup/tentative-occurrences` (via `app/api/cleanup/[job]/route.ts`) |
| **GitHub Actions** | None                                                                        |
| **HTTP Methods**   | `GET`, `POST`                                                               |

**Purpose**: Releases slots marked `isTentative = true` that are associated with abandoned booking flows. These tentative slots block expert availability; if not cleaned up, abandoned checkouts permanently reduce the expert's bookable calendar.

**Threshold**: 24 hours since the slot's last write (`TENTATIVE_EXPIRATION_HOURS = 24`). The grace runs from `updatedAt`, so a reschedule that re-holds an old row gets the full window. This sweep is the backstop: a lapsed 1:1 hold is normally released much earlier by the abandoned-payments sweep (section h), 30 minutes after checkout plus the next tick.

**Criteria**: Slot has `isTentative = true`, `deletedAt` unset, `updatedAt` older than 24 hours, AND the associated appointment has no payment with `paymentStatus = SUCCEEDED`. A parent request under review (`PENDING` or `APPROVED_PENDING_PAYMENT`) and a draft or live webinar or class are skipped: a draft keeps the times its host typed until it is published or ended. The job skips a session whose booking has an open reschedule request (a session released for a move stays tentative until that request ends) and the session of a live trial (`AWAITING_PAYMENT` or `SCHEDULED`; the unpaid-trial sweep ends an unpaid hold). Users can also release their own holds immediately via `DELETE /api/checkout/pending/[paymentId]` instead of waiting for this cron.

**Action**: Moves each stale slot to `CANCELLED` and sets `deletedAt` in the same call (`transitionSlotsInChunks`, 200 rows to a transaction), so the row survives as a tombstone. Nothing is deleted. This frees the time range for new bookings.

**Safety**: The release restates the cohort's guards under the row lock (`releasableTentativeWhere`), so a hold confirmed by a capture, a parent back under review, or a move opened since the read keeps its slot. The job runs under a fail-closed cron lock and reads at most 200 rows a run, oldest first.

---

### c. Cleanup Stale Pending Consultations (retired)

This job was retired on 2026-09-19 (#1732, #1589 P-P1-01). It cancelled `APPROVED` / `APPROVED_PENDING_PAYMENT` consultations with no successful payment after seven days, while `expire-stale-requests` and the pay-link sweep in `cleanup-abandoned-payments` expire that same cohort, so one event had two sweeps and two terminal words. Doctrine rule 5 keeps one outcome, `EXPIRED`, and the two remaining sweeps share it.

---

### d. Cleanup Invalid Appointments (retired)

This job no longer exists: the `cleanup-invalid-appointments` script, its route and its workflow have been removed. Duplicate and wrong-duration requests are refused at the front door instead. The booked window must match the plan duration (`assertWindowMatchesPlanDuration` in `lib/booking/slot-validation.ts`), and request creation is capped and idempotent, so no sweep needs to cancel them afterwards.

---

### e. Expire Stale Requests

| Field              | Value                                                                       |
| ------------------ | --------------------------------------------------------------------------- |
| **Schedule**       | Netlify ticker every 15 minutes                                             |
| **Source**         | `scripts/appointments/expire-stale-requests.ts`                             |
| **API**            | `/api/cleanup/expire-stale-requests` (via `app/api/cleanup/[job]/route.ts`) |
| **GitHub Actions** | None                                                                        |
| **HTTP Methods**   | `GET`, `POST`                                                               |

**Purpose**: Expires stale requests through the guarded transition helpers. An unanswered `PENDING` request stops holding the expert's time the moment its threshold passes, before this job runs: occupancy drops it by the clock (`buildDeadHoldFilter` in `utils/scheduling-engine/occupancyPolicy.ts` and its JS twin), unless the booking is being moved. The job then tidies the row and tells the learner. Thresholds and refund policy remain separate by cohort:

| Cohort                                                                            | Threshold                                                                                         | Commit and follow-up                                                                                                                             |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PENDING` consultation                                                            | 48 hours from `requestedAt`                                                                       | `EXPIRED`, tentative occurrence cancellation/tombstones, and full-remaining refund markers commit together                                       |
| Unpaid `PENDING` mentorship                                                       | 30 days from `requestedAt`                                                                        | `EXPIRED`; the CAS repeats the absence of a live succeeded payment                                                                               |
| `APPROVED` mentorship that never had a confirmed session and has no open proposal | 30 days from `updatedAt`                                                                          | `EXPIRED` and full-remaining refund markers commit together                                                                                      |
| Paid `PENDING` mentorship with no allocated session                               | 48 hours from `capturedAt`, falling back to payment `createdAt`                                   | `EXPIRED`, history, full-refund marker and bell commit atomically                                                                                |
| `APPROVED_PENDING_PAYMENT` request                                                | 7 days from `updatedAt`                                                                           | Shared unpaid lapse core clears the pay link, expires pending orders and tombstones tentative holds                                              |
| Paid consultation parked after a failed restore                                   | 7 days from the park, or 48 hours after the released session's original start, whichever is first | `CANCELLED`, released rows closed, full-refund marker, expert strike when the expert started the move, and both parties' notices commit together |

**The 30-day arm refunds only a plan that never started.** `approvedUnallocatedWhere` is read by the cohort and repeated in the expiry's CAS: `APPROVED`, unchanged for 30 days, no confirmed occurrence in any status (a returned, cancelled or tombstoned row counts as one), no `RescheduleRequest` at all (every release opens one over a confirmed session, and a returned or stale-released row stays tentative), and no open proposal. A plan that ever had a confirmed session is a mid-plan straggler: no mid-plan refund moves, and plan-end settlement in `settle-cancelled-sessions` pays back what was not delivered.

**Row isolation, one deadline, one report.** Every arm that writes per row catches each row's failure on its own: the row is counted, the rows after it still run, and the arm adds one line to the run's `errors`. The run has one start deadline (`startDeadline` in `lib/cron/run-deadline.ts`, taken from the request's start): an arm that has not started when it passes waits for the next run, the expiry arms stop starting rows at it, and a row in flight still finishes. The paid-unallocated arm admits its own rows against the same deadline and still reports what it deferred. Per-row failures go through one `createRunFailureReporter` for the whole run, so a run costs one Sentry event per failing op however many rows failed. A row that fails every run stays at the head of its cohort; the rows behind it are still processed up to the arm's cap.

**The parked-consultation arm.** A decline or expiry whose restore hits the overlap constraint parks the consultation at its origin (`parkParentForUnrestoredEnding` in `lib/booking/reschedule-restore.ts`), normally `APPROVED`, with its only session still released (`RESCHEDULED`, tentative). The park runs in a savepoint, so a database error in it can never silently roll back the `DECLINED` or `EXPIRED` committed beside it. A decline whose park fails still stands and is reported; the expiry sweep rolls the row back and retries it on a later run, unless the parent had simply moved on. `cancelAgedParkedConsultations` (`lib/booking/parked-consultation-sweep.ts`) runs inside this job and ends a park nobody resolved. Its predicate, `agedParkedConsultationWhere`, is read by the cohort and repeated in the cancel's CAS: a `SUCCEEDED` payment, no confirmed row of any status, a released row, no open proposal, and either the declined or expired request resolved more than 7 days ago with no restore or the released session's original start more than 48 hours ago. Each cancel takes the appointment lock and runs one Serializable transaction that moves the request to `CANCELLED`, closes the released rows and tombstones them (`deletedAt`, as the cancel door does, so no `deletedAt: null` reader still sees them), moves every participant to `CANCELLED`, stamps `parked-consultation:<consultationId>:<paymentId>` for the full balance (a payment already owing another door's partial refund holds the cancel), records an `EXPERT_CANCEL` strike only when the latest unrestored request's `initiatorRole` is `EXPERT`, and stages the cancelled notice to both parties with the refund line for the learner alone. After the commit the arm only persists the client's `SEAT_ACCESS_REVOKE` intent (`persistSeatRevocation`); `drain-vendor-revocations` removes the DM and room access once the intent's two-minute grace passes, so no Stream call spends this money job's 20-second budget. Then the refund is driven; `retry-auto-refunds` re-drives a failure or a marker left once the deadline passed. The arm shares the run deadline of `expire-stale-requests`, which passes the request's start through (`startedAt`), so the arm no longer has a clock of its own: it stops starting rows at that deadline and checks it again before each post-commit refund drive. It reads at most 25 rows a run, oldest first, and reports to Sentry once per run.

The paid 48-hour arm repeats the no-live-session, no-live-proposal, capture-age and no-unplaced-`RESCHEDULED`-occurrence guards in its CAS. Allocation or rescheduling that wins first stages neither expiry nor refund. Its Serializable transaction reads only eligible payment IDs, stages `Payment.refundOwedKey = sub-unalloc:<paymentId>` with null paise (full remaining balance), and stages the bell on the same transaction client. A marker persistence failure rolls everything back. Existing markers and their attempt counts remain owned by their original door.

The 48-hour consultation and 30-day approved-subscription arms also stage each captured payment's existing `pending-consultation:<paymentId>` or `approved-unallocated:<paymentId>` marker in the same transaction as the EXPIRED transition. The amount is null, so the refund door uses the full remaining balance; the existing key and refund reason are preserved. Existing partial-marker requests are excluded before the per-run page limit, with a bounded presence check keeping the hold visible. A concurrent marker-count miss or partial marker that races after selection rolls back and holds only that request so later eligible requests continue. A partial marker's key, amount, reason and retry count remain unchanged, and the run reports the hold. A process interruption or notification failure after commit leaves the marker for `retry-auto-refunds`. Already-expired rows without a marker are never retrospectively staged, regardless of historical reason or payment age.

After commit the arm may drive the markers through `driveRefundOwed` and the universal booking refund front door. A crash or exhausted admission budget leaves the marker for `retry-auto-refunds`; no `Refund` reservation or vendor call happens inside the expiry transaction. The single-plan admin recovery door uses the same bounded staging and persisted markers, without resetting retired attempts.

The single-plan admin door can retry a previously persisted `sub-unalloc:` marker
without restamping it or resetting its attempts. Without such a marker, an
already-expired plan does not create a new obligation. The cutover resets mock
rows; this rollout has no deployment-time legacy cohort or data migration.
Fresh-transition payment selection excludes settled or already-owned obligations
before LIMIT and uses the shared refundable-balance predicate. Refund status,
credit restoration and dispute balances retain their existing policy.

**Bounds and reporting.** The HTTP/ticker default is 20 requests per arm; the direct core default and maximum are 500. Within the 48-hour family, current expiry staging and inline drives share one payment allowance. Each current-plan probe returns at most the limit plus one eligible payment ID. Fresh staging shares its payment allowance across selected plans: if a plan fits the full envelope but exceeds this invocation's remaining allowance, its entire expiry transaction rolls back and the ordered page stops with remaining work, without an error. A plan exceeding the full per-plan envelope is held and reported as an error. It never expires a plan after staging only the first part of its liabilities. `unallocatedHasMore` means unresolved obligations, including retained foreign-owned or retired markers that need operator review; it is not a runnable-retry queue signal and must not drive a busy loop. It stays true for peeks, retained markers, failures and truncation; `unallocatedRefundsDeferred` counts deferred inline work. A full-envelope capacity hold requires investigation or a bounded higher-limit run; persistent failures are not a drained backlog. The cap bounds returned IDs and marker writes, not the rows PostgreSQL examines for eligibility or refund/dispute aggregates; production query cost and throughput still require measurement.

The paid 48-hour family shares one 16-second start budget across current expiry and inline drives, in that order. The fresh-expiry phase retains its ordered payment allowance while the coordinator keeps the same deadline closure and all staged markers for delivery. It stops admitting work, without cancelling an in-flight transaction or provider request. This is **not an overall deadline for `expireStaleRequests`**: earlier arms run first and can consume the worker's HTTP window before this family starts. Other arms still have related-read/notification bounds and fairness work remaining; the nudge page is capped before its outbox exclusions. These limitations prevent a whole-job drain or runtime guarantee.

**Nudges.** Paid `PENDING` mentorships with no live confirmed sessions or open proposal receive their latest reached 12-, 24- or 36-hour stage from the capture clock. Bell and email have separate durable dedupe guards; `mentorshipNudgesSent` records the run's count.

**Interest rows.** Both notify-only lists share one lifecycle (`lib/booking/interest/lifecycle.ts`), and the job runs one arm per list with the same `now` and the same per-arm cap (`maxRequests`, 20 on the ticker). First `expireBackupInterest` (`lib/booking/backup-interest.ts`) marks `EXPIRED` every open slot backup interest row whose window has ended, then deletes up to the cap of `EXPIRED` and `BOOKED` rows whose window ended more than 30 days ago (`INTEREST_RETENTION_MS`; the table has no `updatedAt`, and nothing can change a row once its window has ended). Then `expireEventWaitlist` (`lib/booking/event-waitlist.ts`) marks `EXPIRED` every open `AppointmentWaitlist` row whose webinar or class is `COMPLETED` or `CANCELLED`, whose appointment is deleted, or that has no live session left in the future, and deletes up to the cap of `EXPIRED` and `BOOKED` rows 30 days after their last change (read from `updatedAt`). Each purge reads the ids first and repeats the retention predicate in the delete, so a row reopened in between is kept. A whole-event cancel stages no notice, so this arm is what closes its rows, within one 15-minute tick. `hasLapsedBackupInterest` and `hasLapsedEventWaitlist` each probe both the lapsed and the purgeable rows inside the job's idle probe (`hasStaleRequestWork`), so an idle tick still costs no invocation when there is nothing to expire or purge. No new job is registered.

The re-notice needs no job: a release path re-reads the eligible rows inside its own transaction, and a `NOTIFIED` row is eligible again once its `notifiedAt` is 12 hours old (`INTEREST_RENOTIFY_COOLDOWN_MS`). For slot backup interest the claim also requires that the window has not started, and the bell's dedupe key is `window-opened:<rowId>:<bucket>`, where the bucket is the 12-hour window the release falls in (`renoticeBucket`).

---

### f. Reconcile Slot Availability

| Field            | Value                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------- |
| **Schedule**     | Netlify ticker, hourly at :30 UTC, no `limit` sent, 24 s abort                           |
| **Source**       | `scripts/appointments/reconcile-occurrence-availability.ts`                              |
| **API**          | `/api/cleanup/reconcile-occurrence-availability` (via `app/api/cleanup/[job]/route.ts`)  |
| **Manual run**   | Admin Run door, or `POST /api/cleanup/reconcile-occurrence-availability` with the bearer |
| **HTTP Methods** | `GET`, `POST`                                                                            |

**Purpose**: Fixes one slot availability inconsistency and reports booking conflicts. Performs two operations, and a third read that reports upcoming appointments with no live seat:

**Operation 1 -- Clear stale tentative flags**: Finds live sessions of a consultation or mentorship where `isTentative = true` but the appointment has a `SUCCEEDED` payment, which happens when a capture committed and the flag was not cleared. A booking whose request is back in `PENDING` (awaiting approval or being moved), a capture parked for auto-refund, and a session whose completion status is not `SCHEDULED`, `COMPLETED` or `UNVERIFIED` are left alone, and webinar and class sessions are never touched. Each row is written with its own `updateMany` that repeats the cohort predicate; a row that would overlap a confirmed session is refused by `occurrence_no_confirmed_overlap`, skipped and left for operation 2 to report.

**Operation 2 -- Detect double bookings**: Reads, on one clock for the run, every occurrence in the next 60 days that still holds an expert's time, groups them by expert, and checks for time overlaps. "Holds time" is the rule every availability reader uses (`utils/scheduling-engine/occupancyPolicy.ts`): the occurrence passes `OCCUPYING_OCCURRENCE_WHERE` (not soft-deleted, not host-cancelled, not `CANCELLED`), its booking is in an occupied status (`buildOccupiedAppointmentFilter`) and is not a dead hold (`buildDeadHoldFilter`: an unpaid checkout or pay-link past its deadline). A request back in `PENDING` is skipped as transient. A draft webinar or class is occupied through its confirmed sessions only, so a draft the editor saved with tentative sessions is never a finding, and a confirmed draft session over a live hold is one finding whose detail carries `eventStatuses` (each side's webinar or class status, `DRAFT` for the draft, `null` for a 1:1 booking or trial). So a class session its host cancelled and then booked over, or the time under a lapsed pay-link that was booked again, is not a finding; an `APPROVED_PENDING_PAYMENT` hold with a live pay-link over a confirmed session is. Tentative holds are included because the database constraint does not cover them. Double bookings are reported but **not** auto-resolved -- they require manual intervention.

**Action**:

- Tentative flag mismatches on paid 1:1 sessions: Automatically corrected.
- Double bookings: Logged and returned in the response. The API returns HTTP `207` when double bookings are detected (vs `200` for clean results).

**Ownership of the 207 response**: A `207` is a degraded-but-not-broken signal, not a page. Each overlapping occurrence pair is recorded once as a durable `SystemEvent` keyed on the pair, and the run sends one Sentry warning when it finds a pair not already reported in the last 24 hours (`reportStandingFinding`). The on-call engineer owns the follow-up: triage the reported overlaps, resolve the affected bookings by hand (the job never auto-resolves them), and confirm the next hourly run returns `200`. Treat a `207` that persists across more than one run as the trigger to escalate.

**Safety**: Two independent `try/catch` blocks. The double booking detection is read-only on bookings; it writes only the `SystemEvent` findings described above.

---

### g. Detect Expert No-Shows

| Field              | Value                                            |
| ------------------ | ------------------------------------------------ |
| **Schedule**       | Netlify ticker every 30 minutes                  |
| **Source**         | `scripts/appointments/detect-expert-no-shows.ts` |
| **API**            | `/api/cleanup/detect-expert-no-shows`            |
| **GitHub Actions** | None                                             |
| **HTTP Methods**   | N/A                                              |

**Purpose**: Proposes an expert no-show, so the platform's full refund can follow once it is confirmed. The job scans confirmed `CONSULTATION` bookings whose session ended at least the grace window ago, settles Stream's participant record of each judged session through the same step the outcome sweep uses (`settleOccurrenceAttendance`), skips the booking when any judged session is not settled yet (retried next run), classifies the stored rows with `classifySessionOutcome` to identify the ones the expert never joined, and for each such no-show it parks every judged session `UNVERIFIED` with its verdict and an unconfirmed stamp. It moves no money and writes no strike. The window-close pass in `auto-complete-appointments`, or ops Confirm, runs the claim (`lib/booking/expert-no-show.ts`) on a confirmed proposal: it cancels the booking, stamps and drives the full refund under `expert-no-show:<paymentId>`, writes the strike and notifies both parties ([the report-window record](../decisions/2026-11-23-session-outcome-report-window.md)).

**Scope**: Consultations only. A consultation is a single-session, single-consultant exclusive booking where a full refund of the one payment is the correct remedy. Mentorships are multi-session, so a per-session expert no-show is a partial refund of one session out of many and needs its own design; it is not yet handled.

**Grace window**: A session must have ended at least 120 minutes ago (`NO_SHOW_GRACE_MINUTES = 120`) before a missing expert is treated as a no-show, and Stream's record of the call is final well before then. The constant lives in `lib/booking/attendance.ts` alongside the handoff, because the auto-completion job in section a has to honour the same window: it defers a booking in the no-show shape rather than completing it out from under this job (#1504).

**Safety**: The job runs under a fail-closed cron lock, and each proposal is one CAS per session from `SCHEDULED`, so a session another writer took rolls the whole proposal back. The claim's own guards are the consultation CAS and the owed marker's key. It is also in `FINANCIAL_JOB_NAMES`, so it is held during DEGRADED maintenance as well as OFFLINE (#1506).

---

### h. Cleanup Abandoned Payments (Pay-Link Reminder and Lapsed-Link Expiry)

| Field              | Value                                                                    |
| ------------------ | ------------------------------------------------------------------------ |
| **Schedule**       | Netlify ticker every 15 minutes (`TARGET_EVERY_MINUTES`)                 |
| **Source**         | `scripts/payments/cleanup-abandoned-payments.ts`                         |
| **API**            | `/api/cleanup/abandoned-payments` (via `app/api/cleanup/[job]/route.ts`) |
| **GitHub Actions** | None                                                                     |

**Purpose**: The delivered cadence comes from the Netlify ticker (ADR 22, ADR 27), which since #1686 fires this target every third tick — every 15 minutes — because each row costs a gateway round trip. No GitHub Actions workflow runs it. It cancels an abandoned direct-checkout payment and cancels a lapsed approval pay-link.

**The pay-link reminder (#1703 D2, added 2026-09-18).** `remindApprovalPaymentsDue` sends one reminder email when half the 24-hour pay-link window is left (`APPROVAL_PAYMENT_EXPIRATION_HOURS = 24`, so the reminder fires with 12 hours left on the link). It is the existing pay-link email re-sent with a different heading, staged as a `EmailOutbox` row of type `PAYMENT_LINK_REMINDER` keyed by the payment id, which is the once-guard: a second run against the same payment finds the row and sends nothing. The reminder never fires after a capture or after the link itself has lapsed, because both of those move the row out of the reminder's `APPROVED_PENDING_PAYMENT`-with-a-live-pay-link cohort.

**The lapsed-link expiry, and the single-CAS rule it shares (#1703 D2, fixed 2026-09-19).** A pay-link that nobody paid before its 24-hour deadline has to move to `EXPIRED`, and two different sweeps can reach that same row first: this job's abandoned-payment cohort (it sees the row through its expired-`PENDING`-payment read) and `expireStaleRequests`' payment-pending cohort (section e). Both now call the same helper, `expireLapsedPayLink`, which transitions the request with `fromIn: [APPROVED_PENDING_PAYMENT]` and repeats the money predicate (no `SUCCEEDED` payment on the wrapper) inside the CAS `where`, exactly as doctrine rule 5 requires of any sweep that can expire a request. Preview QA on #1724 (`qa-1724.md` case 8) found that before this fix, whichever sweep claimed the row first left the learner un-notified, because only one of the two callers fired the `PAY_LINK_LAPSED_REASON` notice; the fix ties the notice to the CAS win itself, so it fires exactly once regardless of which pass gets there first. This is pinned by running both sweeps, in their real order, over one fixture.

**Safety**: Same doctrine-rule-5 guards as every lapsed-request sweep — the status guard alone is not sufficient, and the money predicate rides inside the CAS `where`, not just the cohort read.

**Throughput**: each of the three passes loops its bite until its share of the start budget is spent; see "Throughput of the session-outcome sweeps" above. A reminded request stays in the reminder cohort until its link is paid or lapses, so the reminder pass steps past the ones already reminded by id and reaches the requests behind them in the same run.

---

### i. Expire Reschedule Proposals

The table below lists where this job runs and how it is invoked.

| Field              | Value                                                    |
| ------------------ | -------------------------------------------------------- |
| **Schedule**       | Netlify ticker every 15 minutes (`reschedule-proposals`) |
| **Source**         | `scripts/appointments/expire-reschedule-proposals.ts`    |
| **API**            | `/api/cleanup/reschedule-proposals`                      |
| **GitHub Actions** | None                                                     |
| **HTTP Methods**   | GET, POST                                                |

**Purpose**: The job expires reschedule proposals that nobody answered before their `expiresAt`, and since #1846 it puts the booking back exactly as it was (#1527 decision 9). Before #1846 the released slots stayed released, so a confirmed session disappeared because an expert did not click.

**Restore**: Each lapsed proposal is handled under the appointment lock that every other lifecycle writer takes. Inside one transaction the job moves the proposal to `EXPIRED` through `transitionRescheduleRequest`, with the stale-time predicate repeated in the CAS, and restores the booking through `restoreRescheduledBooking` in `lib/booking/reschedule-restore.ts`, the same helper a withdrawal uses. The restore flips the released `RESCHEDULED` slots back to `SCHEDULED` and returns a parent request that the reschedule flipped to `PENDING` to the status it held before. When at least one slot came back, the job tells both parties through the `EXPIRED` outcome of the `appointment-rescheduled` Novu family and its email, after the transaction commits.

**Unrestored expiry**: If the expert's original time was booked while the proposal was open, the restore meets the overlap constraint, or the parent request's CAS misses, and the whole transaction rolls back. The job reports the miss to Sentry first, then expires the proposal on its own, and the slots stay released for the expert to re-place. The result reports `proposalsExpired`, which counts every proposal the run expired, and `proposalsExpiredUnrestored`, which counts the subset that expired without the restore; the HTTP twin summarises both fields. A proposal that was answered between the read and the write, or whose appointment lock is held by a live writer, is skipped and taken by a later tick.

**Safety**: The job runs under a fail-open cron lock, because the work is idempotent: `EXPIRED` leaves the open set, so a re-run picks up exactly what is left. It reads lapsed proposals in batches of 500 and stops after four batches per invocation, and the next tick continues where it stopped.

---

### j. Settle Platform Incidents

| Field              | Value                                               |
| ------------------ | --------------------------------------------------- |
| **Schedule**       | Netlify ticker hourly at :30                        |
| **Source**         | `scripts/appointments/settle-platform-incidents.ts` |
| **API**            | `/api/cleanup/settle-platform-incidents`            |
| **GitHub Actions** | None                                                |
| **HTTP Methods**   | N/A                                                 |

**Purpose**: Voids every session that overlaps an ops-declared platform incident and makes each learner whole. A run does four things for each unsettled incident, oldest first: the retroactive pass voids the overlapping sessions as `PLATFORM_OUTAGE` and writes their `IncidentRemedy` rows in the same transaction; due remedies are applied (consultation and paid-trial refunds 48 hours after the void, webinar refunds straight away, free-trial re-offer and mentorship plan-end extension straight away, or that session's share of the price in cash when the plan can no longer be extended, nothing for a class beyond the void); one `PLATFORM_INCIDENT_DIGEST` email goes to each learner; and one report goes to ops. The incident is stamped `settledAt` when every remedy is done or dead-lettered, every learner is notified and the report is staged. The runbook is in [the money console page](../finance/70-operations/02-admin-money-doors.md#platform-incidents).

**Cadence**: The ticker runs it hourly at :30 (`TARGET_EVERY_MINUTES` is 60 and `TARGET_OFFSET_MINUTES` is 30 in `netlify/functions/cron-tick.mts`), with a bite of ten remedies on the 20-second tier. The :30 slot is the only one with room under the eight-targets-per-tick cap every hour, and the refunds wait 48 hours anyway.

**Safety**: The job runs under a fail-closed cron lock and is in `FINANCIAL_JOB_NAMES` (`lib/cron/financial-jobs.ts`), so DEGRADED maintenance holds it. Every step is a compare-and-swap or a unique-key write (`@@unique([incidentId, occurrenceId, userId])` and `@@unique([occurrenceId, userId])` on `IncidentRemedy`), so a run killed mid-way converges on the next. A refund whose payment already owes another door's marker is never overwritten; it counts an attempt, rotates to the back of the queue, and after three attempts it is dead-lettered for an operator. A plan session waiting to turn its extension into cash waits behind that marker without counting attempts, so its incident stays open. An operator's Settle now gives the incident's dead-lettered remedies their attempts back (`replayCapped`); the hourly run and the learner's own refund-now door never do. Failures are reported to Sentry once per run.

---

## The tentative hold and its expiry sweep

A 1:1 checkout (a consultation or a plan's placeholder) and a paid trial reserve the time before the money arrives. Checkout writes a tentative slot and a `PENDING` payment with a deadline, and exactly one of three things then happens: the capture lands inside the hold, the hold lapses and a sweep releases it, or a capture arrives after the release and is refunded. Worked example: Priya books Hannah's one-hour consultation for Mon 7 Dec 2026 at 10:00 IST and starts paying at 09:00 IST on Sun 6 Dec, for ₹1,180.00 (118,000 paise, ₹1,000 plus 18 % GST). Her hold runs to 09:30 IST.

```mermaid
sequenceDiagram
    autonumber
    participant B as Buyer (Priya)
    participant C as Checkout handler
    participant DB as Database
    participant G as Gateway (Razorpay)
    participant W as Webhook (handlePaymentSuccess)
    participant S as Sweeps on the 15-minute ticker
    participant R as Refund path

    B->>C: Pay for Mon 10:00 IST (Sun 09:00 IST)
    C->>DB: One transaction: tentative slot (isTentative = true), seat HELD, Payment PENDING with expiresAt = 09:30 IST
    C->>G: Mint the order with the same deadline
    C-->>B: Open the payment sheet

    alt Capture inside the hold (09:12 IST)
        B->>G: Pay by UPI
        G->>W: payment.captured
        W->>DB: Payment PENDING to SUCCEEDED (compare-and-set)
        W->>DB: Slot isTentative = false, seat HELD to CONFIRMED, consultation APPROVED
    else The hold lapses unpaid (09:30 IST passes)
        Note over DB: By the clock the slot is free at once. Availability readers skip a dead hold (buildDeadHoldFilter), so another buyer can book 10:00.
        S->>DB: abandoned-payments reads lapsed PENDING payments (bites of 4 until its start deadline)
        S->>G: Ask the gateway about the order and cancel it
        alt The gateway holds a live payment
            S->>DB: Skip. Payment stays PENDING for reconcile-payment-status
        else The order is empty
            S->>DB: One transaction: Payment PENDING to EXPIRED, credits and discount use returned
            S->>DB: Request EXPIRED, slot CANCELLED with deletedAt, seat HELD to CANCELLED, appointment tombstoned
        end
        S->>DB: tentative-occurrences, 24 hours after the last write, releases a slot the first sweep missed unless a section b exclusion applies
        opt Priya pays from a stale page at 09:50 IST
            B->>G: Pay by card
            G->>W: payment.captured
            W->>DB: Payment EXPIRED to SUCCEEDED, stamped "Auto-refund pending". The booking is not revived.
            W->>R: refundLateCapture, full ₹1,180.00
            R->>G: Refund 118,000 paise
            Note over R: If the refund call fails, retry-auto-refunds re-drives the marker every 15 minutes. If the webhook itself was lost, reconcile-payment-status re-reads orders closed in the last 72 hours.
        end
    end
```

**What each step rests on.**

- **The hold lengths.** `DIRECT_CHECKOUT_HOLD_MS` is 30 minutes for a 1:1 or plan checkout, a webinar or class seat holds 15 minutes (`SEAT_CHECKOUT_HOLD_MS`), and an approved request's pay link holds up to 24 hours but never past 15 minutes before the first session. For a 1:1 or plan checkout, steps 2 and 3 write the same deadline to the `Payment` row and to the gateway order, so a serialization retry cannot leave the row longer-lived than the order. A seat's gateway order closes 3 minutes before its row (`seatGatewayDeadline`, `SEAT_CAPTURE_GRACE_MS` in `lib/payments/constants.ts`), so by design the row outlives the order and a capture the gateway accepted at the end of its window still lands on a seat that counts.
- **The slot is free by the clock, not by the sweep.** `buildDeadHoldFilter` (`utils/scheduling-engine/occupancyPolicy.ts`) removes a `PENDING` hold whose `expiresAt` has passed from every occupancy read. The sweeps only tidy the row and tell anyone waiting.
- **A capture between the deadline and the sweep still confirms**, but only if nobody else took the time. With the hold expired, `confirmExistingAppointment` (`lib/payments/webhooks/handlers.ts`) re-checks for a confirmed overlap and, if one exists, parks the capture and refunds it in full. A capture after the first session has started is refused the same way.
- **The sweep never expires a paid order.** `cleanupAbandonedAppointment` (`scripts/payments/cleanup-abandoned-payments.ts`) asks the gateway before the transaction and repeats the payment-status check inside it, and the `PENDING` to `EXPIRED` update carries the expected status, order and deadline in its `WHERE`. A capture that committed first wins and the sweep skips.
- **Nothing is deleted.** A `Payment` row points at the appointment, and the database refuses to delete an appointment a payment references. A released slot is `CANCELLED` with `deletedAt`, so a late capture always finds the row it belongs to.
- **A lapsed webinar or class seat is the same story with a seat in place of a slot.** The sweep moves the `HELD` seat to `CANCELLED` and tells the waitlist; there is no tentative occurrence to release.

---

## The Netlify ticker

`netlify/functions/cron-tick.mts` (ADR 27) is a Netlify scheduled function that runs every five minutes and POSTs a fixed list of `/api/cleanup/*` targets, because ADR 22 measured GitHub Actions delivering a sub-hourly `cron:` schedule roughly once every hundred minutes instead of on its declared cadence. As of 2026-09-19 (#1583 E-P0-04, #1589 P-P0-01 and N-P1-03, #1591 J1-P1-05, #1599 C-P1-06) it carries five booking targets, each due on every third tick — a 15-minute cadence — through the ticker's `TARGET_EVERY_MINUTES` map:

| Target directory (`app/api/cleanup/<name>`) | Job                               | Cadence on the ticker | Per-tick timeout |
| ------------------------------------------- | --------------------------------- | --------------------- | ---------------- |
| `expire-unpaid-trials`                      | Expire unpaid trials              | Every 15 minutes      | 6s (default)     |
| `reschedule-proposals`                      | Expire reschedule proposals       | Every 15 minutes      | 6s (default)     |
| `appointment-reminders`                     | Send appointment reminders        | Every 15 minutes      | 24s              |
| `tentative-occurrences`                     | Cleanup tentative slots           | Every 15 minutes      | 6s (default)     |
| `expire-stale-requests`                     | Expire stale requests (section e) | Every 15 minutes      | 20s              |
| `settle-cancelled-sessions`                 | Settle cancelled class sessions   | Every 30 minutes      | 20s              |

The ticker also drives `settle-cancelled-sessions` every 30 minutes with a batch of ten sessions on the 20-second tier, because it makes a gateway refund per seat, and it is a financial job that holds a fail-closed lock. `expire-unpaid-trials` now refunds too (a paid trial nobody answered within 48 hours), so it moved to a fail-closed lock and joined `FINANCIAL_JOB_NAMES`.

`expire-stale-requests` gets the 20-second tier because its per-row cost does not fit the 6-second default on a cold instance: it routes SUCCEEDED payments through the refund front door. `appointment-reminders` stages an outbox row per matching session and pages each window until the 16-second start deadline, so it gets the 24-second abort of the draining sweeps. Both twins already wrap their core in `withCronLock` and answer 409 on overlap with a concurrent run, so overlapping ticker ticks can never double-execute the same cohort — the loser's 409 is counted as `lockHeld`, not `failed`. All five read the `limit` query parameter, and the ticker's `TARGET_LIMITS` map states each batch size: 25 reminders per page of a window, 20 stale requests per arm, 25 proposals, 200 tentative slots and 25 unpaid trials. There is no Actions backstop for any of the five, nor for the pre-existing ticker targets (webhook sweeps, refund reconciliation, earnings sync).

`send-appointment-reminders.ts`, the core script behind the `appointment-reminders` target, also gained a TRIAL branch on 2026-09-19: a `SCHEDULED` trial with a live occurrence in the 24-hour or 1-hour reminder windows now gets the same reminder pair a consultation or mentorship session gets, deduplicated by the same per-session, per-window outbox key. The ticker's 15-minute cadence is what closes the gap the trial branch fixes, because an hourly schedule was wide enough to miss a reminder window entirely.

### Reminder windows and audience

The job reminds each confirmed session in three windows (`REMINDER_WINDOWS` in `scripts/appointments/send-appointment-reminders.ts`):

| Window | Sessions starting | Email wording      |
| ------ | ----------------- | ------------------ |
| `24h`  | 23 to 25 hours    | "tomorrow"         |
| `1h`   | 45 to 75 minutes  | "in about an hour" |
| `15m`  | 5 to 21 minutes   | "in a few minutes" |

Each window is at least 16 minutes wide, because the job runs every 15 minutes and a tick can land up to a minute late; a narrower window would skip sessions. A run stages every session in a window, 25 to a page, unless the start deadline passes first; it then logs `appointment_reminders_window_unfinished` for that window, and the next tick reads what is left. A session two ticks reach is still reminded once per window: the staged email row (`occurrence:<id>:<startsAt epoch seconds>:<window>`) takes it out of the next tick's read, and the bell's outbox key is the same `<id>:<seconds>:<window>` (`reminderKey`, `lib/notifications/reminder-key.ts`). Because the start time is in the key, a session that is moved or retimed after a window's reminder is reminded again for its new time. For a webinar or class the reminder reaches the host, the accepted collaborators and the paid seats (`paidParticipant()`), never an unpaid `HELD` seat. A 1:1 booking reminds the expert and the learner; its sessions stay tentative until the payment lands, and the job reads only non-tentative sessions. Worked example: Hannah's webinar starts at 18:00 IST and the job ticks at 17:25, 17:40 and 17:55; the 17:40 tick finds it 20 minutes ahead and reminds Priya, who paid, but not Arjun, whose seat is still waiting on his card; the 17:55 tick finds it 5 minutes ahead, sees the staged row and sends nothing.

---

## Job Architecture

All booking cron jobs follow the same layered pattern:

```
scripts/appointments/<job>.ts    -- Core logic (exported function, testable, withCronLock)
     |
     v
lib/cron/cleanup-registry.ts     -- Central cleanup job registry
     |
     v
app/api/cleanup/[job]/route.ts   -- Dynamic HTTP dispatcher (CRON_SECRET + assertNotInMaintenance)
```

The core script has no HTTP or framework dependencies. `app/api/cleanup/[job]/route.ts` dispatches to `lib/cron/cleanup-registry.ts`, which adds authentication and maintenance guards and returns JSON. `netlify/functions/cron-tick.mts` invokes the registered jobs on schedule, and a manual run goes through the same HTTP route.

```mermaid
flowchart TD
    subgraph Triggers
        TICK["Netlify ticker<br/>(cron-tick.mts, every 5 min)"]
        MANUAL["Manual curl<br/>(POST/GET)"]
    end

    subgraph "API Layer"
        ROUTE["app/api/cleanup/[job]/route.ts<br/>lib/cron/cleanup-registry.ts"]
    end

    subgraph "Core Logic"
        SCRIPT["scripts/appointments/*.ts<br/>- Query database<br/>- Apply business rules<br/>- Update records"]
    end

    TICK --> ROUTE
    MANUAL --> ROUTE
    ROUTE --> SCRIPT
    SCRIPT --> DB[(Database)]
```

---

## Authentication

All API cleanup endpoints require a bearer token matching the `CRON_SECRET` environment variable. No other variable is accepted.

**Request format**:

```
GET /api/cleanup/<job-name>
Authorization: Bearer <CRON_SECRET>
```

**Auth check pattern** (most endpoints):

```typescript
const authHeader = req.headers.get("authorization");
const cronSecret = process.env.CRON_SECRET;

if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}
```

The `invalid-appointments` endpoint uses a stronger `crypto.timingSafeEqual` comparison to prevent timing attacks.

---

## Response Format

All endpoints return a JSON result object with at minimum:

| Field       | Type       | Description                               |
| ----------- | ---------- | ----------------------------------------- |
| `success`   | `boolean`  | `true` if no errors occurred              |
| `errors`    | `string[]` | List of error messages (empty on success) |
| `timestamp` | `string`   | ISO 8601 timestamp of completion          |

Each job adds additional fields specific to its operation (e.g., `webinarsCompleted`, `slotsReleased`, `doubleBookingsDetected`). HTTP status codes:

| Code  | Meaning                                                                       |
| ----- | ----------------------------------------------------------------------------- |
| `200` | Job completed successfully                                                    |
| `207` | Partial success (reconcile-occurrence-availability: double bookings detected) |
| `401` | Missing or invalid `CRON_SECRET`                                              |
| `500` | Job failed or returned errors                                                 |

## Deprecated & Superseded Approaches

1. **One hourly GitHub Actions workflow per booking job.** GitHub delivered sub-hourly schedules roughly once every hundred minutes, so the latency-sensitive sweeps moved to the five-minute ticker and the per-job workflows were deleted. Do not recreate them.
2. **A separate `auto-complete-trials` endpoint.** Trials are completed by `auto-complete-appointments`.
3. **`cleanup-stale-pending-consultations` and `cleanup-invalid-appointments`.** Retired; `expire-stale-requests` and the front-door checks replace them.
4. **A start-minute pool budget in the workflow hygiene guard.** The guard once summed `# cron-runtime-minutes:` annotations per shared start-minute against a ten-minute budget. That check no longer exists; the guard now checks only declared secrets.
5. **Completing a class one hour after its last placed session.** It closed a class between batches and refunded the sessions not yet placed. `classIsFinished` now decides.
6. **A stale-hold sweep that released a session being moved, or a live trial's session.** A free trial being moved was left `SCHEDULED` with no session. The sweep now skips a booking with an open reschedule request and a live trial.
7. **A request that held the expert's time until the sweep expired it.** Occupancy now stops counting an unanswered request when its hold window passes by the clock; the sweep only tidies the row and tells the learner.
8. **A double-booking scan judged by the parent booking's status alone.** It reported a host-cancelled class session and a lapsed pay-link hold as overlapping the booking made over them. The scan now applies the shared occupancy rule and subtracts dead holds.
9. **A reminder key without the start instant (`occurrence:<id>:<window>`, and the older `appointment:<id>:<window>`).** A session moved after a reminder went out got none for its new time. Rows staged under either key are no longer read.
10. **A cap of 25 sessions per reminder window per run.** A window holding more lost the reminders past the cap when no later tick reached it. Each window is now paged until the start deadline.
11. **A trial-expiry notice staged after the cancel committed.** A function that died in between left a cancelled trial whose learner was never told. The notice now commits with the cancel.
12. **One bite per `abandoned-payments` run.** A run cleared four holds, three lapsed links and three reminders however large the backlog, and reminders already sent kept heading the reminder cohort. Each pass now loops its bite until its share of the start budget.
13. **A stale-hold sweep that released a draft's sessions.** Times typed into the class or webinar editor for a draft were cancelled 24 hours after the last save, so publishing found none. The sweep now skips a draft.
