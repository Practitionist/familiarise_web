---
title: Scheduled money jobs
type: reference
audience: engineers and operators who need to know which money job runs when
status: live
last-reviewed: 2026-12-24
---

# Scheduled money jobs

Every recovery sweep, reconciler and batch job that touches money is run by one scheduler, the Netlify function `netlify/functions/cron-tick.mts`. It wakes every five minutes, picks the jobs that are due and calls each one at `/api/cleanup/<slug>`. A job has one implementation, registered in `lib/cron/cleanup-registry.ts`. The console and a hand-run request reach that same function.

The schedule is code. `lib/cron/schedule.ts` owns the cadence, the calendar windows, the row limit (the "bite") and the HTTP timeout, and `scheduleFor(name)` returns the values in force. The [generated cron reference](../../jobs/01-cron-jobs-reference.md) lists every job; this page lists the money ones.

## How a tick works

Look for the four ways a due job does not run: another platform owns the fleet, another dispatch holds the slot, the job has no work, or the tick is full.

```mermaid
flowchart TB
  accTitle: One ticker tick
  accDescr: The tick reads the fleet switch, claims its five-minute slot, drops idle jobs, caps the rest at twelve, calls each route and sorts the answers into ok, held or failed.
  T["Tick, every 5 min"] --> F{"Fleet switch names<br/>another platform?"}
  F -->|"yes"| Stop["Fire nothing"]
  F -->|"no"| C{"Slot already<br/>claimed?"}
  C -->|"yes"| Stop
  C -->|"no"| S["Due jobs, less idle ones,<br/>at most 12"]
  S --> P["POST each route<br/>with CRON_SECRET"]
  P --> A{"Answer"}
  A -->|"200, or a<br/>flag-only 207"| OK["ok"]
  A -->|"409, or 503<br/>in maintenance"| H["held"]
  A -->|"anything else"| X["failed"]
  X -->|"repeated"| Se["Sentry"]
```

1. **Fleet switch.** The tick reads the Upstash key `ops:active_cron_platform` (`otherActivePlatform`, one-second timeout). A value other than `netlify` fires nothing. A missing key or an unreadable reply means "run" (a failed read logs `cron-tick-fleet-switch-unreadable`), so a standby can run beside the active host, and every job must tolerate that. Only the production deploy dispatches.
2. **Slot claim.** `POST /api/health/jobs/tick` inserts one `cron-tick` row per slot, so a second dispatch stands down. The same call probes the due jobs and names those with no work. An idle job writes no run row of its own; it is listed on the slot's `cron-tick` row. If the claim gives no answer, every due job runs.
3. **Cap.** At most `MAX_TARGETS_PER_TICK` (12) jobs fire. The busiest scheduled tick has 11, and `__tests__/maintenance/cron-tick-targets.test.ts` guards it. A new job needs a slot that keeps every tick under the cap.
4. **Call.** Each job gets `POST /api/cleanup/<slug>?limit=N`, plus `windowStart` for a windowed job, with `Authorization: Bearer $CRON_SECRET`. All fire in parallel. A request that never reached the app is retried once.
5. **Lease.** The job takes a Postgres lease with `withCronLock` (`lib/cron/with-cron-lock.ts`). The partial unique index `SystemJobExecution_running_jobName_key` allows one `RUNNING` row per job, so the loser answers 409. A lease lasts at most 90 seconds and is renewed every 30, and the next caller marks a stale row `FAILED`. A money job fails closed: if the lease table cannot be read it answers 503 and does nothing. A few notify-only jobs, such as `alert-orphaned-payments` and `msme-payment-alerts`, run unlocked instead, unless the failure is a database connection error. Redis never locks a job.
6. **Bite.** `limit` caps the rows one run takes (an explicit value is clamped to 500; a malformed one answers 400). A backlog drains over later runs. A windowed job runs on every slot of its window, and `windowStart` keeps those runs agreeing on what is due.
7. **Result.** The tick answers 200 whatever happens, because Netlify re-invokes a scheduled function that answers 5xx. Each job lands in `ok`, `lockHeld` or `failed` in the tick's log line. A job that reports failed items (`X-Job-Outcome: partial_failure`) is failed. A 207 that only flags rows for a person is `ok`, except for `process-payouts`, `reconcile-ledgers`, `sweep-orphaned-topup-captures` and the windowed jobs. A failure reaches Sentry only when the job has had no completed run for three of its own cadences. Each tick also sends one `cron-tick` check-in to Sentry.

For example, the tick serving Tuesday 12 January 2027 at 01:35 IST (Monday 20:05 UTC) has 11 jobs due. Among them are `release-earnings` and the first run of `create-payout-batch`, sent with `windowStart=2027-01-11T20:00:00.000Z`.

## The money jobs

"Held" means the job answers 503 while maintenance is `DEGRADED`, because its name is in `FINANCIAL_JOB_NAMES`. In `OFFLINE` every job is refused. All times are UTC; IST is 5 hours 30 minutes ahead. "Bite" shows the rows per run and the ticker's HTTP timeout.

### Every 10 to 15 minutes

Minutes are past each quarter hour.

| Job (slug)                         | Minutes | Bite     | Held | What it does                                                                                                    |
| ---------------------------------- | ------- | -------- | ---- | --------------------------------------------------------------------------------------------------------------- |
| `sweep-stuck-webhook-events`       | :00     | 50, 15 s | no   | Re-drives unprocessed Razorpay and Stream events ([webhook recovery](04-webhook-recovery.md))                   |
| `sweep-orphaned-topup-captures`    | :00     | 25, 24 s | no   | Credits wallet top-ups Razorpay captured but the wallet never received                                          |
| `alert-orphaned-payments`          | :00     | 10, 20 s | no   | Records a `SystemEvent` per paid but unbooked payment; answers 500 while any exist                              |
| `sync-payment-earnings`            | :00     | 50, 15 s | yes  | Creates missing earnings rows, taking back any refunded part of each share                                      |
| `maintenance-booking-remediation`  | :00     | 1, 15 s  | yes  | Cancels a booking an admin confirmed for a maintenance window                                                   |
| `reconcile-refunds`                | :05     | 10, 20 s | yes  | Settles or resends `PENDING` refunds and imports Razorpay refunds we do not hold                                |
| `abandoned-payments`               | :05     | 10, 24 s | yes  | Expires unpaid checkouts and pay links, returns what they used, cancels the order                               |
| `reconcile-payment-status`         | :05     | 50, 15 s | yes  | Asks Razorpay about `PENDING` payments, and re-reads orders closed (`EXPIRED` or `FAILED`) in the last 72 hours |
| `reconcile-orphaned-confirmations` | :05     | 10, 20 s | no   | Re-runs slot confirmation for paid bookings still tentative                                                     |
| `release-earnings`                 | :05     | 50, 15 s | yes  | Moves earnings past their hold to `READY`                                                                       |
| `expire-unpaid-trials`             | :05     | 25, 15 s | yes  | Closes trials nobody paid or answered; it moves no money                                                        |
| `retry-auto-refunds`               | :10     | 10, 20 s | yes  | Drives owed refunds, backing off 1 hour then 4; pages at the third failure                                      |
| `expire-stale-requests`            | :10     | 20, 20 s | yes  | Expires stale requests and refunds the paid ones                                                                |

The capture and refund rules are in [capture confirmation](../10-money-in/02-capture-confirmation-and-webhooks.md) and [refunds](../30-refunds-disputes/01-refunds.md#5-when-a-refund-does-not-finish).

### Every 30 minutes, hourly and every 2 or 4 hours

| Job (slug)                       | When                      | Bite       | Held | What it does                                                                |
| -------------------------------- | ------------------------- | ---------- | ---- | --------------------------------------------------------------------------- |
| `vest-referral-credits`          | :05 and :35               | 10, 20 s   | yes  | Vests or voids referrals after the session and its refund window            |
| `reconcile-orphaned-payments`    | :10 and :40               | 10, 20 s   | yes  | Refunds a paid payment with no booking, or lists an old one                 |
| `support-sla-sweep`              | :10 and :40               | 20, 15 s   | no   | SLA and dispute-deadline alerts, 28-day auto-close, conduct auto-refunds    |
| `auto-complete-appointments`     | :15 and :45               | 25, 24 s   | yes  | Completes finished sessions, which lets the earnings hold run out           |
| `detect-expert-no-shows`         | :20 and :50               | 10, 24 s   | yes  | Proposes an expert no-show, for a person or the window-close pass           |
| `settle-cancelled-sessions`      | :25 and :55               | 10, 20 s   | yes  | Refunds each seat of a cancelled class session not made up in 14 days       |
| `settle-platform-incidents`      | hourly :30                | 10, 20 s   | yes  | Voids a declared incident's sessions and applies remedies                   |
| `reconcile-standalone-purchases` | hourly :45                | 5, 20 s    | yes  | Recovers digital product purchases whose capture never arrived              |
| `process-payouts`                | hourly :00                | 5, 24 s    | yes  | Sends `APPROVED` payouts; parks them while live payouts are off             |
| `reconcile-disputes`             | hourly :00                | 10, 20 s   | yes  | Polls open disputes, imports ones we do not hold, books and moves bank fees |
| `handle-stuck-payouts`           | even hours :40            | 5, 24 s    | yes  | Settles or resends payouts stuck in `PROCESSING` over 24 hours              |
| `reconcile-payout-status`        | odd hours :40             | 8, 24 s    | yes  | Polls payouts older than 48 hours and checks late returns                   |
| `reconcile-org-invoice-payments` | 03:55, then every 4 hours | 5, 24 s    | yes  | Marks organisation invoices paid when the confirmation never arrived        |
| `reconcile-ledgers`              | hourly :55                | none, 20 s | no   | Advances the ledger audit; reuses a report completed the same UTC day       |

`reconcile-ledgers` is the one job that yields when a tick would exceed the cap. Its 200 `RUNNING` answer means "continue", not "clean", and a 207 means discrepancies ([ledger drift](06-ledger-drift-runbook.md)). The two payout recovery jobs are described in [failed and lost payouts](../40-payouts/07-failed-and-lost-payouts.md). `reconcile-org-invoice-payments` takes at most five stored order ids a run, so 30 a day: check the age of the backlog before relying on it.

### Calendar windows

A windowed job runs on each of its slots inside the window.

| Job (slug)                        | Window (UTC)                                      | Bite       | Held | What it does                                                                 |
| --------------------------------- | ------------------------------------------------- | ---------- | ---- | ---------------------------------------------------------------------------- |
| `create-payout-batch`             | Mondays 20:05 to 22:50, every 15 min              | 10, 20 s   | yes  | Creates the weekly expert and organisation batches                           |
| `settle-invoice-accruals`         | 1st of the month, 04:45 to 19:45, hourly          | 10, 20 s   | yes  | Rolls accrued bookings into one invoice per organisation                     |
| `expire-referral-credits`         | 1st of the month, 03:50, 04:50, 05:50             | 50, 20 s   | yes  | Expires referral credits and releases the liability                          |
| `gst-outward-register-export`     | 2nd of the month, 04:45 to 22:45, hourly          | 25, 24 s   | yes  | Heals missing invoices, then uploads the GSTR-1 register                     |
| `generate-subscription-invoices`  | daily 03:05 to 19:05, hourly                      | 10, 20 s   | yes  | Bills due `BillingSubscription` rows                                         |
| `abandoned-org-top-ups`           | daily 03:10 to 19:10, hourly                      | 200, 15 s  | no   | Credits late top-up captures and closes unpaid ones                          |
| `auto-renew-contracts`            | daily 03:15 to 19:15, hourly                      | 10, 20 s   | yes  | Creates renewal contracts                                                    |
| `advance-program-cycles`          | daily 03:20 to 19:20, hourly                      | 25, 20 s   | yes  | Rolls or closes ended program assignments                                    |
| `irp-uploader`                    | daily 03:25 to 19:25, hourly                      | 10, 20 s   | yes  | Registers e-invoices when ClearTax credentials are set                       |
| `sweep-abandoned-overage-charges` | daily 03:30 to 19:30, hourly                      | 25, 20 s   | yes  | Fails member overage charges never started in 7 days                         |
| `expire-contracts`                | daily 03:35 to 19:35, hourly                      | 10, 20 s   | yes  | Expires ended contracts and closes their assignments                         |
| `msme-payment-alerts`             | daily 03:45 only                                  | none, 20 s | no   | Sends the MSME payment-deadline digest                                       |
| `heal-consumer-invoices`          | daily 01:50, 07:50, 13:50, 19:50                  | 25, 20 s   | yes  | Creates missing tax invoices for the last 90 days                            |
| `dunning`                         | daily 00:10, 01:10, 02:10                         | 25, 20 s   | yes  | Chases overdue organisation invoices                                         |
| `timeout-member-overages`         | daily 23:35, 00:35, 01:35                         | 25, 20 s   | yes  | Fails member overages unpaid after 14 days and tells them                    |
| `wallet-low-balance`              | daily 23:45, 00:45, 01:45                         | 25, 20 s   | no   | Alerts only, when a wallet is below its floor                                |
| `large-action-digest`             | daily 02:35 (08:05 IST)                           | none, 20 s | no   | Emails admins yesterday's large money actions                                |
| `reconcile-gateway-settlements`   | daily 06:55 to 11:55, hourly (12:25 to 17:25 IST) | none, 20 s | yes  | Matches Razorpay settlements, books fees, journals a settlement that adds up |
| `tds-return-draft`                | 5 Jan, Apr, Jul, Oct, 01:55 and 02:55             | none, 20 s | no   | Drafts the quarterly TDS return                                              |

A missed `msme-payment-alerts` slot is not retried that day, and a hand run sends the digest again.

## Running a job by hand

Run a real money job through the console. In the All jobs tab of System health, press **Run now** on the job's row, or **Run check now** on one of the four money checks. Both write an ops-log row and record you as the run's trigger, both refuse money jobs in maintenance, and a job that can pay, refund or cancel asks for a fresh sign-in and a typed word ([admin money doors](02-admin-money-doors.md#jobs-run-by-hand)). **Run now** posts to `POST /api/admin/system-jobs/run`, which answers 202 for `process-payouts` and `create-payout-batch` and runs them after the reply.

A request with `CRON_SECRET` reaches the same job but skips the typed word, the fresh sign-in and the ops-log row. Keep it for when the console cannot be used:

```bash
curl -sS -X POST -H "Authorization: Bearer $CRON_SECRET" \
  "$APP_URL/api/cleanup/reconcile-refunds?limit=10"
```

| Answer | Meaning                                                                               |
| ------ | ------------------------------------------------------------------------------------- |
| 200    | Done                                                                                  |
| 207    | Ran, but something needs a person. Read the `errors` list or the counts               |
| 400    | Bad `limit` or `windowStart`                                                          |
| 401    | Wrong secret                                                                          |
| 409    | Another run holds the lease, or `JOB_RUN_PRODUCTION_ONLY`: only production runs jobs  |
| 500    | Failed                                                                                |
| 503    | Held by maintenance (the body has a `phase`), or the lease or phase could not be read |

A deploy preview or branch deploy refuses every job. A local `next dev` runs them against whatever database `.env` names, usually `familiarise-dev`, so check which rows match first, or use an isolated database. A capture that `reconcile-payment-status` cannot confirm is reported once, by payment id.

## Did a job run?

Open the All jobs tab of System health, or read the run history. A job's row name is its slug, except `reconcile-pending-refunds` (`reconcile-refunds`), `cleanup-abandoned-payments` (`abandoned-payments`), `cleanup-abandoned-org-top-ups` (`abandoned-org-top-ups`) and `tds-26q-draft-export` (`tds-return-draft`).

```sql
SELECT "jobName", status, outcome, trigger, "startedAt", "endedAt", "errorLog"
FROM "SystemJobExecution"
WHERE "jobName" = 'retry-auto-refunds'
ORDER BY "startedAt" DESC LIMIT 5;
```

A good answer is a recent `COMPLETED` row. No recent row is normal when the job had no work, or outside its window. If a job that has work shows no `COMPLETED` row for three of its cadences, check the fleet switch, then the maintenance phase, then the tick's `failed` list.

## Why a missed job is not lost

The work queue is the unprocessed row itself: a `PENDING` refund, a paid payment with no earnings, a payout stuck in `PROCESSING`. There is no message to lose. A skipped tick, a 409 or a maintenance hold only delays the work to a later slot. The cost is latency, so the 15-minute tier holds the jobs on a buyer's critical path. The design record is [state as outbox and the scheduled ticker](../../jobs/05-outboxes-and-owed-work.md#4-why-state-in-postgres-is-the-queue).

## Where in code

| Concern                         | File                                                    |
| ------------------------------- | ------------------------------------------------------- |
| Schedule, windows, bites        | `lib/cron/schedule.ts`                                  |
| Tick, fleet switch, buckets     | `netlify/functions/cron-tick.mts`                       |
| Job registry and idle probes    | `lib/cron/cleanup-registry.ts`                          |
| Auth, `limit`, status codes     | `lib/cron/cleanup-route.ts`                             |
| Lease                           | `lib/cron/with-cron-lock.ts`                            |
| Maintenance hold list           | `lib/cron/financial-jobs.ts`, `lib/maintenance-cron.ts` |
| Console runner, typed job words | `app/api/admin/system-jobs/run/route.ts`                |

## Deprecated & Superseded Approaches

- GitHub Actions as the money scheduler, with per-job scripts and `GITHUB_OUTPUT` wrappers. No workflow calls `/api/cleanup`; a job missing from the ticker runs nowhere.
- The `X-Cron-Secret` header. The only accepted credential is `Authorization: Bearer $CRON_SECRET`.
- A Redis cron lock. Redis serves the fleet switch, rate limits, maintenance state and short interactive mutexes.
- A cron that cascades refunds or releases trust-parked earnings. The cascade runs in the refund transaction, and parked earnings leave through `releaseSponsorTrustPark` or an invoice payment.
- An `ENABLE_IRP_UPLOADER` switch. The uploader is gated by `PLATFORM_GSTIN` and the `CLEARTAX_*` credentials.
