# 12-sweeps-background-jobs (SW-)

Every background job that changes a booking or its money: what it picks up, what it writes, what each dashboard and notification says afterwards, and what it must leave alone. Run this folder **last**: its preconditions shift clocks on QA rows.

**A deploy preview cannot run any of these jobs, and nothing runs them against `familiarise-dev` by itself.** Most cases therefore need a local run by the owner; each case says so on its "How to run now" line.

Journey cases elsewhere already assert the main outcome of several sweeps (CO-36, CO-40, CO-55, CO-89, CO-90, SU-78…SU-82, TR-08, TR-09, TR-26, TR-37, WE-53). SW cases don't repeat those assertions; they test the **sweep itself**: cohort edges (just inside vs just outside the cut-off), isolation (only the lapsed row moves), re-run idempotency (a second run changes nothing and notifies nobody), maintenance gating, counters in the run record, and the aftermath on every surface.

| File | Cases | What |
| --- | --- | --- |
| [01-holds-checkouts-pay-links.md](01-holds-checkouts-pay-links.md) | SW-01 – SW-08 | Preflight (has anyone run jobs on the dev database), abandoned checkout scope and re-run, what a released hold looks like, legacy 35-min rows, lapsed pay links once, pay-link reminder, tentative-slot cleanup, payment status reconcile |
| [02-requests-reschedules-parked.md](02-requests-reschedules-parked.md) | SW-09 – SW-17 | 48-h request expiry edge, 30-day / 7-day backstops, paid plan never scheduled (nudges, 48-h refund), 30-day approved-unallocated edge, stale released mentorship sessions, parked consultation deadlines, proposal expiry restore, waitlist and backup-interest lapse, plan-week nudges |
| [03-trials-completion-no-shows.md](03-trials-completion-no-shows.md) | SW-18 – SW-24 | Unpaid trial lapse, a retired paid-trial case, completion at end + 1 h, expert no-show, sessions parked for ops (72 h alert, 7-day escalation), reminders, class end refunds stamped |
| [04-refunds-settlement-earnings.md](04-refunds-settlement-earnings.md) | SW-25 – SW-32 | Refund-owed retry and reconcile in order, host-cancelled class sessions after 14 days, voided sessions, plan end settlement, earnings release, missing earnings, stale tentative flags and double-booking detection, a partly scheduled plan is left for the expert to place |
| [05-maintenance-and-ops.md](05-maintenance-and-ops.md) | SW-33 – SW-39 | DEGRADED gating, production-only run doors, overlapping runs, platform incidents, maintenance remediation, the day after a full sweep cycle, cleanup |

**Count:** 39 cases.

## Booking jobs (from `lib/cron/cleanup-registry.ts`, `lib/cron/schedule.ts`, `lib/cron/financial-jobs.ts`)

| Slug (`/api/cleanup/<slug>`) | Run record `jobName` | Every (production) | Financial (held in DEGRADED) | What it does (registry text) | Cases |
| --- | --- | --- | --- | --- | --- |
| `abandoned-payments` | `cleanup-abandoned-payments` | 15 min | yes | Expire abandoned checkouts and lapsed approval pay-links, and remind payers who owe one | SW-02…SW-06 |
| `tentative-occurrences` | `cleanup-tentative-occurrences` | 15 min | no | Release slots held for abandoned booking flows (24 h) | SW-07 |
| `reconcile-payment-status` | same | 15 min | yes | Query Razorpay for the actual status of stale pending payments and of orders closed in the last 72 hours | SW-08 |
| `expire-stale-requests` | same | 15 min | yes | Expire unanswered requests and refund approved requests that were never scheduled (plus parked consultations, stale released sessions, waitlists, nudges) | SW-09…SW-14, SW-16, SW-17 |
| `reschedule-proposals` | `expire-reschedule-proposals` | 15 min | no | Lapse reschedule proposals nobody answered and restore the original time | SW-15 |
| `expire-unpaid-trials` | same | 15 min | yes | Cancel paid trials whose pay window ended unpaid | SW-18 |
| `auto-complete-appointments` | same | 30 min | yes | Move finished sessions to completed once Stream's record is read (six hours after the latest of the room end, the recorded end and the last join, and later if Stream lists a later session end; an occurrence with no `Meeting` row from end + 1 h, but a `Meeting` whose Stream call was never created still waits the six hours); stamps class-end refunds | SW-20, SW-22, SW-24 |
| `detect-expert-no-shows` | same | 30 min | yes | Propose a no-show on sessions the expert never joined (120-min grace); the refund follows confirmation | SW-21 |
| `appointment-reminders` | `send-appointment-reminders` | 15 min | no | Send the 24-hour, 1-hour and 15-minute session reminders, each host's daily seats-sold summary and the reminder that a sold class's dates run low | SW-23 |
| `retry-auto-refunds` | same | 15 min | yes | Re-drive auto-refunds the capture webhook could not complete (and every booking door's refund-owed marker) | SW-25 (detail MO-55…MO-58) |
| `reconcile-refunds` | `reconcile-pending-refunds` | 15 min | yes | Sync pending refund status with Razorpay | SW-25 (detail MO-59) |
| `settle-cancelled-sessions` | same | 30 min | yes | Refund cancelled class sessions not made up within 14 days (plus voids and plan end) | SW-26…SW-28 |
| `release-earnings` | same | 15 min | yes | Move held earnings to ready after the hold period | SW-29 |
| `sync-payment-earnings` | same | 15 min | yes | Create missing earnings records for succeeded payments | SW-30 |
| `reconcile-occurrence-availability` | same | 60 min | no | Clear stale tentative flags and detect double bookings (it places no sessions) | SW-31, SW-32 |
| `settle-platform-incidents` | same | 60 min | yes | Void and refund the sessions of a declared platform incident | SW-36 |
| `maintenance-booking-remediation` | same | 15 min | yes | Process one explicitly confirmed booking cancellation; held until maintenance ends | SW-37 |
| `alert-orphaned-payments`, `reconcile-orphaned-payments`, `reconcile-orphaned-confirmations`, `sweep-stuck-webhook-events` | same | 15–30 min | healer: yes | Find and heal captured payments with no booking; re-drive stuck webhooks | MO-65, MO-67 |

## How a sweep case runs (read before any SW case)

1. **No deploy runs jobs against the database you test on.** A preview and the `dev` branch deploy read `familiarise-dev`. The production ticker (`netlify/functions/cron-tick.mts`, every 5 minutes) is the only thing that dispatches jobs, it returns early on every other deploy, and it works on `familiarise-prod`. Previews and the branch deploy also refuse a job that is asked for: `jobsMayRunHere()` (`lib/cron/dispatch-refusal.ts`) answers `409 JOB_RUN_PRODUCTION_ONLY` on `/api/cleanup/<slug>` and on `POST /api/admin/system-jobs/run`. A row you shift into a job's cohort therefore stays as you left it until a local run. Never wait for a tick, and never imitate a sweep with SQL.
2. **What can run a case.** Each case names its own route:
   - **Preview:** prepare the fixtures, check the case's predicate SQL, read the "before" surfaces and any read-time rule, and see the refusal. Nothing that happens after a job can be proven here.
   - **Local run by the owner:** mark the case **NEEDS-OWNER-RUN** with the slug, the precondition rows and the verification SQL. The owner starts `next dev` on the PR branch and calls `curl -X POST -H "Authorization: Bearer $CRON_SECRET" "http://localhost:3000/api/cleanup/<slug>?limit=50"`. This is the only route that proves the screens, bells and run record.
   - **Database tier:** `scripts/dev/db-tier-local.sh <log-file> <suite path>` runs a `__tests__/db/` suite on a disposable Postgres (it needs Docker). It proves the database rule on the suite's own rows. It does not read your fixtures and proves no screen.
   - **Mocked suite:** `npx vitest run <suite path>` proves the job's logic against a mocked database, and nothing about real rows.
3. **Choose the local run's database with care.**
   - On a database built on the owner's own machine from the PR branch (`npm run db:schema-pr-local`, `docs/prisma/10-check-a-schema-pr-locally.md`), no other person's row can move. The fixtures must then be made in that database, through the local app.
   - With the usual `.env`, the run acts on `familiarise-dev` and processes **every** row that matches the job's predicate, not only QA fixtures (`limit` only caps the batch). The owner first runs the case's predicate SQL and goes ahead only if every match is a row they are content to have the job change. Otherwise the case stays NEEDS-OWNER-RUN.
   - Either way the vendor keys in `.env` still apply, including the one live Stream app. Run only the slug the case names, and never a storage or recording job from a local database: it deletes vendor objects that no row in that database names.
4. **Clock shifts** (data writes, `_shared/personas-and-fixtures.md` §4): move only your own QA rows; keep session times on the UTC half hour; note every shifted column and its original value in the ledger; restore in SW-39.
5. **Every case that was run checks:** the run record and its counters, the rows that should move, a control row that must **not** move, a second run that changes nothing, notifications (exactly one per party per event in `NotificationOutbox` and the bell), and the surfaces in "Aftermath" in each party's zone.
6. **A row that doesn't move** after a run usually doesn't match the job's cohort (the case gives the predicate). Check that before reporting a bug. The production ticker also skips a job whose "has work" probe finds nothing; a direct call to the route runs it either way.

## Fixtures and personas

QA bookings from 03–08 (each case names the one it reuses), or fresh ones made through the product first. Personas: B1 (IST), B2 (London), B3 (Los Angeles), B4, H1, H2, H3 (New York), ST, AD.

## Run order

01 → 02 → 03 → 04 → 05, after every other folder. SW-01 first. SW-39 last.

## Salvaged from `prompts/booking-algorithm-tests/`

| Old | New |
| --- | --- |
| 011 Phases 1–4 (live hold blocks, lapsed hold frees, clock alone never frees a paid slot, a live retry keeps the hold) | HM-14 (grid), MO-12 (money); the sweep that writes `EXPIRED`: SW-02 |
| 011 Phase 5 (`REQUEST_SUBMITTED` waits on a human, not a payment) | SW-07 |
| 018 Phase 4 (abandoned sweep touches only the lapsed buyer; second run idempotent) | SW-02 |
| 018 Phase 5 (sweep vs capture) | CC-12 |
| 019 Phases 2–5 (owed re-drive, grace, definitive ×3, ambiguous) | MO-56…MO-59; ordering with reconcile: SW-25 |
| 008 (financial crons abort under maintenance; post-freeze catch-up order) | SW-33 (+ CC-67…CC-70) |
