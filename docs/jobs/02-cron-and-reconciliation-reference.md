---
title: How the ticker dispatches jobs
type: reference
band: maintenance
audience: engineers who change a scheduled job, or read a tick's log to see why a job did not run
status: live
last-reviewed: 2026-12-24
---

# How the ticker dispatches jobs

Every scheduled job is started by one clock, a Netlify function that wakes every five minutes. This page says how that function decides what to call, what can refuse the call, and what each answer means. It does not list the jobs: the [generated job inventory](01-cron-jobs-reference.md) does, with every cadence, window and limit. What one run does once it starts is in [the run and lease page](03-job-machinery-catalog.md), and the money jobs are described in [scheduled money jobs](../finance/70-operations/01-scheduled-jobs.md).

## Words used on the jobs pages

| Word      | Meaning                                                                                                                                                          |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tick      | One invocation of the scheduled function `netlify/functions/cron-tick.mts`                                                                                       |
| Slot      | The five-minute boundary that a tick serves, for example 04:40 UTC                                                                                               |
| Target    | A name in `TARGETS` (`lib/cron/schedule.ts`). Each target is one job in the registry                                                                             |
| Slice     | The bounded amount of work one run takes, usually a row limit. A backlog drains over later runs                                                                  |
| Lease     | A `RUNNING` row in `SystemJobExecution` that lets one run own a job                                                                                              |
| Run row   | The `SystemJobExecution` row that records one attempt of a job                                                                                                   |
| Outcome   | What a run says about itself: `success`, `partial_failure`, `failure` or `held` in the `X-Job-Outcome` response header, and the `outcome` column on the run row  |
| Bucket    | How the ticker files an answer: `ok`, `accepted`, `held` or `failed`                                                                                             |
| Owed work | A row that says something is still to be done, such as a refund not yet sent. It outlives a missed tick ([outboxes and owed work](05-outboxes-and-owed-work.md)) |

## 1. The path from a tick to a job

Look for the two ways a target is reached: most are an HTTP call to one dynamic route, and five long ones go to a Netlify background function.

```mermaid
flowchart LR
  accTitle: Modules between a tick and a job
  accDescr: The ticker asks the tick route to claim its slot and probe for work. It calls the cleanup route, which looks the job up in the registry, or a background function. Both pass through the same route wrapper and reach one job function.
  T["cron-tick.mts"]
  Claim["/api/health/jobs/tick"]
  Route["/api/cleanup/[job]"]
  Reg["cleanup-registry.ts"]
  Bg["Background function"]
  Wrap["cleanupRoute()"]
  Job["Job function"]
  DB[("Postgres")]
  T -->|"claim and probe"| Claim
  Claim --> DB
  T -->|"POST"| Route
  T -->|"POST, 202"| Bg
  Route --> Reg
  Reg --> Wrap
  Bg --> Wrap
  Wrap --> Job
  Job -->|"lease and rows"| DB
```

A job has one implementation. The registry entry imports it lazily and wraps it in `cleanupRoute()` (`lib/cron/cleanup-route.ts`), which makes the checks in [section 4](#4-admission-what-can-refuse-a-job). The two background functions build the same wrapper around the same job function. The admin Run button reaches the same job too ([manual runs](03-job-machinery-catalog.md#why-a-long-admin-run-is-a-stored-request)). Do not add a route file, a script or a workflow of its own for a job.

The rules that always hold, and what enforces each:

| Rule                                                | Enforced by                                                                |
| --------------------------------------------------- | -------------------------------------------------------------------------- |
| Only the production deploy dispatches and runs jobs | `offProductionDeploy()` in the ticker, `jobsMayRunHere()` in the route     |
| Only the active host's scheduler dispatches         | The Upstash key `ops:active_cron_platform`, which fails open               |
| One dispatch for each slot                          | The claim row's primary key, a UUID hashed from the slot                   |
| One run of a job at a time                          | The partial unique index `SystemJobExecution_running_jobName_key`          |
| At most 12 targets start in one tick                | `MAX_TARGETS_PER_TICK` and `capToTick()`                                   |
| Every registry job has a target or a written reason | `checkJobCoverage()`, which `npm run build` runs (`npm run cron:coverage`) |
| A tick answers 200 even when a target failed        | `statusFor()` in the ticker                                                |

## 2. One tick, step by step

Look for the three answers to the slot claim, and for where a doubt makes the ticker do more work rather than less.

```mermaid
sequenceDiagram
  accTitle: One tick
  accDescr: The ticker reads the fleet switch, then claims the slot. A duplicate claim ends the tick. An owned claim returns the idle targets, and an unreadable answer skips none. The remaining targets are called, a connection failure is retried once, and the ticker reports its counts.
  participant N as Netlify scheduler
  participant T as cron-tick
  participant U as Upstash
  participant C as Tick route
  participant J as Cleanup route
  participant P as Postgres
  N->>T: invoke, every five minutes
  T->>U: GET ops:active_cron_platform
  alt another host owns the fleet
    T-->>N: 200 skipped, nothing called
  else this host, or key absent or unreadable
    T->>C: claim the slot, with the due targets
    C->>P: insert claim row, then run idle probes
    alt slot already claimed
      C-->>T: duplicate
      T-->>N: 200 duplicate, nothing called
    else owned
      C-->>T: owned, with the idle targets
    else no readable answer in 5 s
      T->>T: uncertain, skip nothing
    end
    T->>J: POST each remaining target, at most 12
    opt request never reached the app
      T->>J: retry that target once
    end
    J-->>T: 200, 207, 409, 503 or 500
    T->>C: finish report with counts and skipped names
    T-->>N: 200
  end
```

1. **Production only.** Netlify's "Run now" also fires previews and branch deploys, so a tick on any other deploy returns at once.
2. **Slot.** `slotOf()` maps a delivery from one minute early to four minutes late onto the intended boundary. The tick id is hashed from that slot, so a second delivery of one slot carries the same id.
3. **Fleet switch.** One Upstash read with a 1 s timeout. A value other than `netlify` (the console offers `paused-prelaunch`) stops the tick. An absent key, missing credentials, an error or a timeout all mean "run", because Netlify is the active host unless the key says otherwise, and a Redis outage must not stop production silently. The summary records `fleetSwitch` as `read`, `absent` or `unreadable`, and an unreadable read also logs `cron-tick-fleet-switch-unreadable`. This is an operator's preference, not leader election, so during a failover a worker on the old host can still be running. Change it with the audited `POST /api/admin/system-jobs/fleet-switch`; the pre-launch pause is described in [monitoring](08-monitoring-and-tracing-failures.md#why-the-production-job-fleet-was-paused-before-launch).
4. **Secret.** With no `CRON_SECRET` the ticker can call nothing. It sends a fatal Sentry message and still answers 200.
5. **Claim and probe.** `POST /api/health/jobs/tick` inserts one `cron-tick` row whose primary key is the tick id, then asks the idle probes about the due targets. A second delivery hits the key and is told `duplicate`. If there is no readable answer within 5 s, the claim is `uncertain` and every due target runs. Claim rows are bookkeeping: job views leave them out, and the retention job deletes them like other run rows.
6. **Cap.** Idle targets are removed first, then `capToTick()` admits at most 12. The rest are listed as `deferred` and run on their next due slot. The resumable `reconcile-ledgers` job yields first.
7. **Call.** The admitted targets are called in parallel with `Authorization: Bearer $CRON_SECRET` and the header `x-tick-id`, so each run row names its tick. A connection failure that was not the ticker's own timeout, or Netlify's own 500 page, is retried once while at least 5 s remain. If the retry answers 409, the first failure is kept, because the 409 is probably the lease that the crashed first call took.
8. **Sort and report.** Each answer goes into a bucket ([section 5](#5-what-each-answer-means)). The finish report puts the counts and the skipped names on the claim row, and returns the oldest-pending-age gauges. Then one log line, one Better Stack summary, one Sentry check-in and one heartbeat go out.

Netlify stops a scheduled function at 30 s, so every wait is bounded:

| Wait                  | Bound                                                                        |
| --------------------- | ---------------------------------------------------------------------------- |
| Fleet switch read     | 1 s                                                                          |
| Slot claim and probes | 5 s                                                                          |
| Each target           | Its own HTTP timeout, 15 to 24 s, and never past 24 s after the tick started |
| Finish report         | 3 s, and never past 26 s                                                     |
| Failure alerting      | Never past 27 s                                                              |

Abandoning a request does not cancel the work. The job can still be running after the ticker has filed it as `failed`, which is why every job also needs its own limits and its lease.

**Example.** The tick for the slot on Tuesday 12 January 2027 at 10:10 IST (04:40 UTC) has 11 targets scheduled. Charlotte is owed a refund of ₹1,180.00 (118,000 paise) whose next attempt is now due, and nothing else is waiting. The claim answers `owned` and names ten targets as idle. The ticker sends one request, `POST /api/cleanup/retry-auto-refunds?limit=10`, and waits at most 20 s. The 200 goes into `ok`, and the tick's log line lists the other ten under `skippedIdle`.

- If Netlify delivers the same slot a second time, the second tick is told `duplicate` and calls nothing.
- If the claim call times out, all 11 targets are called, and ten find no work.
- If someone started the refund job by hand and it is still running, the tick gets 409 and files it as `held`. The refund is still owed, so a later slot picks it up.

### Why one staggered ticker

**Decided** 31 October 2026. **Enforced by** `TARGETS`, `TARGET_OFFSET_MINUTES` and `MAX_TARGETS_PER_TICK` in `lib/cron/schedule.ts`, and by `__tests__/maintenance/cron-tick-targets.test.ts`.

One schedule in code gives one place to see what runs, one log line for each tick and one switch for standby. The work itself is held in Postgres rows, so the clock only has to ask; a missed or failed call is repeated at a later slot. Offsets spread the targets so that they do not all start together.

| Considered                                    | Why not                                                                                                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub Actions schedules for the jobs         | In October 2026 fourteen jobs stopped for weeks and nothing alerted ([what happened](../start-here/08-how-we-know-a-job-did-not-run.md#1-why-absence-needs-its-own-detectors)) |
| A second scheduler or a hosted job service    | Another vendor in the failback path, and two clocks that can run one job twice                                                                                                 |
| Every target on the same minute of its period | At the busiest minutes, 18 or more jobs started together and used up the database pool                                                                                         |

**Look again when** a new job needs a cadence that no slot can hold ([section 3](#3-which-targets-are-due)). That takes either a new owner decision on the cap or a queue. Look again, too, when the parallel fan-out presses on database connections, because each target is its own function invocation with its own connection. The hosting options are in [runtime options](06-background-job-runtime-options.md), and no message broker is used today ([why](05-outboxes-and-owed-work.md#why-no-message-broker)).

### Why the tick answers 200 when a target failed

**Observed** 17 September 2026. **Enforced by** `statusFor()` in `netlify/functions/cron-tick.mts`.

Netlify re-invokes a scheduled function that answers 5xx, up to three attempts a few seconds apart, and each attempt calls every due target again. With one job failing on every tick, the ticker ran at three times its rate for weeks.

| Considered                              | Why not                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Answer 500 so the tick is not "healthy" | It buys three invocations and nothing else. The target has logged its own failure, and its next due slot retries it |

**Example.** `reconcile-payment-status` fails at 10:05 IST. The tick still answers 200, lists the job under `failed`, and the job is due again at 10:20 IST.

**Look again when** the scheduler can report a failed run without retrying it.

## 3. Which targets are due

The schedule is code. `lib/cron/schedule.ts` owns each target's name, cadence, offset, calendar window, row limit, HTTP timeout and background destination. It imports no database or worker code, so health checks and the inventory generator read the same values. `scheduleFor(name)` and `JOB_SCHEDULES` give the values in force, and `scheduledTargets()`, `capToTick()`, `dueTargets()`, `windowStartFor()` and `targetRequest()` are its pure helpers.

A target with no listed cadence is due on every tick. Otherwise it is due when the minute of the UTC day, less its offset, falls on a multiple of its cadence:

```text
((minuteOfDay - offset) mod every + every) mod every < 5
```

A windowed target must also be inside its UTC window. A window can name a weekday, a day of the month or months, and can run past midnight. The target runs on every one of its slots inside the window, each run taking a slice, and the ticker sends `windowStart` so that all of those runs agree on what is due. A slot that is missed altogether is not replayed: a later slot or the next window does the work.

The busiest scheduled tick has 11 targets, counted over 400 days of month starts, weekdays and quarter starts. The cadence test keeps one of the 12 places free on every tick, so nothing is deferred today. The free place binds a new job: at every cadence from 5 to 90 minutes, every offset already reaches 11 on some day, so the shortest free cadence is 2 hours. A new job therefore needs a calendar window or a rarer slot with room, or another job has to move.

`maintenance-booking-remediation` holds offset 0 every 15 minutes. The email drain (offset 5) and the hourly document purge (offset 25) are phased off those minutes to leave it a place, without changing either cadence, and the cadence test pins it.

### Why an idle job is not dispatched

**Decided** 1 November 2026. **Enforced by** the required `idle` field of every entry in `lib/cron/cleanup-registry.ts`, `probeTick()` in `lib/cron/idle-probe.ts` and `__tests__/maintenance/idle-probe-drift.test.ts`.

Netlify bills function invocations, and almost every call found nothing: in the seven days before the decision, 21,327 of 21,380 runs processed no item and raised no error. So the ticker calls a due job only if the job may have work. The cadence is unchanged, because a job's cadence is its recovery time.

Every registry entry declares one of two rules. `hasWork(db, now, outOfTime)` is a probe exported by the job's own module. It uses the same `where` builders as the job's claim query, so the probe cannot drift into asking a different question, and the drift test checks this. `alwaysRun` gives a reason in one line. There are 41 probed jobs and 42 that always run.

A job always runs for one of these reasons:

- **A vendor holds the truth, or no row marks the work.** It compares our rows with Razorpay, Stream or a storage bucket, or recomputes over every row.
- **The window is the work.** A statutory export or a daily digest must go out in its slot whether or not rows are waiting.
- **A skip would hide a configuration fault.** `irp-uploader`, `process-payouts` and `generate-subscription-invoices` report a missing or broken setting on every run. This reason holds only when always running adds at most 720 calls a month, so `drain-email-outbox` (2,880), which surfaces a missing `RESEND_API_KEY`, stays probed and shows that fault only when mail is waiting.
- **It is due too rarely to save much.** A weekly or daily job is not worth a probe. Move it to `hasWork` if a cheap probe would save enough.

Every doubt dispatches the job. A wrong skip is a job that does not run; a wrong call costs one invocation.

| Situation                                                    | What happens                                         |
| ------------------------------------------------------------ | ---------------------------------------------------- |
| A probe throws, or Postgres cancels it after 750 ms          | That job and every job not yet probed are dispatched |
| The 2 s probe budget ends                                    | The unprobed and unfinished jobs are dispatched      |
| The probe module cannot load                                 | The slot stays claimed and nothing is skipped        |
| The claim answer is missing, not 2xx, unreadable or over 5 s | Every due job is dispatched                          |

Probes run one at a time in one transaction, so they need one database connection. A failure is one `idle-probe-failed` log line, never a Sentry event, which would spend the error quota once for each tick.

A skipped job writes no run row. The finish report stores its name in the claim row's `idle` list, and the health probe, the failure-streak check, the daily digest, the job console and `/api/health` count that entry as a finished run that found nothing. If the finish report is lost, the skip is not counted, and the job can look late. Three consequences follow:

- A gauge that a job publishes keeps its last value while the job is skipped.
- A missing setting that a job reports only when it runs stays silent until work arrives.
- A row the job can never resolve keeps its probe true, so the job keeps being dispatched. That is correct: the work is still there.

| Considered                                  | Why not                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Run the sweeps less often                   | A slower cadence weakens the recovery time to save invocations                                               |
| A separate route that answers "what is due" | One more billed call on every tick, and a `_due` folder among the cleanup routes is private, so never routed |
| Call every due job                          | Each empty call is a billed invocation                                                                       |

**Example.** At 04:40 UTC above, ten probes answered "nothing" and one call went out instead of eleven.

**Look again when** Netlify no longer bills by invocation, or a probe keeps answering "has work" for an empty queue. Measured on 3 and 4 November 2026, the ticker made about 57,000 invocations a month against an estimate of 22,450: eight probed jobs almost never reported idle, and about 29% of slots were delivered twice. Netlify's included invocations and steps are on its [legacy plans page](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-legacy-plans/legacy-pricing-plans/).

## 4. Admission: what can refuse a job

A request passes these checks in order, and the first that fails answers.

| Order | Check                                    | Refusal                                                                            |
| ----- | ---------------------------------------- | ---------------------------------------------------------------------------------- |
| 1     | Edge middleware, when phase is `OFFLINE` | 503 with `phase`. The route never runs, so there is no run row                     |
| 2     | Bearer secret                            | 401. The only accepted credential is `Authorization: Bearer $CRON_SECRET`          |
| 3     | Production only (`jobsMayRunHere()`)     | 409 `JOB_RUN_PRODUCTION_ONLY`. The money console's batch doors refuse the same way |
| 4     | Maintenance (`assertNotInMaintenance()`) | 503 with `phase`, or 503 `MAINTENANCE_STATE_UNREADABLE`                            |
| 5     | The job's lease (`withCronLock()`)       | 409 if another run holds it, 503 `CRON_LOCK_UNAVAILABLE` if it cannot be taken     |

A local `next dev` or test process may run jobs, because it is not a deploy. Refusals at checks 3 to 5 write a run row, except when no lease could be taken. The lease itself, and what `open` and `closed` jobs do when the lease table cannot be read, are on [the run and lease page](03-job-machinery-catalog.md).

### Maintenance

| Phase      | Effect on jobs                                                              |
| ---------- | --------------------------------------------------------------------------- |
| `OFF`      | Nothing is held                                                             |
| `DEGRADED` | Jobs named in `FINANCIAL_JOB_NAMES` (`lib/cron/financial-jobs.ts`) are held |
| `OFFLINE`  | Every job is held                                                           |

`readMaintenancePhase()` in `lib/maintenance-cron.ts` caches the phase for 15 s. The Postgres window decides, and the Redis mirror answers only when Postgres cannot. When neither can be read the job is refused. That is a fault and not planned maintenance, so it counts as `failed`. A change of phase does not cancel work that has already started.

## 5. What each answer means

| Code | Meaning                                                                              | What to do                                                    |
| ---- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| 200  | The run reports success                                                              | Check the run row if you need proof of effects                |
| 202  | The work was accepted and runs later. It says nothing about the result               | Read the job's next run row                                   |
| 207  | Something needs a person, or some rows failed, or the run lost its lease             | Read the result and the run row                               |
| 400  | Bad `limit`, `windowStart`, date or period parameter                                 | Fix the caller                                                |
| 401  | Wrong or missing secret                                                              | Fix the caller                                                |
| 404  | No job has that name                                                                 | Fix the name                                                  |
| 409  | Another run holds the lease, or this deploy is not production                        | Read the body; look for a run that never ends                 |
| 500  | The job failed or threw. The body carries a stable message, and details go to Sentry | Read the run row and Sentry                                   |
| 503  | A maintenance hold, a job that declined to run, or a lease or phase that was unknown | Read the body: `phase` or `code` tells which, when it has one |

The ticker does not read the code alone. `bucketFor()` reads the `X-Job-Outcome` header first.

```mermaid
flowchart TB
  accTitle: How the ticker files an answer
  accDescr: A failure or partial failure outcome is failed and a held outcome is held. A background target is accepted on 202 and failed otherwise. Then 200 is ok, 207 is failed only for listed jobs, 409 and a maintenance 503 are held, and everything else is failed.
  A["Answer"] --> O{"X-Job-Outcome"}
  O -->|"failure or<br/>partial_failure"| F["failed"]
  O -->|"held"| H["held"]
  O -->|"success or none"| B{"Background<br/>target?"}
  B -->|"yes, 202"| AC["accepted"]
  B -->|"yes, other"| F
  B -->|"no"| S{"Status"}
  S -->|"200"| OK["ok"]
  S -->|"207"| L{"In the<br/>207 list?"}
  L -->|"yes"| F
  L -->|"no"| OK
  S -->|"409, or 503<br/>with a phase"| H
  S -->|"anything else"| F
```

The 207 list is `process-payouts`, `reconcile-ledgers`, `sweep-orphaned-topup-captures` and every windowed target. For any other job, a 207 with a `success` outcome is filed `ok` and never escalates, although its run row can read `PARTIAL` and `FAILED`, as `sweep-stuck-webhook-events` does while events keep failing ([stored outcomes](03-job-machinery-catalog.md#21-status-and-outcome)). A 503 with no `phase` and no `held` outcome, such as a platform error, stays `failed`. A refused lease is also listed under `lockUnavailable`, because it leaves no run row.

**Background targets** are `transfer-recordings` and the four Stream jobs that run in a daily window. Netlify answers 202 at once, so the ticker files the call as `accepted` and then reads the job's newest finished run through `GET /api/health/jobs/streaks`. If that run failed, the target moves to `failed`. This judges the previous run, one tick late: a worker that never starts, or dies before its lease, leaves no row, and only the freshness budget shows it. `runBackgroundWorker()` records a failure itself when the route could not, and never throws, because Netlify retries a background function that throws. It also refuses a request from another deploy, with another method or without the secret. Recording copies and their limits are in [the recording transfer runbook](../stream/30-recordings/06-transfer-worker-runbook.md), and the Stream jobs in [Stream webhooks and jobs](../stream/40-platform/03-webhooks-and-jobs.md).

**Escalation.** One failure is a log line, `cron-tick.target-failed-once`. A target reaches Sentry only when it has had no completed run or idle skip for three of its own cadences, and it is judged once an hour, on its first due slot of that hour. There is one Sentry issue for each target. The ingest canary is left out, because it cannot report through the system it checks.

**Monitoring.** Each tick sends the `cron-tick` check-in to Sentry (marked `error` when any target failed; five-minute schedule, three-minute margin, three failures to raise an issue), one heartbeat to `BETTERSTACK_HEARTBEAT_URL` when it is set, and one summary to Better Stack. A tick that arrives proves only that the clock works, not that a given job ran. The same is true of `cron.stale` in `/api/health`: a completed production run stamps `cron:heartbeat:last`, the field turns true when the stamp is over 45 minutes old, and the status code does not change. That is the job of the health probe ([who watches whom](../start-here/08-how-we-know-a-job-did-not-run.md#3-who-watches-whom), [monitoring](08-monitoring-and-tracing-failures.md)).

## 6. Row limits and windows: `?limit=`

The ticker sends each target its slice size as `?limit=N`. The default is 50, some targets have their own value, and a target whose work is not counted in rows gets none.

| Parameter     | Rule                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `limit`       | `parseLimitParam()`: absent means no value; a value that is empty, zero, negative or not a whole number answers 400; above 500 is clamped to 500 |
| `windowStart` | An ISO instant that is not in the future, else 400. The ticker sends it only to a windowed target                                                |

A route that must never run without a bound uses `parseLimitParamOrDefault()`, so that a hand-run call with no parameter is bounded too. The job function still has to enforce the bound: a limit on the request says nothing about what happens downstream. A missing parameter is not permission to run without one.

## 7. Reconciler rules

A reconciler is a job that repairs a disagreement. Write one only where the database cannot see the truth: at a vendor's boundary, or for a cached value that can be recomputed from its source. Never write one to re-check what a `CHECK`, a trigger, an exclusion constraint or a unique index already refuses at commit ([how the database is built](../start-here/12-how-the-database-is-built-and-changed.md), [ledger integrity](../finance/20-ledger/06-integrity-and-reconciliation.md)).

| Boundary               | Jobs                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Razorpay and RazorpayX | `reconcile-payment-status`, `reconcile-refunds`, `reconcile-disputes`, `reconcile-payout-status`, `handle-stuck-payouts`, `reconcile-gateway-settlements`, `reconcile-org-invoice-payments` |
| Stream                 | `reconcile-orphaned-recordings`, `reconcile-sessions`, `reconcile-chat-channels`, `stream-sync`, `stream-control-plane-drift`                                                               |
| Object storage         | `reconcile-document-storage` (Supabase), `reconcile-digital-product-storage` (R2)                                                                                                           |
| A cache and its source | `reconcile-ledgers`, which also checks the wallet balance cache against the journal                                                                                                         |

- A vendor reconciler writes. It copies the vendor's answer onto our row with a conditional update on the expected state, and never invents a state.
- It takes a bounded slice. A poll moves the rows it has tried behind the others, so that one stuck row cannot starve the rest ([worker recovery](04-worker-recovery.md)).
- When it cannot repair something, it records a finding and stops. It does not guess. Exhausted attempts and unusual states go to a person.
- It reports failures once for each run, never once for each row.

## 8. Adding or changing a job

| Step                                                                                                                            | Enforced by                                              |
| ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Write one job function, and take its lease with `withCronLock()`                                                                | `__tests__/maintenance/cron-lock-registry.test.ts`       |
| Register it in `cleanup-registry.ts` with a `// @cleanup-twin <slug>` comment above the entry, its `idle` rule and console text | The type `CleanupJobEntry`, and the idle-probe test      |
| Add it to `TARGETS` with cadence, offset, window, limit and timeout                                                             | `checkJobCoverage()` in the build, and the cadence test  |
| A job that moves money joins `FINANCIAL_JOB_NAMES` under its lease name, not its slug, and fails closed                         | The cron-lock registry test                              |
| Regenerate the inventory                                                                                                        | `npm run cron:reference`, `npm run cron:reference:check` |

The health probe's freshness budget is derived from the schedule, so a new target is watched for absence as soon as it is scheduled. A job goes on the ticker only with a bounded slice and restart-safe progress, and after release, check that it drains its backlog. Never add a second automatic scheduler as a fallback.

```bash
npx vitest run __tests__/maintenance/cron-tick-targets.test.ts __tests__/maintenance/cleanup-job-scheduler-drift.test.ts
npx vitest run __tests__/maintenance/cron-lock-registry.test.ts __tests__/maintenance/idle-probe-drift.test.ts
npm run cron:coverage && npm run cron:reference:check
```

GitHub Actions schedules no registry job. The three scheduled workflows are checks. `db-live-drift.yml` fails when `DATABASE_URL` is missing, because `check-db-sidecars.ts` would otherwise exit 0 and report success.

| Workflow             | UTC schedule                         | What it checks                                               |
| -------------------- | ------------------------------------ | ------------------------------------------------------------ |
| `cron-heartbeat.yml` | 04:40 daily                          | That the other two still start. It watches no runtime job    |
| `db-live-drift.yml`  | 07:03 daily                          | Schema drift on the dev database                             |
| `security-audit.yml` | Monday 07:00                         | The supply chain                                             |
| `codeql.yml`         | Monday 07:30, and each push to `dev` | Static analysis of the code; results are in the Security tab |

## Where in code

- `netlify/functions/cron-tick.mts`: `cronTick`, `claimTickSlot`, `bucketFor`, `isRetryable`, `alertFailedTargets`
- `lib/cron/schedule.ts`: `TARGETS`, the cadence, window, limit and timeout tables, `slotOf`, `capToTick`
- `app/api/health/jobs/tick/route.ts`, `app/api/health/jobs/streaks/route.ts`
- `lib/cron/cleanup-registry.ts`, `lib/cron/cleanup-route.ts`, `app/api/cleanup/[job]/route.ts`
- `lib/cron/idle-probe.ts`, `lib/cron/idle-skips.ts`, `lib/cron/failure-streak.ts`
- `lib/cron/fleet-switch.ts`, `lib/cron/deploy-context.ts`, `lib/cron/dispatch-refusal.ts`
- `lib/cron/background-worker.ts`, `lib/cron/dispatch-background.ts`
- `netlify/functions/recording-transfer-background.mts`, `netlify/functions/stream-maintenance-background.mts`
- `lib/maintenance-cron.ts`, `lib/cron/financial-jobs.ts`

## Deprecated & Superseded Approaches

- **GitHub Actions as the job scheduler**, with per-job workflows, `tsx` entrypoints and an hourly backstop for the booking sweeps. All are deleted. A job with no ticker target runs nowhere.
- **Per-job route files** under `app/api/cleanup/`. One dynamic route serves the registry.
- **A Redis cron lock**, and the `X-Cron-Secret` header. The lease is a Postgres row, and the credential is a bearer token.
- **Dispatching every due target**, a ticker with no offsets, a cap of 10, and a claim with a 2.5 s timeout that did not probe.
- **A tick that answered 500** when a target failed.
- **A keep-warm scheduled function.** A test asserts that the file stays absent.
- **A polling daemon for outbound webhooks.** `WebhookOutbox` rows are drained by one registered job.
