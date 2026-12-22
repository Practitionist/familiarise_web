# 12-e · Sweeps: maintenance gating, run doors, incidents and the day after

**Needs:** read [README.md](README.md) "How a sweep case runs". Maintenance can be changed only on production, and a production window freezes `familiarise-prod`, not the QA fixtures, so SW-33 and SW-37 cannot be drilled on those fixtures (as in 09-g). Each case says how it can be run.
**Personas:** B1, B2, H1, H2, ST, AD.
**Docs under test:** `lib/maintenance-cron.ts`, `lib/cron/financial-jobs.ts`, `lib/cron/with-cron-lock.ts`, `app/api/admin/system-jobs/run/route.ts`, `lib/booking/platform-incidents.ts`, `lib/maintenance-remediation.ts`, `docs/jobs/01-cron-jobs-reference.md`, `docs/maintenance/06-post-maintenance-recovery.md`.

## SW-33 — DEGRADED holds the money jobs and lets the calendar jobs run (owner drill) `[sweep]`

**Why it matters:** salvaged from old 008; a half-frozen system must not refund or release money, and reminders still go. `auto-complete-appointments` records refund obligations at class end, so it is a financial job (`FINANCIAL_JOB_NAMES`) with a fail-closed lock: the whole job, ordinary completions and earnings-hold stamping included, pauses.

**How to run now:** not provable on a preview, and a local run cannot open a window through the product (`409 MAINTENANCE_PRODUCTION_ONLY`). Mocked suites cover the logic: `__tests__/maintenance/assert-not-in-maintenance.test.ts` and `__tests__/maintenance/cleanup-route.test.ts`.

**Production drill:** a real window can show only which jobs production's run records list as refused (outcome `REFUSED`, reason `maintenance:DEGRADED`); the fixtures below are not in that database. Keep the rest of the case as the expected behaviour.

**Setup (before a DEGRADED window on the same database):** a QA class about to end with a never-placed session (SW-24 shape), a QA owed marker (MO-56 shape), a QA earning past its hold (SW-29 E1), a QA booking starting in 24 h + 5 min.

**Steps (owner, during DEGRADED):** trigger `auto-complete-appointments`, `appointment-reminders`, `retry-auto-refunds`, `release-earnings`, `abandoned-payments`. After thaw, trigger the catch-up list from `docs/maintenance/06-post-maintenance-recovery.md` §4 in its order.

**Expect:** during DEGRADED: reminders send; `auto-complete-appointments`, `retry-auto-refunds`, `release-earnings` and `abandoned-payments` refuse ("Maintenance mode is DEGRADED — <job> is a financial job and is unavailable until maintenance ends"), touching nothing. After thaw: `auto-complete-appointments` completes the class in its own short transaction (6 s) and stamps every seat's class-end marker with the flip (no class starts after 8 s of the run; a class not reached waits for the next run), its run record reports the slot tally and the class-end stamps, the markers drive once, the earning releases once, the reminder isn't re-sent. Run records show the refusals and the later successes.

```sql
SELECT "jobName", status, "startedAt", "itemsProcessed", "errorLog" FROM "SystemJobExecution"
WHERE "startedAt" > :windowStart ORDER BY "startedAt";
```

**Probe further:** compare the job list in `docs/jobs/01-cron-jobs-reference.md` with `FINANCIAL_JOB_NAMES`; list any job the doc calls safe in DEGRADED that the code holds (or the reverse) as DOC-DRIFT.

## SW-34 — Run doors refuse off production, and say why

**Why it matters:** an operator on a preview must not start a job from a deploy that may not run one, and must understand the refusal.

**How to run now:** on a preview. This case is about the refusal, so it needs no local run.

**Steps:** as AD on a preview open the All jobs tab of System health (`/dashboard/admin/system-jobs?tab=jobs`); press **Run** on `expire-stale-requests`; as ST do the same. Read each job's row (last run, status, items, errors).

**Expect:** AD: `409` `JOB_RUN_PRODUCTION_ONLY` with human copy on the page (record); ST: refused by permission or the same 409 (record). The page lists every booking job in the README table. Its last-run times match `SystemJobExecution` when both are read for the same environment and the same hours (SW-01 says how). A job a typed confirm guards (financial) asks for it before any attempt.

**Probe further:** does the page say before the press that jobs run only on production, or only after it? Quote the sentence. If it says nothing before the press, MISSED-OPPORTUNITY; if it says this preview shares production's database, FALSE-INFO.

## SW-35 — Two runs at once: one does the work, the other stands down `[sweep]`

**Why it matters:** two runners on one cohort could refund twice; the lock must make the loser a no-op.

**How to run now:** not provable on a preview. Local run by the owner: `expire-stale-requests`. Two calls at once. Mocked suite covers the logic: `__tests__/maintenance/with-cron-lock.test.ts`.

**Setup:** an `expire-stale-requests` cohort with at least one QA row (SW-09 A shape).

**Steps:** the owner fires two `curl` calls to `/api/cleanup/expire-stale-requests` at the same moment (and the same for `retry-auto-refunds` with a QA marker).

**Expect:** one `200` that processed the rows; the other `409` (lock held; expected, not an error) or a `200` with nothing processed. One expiry, one refund, one notice. The run record shows the loser as a lock refusal, not a failure that pages.

## SW-36 — A declared platform incident voids and refunds the affected sessions `[sweep]`

**Why it matters:** an outage must make buyers whole without anyone cancelling by hand.

**How to run now:** not provable on a preview. Local run by the owner: `settle-platform-incidents`. Mocked suite covers the logic: `__tests__/booking/settle-platform-incidents.test.ts`. Database tier covers the rule: `__tests__/db/booking/incident-ended-plan.db.test.ts`.

**Setup:** AD declares an incident covering a short past window that contains one QA consultation and one QA class session (owner-approved shift of the sessions into that window; declare on the Incidents tab of System health, typing REFUND). Don't declare an incident covering anyone else's sessions (the dev database is shared): keep the window narrow and check by SQL that only QA occurrences fall inside it before saving.

**Steps:** NEEDS-OWNER-RUN `settle-platform-incidents`; run again.

**Expect:** the covered sessions `VOIDED`; each seat refunded under `incident:<incidentId>:<occurrenceId>:<userId>` (or offered the free rebook remedy, HM-46/CO-92: record which applies to which type); one notice per affected user (`incident:<incidentId>:user:<userId>`); sessions outside the window untouched. Run 2: nothing new.

**Aftermath:** B1's booking shows the void with the remedy; H1's earnings for the voided session reverse; the incident page shows settled counts.

## SW-37 — Maintenance booking remediation waits for the thaw (owner drill) `[sweep]`

**Why it matters:** a booking cancellation confirmed during maintenance must run once, after maintenance.

**How to run now:** not provable on a preview, where no maintenance window can be opened. Mocked suites cover the logic: `__tests__/maintenance/remediation-durability.test.ts` and `__tests__/maintenance/remediation-route.test.ts`.

**Setup (needs a maintenance window on the same database as the booking, which no deploy can provide today):** a QA booking marked for remediation through the maintenance console (the door that queues an explicitly confirmed cancellation).

**Steps:** owner triggers `maintenance-booking-remediation` during DEGRADED and again after thaw.

**Expect:** during: held (financial job). After: exactly one cancellation with its refund (key recorded), one notice; a second run does nothing.

## SW-38 — The day after a full sweep cycle: every surface tells one story

**Why it matters:** sweeps change state while nobody is looking; the next morning each party must find a coherent account.

**How to run now:** only for the outcomes a local run actually produced, read against the database that run used. List every other outcome as NOT RUN.

**Steps:** after 01–04 of this folder, sign in as each party touched (B1, B2, B3, H1, H2, OS, ST) and open their home, appointments, payments/earnings and bell. For each sweep outcome (expired request, lapsed link, expired proposal, parked cancel, no-show, plan end, class end, unanswered trial), write one line per party: what they see, in which words, in which zone.

**Expect:** one terminal word per outcome across surfaces ("expired" for lapses, "cancelled" with who and why, "refunded ₹X"); every money change visible on the Payments and Earnings pages; no item left in "Needs you" for something a sweep closed; no notification for an event that didn't happen to that user.

**Probe further:** list every sweep notice verbatim and judge it: does it say what happened, why, what money moved, and what to do next? Missing any of the four is a MISSED-OPPORTUNITY.

## SW-39 — Cleanup and clock restore

**Why it matters:** shifted clocks left behind make every later local run act on those rows, and leave other testers bookings in states nobody meant to create.

**How to run now:** the restore and cleanup run from a preview or the MCP. The last query needs no job.

**Steps:** from the fixture ledger, restore every shifted column to its original value or move the row out of every cohort (future times, live holds closed through the product); retire QA-ONLY markers and placeholders (08-e rules); remove H1's extra availability from SW-32; cancel live QA bookings through the product; delete mock-payment graphs in R-09 order.

**Expect:** a table in the report: row, column, original value, shifted value, restored (yes/no, why). Then re-run each shifted case's predicate SQL: none of your rows may still match.
