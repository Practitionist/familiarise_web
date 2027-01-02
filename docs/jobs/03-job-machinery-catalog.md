---
title: What one job run does
type: reference
band: maintenance
audience: engineers who change a job, or read a run row to see what one attempt did
status: live
last-reviewed: 2026-12-24
---

# What one job run does

A run is one attempt of one job. It takes a lease, does a bounded amount of work, and leaves a row in `SystemJobExecution` that says what happened. This page covers that row, the lease, the time limits and the runs a person starts. The words tick, slot, target, slice, lease, run row, outcome, bucket and owed work are defined in [how the ticker dispatches jobs](02-cron-and-reconciliation-reference.md#words-used-on-the-jobs-pages). What happens to work a run did not finish is in [worker recovery](04-worker-recovery.md).

## 1. From a request to a run row

Every run goes through the same two wrappers, so a new job gets the whole contract by using them.

1. `cleanupRoute()` (`lib/cron/cleanup-route.ts`) opens a run context and makes the admission checks ([dispatch, section 4](02-cron-and-reconciliation-reference.md#4-admission-what-can-refuse-a-job)).
2. The job function calls `withCronLock()` (`lib/cron/with-cron-lock.ts`), which opens the `RUNNING` row. That row is the lease.
3. The job does one slice, while a timer keeps renewing the lease.
4. `withCronLock()` finishes the row with its own verdict.
5. `recordRouteRun()` (`lib/cron/run-record.ts`) rewrites that row with the route's verdict, the summary and the counters.

`withCronLock()` also serves callers that are not a route, so it always leaves a verdict of its own. When the call came through a route, the route's verdict wins, so the row agrees with the HTTP answer. A row whose own finish write did not land is never rewritten.

## 2. What the run row holds

| Field                                 | Meaning                                                                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `jobName`                             | The lease name, usually the registry slug ([section 2.3](#23-slug-and-lease-name))                                                  |
| `status`, `outcome`                   | `RUNNING` with no outcome while it runs, then a pair from [section 2.1](#21-status-and-outcome)                                     |
| `createdAt`                           | When the run took the lease. Never rewritten                                                                                        |
| `startedAt`                           | The **last heartbeat**, because every renewal rewrites it. It is not the start time                                                 |
| `endedAt`, `durationMs`               | The finish time, and the length measured from the lease                                                                             |
| `trigger`, `triggeredByUserId`        | `CRON`, `GITHUB_ACTIONS` or `ADMIN`, and the admin who started it                                                                   |
| `environment`                         | The deployment that ran it                                                                                                          |
| `itemsProcessed`, `errorCount`        | The job's own counts, or the first known counter in the summary. Null means none, which is not zero                                 |
| `errorLog`                            | The error text or stack, cut at 8,000 characters                                                                                    |
| `result.reason`                       | Why the run stood down or failed, such as `lock-held`, `lease-expired` or `maintenance:<phase>`                                     |
| `result.summary`                      | What `summarize()` returned, or the whole result. Above 8,000 characters only a size marker is kept                                 |
| `result.checkpoint`                   | Where a paging job resumes                                                                                                          |
| `result.counters`                     | Six counters ([section 2.4](#24-correctness-counters))                                                                              |
| `result.tickId`, `result.httpStatus`  | The tick that dispatched the run, written when the run starts so that one that dies still names it, and the code the route answered |
| `result.holderRunId`                  | On a held row, the run that had the lease, when known                                                                               |
| `result.opsActionLogId`               | On a manual run, the audit entry it belongs to                                                                                      |
| `result.telemetry`, `result.failures` | Better Stack sends and rejections, and at most 50 `{entityId, reason, attempt}` entries                                             |
| `result.aborted`                      | `lease-lost`, when a run saw its lease taken over and stopped                                                                       |

The write is best effort: a failed write logs a warning and never changes the HTTP answer. To join a run to what it wrote, look for the Sentry tag `job_run_id` and `context.jobRunId` on a `SystemEvent`; events from the background workers also carry `deploy_context` and `deploy_id`. A retention job prunes run rows ([retention and alerting jobs](housekeeping-bounds.md)).

### 2.1 Status and outcome

Look for who makes each move. Only one row per job can be `RUNNING`.

```mermaid
stateDiagram-v2
  accTitle: Status moves of a run row
  accDescr: withCronLock opens a RUNNING row and finishes it as COMPLETED, FAILED or CANCELLED. The next run sweeps a stale RUNNING row to FAILED, and so does the retention job after six hours. A stand-down with no row gets a CANCELLED row from recordRouteRun.
  [*] --> RUNNING: withCronLock takes the lease
  [*] --> CANCELLED: recordRouteRun, stand-down with no lease
  [*] --> FAILED: background adapter, failure with no row
  RUNNING --> COMPLETED: recordJobFinish, success
  RUNNING --> FAILED: recordJobFinish, throw or failed rows
  RUNNING --> CANCELLED: recordJobFinish, job declined
  RUNNING --> FAILED: next run sweeps a stale lease
  RUNNING --> FAILED: retention job, no heartbeat 6 h
  COMPLETED --> FAILED: recordRouteRun applies the HTTP verdict
```

`recordRouteRun()` can also move a row the other way among the three finished statuses; the diagram shows the common case. `outcome` has eight values, and each maps to one status (`statusOfOutcome()` in `lib/cron/run-outcome.ts`).

| Outcome     | Status      | Written when                                                       | Counts as "ran" for freshness |
| ----------- | ----------- | ------------------------------------------------------------------ | ----------------------------- |
| `COMPLETED` | `COMPLETED` | The route answered 2xx other than 207                              | Yes                           |
| `ATTENTION` | `COMPLETED` | A 207 raised by the route's `needsAttention` flag, no item failing | Yes                           |
| `PARTIAL`   | `FAILED`    | Any other 207                                                      | Yes                           |
| `FAILED`    | `FAILED`    | 400 or above, a throw, or a lease swept from a dead run            | No                            |
| `HELD`      | `CANCELLED` | Another run held the lease                                         | No                            |
| `SKIPPED`   | `CANCELLED` | A configuration skip, or the job declined to run                   | No                            |
| `REFUSED`   | `CANCELLED` | Maintenance, an unreadable maintenance phase, or not production    | No                            |
| `PAUSED`    | `CANCELLED` | Reserved. Nothing writes it                                        | No                            |

A partial run is stored `FAILED`, while the health probe still counts it as having run. The ticker escalates it only if it also files the answer `failed`. A 207 whose header says `success`, on a target outside the ticker's 207 list, is filed `ok` and never escalates although the row reads `PARTIAL`, as for `sweep-stuck-webhook-events` with events still failing. A job that answers its own `success: true` but also returns `failed: 3` or a non-empty `errors` list can be stored `PARTIAL`, because the row follows the HTTP code.

### 2.2 What the job returns, and what is stored

| What happens in the run                        | Stored                                                                                            | HTTP and `X-Job-Outcome`           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Success with nothing flagged                   | `COMPLETED`                                                                                       | 200                                |
| Findings for a person, no item failed          | `ATTENTION`                                                                                       | 207                                |
| Some items failed                              | `PARTIAL`                                                                                         | 207, `partial_failure`             |
| `success` or `overallSuccess` false            | `FAILED`                                                                                          | 500 by default                     |
| `held` or `skipped` true                       | `SKIPPED`, reason `job-declined`                                                                  | 503, `held`                        |
| A `skipped` string ending " not configured"    | `SKIPPED`, reason the text ([section 4](#4-configuration-skips))                                  | 200                                |
| The job throws                                 | `FAILED`, reason the error name, one throttled Sentry error; no row if it throws before the lease | 500                                |
| The lease is held                              | `HELD`, reason `lock-held`, a zero-length row                                                     | 409, `held`                        |
| Maintenance or a non-production deploy         | `REFUSED`, a zero-length row                                                                      | 503 or 409, `held`                 |
| A fail-closed job cannot take a lease          | No row                                                                                            | 503, code `CRON_LOCK_UNAVAILABLE`  |
| Bad secret, `?limit=`, `?windowStart=` or date | No row                                                                                            | 401 or 400                         |
| The process is killed                          | `RUNNING` until swept or closed                                                                   | None; the ticker records a failure |
| The lease was taken over mid-run               | The taker's `FAILED` with `lease-expired`, plus `aborted`                                         | 207, `partial_failure`             |

A route may give its own `status()` mapping, which then decides both the code and the header: any code below 400, 207 included, sends `success`. What the ticker does with each answer is in [dispatch, section 5](02-cron-and-reconciliation-reference.md#5-what-each-answer-means).

### 2.3 Slug and lease name

The row's `jobName` differs from the registry slug for nine jobs (`jobNameFor()` in `lib/cron/schedule.ts`). Query run rows by the lease name.

| Slug                    | Lease name                      |
| ----------------------- | ------------------------------- |
| `abandoned-payments`    | `cleanup-abandoned-payments`    |
| `abandoned-org-top-ups` | `cleanup-abandoned-org-top-ups` |
| `appointment-reminders` | `send-appointment-reminders`    |
| `auth-tokens`           | `cleanup-auth-tokens`           |
| `reconcile-refunds`     | `reconcile-pending-refunds`     |
| `reconcile-sessions`    | `reconcile-orphaned-sessions`   |
| `reschedule-proposals`  | `expire-reschedule-proposals`   |
| `tds-return-draft`      | `tds-26q-draft-export`          |
| `tentative-occurrences` | `cleanup-tentative-occurrences` |

`abandoned-payments` runs three passes that each take the lease in turn, so one request can leave three rows.

### 2.4 Correctness counters

A nonzero counter is evidence, not a verdict: a `casMiss` means two writers raced and the conditional write kept the data valid. A counter raised by an `after()` task once the row is written is lost.

| Counter                 | Counts                                                                           |
| ----------------------- | -------------------------------------------------------------------------------- |
| `casMiss`               | A conditional update on a booking, payment, refund or payout row matched nothing |
| `serializationRetry`    | A Serializable transaction retried after a `40001` failure                       |
| `deadlockOrLockTimeout` | A retry for a deadlock or a lock timeout                                         |
| `poolTimeout`           | The run failed because the connection pool was exhausted                         |
| `leaseLost`             | The run found that another run had taken its lease                               |
| `leaseTakeover`         | The run swept a stale `RUNNING` row before it started                            |

A run that lost its lease writes no row of its own, so its counters are not stored. Look for `aborted` on the swept row.

## 3. The lease

The lease is a `RUNNING` row. The partial unique index `SystemJobExecution_running_jobName_key` allows one per job name, so the database refuses a second holder. Cron jobs use no Redis lock (`AGENTS.md`).

- **Length.** A job asks for 15 minutes by default, or 35 (`LONG_JOB_TTL_MS`). Every host grants at most 90 seconds (`effectiveLeaseTtlMs`) and renews every third of it, 30 seconds. A taker judges a run stale by its own lease length, so hosts that share a database must use the same one. Change the cap or the interval only while no job runs anywhere: stand the fleet down with the fleet switch, wait for every `RUNNING` row to finish, deploy every host, then resume.
- **Acquiring.** A fresh row refuses the caller with `CronLockHeldError`. A stale row is swept by a conditional write to `FAILED`, with "Lease expired (stale RUNNING row swept)", `reason: "lease-expired"` and `takenOverBy`, and the new run inserts its own row. Of two callers that race, the index admits one.
- **Failing closed or open.** A `closed` job refuses to run when the lease table cannot be used. Every job in `FINANCIAL_JOB_NAMES` is `closed`. An `open` job runs unlocked with a warning, except after a database connection or pool error, which refuses it too. The [job inventory](01-cron-jobs-reference.md) lists each job's mode; `alert-orphaned-payments`, `drain-webhook-outbox`, `ops-digest`, `support-sla-sweep` and `expire-onboarding-drafts` are among the open ones.
- **A killed run.** It leaves its row behind, which refuses new calls with 409 until 90 seconds after its last renewal. A scheduled slot five minutes or more later therefore takes it over. A row with no heartbeat for six hours is closed by the retention job even if no run comes.

### 3.1 A takeover, and the run that lost

Look for the point where the old run learns that it no longer owns the job.

```mermaid
sequenceDiagram
  accTitle: Stale lease takeover and lost lease abort
  accDescr: Run A takes the lease and stalls. Run B finds the row stale, sweeps it to FAILED and takes the lease. Run A's next renewal matches no row, so its signal aborts. It finishes the row in flight, stops, marks the swept row and answers 207.
  participant A as Run A
  participant P as Postgres
  participant B as Run B
  A->>P: insert RUNNING row (the lease)
  A->>A: stalls for more than 90 s
  B->>P: find a RUNNING row older than 90 s
  B->>P: sweep it to FAILED, takenOverBy B
  B->>P: insert its own RUNNING row
  A->>P: renew WHERE status is RUNNING
  P-->>A: no row matched
  A->>A: abort signal, finish the row in flight, stop
  A->>P: add aborted "lease-lost" to the swept row
  A-->>A: route answers 207 partial_failure
```

A finish write that matches no `RUNNING` row is handled the same way, which covers a takeover after the last renewal. The old run writes no finish and no checkpoint, so the new run keeps the last saved one, which may be one the old run saved earlier with `lease.saveCheckpoint()`. `withCronLock` throws `CronLeaseLostError`, so a direct caller also sees an incomplete run.

### Why a lost lease stops the run

**Decided** 7 December 2026 by the owner. **Enforced by** `startLeaseRenewal()` in `lib/cron/with-cron-lock.ts`, `untilAborted()` in `lib/cron/run-deadline.ts`, and `__tests__/maintenance/with-cron-lock.test.ts`, which requires every `FINANCIAL_JOB_NAMES` lock to hand its lease to the job. `maintenance-booking-remediation`, which takes one item a run, is the exception.

Before this, a run that lost its lease only logged and kept starting rows, so two workers drove one sweep. Each money and recovery job now treats the abort like a passed start deadline, or checks it between rows and before each gateway or vendor call. A row already in flight finishes, and its own conditional write (a claim, an attempt token or an owed marker) keeps the new run from repeating its effect.

Where a request is about to leave, the check sits at the send boundary. The payout rails read the signal just before each Razorpay or RazorpayX call, and `apiRequest` (`lib/payments/payouts/razorpay-payouts.ts`) reads it once more after its egress setup. A refused send leaves the row staged and unsent for the stuck payout job. A refused retry gives its attempt back by compare-and-set, so only a request that started spends the budget. A request already sent is never aborted.

| Considered                                | Why not                                                                          |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| Throw from the renewal timer              | A timer cannot throw into a running job; it would crash the process mid-row      |
| Read ownership from the database each row | One more round trip a row on a small pool; the row's own write already guards it |
| A fencing token on every money row        | A schema change on every money table                                             |
| Keep only logging                         | The overlap stays                                                                |

**Example.** A `reconcile-payment-status` run of 50 payments starts at 10:05 IST and its database stops answering renewals at row 20. At 10:20 IST the next run finds the row stale, sweeps it and takes the lease. The old run finishes row 20, stops before row 21, records `aborted: "lease-lost"` on its swept row and answers 207. Rows 1 to 20 stay done.

One limit remains. The `reconcile-ledgers` report save has no database fence, so one save already in flight can land after the new run resumes. The worst case is that some pages are scanned again; no money row changes.

**Look again when** a second host can run the fleet. Until one admission policy for two writing hosts and claim-reply compatibility across releases are settled, only one host dispatches, and the ticker and the app must deploy together.

## 4. Configuration skips

A job that cannot run because a setting is absent returns a `skipped` string ending " not configured" (`ConfigSkip`, `lib/cron/config-skip.ts`). The route stores it as `SKIPPED`, so it never counts as a success. It only logs, and never reaches Sentry. The health probe counts it as proof that the job was reached, and can page on it ([monitoring](08-monitoring-and-tracing-failures.md)).

| Job                                                                                | Skips when                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `heal-consumer-invoices`, `gst-outward-register-export`, `settle-invoice-accruals` | `PLATFORM_GSTIN` is unset                                                |
| `irp-uploader`                                                                     | `PLATFORM_GSTIN` or a `CLEARTAX_*` setting is unset; rows stay `PENDING` |
| `reconcile-gateway-settlements`                                                    | The Razorpay keys are unset                                              |
| `novu-step-failure-probe`                                                          | `NOVU_PRODUCTION_KEY` is unset                                           |
| `reconcile-digital-product-storage`                                                | `R2_DIGITAL_PRODUCTS_BUCKET` is unset                                    |
| `sentry-ingest-canary`                                                             | `SENTRY_STATS_TOKEN` is unset                                            |

A `PLATFORM_GSTIN` that is set but malformed, or from another state, is not a skip: `platformSupplierForJob()` throws, so the run fails and reaches Sentry. `heal-consumer-invoices` and `gst-outward-register-export` throw before the lease, so they leave no run row. `generate-subscription-invoices` also stands down while unregistered and logs it, but returns a numeric `skipped`, so its row reads `COMPLETED`.

## 5. Time limits

None of these limits cancels work already in progress.

| Limit                | Value                                             | Effect                                                       |
| -------------------- | ------------------------------------------------- | ------------------------------------------------------------ |
| Ticker request abort | 15 to 24 s, set per target                        | The ticker files a failure; the job keeps running            |
| Function ceiling     | About 26 s                                        | The platform may kill the process, leaving a `RUNNING` row   |
| Start deadline       | 16 s from the request (`SWEEP_START_DEADLINE_MS`) | The job starts no new row; a row in flight finishes          |
| Referral jobs        | 12 s (`lib/referrals/vesting.ts`)                 | The same                                                     |
| Background function  | 15 minutes                                        | The Stream lifecycle jobs and `transfer-recordings` run here |

A job with several passes can give each pass a share of the budget, so that one slow pass does not starve the next: `expire-stale-requests` (`ARM_STOPS_AT`), `cleanup-abandoned-payments` and the document sweep do. `reconcile-payment-status` and `reconcile-refunds` are not handed the request's start time, so their deadline counts from the job's own start and leaves out a cold boot. A job without a start deadline is bounded by its slice and the abort.

## 6. What a run reports

A job reports failures once for each run, never once for each row, because one broken query over a thousand rows would spend the whole error quota. Collect them with `createRunFailureReporter()` (`lib/observability/run-failures.ts`), which also adds them to the run row, or raise a once-per-id-set finding with `reportStandingFinding()`. A per-row `Sentry.captureException`, or `recordSystemError` without `skipSentry` inside a loop, is a defect. An error a job throws is captured by the route, at most once an hour per instance, keyed `cron:<job>`. What else reaches Sentry is set by the [noise policy](../observability/00-system-design.md#sentry-noise-policy-escalations-only).

## 7. Manual runs

`POST /api/admin/system-jobs/run` (surface `systemJobs.manage`) runs any registry job. It takes the slug, a reason and, for a job that can refund, pay or cancel for people, a sign-in from the last 15 minutes plus the typed word (`MANUAL_RUN_WORDS` in `lib/backoffice/manual-run-words.ts`). Those two are refused with 403 `REAUTH_REQUIRED` or 400 `CONFIRM_WORD_REQUIRED` before anything is queued. The words are listed in [admin money doors](../finance/70-operations/02-admin-money-doors.md#jobs-run-by-hand). `CLEANUP_JOB_BUILDERS` is the only job list, and any other id answers 400.

| Rule                                                                                 | Enforcer                                               |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| A financial job is refused in `DEGRADED`, every job in `OFFLINE`                     | The door, with `FINANCIAL_JOB_NAMES`                   |
| Off production every job is refused before it starts (409 `JOB_RUN_PRODUCTION_ONLY`) | `jobsMayRunHere()` on this door and on the secret door |
| A manual run is the same run as a ticker run, with the ticker's `?limit=`            | The registry handler's `invoke`, in the same process   |
| A windowed job repeats its latest due window; with none yet, 409 `NO_DUE_WINDOW`     | `latestWindowStart()`                                  |
| The row records `ADMIN`, the admin and the audit entry                               | The run context opened by the door                     |

The audit entry's status follows the outcome the run row recorded (`X-Run-Outcome`): `COMPLETED` and `ATTENTION` become `SUCCEEDED`, a background dispatch is `ACCEPTED`, and the rest keep their names. A background job is dispatched only on production (`BACKGROUND_DISPATCH_PRODUCTION_ONLY` elsewhere) and is told which admin started it. An admin who starts `create-payout-batch` becomes the creator of the payouts it mints, which matters for [maker and checker](../finance/40-payouts/05-org-payouts-and-clawbacks.md). A scheduled run carries no person and mints as `SYSTEM_CRON`.

### Why a long admin run is a stored request

**Decided** 1 November 2026 by the owner. **Enforced by** `admitRunRequest()` in the run route, the unique index on `(job, idempotencyKey)`, `admin_run_request_one_open_key` (one `REQUESTED` or `CLAIMED` row per job) and the `admin_run_request_state` check constraint.

`create-payout-batch` and `process-payouts` call the gateway once a row and would pass the edge timeout, so a manual run of either answers 202 and runs afterwards. An acknowledgement that exists only in an `after()` callback is lost if the instance stops. The route therefore commits an `AdminRunRequest` and its audit row in one transaction before the 202, then dispatches. A retry of the same click reuses its key and returns the same request. A new click while one is open returns the open one.

Look for the claim: every execution passes through `CLAIMED`, and each settling write names the attempt it belongs to.

```mermaid
stateDiagram-v2
  accTitle: Admin run request states
  accDescr: The route writes REQUESTED. A claim moves it to CLAIMED. A run that reached the job ends DONE or FAILED. A stand-down returns to REQUESTED until three attempts are spent. A claim older than 15 minutes is claimed again.
  [*] --> REQUESTED: route commits the row, answers 202
  REQUESTED --> CLAIMED: after() callback, or drain after 2 min
  CLAIMED --> DONE: completed, attention or partial
  CLAIMED --> FAILED: run failed, or attempts spent
  CLAIMED --> REQUESTED: stand-down or no outcome
  CLAIMED --> CLAIMED: drain reclaims after 15 min
```

- A claim is a conditional update on the status and the attempt count, committed before the job runs, with no transaction held across the run. The settling write matches `CLAIMED` and its own attempt, so a stale claimant writes nothing.
- The run keeps the original admin and the window fixed at admission, so a late attempt repeats the same slice for the same payout maker.
- The transaction that settles the request also moves its audit row to the run's status. A partial run keeps `Run partial (HTTP 207)` in `lastError`, so the console never shows it as a clean finish.
- `drain-admin-run-requests` (hourly, at minute 40) takes two requests a run that were unclaimed for 2 minutes or claimed for 15. A stale claim whose run already finished settles from that run without running again.
- A request gets at most three attempts. A crash after the job's writes but before settling can run one more slice; the job's lease, conditional writes and gateway keys make that safe, not the request id. A failed money run is not retried automatically.
- System health shows the last ten requests and polls while one is open. Settled rows are pruned after 30 days.

| Considered                               | Why not                                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------------------- |
| Only an `ACCEPTED` audit row             | It shows a lost run, but nothing retries it                                             |
| Ticker pickup with no immediate dispatch | Every manual run would wait up to an hour                                               |
| Run inside the request                   | A gateway call per payout passes the edge timeout                                       |
| A drain every 5 to 30 minutes            | Every such schedule puts some tick at 12 targets; only hourly offsets 40, 45 and 50 fit |

**Example.** Priya Brown, the seeded admin, clicks Run now on `create-payout-batch` on Tuesday 12 January 2027 at 09:00 IST. The route stores the request with the window that opened at 01:30 IST that morning and answers 202. The instance dies before claiming it. At 09:10 IST (03:40 UTC) the drain claims it and runs the job as Priya for that same window.

**Look again when** the ticker's cap or offsets change and a faster drain fits.

## Where in code

- `lib/cron/with-cron-lock.ts`: `withCronLock`, `startLeaseRenewal`, `effectiveLeaseTtlMs`, `readJobCheckpoint`
- `lib/cron/cleanup-route.ts`: `cleanupRoute`, `statusFor`; `lib/cron/job-outcome.ts`: `jobOutcome`
- `lib/cron/run-outcome.ts`, `lib/cron/run-record.ts`, `lib/cron/run-context.ts`, `lib/cron/run-counters.ts`
- `lib/cron/run-telemetry.ts`, `lib/cron/run-deadline.ts`, `lib/cron/cron-lock-errors.ts`, `lib/cron/config-skip.ts`
- `lib/cron/admin-run-requests.ts`, `app/api/admin/system-jobs/run/route.ts`
- `app/api/staff/system-jobs/requests/route.ts`, `app/api/staff/system-jobs/executions/route.ts`
- `prisma/schema.prisma`: `SystemJobExecution`, `AdminRunRequest`, `JobTrigger`, `RunOutcome`
- `prisma/migrations/0_baseline_11_platform_guards/migration.sql`: the two indexes and the check constraint

## Deprecated & Superseded Approaches

- **A renewer that only logged** a lost lease while the job kept going. The signal now aborts.
- **A 202 from an unstored `after()` callback**, with the audit row written after the run. A committed request row comes first.
- **A Redis cron lock**, and `result.outcome` or `result.environment` as JSON keys. The lease is a Postgres row, and both are columns.
- **The admin door calling the app over HTTP with the cron secret**, recording a manual run as `cron`, and three hand-kept job lists. The door calls the handler in-process.
- **One Sentry capture per failing row.**
- **Background functions that threw on failure**, which bought Netlify's automatic retries. `runBackgroundWorker()` records and logs instead.
