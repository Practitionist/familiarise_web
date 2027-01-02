---
title: Monitoring job runs and tracing a failure to a user
type: explanation
band: maintenance
audience: whoever is told that a job failed or did not run
status: live
last-reviewed: 2026-12-24
---

# Monitoring job runs and tracing a failure to a user

A job failed or did not run. This page says who is affected, what to read and what to do. It does not repeat which detector sees which failure: that is [how we know a job did not run](../start-here/08-how-we-know-a-job-did-not-run.md). There is no Prometheus or Grafana. The evidence is the run rows in Postgres, the back office, Sentry and Better Stack.

## 1. Start from the signal

| Signal                                          | What it means                                               | Look first at                                                                      |
| ----------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Ticker heartbeat or `cron-tick` check-in missed | The clock stopped or was switched off                       | [The fleet switch](#reading-pausing-and-resuming), then the newest `cron-tick` row |
| `Ticker telemetry stale`                        | No tick summary for 15 minutes, or ingest refused           | The ticker, then the Better Stack source token and allowance                       |
| `/api/health/jobs` answers 503                  | A job is overdue, a setting is missing or a release is held | `reasons` in the body, then `overdue`                                              |
| Sentry issue for one job target                 | No completed run or idle skip for three of its cadences     | The job's run rows                                                                 |
| Sentry "`<job>`: N row(s) failing in a new way" | Some rows, failing in a way not yet reported                | The ids in the event                                                               |
| Better Stack `Backlog: <gauge>` alert           | The oldest item of a queue is past its limit                | The Stuck tab of System health                                                     |
| The daily digest lists an item                  | A standing problem that pages nobody                        | The section it is listed under                                                     |
| Digest heartbeat `/fail`                        | The digest email was refused or held                        | `EMAIL_DELIVERY_MODE` and the own-domain recipient                                 |

## 2. The whole job, some users, or one row

Look for which of three things the evidence says, because each leads to a different place.

```mermaid
flowchart TB
  accTitle: Is it the whole job, some users or one row
  accDescr: A failed run or a failure streak points at the whole job. A partial run points at specific rows. A healthy run beside an ageing marker points at one poison row. Specific rows are followed in the entity trace and the whole job in its run rows and figures.
  S["A failed signal"] --> Q{"What failed?"}
  Q -->|"run failed, 500,<br/>or a streak"| G["Whole job:<br/>setting, vendor or code"]
  Q -->|"207, partial"| U["Specific rows"]
  Q -->|"run succeeded, a marker<br/>keeps ageing"| P["One poison row"]
  G --> Log["errorLog, Sentry,<br/>run figures"]
  U --> Trace["Entity trace"]
  P --> Trace
```

A run that failed outright answers 500, and one that declined to run answers 503. A partial run, or a run that flagged a row for a person, answers 207. A run that both failed and flagged a row answers 500. The [dispatch page](02-cron-and-reconciliation-reference.md#5-what-each-answer-means) has every code.

## 3. Read the evidence

**The run row.** An attempt that takes the lease, or stands down, is one `SystemJobExecution` row. A refused request, a lease that cannot be taken and a throw before the lease leave none, as with a malformed or other-state `PLATFORM_GSTIN` on `heal-consumer-invoices` and `gst-outward-register-export`. The row holds `status`, `outcome`, `itemsProcessed`, `errorCount`, `errorLog`, `durationMs` and a `result` object. Jobs that collect failures item by item list them in `result.failures`, at most 50 `{ entityId, reason, attempt }` for each run, and count the rest in `failuresOverflow`. Sentry events from a run carry the tag `job_run_id`, which is the row's id. A `cron-tick` row with no `finishedAt` in its result is a tick whose finish was not recorded. The health probe and the failure-streak read count only the serving environment's rows, so a dev completion never resets production's streak.

The `PAYOUT` `SystemEvent` from `handle-stuck-payouts` has no `correlationId` and no payout id field, so find the payout through the run row or the payout table.

**Logs.** Each `SystemEvent` is also sent to Better Stack when telemetry is configured, and the row stays the record. Refused log requests are counted on the run row as `result.telemetry` and never reach Sentry.

**System health** (`/dashboard/admin/system-jobs`). The job tabs need the `systemJobs.manage` permission.

| Tab      | What it shows                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------- |
| Problems | Jobs that are failing or missed                                                                   |
| Stuck    | Fourteen queues of stuck work, oldest first, with an action on some rows                          |
| Outages  | Declared platform incidents                                                                       |
| All jobs | Every job with its runs over 7 days: p50 and p95 duration, idle skips, missed windows, Run it now |

The fourteen Stuck queues are refunds we owe, refunds Razorpay has not finished, paid bookings that did not finish, wallet money that did not arrive, payments with no booking, refunds that did not go by themselves, payments of which only part went back, refunded bookings that are still on, payouts that have not arrived, late-invoice notices, disputes that need our evidence, gateway messages we could not use, emails, and in-app notices. To add one, add an entry to `SOURCES` (`lib/backoffice/needs-attention.ts`) with its stuck query, a limit and a link to where the row is put right. The limit comes from `PENDING_AGE_LIMITS_MS`, or from `UNGAUGED_LIMITS_MS` for a queue only an operator clears.

**Entity trace** (`/dashboard/<tree>/trace`). One timeline for one booking or payment across the money, booking, support and audit tables. Staff and admins who can read payments may use it; a staff trace leaves out system events.

**One item across runs.** The history of a single payout, trial or booking is a read-only query over the run rows still kept.

```sql
SELECT s."startedAt", s."jobName", f->>'reason' AS reason, f->>'attempt' AS attempt
FROM "SystemJobExecution" s
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.result->'failures', '[]'::jsonb)) AS f
WHERE f->>'entityId' = '<id>'
ORDER BY s."startedAt";
```

The query answers what happened on each try. The row of the thing itself is the truth about its current state.

**The queue gauges.** Each tick sends how many seconds the oldest item of each of sixteen queues is past its due point, and the probe publishes the same figures as `backlog`.

| Gauges                                                                      | Limit                                | Who is told                    |
| --------------------------------------------------------------------------- | ------------------------------------ | ------------------------------ |
| `refundsOwed`, `webhookEvents`, `emailRetries`, `notificationRetries`       | 1 h                                  | Better Stack `Backlog:` alert  |
| `payoutsStuck`, `dunningNotices`                                            | 4 h, 26 h                            | The same                       |
| `disputesDue`, `parkedCaptures`                                             | At once; a dispute is due 48 h early | The same                       |
| `chatMarks`, `chatDirty`                                                    | 3 h                                  | The daily digest and the probe |
| `unpaidTrialHolds`, `rescheduleProposals`, `checkoutHolds`, `staleRequests` | 1 h                                  | The daily digest and the probe |
| `accessRevocations`, `sessionOutcomes`                                      | 2 h                                  | The daily digest and the probe |

The gauges are published beside the probe's verdict and never change its status. A gauge that could not be read is listed as not read, never as zero. When the whole sample fails, the tick summary says `pendingAgesUnknown`. The limits are `PENDING_AGE_LIMITS_MS` in `lib/cron/pending-ages.ts`, and creating the alerts is an [owner step](../maintenance/00-betterstack-setup.md#owner-step-the-oldest-pending-age-alerts).

**Example.** Hannah's ₹1,600.00 (160,000 paise) payout has sat in `PROCESSING` since Monday 11 January 2027. The gateway does not know its id, so `reconcile-payout-status` holds it and lists `payout.status-read-held` with the payout's id in `result.failures`. Other payouts in the same run settle, so this is one row and not the whole job. The query above shows each try; the payout row and the trace show where it stands now.

## 4. Fix it and check it

1. **Fix the cause:** a setting, a vendor, a row or the code.
2. **Run the job once** if it should not wait for its next slot, from the All jobs tab or with `POST /api/cleanup/<registry-key>` and the `CRON_SECRET` bearer ([manual runs](03-job-machinery-catalog.md#why-a-long-admin-run-is-a-stored-request)). Only the production deploy runs jobs.
3. **Verify on the run row,** not on the HTTP answer: `status` is `COMPLETED`, the counters are what you expect, and the business row has moved.
4. **Find the work the run left.** Job by job it is on [worker recovery](04-worker-recovery.md), and parked messages are on [outboxes](05-outboxes-and-owed-work.md#where-a-parked-row-is-put-right).

## 5. What counts as ready

Source code, merged code, deployed code and verified effects are different states. Do not call a job or a fix ready on the evidence of an earlier one.

| Gate                | Evidence                                                       | Not enough                              |
| ------------------- | -------------------------------------------------------------- | --------------------------------------- |
| Source              | Domain tests, typecheck and a review of the failure paths      | A test of the edited happy path         |
| Schema              | The reviewed migration applied and read back                   | A generated Prisma client               |
| Deployment          | The host's published commit and runtime settings               | A merged `dev` commit or a preview      |
| Automatic execution | Completed production runs under the clock that owns the job    | A cron expression, a heartbeat or a 202 |
| Business recovery   | Real effects, and owed work that survives a failure            | A no-op success or counters alone       |
| Human notification  | A controlled absence alert received by a person, then restored | Routing settings                        |
| Capacity            | Arrival rate, backlog age and recovery speed within limits     | A row limit or a timeout                |
| Disaster recovery   | Restored data reconciled, and a tested host failback           | A backup toggle or a second build       |

The ticker's missed-run email was [proven end to end](../maintenance/00-betterstack-setup.md#recorded-end-to-end-verification) on 26 October 2026. That proves the clock's alert, not any job's completion. Keep dated receipts in the tracker, without customer data. A disabled Sentry cron monitor rejects check-ins, and Sentry's free plan allows [one active cron monitor](https://www.sentry.help/en/articles/13963931-how-do-i-can-i-get-more-crons-on-a-developer-plan).

## 6. Why the detectors work this way

### Why freshness budgets come from the schedule

**Decided** 2 November 2026. **Enforced by** `OPERATIONAL_COMPLETION_REQUIREMENTS` in `lib/cron/operational-health.ts`, computed from `TARGETS`, and `checkJobCoverage()`, which `npm run build` runs.

A list written by hand missed fourteen jobs that had stopped for weeks. Now each target's budget is the longest gap between its slots, plus one missed slot (at most six hours), plus 30 minutes. Every new target pages by default. Thirteen housekeeping jobs (`WATCHED_TARGETS`) are only `watched`: red in the console, never a 503.

| Considered                                | Why not                                     |
| ----------------------------------------- | ------------------------------------------- |
| A hand-kept list of completion targets    | It drifts on every rename and new job       |
| "Two slots plus a tick" for unlisted jobs | A second rule that disagreed with the first |

**Example.** `cleanup-auth-tokens` runs daily at 03:00 UTC (08:30 IST), so its budget is 30.5 hours. If Wednesday's run leaves no row, the probe answers 503 from about 15:00 IST that day.

**A new job starts pending.** Until a first run ends, it is `pending` until one budget after the first tick that listed it, then it pages (`lib/cron/new-jobs.ts`). Counting from the current release instead would extend the grace at every release.

**Look again when** a job's healthy run can leave no evidence. Only then is a per-job override allowed, with its reason.

### Why a daily digest and release lag

**Decided** 2 November 2026. **Enforced by** the `ops-digest` target and `readDigestVerdicts()` in `app/api/health/jobs/route.ts`.

Every alert fired on a failed run, and silences remained: a skip for a missing setting, mail held on purpose, a muted monitor, and a fix that sat on `dev` while production ran old code. The digest is sent every day at 03:50 UTC (09:20 IST), so a missing email is itself a signal, and its Better Stack heartbeat is pinged as a success only after the send succeeds. It lists overdue and idle-only jobs, standing configuration skips with their age, held and dead-lettered messages, queue ages, paused monitors and usage against vendor allowances. It never reports to Sentry and never repairs anything. A paused Better Stack Telemetry alert is not visible to it.

The digest also compares the running build with `dev`. A release is held, and the probe answers 503 `RELEASE_LAG_OVERDUE`, when an unreleased change to the schedule or the registry is over 3 days old, or any unreleased commit is over 7 days old. GitHub's comparison lists at most 250 commits and 300 files. A cut commit list counts as overdue and a full file list as touching every watched area, so truncation never hides a lag. A missing token or build id shows "unknown" and never pages. After shipping, run `ops-digest` once to clear the 503.

A missing required setting pages faster than the digest. Once live Razorpay keys exist, a paging job whose newest run is an unexpected configuration skip turns the probe to 503 `STANDING_CONFIG_SKIP`. While `PLATFORM_GSTIN` is unset, the GST skips are expected.

| Considered                                  | Why not                                                              |
| ------------------------------------------- | -------------------------------------------------------------------- |
| A watchdog on GitHub Actions                | It stopped with the jobs it watched when the budget ran out          |
| Judge release lag by the build's age alone  | It cannot tell "nothing to release" from "release held"              |
| Page every configuration skip before launch | GST settings are unset on purpose until registration                 |
| A separate read-only secret for the probe   | Jobs are idempotent and guarded, and one secret is simpler to rotate |

**Example.** A fix to `lib/cron/schedule.ts` merges to `dev` on Monday and no release follows. On Friday morning the digest finds it over 3 days old, and the probe turns 503.

**Look again when** a monitor's stored `CRON_SECRET` may have leaked; rotate it, and reconsider a probe secret.

### Why a re-driven row pages once per failure

**Decided** 7 December 2026 by the owner, and extended to the refund sweeps on 8 December. **Enforced by** `reportNewRowFailures()` in `lib/observability/row-failures.ts`, the stored `WebhookEvent.error`, and `applyErrorBudget()` in `sentry.shared.config.ts`.

A sweep drives the same broken row again on every run, and the free Sentry plan stores 5,000 errors a month. So a row pages its first failure and each new kind of failure, once. A kind is the error text without ids and numbers, keeping an HTTP status, so a 503 followed by a 401 is two kinds. A run sends one message for all of its new failures and counts `newFailures` and `repeatFailures` on its row. Behind this, each process drops a repeat of the same kind within the hour and sends at most 10 non-fatal errors an hour.

- **Webhook events** remember in the row's own `error`. An attempt under way marks it `in flight after:`, so a worker that dies does not lose what was already reported.
- **Refund sweeps** (`retry-auto-refunds`, `reconcile-payment-status`) keep one `SystemEvent` finding for each row and kind. It is claimed, sent outside any transaction, and marked sent only when Sentry accepts it. A refused page is retried by the next run. An unanswered one keeps a 5-minute claim and the same event id. A sent finding is remembered for 30 days. The idle probes count an unsent page as work, so the job still runs to send it.
- **A blocked double booking** records one finding for each appointment, and a re-drive finds it and sends nothing.

| Considered                           | Why not                                                               |
| ------------------------------------ | --------------------------------------------------------------------- |
| Send inside the claiming transaction | A network call under a lock, and a refused send still commits as sent |
| Treat a timeout as a refusal         | A late success then makes a second event                              |
| Trust `Sentry.flush` as delivery     | It reports only that the queue drained, even after a rejection        |
| A "reported at" column               | A schema change for a reporting concern                               |
| A Redis key for each event           | Redis holds rate limits and edge state, and is often what is down     |
| Never page on a re-drive             | A first failure met only by the sweeper would be lost                 |

**Example.** An `order.paid` event names an order that no row holds. It pages once on delivery. The sweep drives it every 15 minutes for 168 hours, which could once cost 672 events and now costs one, then stamps it `gave up:`. A quiet Sentry with a rising `repeatFailures` still means a row to fix.

**Look again when** the Sentry allowance stops being the constraint.

### Why per-item history is not a Postgres table

**Decided** 1 November 2026 by the owner. **Enforced by** there being no such table: current state stays on the business row, updated in place, and each run keeps at most 50 failures in `result.failures`.

A table with a row for every item of every run grows without bound, at about 91,000 runs a month, and invites a data warehouse. Sending item history to logs instead is (planned): one batched request for each run, with ids and reasons only, to Better Stack, where retention is a limit by construction. An id can still be traced to a person, so those events are pseudonymous personal data and need a processor review first ([ownership](../observability/01-ownership-sentry-betterstack.md)).

| Considered                   | Why not                                                              |
| ---------------------------- | -------------------------------------------------------------------- |
| A `SystemJobRunItem` table   | Unbounded growth, a schema change and writes in about 40 job modules |
| OpenTelemetry spans per item | Span sampling can drop exactly the rare rows that matter             |
| A data warehouse             | Postgres with retention is enough; add a read replica first          |

**Example.** Hannah's payout above needs no new table: `result.failures` holds each try for as long as the run rows are kept.

**Look again when** support must answer "what happened to this payment" from further back than the run rows go.

## 7. The pre-launch pause

### Why the production job fleet was paused before launch

**Decided** 6 November 2026 by the owner, and applied from 5 November 2026 at 22:41 UTC (6 November, 04:11 IST). **Enforced by** the Upstash key `ops:active_cron_platform`, which `netlify/functions/cron-tick.mts` reads on every tick.

The production database then held seeded and QA data only, so the ticker processed made-up rows while its calls counted against the function invocation allowance. It accounted for about 57,000 invocations a month, and two monitors polling `/api/health/jobs` for about 17,000 more (billing: value kept in Notion, Familiarise / Finance and Pricing / Vendors & Spend). The saving is partial: the scheduled function still fires to read the key, and deploy previews make their own calls.

While the key says `paused-prelaunch` (or anything but `netlify`), no job runs on schedule, including retention, token cleanup and the Sentry canary. Jobs can still be run by hand. Most of the backlog drains in bounded slices after resuming, but some items need a person, for example refund obligations that `expire-stale-requests` leaves behind.

| Considered                    | Why not                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| Keep the jobs running         | Invocations spent on mock data, and nobody acts on the findings yet                       |
| Remove the schedule in code   | A deploy each way, when a switch already exists                                           |
| Slow the ticker to 15 minutes | Saves only about 18,000 invocations and changes the slot width and every freshness budget |
| A new environment flag        | A second switch for the same thing                                                        |

**Example.** While paused, a tick at 10:00 IST reads `paused-prelaunch` and returns before claiming its slot, so it writes no `cron-tick` row and pings no heartbeat.

**Since then.** On 24 December 2026 the fleet was running again: `/api/health` showed a job completing every five minutes, and the ticker heartbeat, the digest heartbeat and the fleet probe at Better Stack were up. Pause it again the same way, for example around a database cutover.

### Reading, pausing and resuming

**Read the present state; never assume it.** The decision above records what was done, not what is set today. An unreadable or absent key runs the fleet, because a Redis outage must never stop production silently. So silence does not prove a pause, and a paused key does not prove that no tick ran.

| To learn                     | Do this                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| What the switch holds        | `GET /api/admin/system-jobs/fleet-switch` (admin session): `value` and `netlifyTickerRuns`       |
| Whether jobs are completing  | `GET /api/health`: `cron.lastRunAt` and `cron.stale` (over 45 minutes). A hand run also moves it |
| What ran, and when           | The newest `SystemJobExecution` rows; `jobName = 'cron-tick'` is the clock                       |
| The key when the app is down | Read it in Upstash                                                                               |

**To pause,** send `POST /api/admin/system-jobs/fleet-switch` with `{"platform":"paused-prelaunch","reason":"..."}`. The reason is at least 5 characters. The route works only on the production deploy and writes an `OpsActionLog` row. Then pause the monitors that would page on the silence: the ticker, digest and canary heartbeats and the fleet probe at Better Stack, the `cron-tick` cron monitor and the probe's uptime detector at Sentry, and the backlog and telemetry-stale alerts. The site monitors on the homepage and `/api/health` stay on.

**To resume,** send `{"platform":"netlify","reason":"..."}` the same way, or delete the key in Upstash (`DEL ops:active_cron_platform`) when the app is down. Confirm that a new production `cron-tick` row appears within five minutes. Then **unpause every monitor you paused**, in the order and with the evidence in the [go-live alerting runbook](../observability/03-go-live-alerting-runbook.md). A heartbeat that was never pinged stays Pending and pages for nothing. Run by hand any weekly or quarterly job the probe lists as overdue, run `ops-digest` once, and read the Backlog tab and that digest.

## Not built

- The full operations console: its panels, their queries and the order to build them ([issue 2424](https://github.com/Practitionist/familiarise_web/issues/2424)). The detailed specification is section 5 of [the old job machinery catalog](https://github.com/Practitionist/familiarise_web/blob/de8b5b331/docs/jobs/03-job-machinery-catalog.md#5-dashboard-spec).
- Retry buttons for payouts in the Backlog tab (planned).
- Batched per-item events to Better Stack, and a link to them from the trace (planned).
- Charts beyond a job's run figures on System health (planned). Every run is a row, so a query answers until then.

## Where in code

- `lib/cron/operational-health.ts`, `lib/cron/job-coverage.ts`, `lib/cron/pending-ages.ts`, `lib/cron/scheduling-ages.ts`, `app/api/health/jobs/route.ts`
- `lib/backoffice/job-run-metrics.ts`, `lib/backoffice/needs-attention.ts`, `lib/backoffice/entity-trace.ts`
- `lib/observability/ops-digest.ts`, `release-lag.ts`, `row-failures.ts`, `batch-kinds.ts`, `standing-finding.ts`, `run-failures.ts`, `betterstack-telemetry.ts`
- `lib/payments/core/razorpay-key-mode.ts`, `lib/cron/fleet-switch.ts`, `app/api/admin/system-jobs/fleet-switch/route.ts`

## Deprecated & Superseded Approaches

- **A hand-kept completion list,** with money jobs held back as "watched" until seven clean days. Budgets come from the schedule.
- **`cron-heartbeat.yml` as the fleet's dead-man's switch.** It now watches only the workflows that Actions schedules.
- **A configuration skip that paged only after seven days.** It pages on the first unexpected skip once the keys are live.
- **One Sentry event for every re-drive,** and a claim that sent the page inside its transaction.
- **A `SystemJobRunItem` table** for per-item history. Do not create it.
- **A freshness reading that folded partial runs and idle skips into "completed".** The probe publishes each kind apart.
- **A `SystemEvent` table that nobody watched** as the whole of monitoring.
- **A single "ready" percentage,** a healthy shared heartbeat, a passing mock suite or a merged pull request taken as readiness.
- **Unpausing every monitor in one step** at launch. Follow the runbook's order.
