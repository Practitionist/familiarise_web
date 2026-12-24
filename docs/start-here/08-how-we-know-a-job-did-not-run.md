---
title: How we know a job did not run
type: explanation
band: start-here
audience: sde1
status: live
last-reviewed: 2026-12-24
---

# How we know a job did not run

A job that fails raises an error. A job that never starts raises nothing. This page explains how the platform notices scheduled work that stopped, which signal answers which question, and how to re-check it yourself.

## 1. Why absence needs its own detectors

In October 2026 fourteen housekeeping, compliance and money jobs stopped for weeks and nothing alerted. They ran only on GitHub Actions, the Actions budget ran out, and GitHub refused to start them, so no run failed. The watchdog that should have noticed ran on the same scheduler.

Two rules follow. Every job now runs on the five-minute Netlify ticker, and each detector watches from outside the thing it watches. A detector that shares a failure with its target does not count.

## 2. Failure classes

Different failures need different detectors, and no single tool sees all of them.

| Class                               | Example                                            | Who sees it                                                                 |
| ----------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------- |
| The app or a dependency is down     | Homepage times out, database unreachable           | Better Stack HTTP monitors on the homepage and `/api/health`                |
| The ticker is dead                  | The scheduled function stops firing                | The tick heartbeat (Better Stack) and the `cron-tick` cron monitor (Sentry) |
| A job did not run inside its budget | The October stall                                  | `/api/health/jobs`, watched by Better Stack and by Sentry                   |
| A job ran and failed                | A thrown error, a partial run                      | Sentry for repeated failures, run rows, the tick summary                    |
| A job ran but was parked on purpose | `PLATFORM_GSTIN` unset, mail held before launch    | The daily digest, which lists standing skips with their age                 |
| The signal pipeline is down         | Sentry quota spent, Better Stack ingest refused    | The daily ingest canary, the digest, a telemetry-stale alert                |
| Merged but not live                 | A fix sits on `dev` while production runs old code | Release lag, computed by the digest and read by the probe                   |

## 3. Who watches whom

The app pushes pings out and the vendors pull from the app. A push can only be missed, which is what a heartbeat detects. A pull can only fail, which is what an HTTP monitor detects.

```mermaid
flowchart LR
  accTitle: Who watches whom
  accDescr: The ticker and the jobs run in the app and write run rows. The probe reads those rows. Better Stack and Sentry poll the probe and the health route, and receive pings from the ticker, the digest and the canary. Alerts reach the owner's inbox.
  Ticker["Netlify ticker"]
  Rows[("Run rows")]
  Probe["/api/health/jobs"]
  Health["/api/health"]
  Digest["Daily digest,<br/>ingest canary"]
  Actions["cron-heartbeat.yml"]
  BS["Better Stack"]
  Sentry["Sentry"]
  Inbox["Owner inbox"]
  Ticker -->|"jobs write"| Rows
  Rows --> Probe
  Ticker -->|"ping, check-in"| BS
  Ticker --> Sentry
  Digest -->|"ping, email"| BS
  Actions -->|"ping"| BS
  BS -->|"polls"| Probe
  BS -->|"polls"| Health
  Sentry -->|"polls"| Probe
  BS --> Inbox
  Sentry --> Inbox
  Digest --> Inbox
```

The probe is the one place where the facts in the database (the run rows) become an HTTP status that a vendor can alert on. It reads; it never runs or repairs a job.

## 4. The detector matrix

Read the last column as carefully as the others. The live monitor list, with vendor ids, periods and grace windows, is dated evidence in [Observability system design](../observability/00-system-design.md#live-monitor-inventory-2026-11-05).

| Question                                   | Signal                                   | Watched by                                | Not covered                                                                                     |
| ------------------------------------------ | ---------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Is the site up?                            | Homepage and `/api/health`               | Better Stack                              | A correct response says nothing about whether any job ran                                       |
| Is the database reachable?                 | `/api/health`, public, cached 30 s       | Better Stack                              | Only an unreachable database answers 503; a Redis fault or a stale `cron` field stays 200       |
| Is the ticker alive?                       | Heartbeat ping and cron check-in         | Better Stack and Sentry                   | It proves the ticker fired, not that any job ran                                                |
| Did every job run in time?                 | `/api/health/jobs`, bearer `CRON_SECRET` | Better Stack and Sentry                   | Only `paging` jobs turn it red, and it does not prove vendor effects are right                  |
| Did the daily digest arrive?               | Digest heartbeat, pinged after a send    | Better Stack                              | A digest that arrives but is wrong; a reader sees that                                          |
| Is Sentry blind?                           | The ingest canary, daily                 | Its own email, a log line and a heartbeat | A canary with no `SENTRY_STATS_TOKEN` is skipped and sends no ping, so nothing says it is blind |
| Are the GitHub-scheduled workflows firing? | `cron-heartbeat.yml`                     | A Better Stack heartbeat, when one is set | Runtime jobs: it watches only the workflows that Actions schedules                              |

The canary heartbeat and the Actions heartbeat exist in code, but the vendor side is an owner step; see [the Better Stack setup guide](../maintenance/00-betterstack-setup.md).

## 5. How the probe decides

The probe answers 401 to a wrong bearer before it reads anything, is never cached, and answers 503 for one of five reasons. A monitor on the status code is enough, but a person must read the body.

| Reason                         | Meaning                                                                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------- |
| `JOB_OVERDUE`                  | A `paging` job has no evidence of a run inside its budget                                     |
| `STANDING_CONFIG_SKIP`         | Live Razorpay keys, and a paging job's newest run is an unexpected skip for a missing setting |
| `RELEASE_LAG_OVERDUE`          | The newest digest found a release held too long                                               |
| `JOB_ENVIRONMENT_UNCONFIGURED` | The deployment has no environment label                                                       |
| `JOB_HISTORY_UNAVAILABLE`      | The run history could not be read                                                             |

Evidence means a completed run, a partial run, an idle skip or a configuration skip, in the serving environment only, so a preview cannot hide a stopped production job. The budgets are derived from the schedule, never listed by hand: the longest gap between due slots, plus one missed slot (at most six hours), plus thirty minutes. A target is `paging` unless it is in the small housekeeping set (`WATCHED_TARGETS`). `npm run build` fails if a registry job has neither a schedule nor a written reason, or a ticker target has no freshness requirement. The derivation and the digest are explained in [Observability system design](../observability/00-system-design.md#31-the-health-endpoints).

### Why two vendors watch the probe and the ticker, and one the digest

**Decided** 5 November 2026. Those two questions, "did anything run" and "is the ticker alive", are the ones whose silence caused the stall. The digest is itself a human-facing signal, so a second watcher adds little.

| Considered          | Why not                                                                         |
| ------------------- | ------------------------------------------------------------------------------- |
| One vendor for all  | A vendor outage or a paused monitor would hide a stalled fleet                  |
| Two vendors for all | The free plans cap monitors, and a missed digest email is noticed by its reader |

**Look again when** the responder seat is bought. Until then both vendors send to the same inbox: redundancy protects against a vendor failure, not against one person missing mail. The [detector rollout record](../decisions/2026-11-05-detector-rollout-and-redundancy.md) holds the other choices.

## 6. Rules for monitors and pauses

- **A monitor counts only when it reads `up`.** A heartbeat was once created paused and detected nothing for four days, while looking configured. Read each one back after any change. A heartbeat that was never pinged stays Pending and pages for nothing.
- **A windowed job's first slot can hold the probe red.** A weekly or quarterly job with no production row is overdue until it runs. Run it once by hand.
- **A skip with no ping is silence.** A digest or canary that cannot send its ping is caught only by the heartbeat's grace window, and a configuration skip of the canary sends none.
- **The pre-launch pause looks like a dead fleet.** While the Upstash key `ops:active_cron_platform` holds anything but `netlify`, such as `paused-prelaunch`, every tick skips: no job runs and no ping is sent. The monitors that would page must be paused with it, and unpaused after the switch is set back, in the order of the [go-live alerting runbook](../observability/03-go-live-alerting-runbook.md). Read the key before believing that jobs run. An unreadable key runs the fleet, on purpose.

## 7. How to reproduce the verification yourself

Everything here is read-only except step 6, which runs one job. Never paste the secret anywhere; read it from your password manager into a shell variable for the session.

1. **Run history.** Use a read-only SQL session and always filter on the environment.

   ```sql
   SELECT "jobName", status, "startedAt", "endedAt", outcome
   FROM "SystemJobExecution"
   WHERE environment = 'production'
     AND "jobName" IN ('cleanup-auth-tokens', 'ops-digest',
                       'consent-retention-sweeper', 'tds-26q-draft-export')
   ORDER BY "startedAt" DESC
   LIMIT 20;
   ```

   The run-row name can differ from the registry key (`tds-return-draft` writes `tds-26q-draft-export`); `jobNameFor` in `lib/cron/schedule.ts` maps them.

2. **The probe.** Expect 200 and `"healthy":true`. On 503 read `error` first: the two configuration reasons answer with no `reasons` or `overdue`. Otherwise read `reasons`, then `overdue`. Drop `-o /dev/null` to see the body.

   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" \
     -H "Authorization: Bearer $CRON_SECRET" \
     https://familiarisenow.com/api/health/jobs
   ```

3. **Better Stack.** Check `paused` is false and the status is `up`. Always filter the output, because a monitor's `request_headers` holds `CRON_SECRET` and a heartbeat's `url` is its ping secret.

   ```bash
   curl -sS -H "Authorization: Bearer $BETTERSTACK_API_KEY" https://uptime.betterstack.com/api/v2/monitors \
     | jq '[.data[] | {id, name: .attributes.pronounceable_name, url: .attributes.url, status: .attributes.status, paused: .attributes.paused}]'
   curl -sS -H "Authorization: Bearer $BETTERSTACK_API_KEY" https://uptime.betterstack.com/api/v2/heartbeats \
     | jq '[.data[] | {id, name: .attributes.name, status: .attributes.status, paused: .attributes.paused}]'
   ```

4. **The Sentry uptime detector.** Substitute your organisation slug. The unfiltered response includes the stored bearer header, so never print it without the filter.

   ```bash
   sentry api /organizations/<org>/detectors/7689936/ \
     | jq '{id, name, enabled, url: .dataSources[0].queryObj.url, intervalSeconds: .dataSources[0].queryObj.intervalSeconds, timeoutMs: .dataSources[0].queryObj.timeoutMs}'
   ```

5. **The Sentry cron monitor.** Open Monitors in Sentry and confirm `cron-tick` is healthy.

6. **Run a job once**, only when the probe names it overdue and its slot is far away. The URL takes the registry key, and the response is the job's JSON result. Poll step 2 afterwards.

   ```bash
   curl -X POST -H "Authorization: Bearer $CRON_SECRET" \
     https://familiarisenow.com/api/cleanup/consent-retention-sweeper
   ```

## 8. Known gaps

- No external check exercises the checkout write path. The facts and the open choice are in [the Better Stack setup guide](../maintenance/00-betterstack-setup.md#open-decision-a-checkout-write-path-probe).
- While `PLATFORM_GSTIN` is unset the GST jobs skip, which is expected and never pages. Once it is set, an unexpected skip pages at once.
- The digest cannot read whether a Better Stack Telemetry alert is muted.
- Paging is email and Slack on the free tiers. Phone and SMS paging need a paid plan.

## Glossary

- **Heartbeat:** a monitor that expects a ping on a schedule and alerts when it is late. It detects absence.
- **Paging tier:** a job whose lateness turns the probe red. A `watched` job only shows in the console and the digest.
- **Run row:** one `SystemJobExecution` row per attempt.
- **Windowed job:** a job that runs only in a weekly, monthly or quarterly window.
- **Registry key:** the job's name in `lib/cron/cleanup-registry.ts` and in `/api/cleanup/<key>`.

## Where in code

- `app/api/health/route.ts`, `app/api/health/jobs/route.ts`
- `lib/cron/operational-health.ts`, `lib/cron/job-coverage.ts`, `lib/cron/fleet-switch.ts`
- `netlify/functions/cron-tick.mts`
- `lib/observability/ops-digest.ts`, `lib/observability/heartbeat.ts`
- `.github/workflows/cron-heartbeat.yml`

## Deprecated & Superseded Approaches

- A hand-kept list of job completion targets drifted on renames. Budgets are now derived from `lib/cron/schedule.ts`.
- `cron-heartbeat.yml` as the fleet watchdog shared the failure it watched.
- A Sentry uptime monitor on the homepage duplicated Better Stack's; it now polls the probe.
- Treating `cron.stale` in `/api/health` as a fleet alarm: it never changes the status code.
- Paging a configuration skip only after seven days: it now pages on the first unexpected skip once the keys are live.
