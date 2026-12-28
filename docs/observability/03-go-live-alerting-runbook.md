---
title: "Go-live alerting runbook: resuming the job fleet and its monitors in order"
type: how-to
band: observability
audience: owner, sre
status: live
last-reviewed: 2026-12-08
---

# Go-live alerting runbook

This is the checklist for turning the job fleet and everything that watches it back on at launch. It is step 1 of the [go-live sequence](../../.claude/skills/go-live/SKILL.md) and the alerting half of step 8. It does not repeat the vendor setup: the Better Stack monitors, heartbeats and alert definitions are created in [the Better Stack setup guide](../maintenance/00-betterstack-setup.md), and the pause itself is recorded in [the pause decision](../jobs/08-monitoring-and-tracing-failures.md#why-the-production-job-fleet-was-paused-before-launch). This page gives the order, the evidence to require before each step, and the two owner decisions of 7 December 2026 that change what pages.

Never run a step here yourself: they change live vendor settings. Prepare, explain and verify; the owner acts.

## 1. What was paused before launch

**This is the state of 8 December 2026.** All rows were read again from both vendors on 24 December: steps 4, 6 and 7 are done, and so is step 8 for the eight existing alerts, which the owner chose to unpause before the go-live data reset. The `sentry-canary` heartbeat and the `parkedCaptures` alert are still not created.

The switch is the Upstash key `ops:active_cron_platform`, set to `paused-prelaunch`, so each five-minute tick of `netlify/functions/cron-tick.mts` stands down before it claims a slot. Every monitor that would page on the silence is paused with it. The table was read from the vendors on 8 December 2026.

| Watcher                                                                           | Vendor       | State on 8 Dec   | On 24 Dec   | Resume step |
| --------------------------------------------------------------------------------- | ------------ | ---------------- | ----------- | ----------- |
| Heartbeat `familiarise cron-tick (prod)` (521597, period 300 s)                   | Better Stack | paused           | on          | 4           |
| Heartbeat `familiarise ops digest (prod)` (523773, period 86,400 s)               | Better Stack | paused           | on          | 6           |
| Heartbeat `sentry-canary`                                                         | Better Stack | not yet created  | not created | 5           |
| Uptime monitor `familiarise job fleet probe (prod)` (5189236, `/api/health/jobs`) | Better Stack | paused           | on          | 7           |
| Cron monitor `cron-tick`                                                          | Sentry       | disabled         | on          | 7           |
| Uptime detector `familiarise job fleet probe (second watcher)` (7689936)          | Sentry       | disabled         | on          | 7           |
| Telemetry alerts `Ticker telemetry stale` and seven `Backlog: <gauge>` alerts     | Better Stack | all eight paused | on          | 8           |
| Telemetry alert `Backlog: parkedCaptures`                                         | Better Stack | not yet created  | not created | 8           |

The site monitors `familiarisenow.com` and `familiarisenow.com/api/health` stay on, so an outage of the site itself still pages. The heartbeat `actions-daily` (for `cron-heartbeat.yml`) is also not yet created; it watches GitHub Actions, not the fleet, and is covered in the setup guide.

A heartbeat that has never received a ping stays **Pending** and opens no incident ([vendor page](https://betterstack.com/docs/uptime/cron-and-heartbeat-monitor/)). A monitor that exists but is paused detects nothing. After every unpause below, read the monitor back from the vendor and require `paused: false` and status `up`.

## 2. Before the first unpause

Do these while the fleet is still paused. None of them runs a job.

1. **#3273 is deployed to production (prerequisite).** The tick summary fields this runbook asks you to read, `claim` (`owned`, `duplicate` or `uncertain`), `pendingAgesSampledAt` and `pendingAgesUnknown`, and the `Backlog gauges unknown` alert, arrive with it; before it a healthy tick answers `{claimed: true}` and its summary has none of them. Confirm the production release contains #3273 before step 1 of the order below. The `fleetSwitch` field is already live (#3268).
2. **A production database that holds no test rows** (go-live Gate 1). The first resumed tick runs every job against whatever is in the database.
3. **Set `SENTRY_STATS_TOKEN`** in the Netlify production context (Functions scope). See section 3.
4. **Create the `sentry-canary` heartbeat paused**, copy its URL into `BETTERSTACK_CANARY_HEARTBEAT_URL`, and redeploy. The commands are in "Owner step: create the two heartbeats" in the setup guide.
5. **Clear every paging-tier config skip before the live keys.** From the moment `RAZORPAY_KEY_ID` is live, a paging job whose newest run is an unexpected config skip makes the probe answer 503 at once (section 5.1). Besides `SENTRY_STATS_TOKEN`, `expire-recordings` skips with `R2 recordings bucket not configured` until the recordings bucket is set; `GET /api/health/jobs` lists every current skip under `configSkips`.
6. **Confirm the other environment variables** in the production context: `CRON_SECRET`, `BETTERSTACK_HEARTBEAT_URL`, `BETTERSTACK_DIGEST_HEARTBEAT_URL`, `ENABLE_BETTERSTACK_TELEMETRY="true"`, `BETTERSTACK_SOURCE_TOKEN`, `BETTERSTACK_INGEST_URL` and an own-domain `OBSERVABILITY_ALERT_EMAIL` (the pre-launch email guard holds anything else). All are listed in `.env.sample`. Netlify secrets are write-only, so confirm them by their effect, in the steps below, rather than by reading them.
7. **Create the missing Telemetry alerts**, paused: `Backlog: parkedCaptures` and the new `Backlog gauges unknown` alert from section 5.

## 3. `SENTRY_STATS_TOKEN`

The daily job `sentry-ingest-canary` (00:50 UTC, which is 06:20 IST) reads Sentry's `stats_v2` usage endpoint to learn whether Sentry is silently dropping errors, because a quota that is spent drops errors with no signal. It needs `SENTRY_STATS_TOKEN`: an **Internal Integration token with Organization: Read** (the `org:read` scope). An organization auth token does not work (it carries only `org:ci`), and it is not `SENTRY_AUTH_TOKEN`, which uploads source maps at build time. The full creation steps, and the proof call that must answer 200, are in [the ingest canary page](./sentry/06-ingest-canary.md#the-token).

Why it is a go-live item: while the variable is unset, the canary records a `CANCELLED` run with outcome `skipped` and reason `SENTRY_STATS_TOKEN not configured`. That is a standing configuration skip, and it sends no heartbeat ping. The canary heartbeat therefore stays Pending and pages nobody, so an unset token hides itself. Section 5 explains when such a skip starts to page.

Proof that it works: after the unpause in step 5 below, run the canary by hand and require `verdict: "accepted"` and `heartbeat: "pinged"` on its run row.

## 4. The unpause order

Each step names the evidence to require before the next. Do not move on while one is missing. The reason for the order is that every later signal depends on an earlier one: a monitor unpaused before the fleet runs pages on the silence it was paused to ignore.

The times below use a worked example. The owner flips the switch at 09:02 IST (03:32 UTC). The next five-minute boundary, 09:05 IST (03:35 UTC), is the first tick. `ops-digest` runs daily at 03:50 UTC, which is 09:20 IST.

1. **Flip the switch.** Set `ops:active_cron_platform` to `netlify` through the audited route `POST /api/admin/system-jobs/fleet-switch` with `{"platform":"netlify","reason":"Resume the job fleet at go-live"}` (an administrator session with the `systemJobs.manage` surface; the request and its curl form are in [the failback runbook](../deployment/emergency-failback-runbook.md#setting-the-switch)). The route writes one `OpsActionLog` row. If the app is down, delete the key in Upstash instead (`DEL ops:active_cron_platform`), which leaves no audit row.
2. **Prove the first tick ran.** After the 09:05 IST tick, require a new production `cron-tick` row in `SystemJobExecution`, and one `cron-tick summary` event in Better Stack with `claim: "owned"` and `fleetSwitch: "read"` (the `claim` field needs #3273, see the prerequisite in section 2). If the summary says `fleetSwitch: "unreadable"`, the switch read failed open (an Upstash problem), so do not continue until it reads cleanly.
3. **Watch one hour of ticks.** Twelve ticks should each write a row, and no job should fail repeatedly. Read the Backlog tab of System health (`/dashboard/admin/system-jobs?tab=backlog`) and the first digest: a long pause leaves backlog that drains in bounded slices, and a few items (for example refund obligations left by `expire-stale-requests`) need a person.
4. **Unpause the ticker heartbeat.** `PATCH https://uptime.betterstack.com/api/v2/heartbeats/521597` with `{"paused": false}`. The ticker pings it once per completed tick, so within one period of 300 s plus the grace it reads `up`. Read it back.
5. **Prove the canary, then unpause its heartbeat.** Run the canary once by hand: `POST /api/cleanup/sentry-ingest-canary` with the `CRON_SECRET` bearer. Require `verdict: "accepted"` and `heartbeat: "pinged"`. Then unpause the `sentry-canary` heartbeat and require status `up` (a never-pinged heartbeat would otherwise stay Pending).
6. **Unpause the digest heartbeat after the first digest.** Require the first `ops-digest` run row (daily at 03:50 UTC, 09:20 IST) to show `result.summary.heartbeat` of `pinged` (the digest pings through `BETTERSTACK_DIGEST_HEARTBEAT_URL` even while the heartbeat is paused) and the digest email to arrive. Its headline reads "N new, M standing" rather than "All clear" until steps 6 to 8 are done, because the digest lists every still-paused monitor and heartbeat as a standing item; require that nothing else stands: no unexpected config skip and no failed section. Then unpause heartbeat 523773 and read it back.
7. **Unpause the fleet probe and its second watcher.** The probe (Better Stack monitor 5189236 and the Sentry uptime detector 7689936) answers 503 while any paging job has no evidence of a run, so run the weekly and quarterly windowed jobs by hand first if `GET /api/health/jobs` lists them overdue (the lesson is in the setup guide: a windowed job's first slot can hold the probe red). Require `/api/health/jobs` to answer 200 with `healthy: true`, then unpause both. Re-enable the Sentry cron monitor `cron-tick` in the same step: `sentry api /organizations/practitionist/monitors/cron-tick/ -X PUT -d '{"status":"active"}'`, and the detector with `sentry api /organizations/practitionist/detectors/7689936/ -X PUT -d '{"enabled":true}'`. Require the monitor to show a check-in within five minutes.
8. **Unpause the Telemetry alerts last, and only after the go-live data reset.** Require every money gauge in the latest `cron-tick summary` event to read zero, and `pendingAgesUnknown` to read false (both need #3273). Unpause `Ticker telemetry stale` first (it proves summaries are arriving), then the money gauges, then the other gauges and `Backlog gauges unknown`: `PATCH https://telemetry.betterstack.com/api/v2/alerts/<alert id>` with `{"paused": false}`, then list `GET /api/v2/alerts` and require `paused: false`. The alert ids are in [the setup guide](../maintenance/00-betterstack-setup.md#owner-step-the-oldest-pending-age-alerts). Open each exploration first and confirm it plots values rather than nothing.

Money backlog alerts page by email and Slack until the Better Stack responder seat is bought, which happens when its trigger fires (kept in Notion, Familiarise / Finance and Pricing / Vendors & Spend). Then phone and SMS go on the five money gauges.

## 5. The two owner decisions of 7 December 2026

Both are recorded in the "Follow-up decisions" section of the 7 December 2026 decision record on losing a lease and on tick evidence, which lands with #3273 (its filename starts with `2026-12-07-lease-abort` in the decisions folder).

### 5.1 A missing required setting pages promptly from go-live

A job that cannot run because a required setting is absent records a **configuration skip**: outcome `skipped`, a reason ending "not configured" (`reportConfigSkip` in `lib/cron/config-skip.ts`), and an HTTP 200. It never reaches Sentry.

- **The rule.** Once live Razorpay keys exist (`collectionsAreLive()`), `/api/health/jobs` answers 503 with reason `STANDING_CONFIG_SKIP` as soon as a paging-tier job's newest run is a config skip with no completed or partial run since (`promptConfigSkips` in `app/api/health/jobs/route.ts`). An idle skip does not clear it. The reason is read from that exact skip row, so a weekly or quarterly job keeps its reason however long its budget; a reason that cannot be read pages. Before live keys a skip is a digest line only. The body lists each one under `standingConfigSkips` as `{ jobName, tier, reason, lastSeenAt }`.
- **Worked example.** The canary's daily run at 06:20 IST records `SENTRY_STATS_TOKEN not configured`. Live keys go in at 10:00 IST with the token still unset, so the probe's first poll after that, within five minutes, answers 503 naming `sentry-ingest-canary`. Setting the token and running the canary once by hand writes a completed run newer than the skip, and the probe answers 200 again.
- **What is not a required setting.** While `PLATFORM_GSTIN` is unset, the four GST jobs' `PLATFORM_GSTIN not configured` skips are the decided state (`isExpectedConfigSkip`); the digest lists them as a note and the probe does not page on them. Once a real GSTIN is set, any such skip pages again.
- **The known cases.** An unset `SENTRY_STATS_TOKEN` and the unset recordings bucket behind `expire-recordings` are the standing skips today, which is why section 3 comes first and section 2 clears them before the live keys.

Paging runs on the free tiers (email and Slack). Phone/SMS paging is available on paid plans — Better Stack Responder (~$29/mo), Sentry Team (~$26/mo), Healthchecks.io Business (~$20/mo) — if launch traffic needs it.

### 5.2 Gauge alerts key "unknown" on `pendingAgesUnknown`

The fourteen oldest-pending-age gauges (`oldestPendingAgeS`) are the backlog signal: eight money and delivery queues, which the Better Stack `Backlog:` alerts are for, and six scheduling gauges, which have no alert yet and show on the daily digest under **Scheduling ages** and in the probe's `backlog.overLimit`. The scheduling gauges are best effort: a sample can carry the money gauges without some of them, which is not an incident and does not set `pendingAgesUnknown`. The ticker samples them when it sends its finish report, in a bounded transaction of its own (`samplePendingAges` in `lib/cron/pending-ages.ts`). From #3273 the tick summary carries `pendingAgesSampledAt` when the sample worked, and `pendingAgesUnknown: true` with no gauge values when it failed or ran out of time. Before it, a failed sample simply left the gauges out, which a threshold alert could read as zero.

The rule for the alerts: **unknown is its own state, keyed on the field, never read as zero.**

- Each money gauge alert (`refundsOwed`, `payoutsStuck`, `dunningNotices`, `disputesDue`, `parkedCaptures`) keeps "If data is missing: Start an incident".
- The non-money gauge alerts (`webhookEvents`, `emailRetries`, `notificationRetries`) keep "Do not start an incident", because their queues have their own sweeps.
- One extra alert, `Backlog gauges unknown`, counts summaries with `pendingAgesUnknown` true over 15 minutes and opens an incident above two (three ticks in a row). Its query and settings are in [the missing-data policy](../maintenance/00-betterstack-setup.md#missing-data-policy-per-capability).

Worked example. Priya cancels Hannah's one-hour consultation and ₹590 (59,000 paise) is owed back. Its owed marker is 4,000 s past its due point at 10:35 IST. A tick whose gauge sample works sends `refundsOwed: 4000` and trips the 3,600 s alert. A tick whose sample fails sends `pendingAgesUnknown: true` and no value: `Ticker telemetry stale` stays quiet because a summary arrived, the money alert sees missing data and starts an incident, and after three such ticks (15 minutes) `Backlog gauges unknown` starts one too.

Not yet verified on Better Stack: that `JSONExtractBool` is accepted in an alert query, and that a money alert's `max()` over only-null values counts as missing data. Prove the query by plotting it in the explorer (it must draw a series of zeros while samples work). Prove the incident path at the first unpause by lowering the alert's threshold to below zero for one window, confirming that an incident opens and reaches email and Slack, and then restoring the threshold; the ticker runs only on the production deploy, so a failed sample cannot be forced on a branch.

## 6. If something pages in the first day

| Page                                   | First check                                                                                                                                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticker heartbeat down                  | Read `ops:active_cron_platform` (an explicit value other than `netlify` stands the tick down; an absent or unreadable key fails open and the tick runs), then the newest `cron-tick` row, then the Netlify function log. See "The ticker heartbeat" in the setup guide. |
| Fleet probe 503 `JOB_OVERDUE`          | `GET /api/health/jobs` names the job; run it once by hand with `POST /api/cleanup/<registry-key>`.                                                                                                                                                                      |
| Fleet probe 503 `STANDING_CONFIG_SKIP` | `standingConfigSkips` names the job and the missing setting; set it, redeploy, then run the job once by hand so a completed run is newer than the skip.                                                                                                                 |
| `reconcile-payment-status` failing     | `Razorpay credentials not configured` in its errors means the keys are absent in that context; any other error names the payment. A row-failure page names each payment whose capture was not confirmed or refunded, or that was captured past the 7-day window.        |
| Digest heartbeat `/fail`               | The digest email was refused or held: check `EMAIL_DELIVERY_MODE` and the own-domain recipient.                                                                                                                                                                         |
| `Backlog: <gauge>`                     | Open the Backlog tab of System health; the gauge's draining job and cadence are in the setup guide's threshold table.                                                                                                                                                   |

## Where in code

- The fleet switch: `lib/cron/fleet-switch.ts`, `app/api/admin/system-jobs/fleet-switch/route.ts`, `otherActivePlatform` in `netlify/functions/cron-tick.mts`.
- The tick summary and its heartbeat: `emitTickSummary` and `pingHeartbeat` in `netlify/functions/cron-tick.mts`; the summary's fields in `lib/observability/betterstack-telemetry.ts`.
- The gauges and their limits: `lib/cron/pending-ages.ts` (`PENDING_AGE_LIMITS_MS`).
- The probe and the standing-skip rule: `app/api/health/jobs/route.ts`, `lib/cron/config-skip.ts`, `lib/observability/ops-digest.ts`.
- The canary: `lib/observability/ingest-canary.ts`, `lib/observability/heartbeat.ts`.

## Related issues

Tracker #3265 (infrastructure session), #3257 (the brief), #2707 (the operations audit this pass closes) and #3273 (the tick evidence and `pendingAgesUnknown`).

## Deprecated & Superseded Approaches

- **Unpausing every monitor in one step** (the single resume step in the 2026-11-06 pause decision). Unpausing the fleet probe or the telemetry alerts before the fleet has run once pages on the silence they were paused to ignore; use the order above.
- **Reading a missing gauge as zero.** Superseded by `pendingAgesUnknown` (section 5.2).
- **The seven-day wait for a required setting after go-live.** The probe used to page a skip only after it had stood for seven days (`STANDING_SKIP_PAGE_MS`), read from the digest's stored `standingSkips`. Superseded by the prompt rule in section 5.1; the digest no longer stores the list.
