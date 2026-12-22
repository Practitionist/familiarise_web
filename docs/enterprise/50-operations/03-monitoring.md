---
title: Monitoring & alerting
band: 50-operations
audience: sde3
status: live
last-reviewed: 2026-06-05
---

# Monitoring & alerting

This document is the source of truth for every alert, metric, and
observability signal the enterprise platform emits. Pair it with
`runbooks` for the response procedures.

> **First on-call? Use it like this.** You get paged → the alert names a
> **condition** and a **runbook anchor** (the _Alerts_ tables below). Open
> that anchor in [`./02-runbooks.md`](02-runbooks.md) and execute it
> top-to-bottom — every Critical alert maps to one. If you're staring at a
> raw `SystemEvent` instead of a tuned alert, its `category` (`PAYOUT` /
> `RECONCILE` / `WEBHOOK` / `DATA_EXPORT`) tells you which subsystem and
> therefore which runbook section. Don't tune thresholds mid-incident —
> the numbers here are 30-day starting points, not gospel.

---

## Principles

1. **Structured logs, not print statements.** Every log line that's
   alertable has a stable `event` field that Cloud Logging routes to
   Datadog / Grafana / your observability stack of choice. Grepping
   random messages doesn't scale.
2. **Alerts trigger on symptoms, not causes.** We alert on "the wallet
   balance doesn't match the ledger" (symptom), not "a specific webhook
   retried" (cause). Causes live in logs; symptoms page humans.
3. **Every alert has a runbook.** If you can't write the response
   procedure in `runbooks`, the alert is too vague — tighten it.

---

## Log event taxonomy

All application logs use the following shape:

```ts
logger.info({
  event: "webhook.razorpay.received",
  provider: "razorpay",
  eventType: "payment.captured",
  eventId: "…",
  orgId: "…",
  durationMs: 42,
  ok: true,
});
```

The enterprise-critical `event` names are:

### Webhook lifecycle

- `webhook.razorpay.received` — inbound request (one per HMAC-verified event)
- `webhook.razorpay.processed` — downstream handler succeeded
- `webhook.razorpay.failed` — downstream handler threw
- `webhook.stripe.*` — same shape for Stripe
- `webhook.deduplicated` — idempotent replay short-circuited

### Wallet & invoice

- `wallet.topup.initiated` — order created, awaiting payment.captured
- `wallet.topup.confirmed` — webhook applied the credit
- `invoice.generated` — cron created a new `OrganizationInvoice`
- `invoice.paid` — payment captured against an invoice
- `invoice.irp.attempted` — IRP (e-invoice) upload attempted
- `invoice.irp.failed` — IRP upload failed (retry scheduled)

### Ledger & reconciliation

- `reconcile.started` — auditor began a run
- `reconcile.finding` — a single invariant broke (one per finding)
- `reconcile.completed` — auditor finished
- `ledger.transaction.serializable.retry` — `P2002`/serialization
  conflict triggered a retry at the Serializable isolation level

### Compliance

- `dpdp.consent.withdrawn` — user or admin withdrew consent
- `dpdp.sweeper.counted` / `dpdp.sweeper.deleted` — retention sweep
- `msme.alert.logged` / `msme.alert.sent` — MSME 43B(h) deadline alert

### Subscription cron

- `subs.invoice.claimed` — an individual subscription was claimed for
  billing (atomic `updateMany`)
- `subs.invoice.created` — invoice row created
- `subs.invoice.skipped` — already claimed by another worker

### v2 subsystems — primary signal is the job summary line + `SystemEvent`

The #777/#778/#779 crons don't all emit bespoke `event:` log names; most
print a single structured **summary line** at completion and rely on
their idempotency stamps as the observability surface (you alert on the
_absence_ of progress, or on a backlog of un-stamped rows, not on a
per-row log). Know what each prints so you can build the alert:

| Subsystem                  | Job                               | Summary fields                                                                 | Audit / SystemEvent signal                                                                   |
| -------------------------- | --------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Cycle engine               | `advance-program-cycles`          | `scanned / rolled / closed / skipped`                                          | `PROGRAM_ASSIGNMENT_ROLLED` audit row per ROLL/CLOSE                                         |
| Contract auto-renew        | `auto-renew-contracts`            | `scanned / renewed / skipped`                                                  | `CONTRACT_AUTO_RENEWED` audit row                                                            |
| Contract expiry            | `expire-contracts`                | (expired count)                                                                | `CONTRACT_EXPIRED` audit row                                                                 |
| Dunning                    | `dunning`                         | `scannedStage1 / markedOverdue / scannedStage2 / remindersSent / suspended`    | `INVOICE_OVERDUE` (stage 1), `INVOICE_DUNNING_SUSPENDED` (stage 3, `ENABLE_DUNNING_SUSPEND`) |
| Overage timeout            | `timeout-member-overages`         | `scanned / timedOut`                                                           | — (member notify)                                                                            |
| Overage abandon sweep      | `sweep-abandoned-overage-charges` | `scanned / failed` + `::notice::`                                              | — (silent)                                                                                   |
| Wallet floor (notify-only) | `wallet-low-balance`              | `scanned / notified`                                                           | — (finance notify)                                                                           |
| Stuck-webhook re-drive     | `sweep-stuck-webhook-events`      | `scanned / redriven / recovered / stillFailing / newFailures / repeatFailures` | —                                                                                            |
| Orphaned top-up captures   | `sweep-orphaned-topup-captures`   | `scanned / recredited / stillFailing / mismatched / closed / cursorFailures`   | —                                                                                            |
| Outbound webhook dispatch  | `drain-webhook-outbox`            | `scanned / succeeded / retried / failed`                                       | `WEBHOOK`/WARN `SystemEvent` when backlog > 200                                              |

One failure surface the v2 crons share does not print a distinct
`event:` line:

- **Webhook secret rotation** is observable via the `WEBHOOK_SECRET_ROTATED`
  audit action + the 24h dual-sign window (`WEBHOOK_ROTATION_GRACE_MS`,
  `lib/enterprise/outbound-webhooks/signing.ts`). Alert on deliveries
  still failing **after** the grace window elapsed (the consumer never
  swapped to the new secret).

### Stream jobs on the operator surface (#1270)

Every scheduled Stream job is now listed by `/api/staff/system-jobs` and can be
run from `/api/admin/system-jobs/run`, using the same core function the workflow
calls. This closed two gaps at once. Before it, no Stream job appeared in either
catalogue, so the staff Jobs page could not show when any of them had last run;
and because `stream-sync` held a bespoke Redis lock rather than the fleet's
`withCronLock`, it wrote no `SystemJobExecution` row at all and would have shown
as never having run even after being listed.

| Job id                          | Summary fields                                                                                                                                       | What a non-zero value means                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stream-sync`                   | `staleIdentified / usersDeleted / failedDeletions`                                                                                                   | Users that exist on Stream but not here were removed. Persistent `failedDeletions` usually means a Stream rate limit.                                                                                                                                                                                                                                                                                                                                                   |
| `transfer-recordings`           | `processed / succeeded / failed / exhaustedReported`                                                                                                 | `failed` rows stay READY and retry next run; `exhaustedReported` rows hit the attempt cap and will lapse with Stream's fourteen-day copy; there is no requeue path, so page on it and fix the cause before the copy expires.                                                                                                                                                                                                                                            |
| `expire-recordings`             | `scanned / lapsed / expired / cleaned / failed`                                                                                                      | Recordings past retention (or whose Stream copy lapsed uncopied) were expired and their R2 and preview objects deleted. A non-zero `failed` is a DPDP erasure gap; the next run retries it.                                                                                                                                                                                                                                                                             |
| `reconcile-orphaned-recordings` | `scanned / recovered / stillMissing / unrecoverable`                                                                                                 | `recovered` is good news about the job and bad news about the webhook: the row exists only because a delivery was lost. `unrecoverable` counts recordings Stream has already deleted, and it only ever grows.                                                                                                                                                                                                                                                           |
| `reconcile-chat-channels`       | `marksFolded / rowsReconciled / rowsFailed / rowsBraked / channelsFrozen / channelsUnfrozen / channelsPurged / purgesPending / erasedAwaitingFreeze` | Chat channels brought to their desired members, read-only state and deletion. A non-zero `rowsFailed` retries with backoff; `rowsBraked` is a standing finding to read before anything else. `channelsPurged` counts deletions Stream confirmed, `purgesPending` those it is still running. `erasedAwaitingFreeze` counts DMs with an erased side not yet confirmed read-only after the run; non-zero also records the standing finding `chat-channel-erased-unfrozen`. |
| `reconcile-orphaned-sessions`   | `processed / reconciled / streamNotFound`                                                                                                            | Meeting sessions whose `call.session_ended` webhook never landed were closed.                                                                                                                                                                                                                                                                                                                                                                                           |

Two guards keep this fleet honest, and both are static, so they fail in CI rather
than in production. `__tests__/maintenance/cron-lock-registry.test.ts` re-derives
every scheduled workflow's entrypoint and asserts it takes a cron lock, which is
also what guarantees the `SystemJobExecution` row exists. `__tests__/maintenance/workflow-import-env.test.ts`
walks the same entrypoints' import graphs and fails if any of them reaches a
`server-only` module — the defect that had five workflows dying during module
evaluation, on every run, with no signal anywhere except a red Actions job that
nobody was watching.

---

## Alerts

The thresholds below are starting points — tune them per tenant once
you have 30 days of traffic data.

### Critical (page on-call immediately)

The money alerts (webhook backlog, ledger reconciler and wallet drift, signature failures, payout crashes, cycle-engine and renewal stalls, overage, dunning, wallet floor and MSME) are mapped to their conditions and runbooks in [money runbooks](../../finance/70-operations/05-money-runbooks.md#alerts-that-lead-to-a-runbook). The rows below are the platform alerts that are not about money, plus the subscription cron crash, which is a money alert remediated by money runbook 7.

Every row here represents a condition where money integrity, subscription continuity, or cycle correctness is at risk; each cell links to the runbook section that contains the remediation steps.

| Alert                   | Condition                                                                                                                   | Runbook                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Subscription cron crash | `subs.invoice.created` count = 0 for 2 consecutive days while `BillingSubscription` rows with `nextInvoiceAt < now()` exist | [money runbook 7](../../finance/70-operations/05-money-runbooks.md) |

### Warning (Slack, no page)

Each row describes a condition that signals a degraded but not yet broken state — IRP backlog, webhook grace-window lapses, dunning stalls — where a Slack notification gives the on-call team time to investigate before it escalates.

| Alert                                                            | Condition                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IRP upload failure rate                                          | `invoice.irp.failed` / `invoice.irp.attempted` > 20 % over a rolling hour, meaningful only once `PLATFORM_GSTIN` and the ClearTax credentials are set; the uploader and its retry are described in [GST invoices](../../finance/60-tax/02-gst-invoices-and-credit-notes.md) |
| Outbound webhook backlog                                         | `WEBHOOK`/WARN `SystemEvent` "queue backlog" (fires at > 200 due deliveries)                                                                                                                                                                                                |
| Webhook secret rotation not adopted                              | `WEBHOOK_DELIVERY_FAILED` for an endpoint still failing > 24h after its `WEBHOOK_SECRET_ROTATED` row (consumer never swapped — grace window lapsed)                                                                                                                         |
| DPDP sweeper not running                                         | No `consent-retention-sweeper` count run for 8 days. Deletion stays off by default until the hash-only archive exists, so a count without a delete is expected — **and note** the sweeper has no scheduled workflow today (see `runbooks` catalogue ⚠️)                     |
| Transactional email or Novu outbox dead-letter (`#1926`, `#531`) | Any Sentry error event with tag `outbox_dead_letter:true` (`subsystem:email` or `subsystem:novu`), or `email.outbox.pending` / `notifications.outbox.pending` gauge > 100 for 15 min                                                                                        |
| Database pool exhaustion (`#1696`, `#698`, `#1452`)              | Sentry events tagged `pool_exhaustion:true` > 5 in 10 min                                                                                                                                                                                                                   |

### Info (dashboard only)

These metrics require no immediate action but belong on a live dashboard as leading indicators — a rising serializable-retry rate or a deduplication spike can foreshadow the warning conditions above.

| Metric                                                                                                                      | Purpose                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `webhook.deduplicated` rate                                                                                                 | Healthy baseline for vendor retry behaviour                                                                                    |
| `ledger.transaction.serializable.retry` rate                                                                                | Rising rate signals contention hotspots                                                                                        |
| `pg_code:23P01` (`pg_constraint:occurrence_no_confirmed_overlap`) / `pg_code:23505` / `pg_code:40001` Sentry tags (`#1092`) | Tracks slot-overlap exclusion races, unique-constraint races, and serializable retries across booking and finance transactions |
| `email.outbox.sent` / `retried` / `dead_lettered` / `pending` (`email.outbox.drain` span)                                   | Transactional email & batch outbox relay health (`jobs/email/retry-failed-emails.ts`)                                          |
| `notifications.outbox.drained` / `retried` / `dead_lettered` / `pending` (`notifications.outbox.drain` span)                | Novu notification outbox relay health (`jobs/notifications/drain-notification-outbox.ts`)                                      |
| MRR / ARPU trends                                                                                                           | Business-health dashboard                                                                                                      |

---

## Dashboards

Keep each dashboard **single-responsibility**:

1. **Money dashboard**
   - Wallet balance by org (top 20)
   - Open invoices (`ISSUED` + overdue)
   - Last 24h payment volume (by gateway)
   - Last reconciler run status

2. **Ops dashboard**
   - Webhook backlog size
   - Subscription cron last run + row count
   - DPDP sweeper last run
   - MSME alerts last run + rows alerted

3. **Compliance dashboard**
   - Consent artifacts by state
   - IRP upload success rate
   - Retention sweeper delete count (when live mode is on)

---

## Manual spot-checks

Run these during release rollouts to confirm nothing regressed:

```bash
# Webhook smoke test (Razorpay)
node scripts/razorpay-test-webhook.ts --event payment.captured --org $ORG_ID

# Reconciler run against production — a full-scope POST answers 202 with the
# report id and finishes in the background (#1454); poll the row until
# summary.status is COMPLETED, then read ok.
REPORT_ID=$(curl -s -X POST "$PROD/api/admin/reconcile-ledgers" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}' | jq -r '.data.reportId')
curl -s "$PROD/api/admin/reconcile-ledgers?id=$REPORT_ID" \
  -H "Authorization: Bearer $TOKEN" | jq '.data | {status: .summary.status, ok}'

# MSME alert dry-run
npx tsx jobs/compliance/msme-payment-alerts.ts
```

All three should emit deterministic output — wrap them in Bash `set -e`
for CI.

---

## What we explicitly don't alert on

- **Individual failed logins** — SSO noise, handled by BetterAuth rate
  limiting.
- **Individual webhook retries** — Razorpay will retry up to 24h, and
  the dedup layer handles it. Alert only on aggregate backlog.
- **Cancelled subscriptions** — user action; the funnel analytics team
  owns this, not the SRE on-call.

This list grows over time. When in doubt, add the metric to the info
dashboard first; promote to warning/critical once you've seen the
baseline.

## Alerting sink — Better Stack Telemetry (#776 §K)

How a caught failure becomes a page. The `SystemEvent` row is the source
of truth (always written, even with the sink off); Better Stack is the
_delivery_ leg that turns a cold row into something an on-call human
actually sees. The flag `ENABLE_BETTERSTACK_TELEMETRY` is the only switch
between "rots in a table" and "wakes someone".

```mermaid
flowchart TD
  CS["emitter callsites:<br/>scripts/reconcile/ledger-drift-response.ts<br/>scripts/payouts/handle-stuck-payouts.ts<br/>scripts/cleanup/dispatch-outbound-webhooks.ts<br/>app/api/webhooks/razorpay/route.ts<br/>+ refund / reversal / earnings services"]
  CS --> REC["recordSystemEvent /<br/>recordSystemError<br/>(lib/enterprise/system-events.ts)"]
  REC --> DB[("SystemEvent row<br/>(source of truth,<br/>always written)")]
  REC --> GATE{ENABLE_BETTERSTACK_<br/>TELEMETRY === true<br/>+ token & URL set?}
  GATE -->|"no"| COLD["cold storage —<br/>queryable via<br/>GET /api/admin/system-events"]
  GATE -->|"yes (fire-and-forget,<br/>3s timeout, never blocks)"| BS["emitTelemetryLog →<br/>Better Stack Telemetry<br/>(lib/observability/<br/>betterstack-telemetry.ts)"]
  BS --> SEV{severity}
  SEV -->|"INFO"| DASH["dashboard / live tail<br/>(breadcrumb)"]
  SEV -->|"WARN"| BELL["Slack / bell<br/>(no page)"]
  SEV -->|"ERROR"| ONCALL["page on-call<br/>(reconcile crash,<br/>permanent payout failure,<br/>HMAC failure)"]
```

> The severity → channel mapping (INFO dashboard / WARN Slack / ERROR
> page) is **policy you configure in Better Stack**, not something the
> code enforces — the code only sets `level` from `SystemEventSeverity`
> (`lib/enterprise/system-events.ts` `severityToTelemetryLevel`). The
> _Alerts_ tables above are the contract for what each severity should
> route to.

`recordSystemEvent` / `recordSystemError` (`lib/enterprise/system-events.ts`)
write the `SystemEvent` table (source of truth) and, when
`ENABLE_BETTERSTACK_TELEMETRY=true` with `BETTERSTACK_SOURCE_TOKEN` +
`BETTERSTACK_INGEST_URL` set, **also** ship a JSON event to the Better Stack
Telemetry logs HTTP ingest (`lib/observability/betterstack-telemetry.ts`,
Bearer source token). The sink is best-effort and off the critical path — an
ingest outage never blocks the caller.

Wired page-worthy callsites: failed/crashed ledger reconcile
(`scripts/reconcile/ledger-drift-response.ts`, called by the `reconcile-ledgers` twin), permanently-failed payouts
(`scripts/payouts/handle-stuck-payouts.ts`), outbound webhook queue backlog
(`scripts/cleanup/dispatch-outbound-webhooks.ts`), and inbound HMAC verification
failures (`app/api/webhooks/razorpay/route.ts`). This is distinct from
`lib/betterstack.ts`, which drives the Uptime/Incident-Management API for
maintenance windows.
