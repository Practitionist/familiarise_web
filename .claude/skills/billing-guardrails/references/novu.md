# Novu

## 1. Plan and limits

This section is the one place the repo states Novu's plan numbers; every other doc links here. Confirm them in the Novu dashboard (Settings, Billing and Usage) before you quote one, because the pricing page changes without notice.

Treat the account as **Free** until Pro is bought, which is planned right before launch (confirmation date kept in Notion, Familiarise / Finance and Pricing / Vendors & Spend). The prices were read on 2026-12-15 from [novu.co/pricing](https://novu.co/pricing/):

| Plan | Workflow runs a month | Past the allowance           | Workflows per environment | Activity feed |
| ---- | --------------------- | ---------------------------- | ------------------------- | ------------- |
| Free | 10,000                | not offered                  | 5                         | 24 hours      |
| Pro  | 30,000                | $1.20 per 1,000 runs, billed | 20                        | 7 days        |
| Team | 250,000               | $1.20 per 1,000 runs, billed | 100                       | 90 days       |

On Free, runs stop at 10,000 a month, counted across all environments. The page says Novu "never stop[s] or throttle[s]" notifications on a paid plan, so once on Pro a busy month is billed, not refused. One run is one workflow for one subscriber, however many channels it uses ("a topic of 100 subscribers counts as 100 runs"). Subscribers are unlimited.

Free allows 5 workflows per environment. An account over the limit keeps its live workflows and may update them; Novu answers `402` only to a create, or to switching a paused workflow on ([novuhq/novu pull request 13364](https://github.com/novuhq/novu/pull/13364)). The repo writes 15 workflows (16 families, in-app only; `appointment` and `mentorship` share the workflow `subscription`), so on Free it can only update the ones already live.

Where code needs a number it keeps one named constant that points back here: `NOVU_MONTHLY_RUN_ALLOWANCE` (`lib/observability/ops-digest.ts`).

## 2. What causes surprise bills or outages

- One trigger per recipient is one run: a fan-out to 1,000 users spends a tenth of the Free month.
- Development and Production are separate tenants with separate keys, but billing counts the monthly runs across **all** environments: the pricing FAQ says "Pricing is based on the total workflow runs executed across all your environments each month" (read 2026-12-16). Development testing, previews and local runs spend the same allowance; keep them small. A preview that holds the production key spends production traffic.
- There is no Novu usage meter in the API, so the daily ops digest counts runs from our own table: the recipients of `SENT` `NotificationOutbox` rows since the first of the UTC month, against `NOVU_MONTHLY_RUN_ALLOWANCE`, as a standing item from 80 percent. It is a lower bound, not a meter: a recipient an earlier generation of a row accepted has left the row, sent rows are pruned after 30 days, and each environment's digest counts only its own database while Novu bills all of them. Decide usage and upgrades from Novu's own meter.
- A `402 Payment Required` (the Free quota used up, or a paid plan whose payment lapsed) is not terminal: the row waits on the retry ladder under `review:novu_quota_refused` and dead-letters with that reason only when the ladder runs out (`lib/novu/outbox.ts`); the relay reports it to Sentry once a run (fingerprint `novu-quota-refused`).
- Retried triggers count again unless idempotent.
- The workflow limit stops new workflows, not billing. It follows the plan in force at that moment, so a deleted workflow cannot come back until the plan allows it (`402`, with `currentCount` and `limit`). The sync therefore deletes only what a run names, and has Novu accept a create before it deletes ([the runbook](../../../../docs/notifications/07-template-sync.md#when-a-run-fails)).

## 3. Exposure in this repo

- `lib/novu/secret-key.ts` selects `NOVU_PRODUCTION_KEY` only when `NEXT_PUBLIC_SENTRY_ENVIRONMENT=production`; everything else uses `NOVU_DEVELOPMENT_KEY`. Keep previews on the development key.
- Notifications go through the `NotificationOutbox` table, drained by the `drain-notification-outbox` ticker target every 10 minutes with up to 100 rows per run (`TARGET_LIMITS`); each row attempt is one bulk call of at most 100 events. A retry after an unknown outcome reuses the row's Idempotency-Key, so Novu dedupes it instead of counting new runs. This bounds Novu calls per tick and prevents retry storms; it does not bound total volume.
- An announcement inbox post is the only audience-wide fan-out. It is opt-in (`postToInbox`), capped at `MAX_BELL_AUDIENCE` (2,000 recipients, `lib/novu/policy.ts`), and the announcement dialog shows the eligible count and asks for confirmation that each recipient uses one run. Maintenance bells no longer exist, so a maintenance window spends no runs.
- Bell policy (`lib/novu/policy.ts`) drops opted-out recipients at staging and again at the attempt, before they become runs.
- `novu-step-failure-probe` reads `GET /v1/notifications` every 2 hours, at most 10 pages a run, so at most 120 reads a day. Reads spend no workflow runs. Each costs one token of the global rate-limit category ([rate limiting](https://docs.novu.co/api-reference/rate-limiting)), and a `429` stops the run's paging.

## 4. Guardrails to set

Novu dashboard, Settings: a usage alert or spend limit if the plan offers one (unknown). Keep fan-out jobs batched through the outbox. Before any broadcast, count recipients and price runs.

## 5. Monitor

The ops digest's "Novu runs" line (above) every morning; the Novu dashboard's billing page for the billed count. Novu MCP `get_notifications` and `get_workflows` list recent runs and workflow counts. There is no MCP usage meter (unknown).
