# The ingest canary

The ingest canary answers one question: **is Sentry storing our errors, or throwing them away?** It is the only check that can catch an exhausted error quota, because an exhausted quota looks exactly like a quiet day.

## Why it exists

On 2026-09-22 the organisation's error allowance for the billing period was spent. For six days Sentry answered `429` to the `error` item of every envelope while still answering `200` to its `session` and `transaction` items. The app was healthy, deploys were green, the cron jobs were quiet, and the error stream was empty. The SDK behaved as designed: it dropped each event, honoured `retry-after` and told the application nothing. Spans and logs kept arriving, so the dashboard looked alive while every error issue sat frozen.

Three facts from that incident shape the canary:

- **A health check on the application proves nothing about the error stream.** The SDK never surfaces a drop.
- **The dashboard cannot be the check.** "Did the canary event appear" fails exactly when it is needed.
- **The alert cannot go through Sentry.** A check that reports its own failure through the failing system is not a check.

## How it works today

The canary is the registry job `sentry-ingest-canary` in `lib/cron/cleanup-registry.ts`, dispatched by the ticker once a day at 00:50 UTC (06:20 IST; `TARGET_EVERY_MINUTES` is 1,440 and the offset is 50 in `lib/cron/schedule.ts`). It sends **no event to Sentry**. Instead it reads the organisation's error outcomes for the last day from Sentry's usage stats API:

```
GET {SENTRY_API_URL}/api/0/organizations/{SENTRY_ORG}/stats_v2/
    ?category=error&field=sum(quantity)&statsPeriod=1d&groupBy=outcome&groupBy=reason
Authorization: Bearer {SENTRY_STATS_TOKEN}
```

The answer is a list of groups, one per outcome and reason pair, each with a `totals["sum(quantity)"]` count (Sentry API reference, "Retrieve Event Counts for an Organization (v2)"). `judgeStats` in `lib/observability/ingest-canary.ts` parses it with Zod and classifies it:

| Verdict            | When                                                                                                                                                                        | Pages? |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `accepted`         | No group with a non-zero count has outcome `rate_limited` or reason `usage_exceeded` / `error_usage_exceeded`.                                                              | No     |
| `rejecting`        | At least one such group. The quota case is reason `error_usage_exceeded`; Spike Protection and short-window throttles also show as `rate_limited`, with a different reason. | Yes    |
| `stats-unreadable` | The request failed, answered non-2xx, timed out after 8 seconds, or returned a body that does not match the schema. Ingest health is unknown.                               | Yes    |

`client_discard` groups (`before_send`, `sample_rate`, `network_error`, `ratelimit_backoff`) are the SDK's own drops. They never page, because most are deliberate.

A worked example from the live organisation, read on 2026-10-31 over 30 days: `accepted/none` 276, `rate_limited/error_usage_exceeded` 6,639, and four `client_discard` reasons (`network_error` 1,077, `ratelimit_backoff` 746, `before_send` 440, `sample_rate` 172). A one-day read with the 6,639 rejections in it would be `rejecting` with the quota remedy. A day holding only the 276 accepted errors and the discards would be `accepted`.

### What it does with a verdict

| Verdict                    | Route answer | Run row                                                                    | Alert                                                                           |
| -------------------------- | ------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `accepted`                 | 200          | `COMPLETED`; the canary takes a fail-open lease, so every run writes a row | None; the heartbeat is pinged                                                   |
| `rejecting`                | 207          | `COMPLETED`, outcome `attention`; the tick files it as `ok`                | Email, Better Stack error line, ops chat mirror, and the heartbeat's `/fail`    |
| `stats-unreadable`         | 207          | `COMPLETED`, outcome `attention`; the tick files it as `ok`                | Email, Better Stack error line, ops chat mirror; no heartbeat ping              |
| `SENTRY_STATS_TOKEN` unset | 200          | `CANCELLED`, outcome `skipped`, reason `SENTRY_STATS_TOKEN not configured` | None, and no heartbeat ping. It is a config skip, listed by `/api/health/jobs`. |

`sendSentryIngestAlert` in `lib/observability/ingest-alert.ts` sends on two independent channels at once:

- **Email** through `deliver()` to `OBSERVABILITY_ALERT_EMAIL`, falling back to the support mailbox. Resend is a separate provider with a separate quota.
- **Better Stack**, as one log line through `emitTelemetryLog` at level `error` with the message `sentry-ingest-canary unhealthy` and the verdict, accepted count and rejections as fields. A Better Stack alert matching that message pages on the same event. The line needs `ENABLE_BETTERSTACK_TELEMETRY=true` and the source token, like every other telemetry line.

When the email is taken, the same text is mirrored to `SLACK_OPS_WEBHOOK_URL` if it is set. The remedy is chosen per case, because the wrong action is worse than no alert: a spent allowance is told to triage or raise the plan, a throttle is told it clears on its own and not to buy a plan, and an unreadable read is told to check the token, the API URL and the organisation slug.

The third channel is a Better Stack heartbeat, the `sentry-canary` heartbeat (to create: 24-hour period, 6-hour grace) at `BETTERSTACK_CANARY_HEARTBEAT_URL`. Its value is that a `rejecting` verdict is reported without depending on Resend or on the telemetry source. The registry run pings it through `pingBetterStackHeartbeat` (`lib/observability/heartbeat.ts`), at the same time as the alert email, so a slow send or a failing quota check cannot drop the ping:

- `accepted` pings the URL, and `rejecting` pings `<url>/fail`, which marks the heartbeat as failed.
- `stats-unreadable` sends no ping and records `heartbeat: null`, so on a heartbeat that has been pinged before, an unreadable read pages when the grace window runs out, about six hours after the missed ping, unless a re-run by hand gets an answer first.
- The token skip, a held lease, maintenance and an off-production refusal all stop the run before the ping, so they send nothing. An unavailable lock table does not: the lease is fail-open, so the canary runs unlocked and pings.
- The run row records `heartbeat` as `pinged`, `pinged-fail`, `ping-failed` or `not-configured` (URL unset). A failed ping never changes `healthy`.

Silence therefore has five causes: an unreadable read, a ping that failed (`ping-failed`), an unset URL (`not-configured`), an unset token, or a canary that did not run. The last one already pages through the freshness probe below. A heartbeat that has never been pinged stays Pending and opens no incident for any of them. It is to be created paused while the fleet is paused, and unpaused at go-live, followed by one accepted run by hand and a read-back of status `up` ([the setup runbook](../../maintenance/00-betterstack-setup.md#what-each-alert-means-and-the-first-three-checks)).

There is no cooldown. The job runs once a day, so an outage that lasts a week sends one reminder a day, and an operator who re-runs it by hand from the All jobs tab of System health gets a fresh answer.

After the verdict, the same run calls `checkSentryQuota` (`lib/observability/quota-alert.ts`), which emails once per billing period when accepted errors pass 70 % of `SENTRY_ERROR_QUOTA`. It uses the same token, and its failure never changes the canary's verdict.

Because every run writes a row, `/api/health/jobs` judges the canary like any other paging target (a budget of 30.5 hours). An unhealthy verdict is a finding, not a failure: the route answers 207 through its `needsAttention` flag and the run is recorded as `attention`, which counts as having run. The probe therefore pages only when the canary itself stops running. A Sentry outage stays on the canary's own email and Better Stack line, so it never holds the probe at 503 and hides a second overdue job. A canary that crashes is still a `FAILED` run, and `reportableToSentry()` in `netlify/functions/cron-tick.mts` keeps it out of the ticker's Sentry escalation; the freshness probe catches it instead.

### The token

`SENTRY_STATS_TOKEN` is **an Internal Integration token (Organization: Read)**, which grants the `org:read` scope the endpoint needs (it accepts `org:read`, `org:write` or `org:admin`). An organization auth token does not work, because it only carries `org:ci`. It is a runtime key for the production Netlify context. It is not `SENTRY_AUTH_TOKEN`, the build-time token that uploads source maps. `SENTRY_API_URL` defaults to `https://us.sentry.io` and `SENTRY_ORG` to `practitionist`.

To create it by hand (Sentry's 2026 interface), open Settings, then Developer Settings, then **Custom Integrations**, and choose **Create New Integration**, then **Internal Integration** (the "Get started" button under "Start from scratch"; ignore the Public Integration and the "Trigger a Claude routine" template). Name it `familiarise-ingest-canary`, set only **Organization** to **Read**, leave every other permission on No Access and every webhook box unchecked, save, then use **New Token** and copy it at once, because Sentry shows it in full only once. Store it as a Netlify production secret in the Functions scope: read it into the shell with `read -rs SENTRY_STATS_TOKEN`, then run `netlify env:set SENTRY_STATS_TOKEN "$SENTRY_STATS_TOKEN" --context production --scope functions --secret`. The CLI has no stdin form, so this keeps the value out of shell history but not out of the process list while the command runs; the Netlify dashboard's "Contains secret values" form avoids both. It applies from the next production deploy. The Sentry CLI login cannot create the integration (the API answers "You do not have permission to perform this action"), so this step is a dashboard step.

Prove the token without waiting for the daily run: call the canary's own endpoint, `GET <SENTRY_API_URL>/api/0/organizations/<SENTRY_ORG>/stats_v2/?field=sum(quantity)&groupBy=outcome&category=error&interval=1d&statsPeriod=1d`, with the token as a bearer and the production values of `SENTRY_API_URL` and `SENTRY_ORG` (the defaults above when unset). It must answer 200 with outcome counts. A call that needs more than `org:read`, such as listing issues, must answer 403; that confirms the token cannot read or change anything else. If a token ever appears in a chat, log or screenshot, create a new one under the same integration and delete the old one.

## Running it by hand

```bash
curl -sS -X POST https://<site>/api/cleanup/sentry-ingest-canary \
  -H "Authorization: Bearer $CRON_SECRET" | jq
```

A healthy body is `{"healthy":true,"verdict":"accepted","accepted":<n>,"rejections":[],...,"heartbeat":"pinged"}`. An unhealthy one answers 207 with `verdict`, `rejections`, `detail`, `alerted` and `heartbeat`. A run by hand pings the heartbeat like a scheduled one. The admin Run door on System health runs the same code in-process.

## The remedy, and why you do not have to wait for the month

The quota is measured against the plan's included volume. Upgrading raises the ceiling at once: the usage already spent sits under the new number, and `error_usage_exceeded` clears on the next event. Developer is 5,000 errors a month; Team is 50,000. So the sequence is: upgrade, then confirm recovery with the same `stats_v2` read at `statsPeriod=1h`. Re-running the canary is not enough: its one-day window still holds the earlier rejections, so it can stay unhealthy for up to a day after the fix.

## Mass events: what each one costs

Measured against the 5,000-error Developer allowance:

| Mechanism                               | Events it costs        | What survives                                                       |
| --------------------------------------- | ---------------------- | ------------------------------------------------------------------- |
| Report every occurrence                 | N                      | everything, and nothing left in the budget                          |
| Shared `fingerprint` (one issue)        | **N**, still N events  | grouping in the UI only; the count is real, the budget is not saved |
| **Throttle** (`INFRA_THROTTLE_MS`)      | about 24 a day a class | one genuine event per window, with a real stack trace               |
| **Aggregate** (a set, not a repetition) | 1 per run              | the count and the ids, in `extra`                                   |
| Raise the plan                          | n/a                    | all of it                                                           |

**Grouping into one issue is not grouping into one event,** and an issue marked "ignored" still counts against the quota. Only sending fewer events reduces the bill. **A repetition is throttled, a set is aggregated;** the rule is on the conventions page (`02`).

## A quota drops every error, whatever its level

Once the allowance is spent, Sentry rejects the whole `error` category at ingest. Raising an event to `fatal` or fingerprinting it does nothing, because the throttle and the level only decide which events the SDK sends.

- **Absence of an error is not evidence of health while the quota is spent.** Before treating silence as good news, read the canary's last run, or the same `stats_v2` query by hand.
- **An alert whose only sink is Sentry fails with the quota.** `scripts/ci/notify-ops-failure.sh` posts to Slack first and falls back to a Sentry envelope, which Sentry answers 2xx and then drops. Provision `SLACK_OPS_WEBHOOK_URL`.

## The standing risk

A 5,000-error monthly allowance is smaller than one 24-hour dependency outage. Three things bound it today: the process-local throttle and breaker in `sentry.shared.config.ts`, the escalations-only policy (`00-system-design.md` section 5), and **Spike Protection, which is on for the project**. The canary does not prevent exhaustion; it makes it visible within a day, on channels that do not depend on Sentry.

The alert email's routing, sender and Slack mirror are described in [Email at Familiarise](../../email/README.md).

## Deprecated & Superseded Approaches

- **Posting a real error envelope as the probe** (to 2026-10-31): each run was a stored event, about 120 a month at a six-hour cadence, and "ignored" did not stop it counting. The stats read costs nothing against the quota. Delete any `envelopeEndpointFromDsn`, `buildErrorEnvelope` or `SentryIngestCanary` residue.
- **A Redis-backed alert cooldown** (`canaryAlertNeeded`, `recordCanaryAlertSent`, key `observability:canary:last-alerted-verdict`): needed when the canary ran every six hours; a daily run is its own reminder cadence. The key can be left to expire.
- **A five-minute, then six-hour cadence**: five minutes alone exceeded the monthly allowance. It runs once a day.
