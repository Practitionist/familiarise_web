# ADR: Outbox tables are named `<Thing>Outbox` and their drainer jobs `drain-<thing>-outbox` (rename D1), with the database names kept until the cutover

- **Status**: Accepted (owner decisions 2026-12-07). Rename D1 covers names only. The status-enum unification (D2) lands later, with the rebuild of the shared database.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: issue #3114 (outbox naming and one status enum); issue #3265 (the infrastructure tracker); `docs/decisions/2026-12-08-domain-vocabulary-rename.md` and `docs/decisions/2026-12-07-money-fields-paise-suffix.md` (the same map-then-remove mechanism); `lib/cron/AGENTS.md`

## Context

Five tables hold work that is staged in the business transaction and finished later by a drainer job: the email outbox, the newsletter batch outbox, the customer webhook outbox, the Stream revocation outbox and the vendor-erasure outbox. Their names said different things: `FailedEmail` is the main send path rather than a failure list, `OutboundWebhookDelivery` is a queue, and two others ended in `Retry`. The three drainers were called `retry-failed-emails`, `dispatch-outbound-webhooks` and `retry-moderation-enforcement`, so a reader could not tell from a name which table a job drains. `NotificationOutbox` and `drain-notification-outbox` already follow the pattern.

## Decided rules

### The naming rule

An outbox table is `<Thing>Outbox`. Its drainer job is `drain-<thing>-outbox`. The inbound table `WebhookEvent` is an inbox and keeps its name. One drainer may drain more than one table of the same family: `drain-email-outbox` drains `EmailOutbox` and `EmailBatchOutbox`, and `drain-vendor-revocations` drains `StreamRevocationOutbox` and `VendorErasureOutbox`.

### The map

| Kind  | Old                                            | New                        |
| ----- | ---------------------------------------------- | -------------------------- |
| Model | `FailedEmail`                                  | `EmailOutbox`              |
| Model | `FailedEmailBatch`                             | `EmailBatchOutbox`         |
| Model | `OutboundWebhookDelivery`                      | `WebhookOutbox`            |
| Model | `StreamRevocationRetry`                        | `StreamRevocationOutbox`   |
| Model | `VendorErasureRetry`                           | `VendorErasureOutbox`      |
| Job   | `retry-failed-emails`                          | `drain-email-outbox`       |
| Job   | `dispatch-outbound-webhooks`                   | `drain-webhook-outbox`     |
| Job   | `retry-moderation-enforcement`                 | `drain-vendor-revocations` |
| Audit | target kind `FailedEmail` (admin email replay) | target kind `EmailOutbox`  |

`NotificationOutbox` stays. Each model carries `@@map("<old table name>")`, so a schema-to-schema `prisma migrate diff` between `dev` and the branch prints an empty migration. The Prisma accessors (`prisma.emailOutbox`, `tx.webhookOutbox`, and so on) and the generated types (`Prisma.EmailOutboxWhereInput`, and so on) move with the models.

### What keeps the old names until the cutover

- Every sidecar in `prisma/sql/` and every raw SQL string (`$queryRaw`, `Prisma.sql`, the retention deletes and scrubs) still names the old tables, such as `"FailedEmail"`, and the partial indexes such as `FailedEmail_active_outbox_idx`, because the shared database still has them. The cutover removes the maps and renames those strings together.
- Index and constraint names that Prisma derives from a table name keep the old table name through the map.
- File names (`jobs/email/retry-failed-emails.ts`, `scripts/cleanup/dispatch-outbound-webhooks.ts`, `scripts/cleanup/retry-moderation-enforcement.ts`, `app/api/admin/failed-emails/`), local variable names and relation field names (`streamRevocationRetries`, `vendorErasureRetries`) move in the post-cutover sweep.
- Rows of `SystemJobExecution` written under the old job names keep them. There is no backfill: the history is mock data and a job's first run under its new name starts a new series.
- The `RetryStatus`, `DeliveryStatus` and `EmailDeliveryStatus` enums keep their values (see D2 below).

### Where a job name lives

A job's name is its key in `lib/cron/cleanup-registry.ts`, its entry in `TARGETS`, the offset, window and timeout tables in `lib/cron/schedule.ts`, the `withCronLock` name, the Sentry report keys inside the job and the `/api/cleanup/<job>` route, which is the one dynamic `[job]` route. The generated `docs/jobs/01-cron-jobs-reference.md` is rebuilt with `npm run cron:reference`. The operational-health backlog keys (`emailRetries`, `notificationRetries`) are not job names and keep their names.

## Owner steps after merge

No Better Stack monitor, heartbeat, alert or exploration and no Sentry cron monitor or alert rule names one of the three old jobs. Read on 2026-12-08: the monitors are the two site and health checks and the paused job fleet probe (`/api/health/jobs`); the heartbeats are `cron-tick` and the ops digest; the alerts and explorations are keyed on the summary fields `emailRetries` and `notificationRetries`; the one Sentry cron monitor is `cron-tick`. The owner steps are therefore only these:

1. Search Sentry issues and saved searches for the culprit `POST /api/cleanup/dispatch-outbound-webhooks`, `…/retry-failed-emails` and `…/retry-moderation-enforcement`. Open issues keep the old culprit; new events carry the new one. Nothing needs to change, but a saved search or ignore rule on the old culprit stops matching.
2. After the first tick, confirm in the back-office job console that the three jobs appear under their new names and that the old names show only history.

## D2: the status enum unification (implemented on the cutover baseline branch)

The specification is [the outbox status unification record](2026-12-08-outbox-status-unification.md); where it differs from the table below (a revocation or vendor-erasure row that gave up becomes `DEAD_LETTER`, not `RETRY`), that record wins.

D2 is `OutboxStatus { PENDING, IN_FLIGHT, RETRY, SENT, FAILED, DEAD_LETTER }` for every outbox, where `FAILED` means a terminal rejection and `DEAD_LETTER` means retries ran out. A `@map` cannot do it, because two old values (`RetryStatus.FAILED` and `DeliveryStatus.FAILED`) mean different things, so stored rows and code change together. It lands with the rebuild of the shared database, as the last schema change before the baseline is regenerated.

| Table                                                   | Old enum              | Old value         | New value                                                   |
| ------------------------------------------------------- | --------------------- | ----------------- | ----------------------------------------------------------- |
| `EmailOutbox`, `EmailBatchOutbox`, `NotificationOutbox` | `EmailDeliveryStatus` | all four values   | unchanged (`PENDING`, `RETRY`, `SENT`, `DEAD_LETTER`)       |
| `WebhookOutbox`                                         | `DeliveryStatus`      | `SUCCESS`         | `SENT`                                                      |
| `WebhookOutbox`                                         | `DeliveryStatus`      | `FAILED`          | `FAILED` (receiver rejected it, terminal)                   |
| `StreamRevocationOutbox`, `VendorErasureOutbox`         | `RetryStatus`         | `SUCCEEDED`       | `SENT`                                                      |
| `StreamRevocationOutbox`, `VendorErasureOutbox`         | `RetryStatus`         | `FAILED`          | `RETRY` (the last attempt failed and the next is scheduled) |
| `StreamRevocationOutbox`, `VendorErasureOutbox`         | `RetryStatus`         | `FAILED`, gave up | `DEAD_LETTER` (no `nextRetryAt`; the drainer stopped)       |

Work for D2: add the enum; point the six models at it; drop `EmailDeliveryStatus`, `DeliveryStatus` and `RetryStatus` once nothing uses them; change every reader and writer of `"SUCCESS"`, `"SUCCEEDED"` and the retry meaning of `"FAILED"`; update the sidecars whose predicates list statuses (`FailedEmail_active_outbox_idx`, `FailedEmailBatch_active_outbox_idx`, `NotificationOutbox_active_outbox_idx`, `FailedEmail_sent_unscrubbed_updatedAt_idx`, `stream_revocation_retry_open_key`); coordinate with the planned removal of `NotificationOutboxKind.BROADCAST`. Because an enum value rename rewrites stored rows, it is done on the rebuilt project, not with a map.

The change is implemented on the cutover baseline branch and reaches `dev` with the database rebuild: the enum, the six models, the named status sets in `lib/outbox/status.ts`, the reader and writer changes, the `stream_revocation_retry_open_key` predicate and six `*_retry_has_due_time` CHECKs. The four email and notification partial indexes kept their text.

## Alternatives not chosen

| Alternative                                       | Why it was rejected                                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rename the tables with `ALTER TABLE … RENAME` now | `dev`, previews and `prod` share one database, so running code would break during the deploy; the data is disposable and the cutover rebuilds it. |
| Rewrite the old `SystemJobExecution` job names    | The rows are mock data and a rewrite is a backfill for no reader; the new name starts a clean series.                                             |
| Keep the old job names until the cutover          | A job name is not covered by a map; renaming it later would repeat the sweep through the registry, the schedule, the tests and the docs.          |
| Rename files and variables in the same change     | It widens the diff with no schema or wire effect; the post-cutover sweep does it once.                                                            |

## Deprecated & Superseded Approaches

The names `FailedEmail`, `FailedEmailBatch`, `OutboundWebhookDelivery`, `StreamRevocationRetry` and `VendorErasureRetry` survive as database table names behind `@@map` until the cutover, and the job names `retry-failed-emails`, `dispatch-outbound-webhooks` and `retry-moderation-enforcement` survive in `SystemJobExecution` history and in decision records dated before this one, which are left as written.
