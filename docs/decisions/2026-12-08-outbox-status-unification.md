# ADR: One `OutboxStatus` for every outbox (rename D2): the six values, the old-to-new map per table, and the rebuild that carries it

- **Status**: Accepted by the owner on 8 December 2026, all seven decisions in the section "Decisions"; decisions 8 and 9 were added from the owner's review of the implementation on 9 December 2026. Implemented in #3332 on the `feat/cutover-baseline` branch, which reaches `dev` with the dev rebuild (see "Landing sequence"); until then `dev` still uses `EmailDeliveryStatus`, `DeliveryStatus` and `RetryStatus`.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: [outbox and drainer renames](2026-12-08-outbox-and-drainer-renames.md) (rename D1, which planned this change); [no message broker](2026-12-08-no-message-broker.md); [ADR 27](../enterprise/70-design-decisions/27-state-as-outbox-and-scheduled-ticker.md); [schema freeze and migration cutover](../prisma/02-schema-freeze-and-migration-cutover.md); `lib/cron/AGENTS.md`; `prisma/AGENTS.md`; issues #3114 and #3265.

## Context

Six tables hold work that is written inside a business transaction and finished later by a drainer job. This is the transactional outbox pattern: the row commits with the business change, so the change and the promise to tell somebody about it succeed or fail together, and a separate job delivers it afterwards. Rename D1 gave the tables one naming rule. Their status columns still use three different enums with overlapping, and in two cases conflicting, meanings.

A short glossary for this page:

- **Outbox row**: one pending delivery (an email, a bell, a customer webhook, a Stream access revocation, a vendor erasure step).
- **Drainer**: the registered job that reads due rows and delivers them. It runs on the ticker under `withCronLock` (`lib/cron/with-cron-lock.ts`), which takes a Postgres lease on `SystemJobExecution`.
- **CAS**: compare-and-set. A write whose `WHERE` clause names the status the writer expects, so a row that something else already settled is left alone (root `AGENTS.md`, section 2.2).
- **Dead letter**: a row the system has stopped retrying and that now waits for an operator.
- **Lease**: a claim that expires. A row marked `IN_FLIGHT` is owned by one attempt only until its `updatedAt` is older than the lease.

### What the six tables use today

| Model (database table)                             | Enum                  | Values                                                              | Drainer job                 |
| -------------------------------------------------- | --------------------- | ------------------------------------------------------------------- | --------------------------- |
| `EmailOutbox` (`FailedEmail`)                      | `EmailDeliveryStatus` | `PENDING`, `RETRY`, `SENT`, `DEAD_LETTER`                           | `drain-email-outbox`        |
| `EmailBatchOutbox` (`FailedEmailBatch`)            | `EmailDeliveryStatus` | the same four                                                       | `drain-email-outbox`        |
| `NotificationOutbox` (same name)                   | `EmailDeliveryStatus` | the same four                                                       | `drain-notification-outbox` |
| `WebhookOutbox` (`OutboundWebhookDelivery`)        | `DeliveryStatus`      | `PENDING`, `IN_FLIGHT`, `SUCCESS`, `RETRY`, `FAILED`, `DEAD_LETTER` | `drain-webhook-outbox`      |
| `StreamRevocationOutbox` (`StreamRevocationRetry`) | `RetryStatus`         | `PENDING`, `SUCCEEDED`, `FAILED`                                    | `drain-vendor-revocations`  |
| `VendorErasureOutbox` (`VendorErasureRetry`)       | `RetryStatus`         | the same three                                                      | `drain-vendor-revocations`  |

Three problems follow from this split. They are the reason for D2.

1. **The same word means different things.** `FAILED` on a webhook row means the receiver permanently rejected the delivery (a 4xx other than 408 and 429) or the endpoint was paused, and nothing will retry it. `FAILED` on a revocation or vendor-erasure row means the last attempt failed and the next one is scheduled. Reading a status column tells you nothing until you know which table it is on.
2. **The same outcome has three spellings.** A delivered row is `SENT`, `SUCCESS` or `SUCCEEDED` depending on the table.
3. **`RetryStatus` cannot say "gave up".** When a capped revocation or vendor-erasure row runs out of attempts, the drainer (`recordErasureOutboxOutcome` in `scripts/cleanup/retry-moderation-enforcement.ts`) writes `FAILED` with `nextRetryAt` set to null. That is the same status as a row that will be retried in two minutes, and only the null date tells them apart. The email, notification and webhook tables already have a `DEAD_LETTER` value for this; the two retry tables do not.

### How the drainers claim a row today

The industry pattern for a Postgres-backed queue has four parts: claim a batch of due rows so that two workers never take the same one (`SELECT ... FOR UPDATE SKIP LOCKED`), hold the claim under an expiring lease, count attempts, and move a row that exhausts them to a dead-letter state an operator can inspect and replay. The sources are listed in "Industry pattern and where this repository stands" below. The repository follows the pattern in a simpler form, and the differences are deliberate:

- **One drainer at a time per job.** `withCronLock` gives each drainer a Postgres lease, so the common case has no second worker to race. This is the same shape as the staged-job drain in the sources, which relies on one enqueuer holding a lock.
- **Settle by CAS.** Every settle names the status it expects. The email drainer's `settleEmail` and `settleBatch` write only `WHERE status IN ('PENDING', 'RETRY')`, so an attempt that lost a race changes nothing.
- **Provider idempotency keys cover the gap.** An email is sent under a key scoped to the row id, and a Novu trigger under the row's `transactionId`, so a repeated attempt is deduplicated by the vendor.
- **Only the webhook table claims per row.** `drain-webhook-outbox` runs with `failMode: "open"`, which means it may run unlocked when the lock table is unreachable. So `runDispatchTick` in `lib/enterprise/outbound-webhooks/worker.ts` takes a per-row claim: a CAS from the due status to `IN_FLIGHT` that also stamps `updatedAt`, and a row stuck in `IN_FLIGHT` for more than ten minutes (`IN_FLIGHT_STALE_MS`) is claimable again. That is a lease built from one column. The email, notification and revocation drainers run with `failMode: "closed"` and have no per-row claim.

### What the live database holds

Read-only counts on 8 December 2026 (UTC), on the one shared Supabase project that serves dev and prod:

| Table                                                               | Status        |  Rows | Notes                                                                                                                                                     |
| ------------------------------------------------------------------- | ------------- | ----: | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FailedEmail`                                                       | `DEAD_LETTER` | 1,532 | 1,401 are `held:pre-launch`, 128 are `suppressed:HARD_BOUNCE`, 2 were dead-lettered by hand, 1 is a provider idempotency error                            |
| `FailedEmail`                                                       | `SENT`        |    27 |                                                                                                                                                           |
| `NotificationOutbox`                                                | `SENT`        | 1,102 |                                                                                                                                                           |
| `NotificationOutbox`                                                | `DEAD_LETTER` |   156 | 151 are `HTTP 401: API Key not found`, 4 are Novu errors that name a workflow, 1 is `policy:audience_revoked`                                             |
| `NotificationOutbox`                                                | `PENDING`     |    32 | Oldest staged 9 November 2026; `attempts` is 0 and every `nextRetryAt` and `notBefore` is already past, so none has been drained (cause not investigated) |
| `StreamRevocationRetry`                                             | `SUCCEEDED`   |   376 | `attempts` is 0 on every one                                                                                                                              |
| `StreamRevocationRetry`                                             | `PENDING`     |     1 | Staged 12 November 2026; `attempts` is 0 and its `nextRetryAt` is past                                                                                    |
| `FailedEmailBatch`, `OutboundWebhookDelivery`, `VendorErasureRetry` | none          |     0 | Never written on this database                                                                                                                            |

Three facts matter for the design. No row anywhere is `RETRY`, `FAILED`, `IN_FLIGHT` or `SUCCESS`, so the value conversion has no live row to convert. The three tables that D2 changes the most (webhooks, vendor erasure and, for its `FAILED` rows, stream revocation) hold no data worth carrying. And 1,529 of the 1,532 dead-lettered emails are deliberate refusals, not exhausted retries. That last fact is the reason for decision 2.

## Industry pattern and where this repository stands

| Source                                                                                                                                  | What it establishes                                                                                                                                                                                                              | How this repository relates                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [Transactional outbox, microservices.io](https://microservices.io/patterns/data/transactional-outbox.html)                              | The message is stored in the same transaction as the business change; a separate relay publishes it; the relay can publish twice, so consumers must be idempotent.                                                               | The six tables, and the vendor idempotency keys.                                                                                         |
| [Transactionally staged job drains, Brandur](https://brandur.org/job-drain)                                                             | Jobs are staged in a table inside the transaction, one enqueuer drains them and deletes them after a successful send; the article describes at-least-once delivery. It uses a lock so only one enqueuer runs, not `SKIP LOCKED`. | The same single-drainer shape, with `withCronLock` as the lock.                                                                          |
| [PostgreSQL `SELECT`, locking clause](https://www.postgresql.org/docs/current/sql-select.html)                                          | `SKIP LOCKED` skips rows another transaction holds. The manual says it gives "an inconsistent view of the data", is not for general-purpose work, and can avoid lock contention between several consumers of a queue-like table. | Not used. There is one consumer per job, and a CAS claim by id is safe without row locks. See decision 6.                                |
| [Oban job states](https://oban.hexdocs.pm/Oban.Job.html)                                                                                | `retryable` means failed with attempts left; `discarded` means failed and out of attempts, or told to stop; `cancelled` means stopped on purpose; `max_attempts` moves a job to `discarded`.                                     | `RETRY` and `DEAD_LETTER` match `retryable` and `discarded`. `FAILED` has no exact Oban twin; it is closest to a discard on first sight. |
| [River, job retries](https://riverqueue.com/docs/job-retries)                                                                           | A job is retried until its attempt limit (25 by default, including the first run) and is then discarded. River also recovers jobs left in the running state with a separate rescuer.                                             | Our webhook `IN_FLIGHT` plus the ten-minute stale reclaim is the rescuer, folded into the claim.                                         |
| [Amazon SQS dead-letter queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html) | A message moves to a dead-letter queue after `maxReceiveCount` failed receives; the dead-letter queue exists so people can inspect why, and a redrive moves messages back.                                                       | `DEAD_LETTER` means "retries ran out"; an operator replay is the redrive.                                                                |
| [Stripe webhooks, automatic retries](https://docs.stripe.com/webhooks)                                                                  | Stripe retries a failed delivery with exponential backoff for up to three days in live mode, shows each event as Delivered, Pending or Failed, and lets a person resend manually.                                                | The webhook ladder (1 min, 5 min, 30 min, 2 h) and the operator redeliver route.                                                         |

The one place this record departs from the common vocabulary is `FAILED`. Oban and River have no separate state for "rejected on the first attempt, never retried"; they either discard or cancel. The repository already has that case on the webhook table (a receiver that answers 410 will not change its mind), and the owner has chosen to keep it visible as its own value.

## The enum

```prisma
/// Shared by every outbox table. PENDING and RETRY are due work, IN_FLIGHT is a claimed row,
/// SENT, FAILED and DEAD_LETTER settle it. A table reaches only the values its drainer writes.
enum OutboxStatus {
  PENDING
  IN_FLIGHT
  RETRY
  SENT
  FAILED
  DEAD_LETTER
}
```

| Value         | Meaning                                                                                                                                             | Who writes it                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `PENDING`     | Staged with the business change; the first attempt has not been made, or is held until `nextRetryAt` or `notBefore`.                                | The producer, inside its transaction. An operator replay writes it too.     |
| `IN_FLIGHT`   | Claimed by one attempt. Reclaimable once `updatedAt` is older than the lease. Used by `WebhookOutbox` only.                                         | The webhook drainer, by CAS from `PENDING`, `RETRY` or a stale `IN_FLIGHT`. |
| `RETRY`       | An attempt failed in a way a later attempt may fix, and `nextRetryAt` says when. Always has a `nextRetryAt`.                                        | A drainer, after a transient failure with attempts left.                    |
| `SENT`        | The vendor or receiver accepted it. Terminal. Retention prunes it after 30 days, and a `DEAD_LETTER` row after 90 (`prune-system-job-executions`).  | A drainer, or the post-commit fast path.                                    |
| `FAILED`      | The other side permanently rejected it, or the destination was switched off. No retry will help. Terminal, replayable by an operator.               | The webhook drainer only, in this change.                                   |
| `DEAD_LETTER` | The system stopped trying and a person must decide: attempts ran out, or a policy refused it (see decision 2). Terminal, replayable by an operator. | Every drainer.                                                              |

### State diagram

```mermaid
stateDiagram-v2
    [*] --> PENDING: staged in the business transaction
    PENDING --> IN_FLIGHT: webhook drainer claims it
    RETRY --> IN_FLIGHT: webhook drainer claims it
    IN_FLIGHT --> IN_FLIGHT: lease expired, claimed again
    PENDING --> SENT: accepted
    RETRY --> SENT: accepted
    IN_FLIGHT --> SENT: accepted
    PENDING --> RETRY: transient failure, attempts left
    IN_FLIGHT --> RETRY: transient failure, attempts left
    PENDING --> DEAD_LETTER: attempts ran out or refused
    RETRY --> DEAD_LETTER: attempts ran out or refused
    IN_FLIGHT --> DEAD_LETTER: attempts ran out
    IN_FLIGHT --> FAILED: permanent rejection
    PENDING --> FAILED: endpoint switched off
    RETRY --> FAILED: endpoint switched off
    FAILED --> PENDING: operator replay
    DEAD_LETTER --> PENDING: operator replay or re-arm
    SENT --> PENDING: webhook redeliver
    SENT --> [*]: pruned after retention
    FAILED --> [*]: pruned after retention
    DEAD_LETTER --> [*]: pruned after retention
```

The diagram is the union over all six tables. A table without a per-row claim (email, notification, revocation, vendor erasure) goes straight from `PENDING` or `RETRY` to its outcome, and only the webhook table passes through `IN_FLIGHT`.

Each edge has an enforcer today. The producer's transaction and the vendor idempotency keys stand behind the first and last rows of the diagram. Every drainer write names the status it expects (CAS in `WHERE`). The webhook redeliver route (`app/api/organizations/[orgId]/webhooks/[endpointId]/deliveries/[deliveryId]/redeliver/route.ts`) requeues only rows that are `SENT`, `FAILED` or `DEAD_LETTER`. The admin email replay (`app/api/admin/failed-emails/route.ts`) requeues only `DEAD_LETTER` rows and records an audit entry. `enqueueStreamRevocationRetries` in `lib/stream/revocation-intents.ts` re-arms a revocation row that is not yet delivered.

## The map from old to new, table by table

| Table                                                   | Old value                        | New value     | Rule                                                                                            |
| ------------------------------------------------------- | -------------------------------- | ------------- | ----------------------------------------------------------------------------------------------- |
| `EmailOutbox`, `EmailBatchOutbox`, `NotificationOutbox` | all four                         | the same four | Unchanged. `FAILED` and `IN_FLIGHT` are not reached.                                            |
| `WebhookOutbox`                                         | `PENDING`, `IN_FLIGHT`, `RETRY`  | the same      | Unchanged.                                                                                      |
| `WebhookOutbox`                                         | `SUCCESS`                        | `SENT`        | A rename.                                                                                       |
| `WebhookOutbox`                                         | `FAILED`, `DEAD_LETTER`          | the same      | Unchanged. `FAILED` is a permanent 4xx or a switched-off endpoint; `DEAD_LETTER` is exhaustion. |
| `StreamRevocationOutbox`, `VendorErasureOutbox`         | `PENDING`                        | `PENDING`     | Unchanged.                                                                                      |
| `StreamRevocationOutbox`, `VendorErasureOutbox`         | `SUCCEEDED`                      | `SENT`        | A rename.                                                                                       |
| `StreamRevocationOutbox`, `VendorErasureOutbox`         | `FAILED` with a `nextRetryAt`    | `RETRY`       | The last attempt failed and the next one is scheduled.                                          |
| `StreamRevocationOutbox`, `VendorErasureOutbox`         | `FAILED` with `nextRetryAt` null | `DEAD_LETTER` | The drainer gave up after the cap (`gaveUp` in `recordErasureOutboxOutcome`).                   |

The last row corrects the D1 table, which mapped every `RetryStatus.FAILED` to `RETRY`. A gave-up row written as `RETRY` with a null `nextRetryAt` is kept out of the due query only by its attempt count (`streamRevocationDueWhere` and `vendorErasureDueWhere` both require `attempts` below the cap), so it would read as retrying while nothing ever retries it, and the operator views that look for dead letters would not show it. The sidecar CHECK in decision 5 exists to make that mistake impossible.

Because the rebuilt database starts empty, the map above is applied to code and tests only. If the owner instead restores today's rows into the rebuilt project, the conversion is one statement per column, run after the old partial indexes are dropped and before they are recreated:

```sql
ALTER TABLE "OutboundWebhookDelivery" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "OutboundWebhookDelivery" ALTER COLUMN "status" TYPE "OutboxStatus"
  USING (CASE "status"::text WHEN 'SUCCESS' THEN 'SENT' ELSE "status"::text END)::"OutboxStatus";
ALTER TABLE "OutboundWebhookDelivery" ALTER COLUMN "status" SET DEFAULT 'PENDING';

ALTER TABLE "StreamRevocationRetry" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "StreamRevocationRetry" ALTER COLUMN "status" TYPE "OutboxStatus"
  USING (CASE
    WHEN "status"::text = 'SUCCEEDED' THEN 'SENT'
    WHEN "status"::text = 'FAILED' AND "nextRetryAt" IS NULL THEN 'DEAD_LETTER'
    WHEN "status"::text = 'FAILED' THEN 'RETRY'
    ELSE "status"::text END)::"OutboxStatus";
ALTER TABLE "StreamRevocationRetry" ALTER COLUMN "status" SET DEFAULT 'PENDING';
```

`VendorErasureRetry` takes the same statement as `StreamRevocationRetry`, and the three email-family tables take `USING "status"::text::"OutboxStatus"`. This is a contingency only; no migration file is proposed, and it is not run against the shared database.

## The exact edits (planned)

### `prisma/schema.prisma`

1. Add `enum OutboxStatus` (above) after `VendorErasureOutbox`, where `RetryStatus` sits now, because the repository declares an enum after the last model that uses it.
2. Change the type of `status` to `OutboxStatus` on `WebhookOutbox`, `EmailOutbox`, `EmailBatchOutbox`, `NotificationOutbox`, `StreamRevocationOutbox` and `VendorErasureOutbox`. Each keeps `@default(PENDING)`. The two raw `@@index([status, nextRetryAt])` declarations and the `@@map` names do not change.
3. Delete `DeliveryStatus`, `EmailDeliveryStatus` and `RetryStatus`, and move the "deliberately shared" comment onto `OutboxStatus`.
4. Hand-edit only those lines and run `npx prisma validate`. Do not run `prisma format`: it re-spaces unrelated lines, and the shorter type name would change the alignment of every neighbouring column.
5. Run `npx prisma generate` inside the heavy lock, as the worktree rules require.

The baseline (`0_baseline`, generated from the schema at the freeze) then contains one `CREATE TYPE "OutboxStatus"` and no `DeliveryStatus`, `EmailDeliveryStatus` or `RetryStatus`.

### `prisma/sql/check-constraints.sql`

| Object                                                                                                        | Change                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stream_revocation_retry_open_key`                                                                            | Predicate `"status" <> 'SUCCEEDED'` becomes `"status" <> 'SENT'`. A `DEAD_LETTER` row still holds the key, exactly as a gave-up `FAILED` row does today, so a new revocation re-arms it instead of creating a second open row.                                                                                                |
| `FailedEmail_active_outbox_idx`, `FailedEmailBatch_active_outbox_idx`, `NotificationOutbox_active_outbox_idx` | No text change. `IN ('PENDING', 'RETRY')` is still correct and the literals now compare against `OutboxStatus`.                                                                                                                                                                                                               |
| `FailedEmail_sent_unscrubbed_updatedAt_idx`                                                                   | No text change.                                                                                                                                                                                                                                                                                                               |
| six new CHECK constraints (decision 5)                                                                        | `CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL)`, one per table, named `failed_email_retry_has_due_time`, `failed_email_batch_retry_has_due_time`, `notification_outbox_retry_has_due_time`, `outbound_webhook_retry_has_due_time`, `stream_revocation_retry_has_due_time` and `vendor_erasure_retry_has_due_time`. |

The sidecars keep the current table names until the cutover sweep renames them, as the D1 record decided. The existing statement for the open key is `CREATE UNIQUE INDEX IF NOT EXISTS`, so a database that already has the old predicate would keep it; this is harmless on the rebuilt database and is the reason the change must not be applied to the shared one. `scripts/ci/check-db-sidecars.ts` counts sidecar objects by name, so the six constraints are picked up without a change to the script.

## The code changes (planned)

| Area                   | File and function                                                                                                                                                                                                                                                                                                                  | Change                                                                                                                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Webhook writer         | `lib/enterprise/outbound-webhooks/worker.ts`, `recordSucceededDelivery`                                                                                                                                                                                                                                                            | Write `SENT` instead of `SUCCESS`. The `DeliveryRow` type uses `OutboxStatus`.                                                                                                                                                                               |
| Webhook readers        | the redeliver route; `WebhooksPanel.tsx` (`DELIVERY_STATUS`, `REDELIVERABLE`); `scripts/cleanup/archive-webhook-events.ts` (`outboundDeliveryBatch`, raw SQL on the old table name)                                                                                                                                                | `SUCCESS` becomes `SENT` in the allowed-status lists, the label map and the retention delete. The label stays "Delivered".                                                                                                                                   |
| Revocation writer      | `scripts/cleanup/retry-moderation-enforcement.ts`, `recordErasureOutboxOutcome`                                                                                                                                                                                                                                                    | An error with attempts left writes `RETRY`; an error past the cap on a capped kind writes `DEAD_LETTER` with `nextRetryAt` null; success writes `SENT`.                                                                                                      |
| Revocation selectors   | the same file: `streamRevocationDueWhere`, `vendorErasureDueWhere`, `finalizeCompletedErasureRequests`                                                                                                                                                                                                                             | The due filters take `PENDING` and `RETRY`. The erasure-completion filter takes "not `SENT`", so a `DEAD_LETTER` row keeps the request `IN_PROGRESS`.                                                                                                        |
| Revocation intents     | `lib/stream/access-revocation.ts` (`settleIntents`, `settleSeatIntents`, `recordIntentFailure`, `loadSeatCursors`, `saveSeatCursors`, `seatsWithoutOpenSeatIntent`); `lib/stream/revocation-intents.ts`, `enqueueStreamRevocationRetries`; `lib/stream/conduct-call-block.ts`, `openIntent`; `lib/support/conduct-removal-case.ts` | Every "not `SUCCEEDED`" becomes "not `SENT`". `{ in: ["PENDING", "FAILED"] }` becomes `{ in: ["PENDING", "RETRY"] }`, and `recordIntentFailure` writes `RETRY`.                                                                                              |
| Erasure staging        | `lib/compliance/erasure/scrub-user.ts` (the vendor and principal-revocation settle writes)                                                                                                                                                                                                                                         | `FAILED` becomes `RETRY`, `SUCCEEDED` becomes `SENT`.                                                                                                                                                                                                        |
| Backlog readers        | `lib/stream/revocation-retry-policy.ts` (`PAST_CAP_REVOCATION_WHERE`); `lib/observability/ops-digest.ts`, `revocationSection`                                                                                                                                                                                                      | `[PENDING, FAILED]` becomes `[PENDING, RETRY]`; the collaborator count uses "not `SENT`" so a dead-lettered revocation still shows as owed.                                                                                                                  |
| Retention              | `scripts/cleanup/prune-system-job-executions.ts`, `settledRevocationWhere`                                                                                                                                                                                                                                                         | `SUCCEEDED` becomes `SENT`. Unsettled and dead-lettered rows are still never candidates.                                                                                                                                                                     |
| Email and notification | `jobs/email/retry-failed-emails.ts`, `lib/novu/outbox.ts`, `lib/email/deliver.ts`, `app/api/admin/failed-emails/route.ts` (its `StatusSchema`)                                                                                                                                                                                     | No behaviour change. Type names only: the compiler points at every `EmailDeliveryStatus` use.                                                                                                                                                                |
| Shared constants       | a new `status` module in a new `outbox` folder under `lib` (decision 4, planned)                                                                                                                                                                                                                                                   | Three named sets and a test that partitions the enum.                                                                                                                                                                                                        |
| Docs                   | `docs/enterprise/40-compliance-and-data/04-outbound-webhooks.md`, `docs/jobs/03-job-machinery-catalog.md`, `docs/notifications/06-schema-reference.md`, `docs/compliance/02-dpdp-and-privacy.md`, the D1 record's D2 section, `lib/cron/AGENTS.md`, `prisma/AGENTS.md`, the jobs and schema skills                                 | Use the new names. The two webhook pages also say a delivery ends `FAILED` after its last attempt; the worker writes `DEAD_LETTER` there (`MAX_ATTEMPTS` is 5), so the same pass corrects the wall-clock figure to the 2 h 36 min the ladder really reaches. |

Names that do not change: the job names, the table names behind `@@map`, the Sentry metric names (`email.outbox.dead_letter`, `notifications.outbox.transition` with its `status` attribute) and the Better Stack alerts, which key on `emailRetries` and `notificationRetries` rather than on any status value (read on 8 December 2026). The one wire-visible change is the webhook deliveries list, which returns the raw status to the organisation's own dashboard: its `SUCCESS` becomes `SENT`. The payload a receiving customer gets does not carry the status.

## Worked examples

**A retry that runs out.** On Monday 14 December 2026 at 10:00 IST (04:30 UTC) Priya asks for her account to be erased. The scrub transaction stages a `VendorErasureOutbox` row for her Novu subscriber as `PENDING` with `attempts` 0 and a null `nextRetryAt`, and the scrub itself makes the first attempt straight after commit. The drainer then runs every 30 minutes, at :25 and :55 IST, and the vendor keeps refusing:

| When (IST) | Attempt | Result                            | Row after the attempt                        |
| ---------- | ------: | --------------------------------- | -------------------------------------------- |
| 10:00      |       1 | refused (the scrub's own attempt) | `RETRY`, `nextRetryAt` 10:01                 |
| 10:25      |       2 | refused                           | `RETRY`, `nextRetryAt` 10:30                 |
| 10:55      |       3 | refused                           | `RETRY`, `nextRetryAt` 11:25                 |
| 11:25      |       4 | refused                           | `RETRY`, `nextRetryAt` 13:25 (2 hours later) |
| 13:25      |       5 | refused                           | `RETRY`, `nextRetryAt` 21:25 (8 hours later) |
| 21:25      |       6 | refused, the cap of 6 is reached  | `DEAD_LETTER`, `nextRetryAt` null            |

Run times are approximate: a run that lands a few seconds before a row's due time takes the row at the next run, 30 minutes later.

Today the last row says `FAILED`, indistinguishable from the first. After D2 it says `DEAD_LETTER`. Priya's `ErasureRequest` stays `IN_PROGRESS`, because `finalizeCompletedErasureRequests` completes a request only when no outbox row for it is unsent. That filter must read "not `SENT`", not "`PENDING` or `RETRY`": with the second spelling a dead-lettered vendor step would let the request complete with the vendor never erased.

**A webhook.** An organisation's endpoint answers 503 to every attempt. The ladder is 1 min, 5 min, 30 min and 2 h, and `MAX_ATTEMPTS` is 5, so the row cycles through `RETRY` after each of the first four attempts and the fifth failed attempt writes `DEAD_LETTER`. At least 2 h 36 min separate the first attempt from the last, and in practice more, because the drainer runs every 15 minutes. The same endpoint answering 410 on the first attempt writes `FAILED` at once, because a 4xx other than 408 and 429 will not change on a retry. An operator can redeliver either, and a delivered row (`SENT`) can be redelivered too.

## Test plan

The plan is red first: write each test against the new vocabulary before the change, see it fail for the stated reason, then make the change.

1. **Red-first, the one that matters: a gave-up row is `DEAD_LETTER` and blocks erasure completion.** In `__tests__/moderation/retry-enforcement-sweep.test.ts`, drive a capped vendor-erasure row through its sixth failed attempt and assert the write is `{ status: "DEAD_LETTER", attempts: 6, nextRetryAt: null }`. Then, in a database-tier test (`__tests__/db/`, real Postgres in CI), stage an `IN_PROGRESS` `ErasureRequest` with two vendor rows, let the drainer settle one `SENT` while the other is already `DEAD_LETTER`, and assert the request stays `IN_PROGRESS`. Against today's code the first fails because the write is `FAILED`; against the naive D1 map (`FAILED` becomes `RETRY` only) it fails because the row is `RETRY` with a null date; against a "`PENDING` or `RETRY`" completion filter the second fails because the request completes.
2. **Per-table transition tests** keep their current shape with the new values: the webhook worker and lifecycle suites assert `SENT` on a 2xx; the revocation suites assert `SENT` on success and `RETRY` on a transient failure.
3. **Partition test for the planned `status` module**: every `OutboxStatus` value belongs to exactly one of the drainable, delivered and parked sets, and the derived owed set equals drainable plus parked, so adding a seventh value fails the build until it is classified.
4. **Sidecar tests**: a database-tier test inserts a `RETRY` row with a null `nextRetryAt` into each of the six tables and expects the CHECK to refuse it, and checks that a second open `StreamRevocationOutbox` row for the same `(kind, planId, userId)` is refused while a `DEAD_LETTER` row exists and accepted once the first is `SENT`.
5. **Wire and retention**: the redeliver route refuses a `PENDING` row and accepts `SENT`, `FAILED` and `DEAD_LETTER`; the archive and prune tests delete `SENT` rows and keep owed rows.
6. **Gates**: `npx tsc --noEmit` (the compiler finds every remaining old literal), `npm run lint`, `npx prisma validate`, `npx tsx scripts/ci/check-db-sidecars.ts` against the rebuilt database, and `TZ=UTC npx jest` on the touched suites, because local runs use IST and CI runs UTC.

## Landing sequence

1. **Do not merge before the rebuild.** `dev`, previews and `prod` share one database. The moment the code writes `SENT` to a column whose type is still `RetryStatus`, every drainer fails. `db push` cannot cast an enum column, so there is no expand-and-contract path that is also small, and root `AGENTS.md` section 1.2 forbids the dual-read shims it would need.
2. Prepare the implementation as a draft pull request on `dev` and keep it up to date, with the full jest and database tiers green.
3. On the day of the rebuild, in this order: the owner builds the project from the schema on the pull request branch (the last schema change before `0_baseline` is generated), applies the sidecars, merges the pull request, and only then points the deployments at the new project.
4. The rest of the cutover is unchanged: the baseline is generated from this schema, and the post-cutover sweep renames the tables, sidecar names and raw SQL strings that the D1 and rename C records deferred.
5. The coordinated removal of `NotificationOutboxKind.BROADCAST` is a separate schema edit that belongs in the same freeze window; it does not touch any status column.

## Decisions

The owner accepted these on 8 December 2026. The alternatives that were weighed and not chosen are in "Deprecated & Superseded Approaches".

1. **The value set.** `OutboxStatus` has the six values `PENDING`, `IN_FLIGHT`, `RETRY`, `SENT`, `FAILED` and `DEAD_LETTER`. A table reaches only the values its drainer writes, and an unused value on a table costs nothing: Oban and River also share one state set across queues, and the webhook claim is a real state that a reader of the column needs to see.
2. **Terminal refusals stay `DEAD_LETTER`.** Held pre-launch mail, suppressed recipients, single-use credential mail, a provider-window expiry and a revoked-audience bell remain `DEAD_LETTER`, with the reason in `lastError`. `DEAD_LETTER` therefore means "stopped; an operator may replay", and `FAILED` means "the other side permanently rejected it or the destination was switched off", which only the webhook drainer writes in this change. `DEAD_LETTER_EMAIL_WHERE` in `lib/backoffice/queue-predicates.ts` keeps its prefix list for the expected refusals. Reason: moving them would rewire the email and notification operator queues, the held-mail digest section, the admin replay and the retention prune, and none of that is needed to unify the vocabulary. Live, 1,529 of 1,532 dead-lettered emails are such refusals.
3. **A row that gave up becomes `DEAD_LETTER`, not `RETRY`.** A capped `StreamRevocationOutbox` or `VendorErasureOutbox` row that runs out of attempts is written `DEAD_LETTER` with a null `nextRetryAt`. This corrects the D1 table.
4. **A shared status-set module.** A new `status` file in a new `outbox` folder under `lib` exports three typed sets that do not overlap, so they partition the enum: drainable (`PENDING`, `RETRY`, `IN_FLIGHT`), delivered (`SENT`) and parked (`FAILED`, `DEAD_LETTER`). "Owed" (everything that is not `SENT`) is the union of drainable and parked, and is exported as a derived value rather than as a fourth set. A partition test classifies every value. Reason: the bug that the red-first test catches is a call site that wrote the wrong one of two near-identical lists, and a named set removes the choice.
5. **Six sidecar CHECKs.** Each of the six tables gets `CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL)`, so Postgres refuses the stuck-retry state at write time instead of a reconciler finding it later (`prisma/AGENTS.md`, section 1). Every current `RETRY` writer sets the date (the email, notification and webhook drainers, and `recordErasureOutboxOutcome`), and the live database holds no `RETRY` row.
6. **The claim model is left as it is.** No `SKIP LOCKED`, and no `IN_FLIGHT` on the tables that do not use it. One drainer per job under `withCronLock`, CAS settles and vendor idempotency keys already give at-least-once delivery without a duplicate effect, and `SKIP LOCKED` earns its keep only with several concurrent consumers of one table, which this repository does not have. The revisit triggers are in the no-message-broker record.
7. **Landing.** The implementation pull request is held until the dev rebuild and merges as described in "Landing sequence".
8. **An erasure request completes in one conditional write.** `completeErasureRequestIfSettled` (`lib/compliance/erasure/request-completion.ts`) moves an `ErasureRequest` from `IN_PROGRESS` to `COMPLETED` only where no `StreamRevocationOutbox` or `VendorErasureOutbox` row of the request is owed (`OUTBOX_OWED`, so a `DEAD_LETTER` step blocks it). The retry sweep and the admin process route both complete through it, so neither can close a request the other still owes work on. While a step is owed, the route answers 202 with `owedSteps` (vendor steps and Stream revocations) and stays callable; reprocessing re-arms the request's dead-lettered vendor steps (`PENDING`, attempts 0) for the sweep. A manual retry recorded at or past the attempt cap stays `DEAD_LETTER`, because the sweep's due query no longer reaches it. Two attempts can overlap (an admin call and the sweep), so every outcome write is conditional. A vendor step's outcome is written only over the `status` and `attempts` it was computed from, and is recomputed when another attempt moved the row first (`recordVendorStep` in `lib/compliance/erasure/vendor-step.ts`, used by the scrub and the sweep alike), so the count and the status always agree: two attempts that fail at once at 4 leave `DEAD_LETTER` at 6, never a `RETRY` at the cap that no drainer reads. The sweep writes a Stream revocation only over the drainable status and the generation (`attempts`, `nextRetryAt`) it read, and the scrub's own revocation settle (`settleErasureRevocation`) writes a failure only `WHERE status <> 'SENT'`. The other four outboxes do not have this race: their drainers set the status and the count in one statement from one read, and their due queries do not filter on the count. The scrub stages its vendor steps with `createMany` and `skipDuplicates`, so a second scrub of the same request never resets a settled step to `PENDING`. The route writes the request's status only while it is `PENDING` or `IN_PROGRESS`, answering 409 once another attempt completed it.
9. **Every external side effect of an erasure is a step row, stored files included.** `ErasureVendor` gains `STORAGE`: one `VendorErasureOutbox` row per request for the user's stored files (Supabase Storage objects, R2 recordings and Stream's recording copies), next to the Novu, Stream and Razorpay rows. The scrub stages it in its own transaction and settles it after the deletions; the repeat scrub and the sweep re-run the deletions through `retryErasedUserStoredFiles` in `lib/compliance/erasure/scrub-user.ts`, which is safe to repeat because each pass re-reads what is left and a missing object counts as deleted. It takes the same six-attempt cap, dead letter and re-arm as every other vendor step, and `OUTBOX_OWED` keeps the request open until it is `SENT`. This is the transactional outbox applied to the erasure's own side effects: the intent to delete commits with the scrub, and a relay finishes it later ([microservices.io](https://microservices.io/patterns/data/transactional-outbox.html); [AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)). Without the row, a storage failure lived only in the route's response, so the sweep could complete the request while a file was still stored. The step is `SENT` only when a fresh listing proves the files gone: each Supabase owner folder is listed again from the start after its deletes until a listing comes back empty (offset pages shift while objects are deleted, so a paged pass can skip a file), the R2 prefix `recordings/<id>/` is listed once more after its deletes, and Stream's recording list must no longer name the file. A bucket that does not exist yet (buckets are created on their first upload) lists as empty, while any other listing error leaves the step owed. Supabase's cursor-paged `listV2` would avoid the offset shift, but `@supabase/storage-js` 2.118 marks it experimental, so the deletion does not depend on it.
10. **The stored-file check counts only after every earlier writer has ended.** An empty listing does not prove a file gone while something that began before the erasure can still write one: a Supabase signed upload URL is valid for two hours ([Supabase Storage reference](https://supabase.com/docs/reference/javascript/storage-from-createsigneduploadurl), and the `createSignedUploadUrl` comment in the installed `@supabase/storage-js` 2.118), an R2 upload URL for one hour, and a recording copy for 12 minutes. `LATE_WRITE_WINDOW_MS` (`lib/compliance/erasure/storage-hold.ts`) is therefore three hours: the two-hour URL, and an hour for a body still arriving on it. A clean deletion pass settles the `STORAGE` step `SENT` only when it began at least that long after the erasure, and after the latest 1:1 recording the erasure removed. Until then the step stays `PENDING` with `nextRetryAt` set to that time and the reason in `lastError`; waiting costs no attempt, so it can never dead-letter, and the compliance page shows the reason under the request's status. No column was added: `User.erasedAt` and `Recording.removedAt` already hold the two times.

    The closing pass looks where a late write lands: the R2 prefix of every 1:1 recording removed since the erasure, every file Stream still lists for the person's 1:1 calls of the last 15 days (named by a `Recording` row or not, because Stream keeps a copy for 14 days and its ready webhook can be late), the staged uploads of their profile and session documents, their aborted multipart uploads, and product files created in the last day. Two writers are refused instead of waited for: `recording_ready` and the Stream sync discard a 1:1 recording whose learner or expert has been erased (`recordingDiscardReason`), and the scrub aborts anyone's running upload of such a session. An erased account cannot mint a new URL: the scrub deletes its sessions and sign-in accounts, the session cookie cache is off, and impersonation is off.

    **Worst case.** Three hours plus one 30-minute sweep tick, so three and a half hours. If the closing pass finds a recording that slipped in, it removes it and waits once more: seven hours. A vendor that is down adds the ordinary retry ladder (1 min, 5 min, 30 min, 2 h, 8 h), after which the step is a dead letter that an admin re-arms. The scrub of the person's own rows is immediate in every case.

## Implementation items for the cutover (planned)

The specification found these two items. Everything else the change touches is in "The exact edits" and "The code changes" above.

1. **The erasure-completion red-first test.** Write test 1 of the test plan before any change: a capped vendor-erasure row that fails its sixth attempt is written `DEAD_LETTER` with a null `nextRetryAt`, and an `IN_PROGRESS` `ErasureRequest` that has one `SENT` and one `DEAD_LETTER` outbox row stays `IN_PROGRESS`. It pins `finalizeCompletedErasureRequests` in `scripts/cleanup/retry-moderation-enforcement.ts` to the "not `SENT`" filter, so a dead-lettered vendor step can never let an erasure request complete.
2. **The webhook ladder documentation fix.** `docs/enterprise/40-compliance-and-data/04-outbound-webhooks.md` and the `drain-webhook-outbox` row of `docs/jobs/03-job-machinery-catalog.md` say a delivery ends `FAILED` after its last attempt, and the first page tabulates six attempts and about 10 h 36 min. The worker writes `DEAD_LETTER` on the fifth failed attempt (`MAX_ATTEMPTS` is 5 in `lib/enterprise/outbound-webhooks/worker.ts`), so the ladder of 1 min, 5 min, 30 min and 2 h reaches at least 2 h 36 min, and `FAILED` is only the permanent rejection. The worker's own header comment says the same wrong thing and is corrected in the same pass.

## Not verified

- No jest, `tsc` or `prisma validate` run applies to a design that has no code yet. The Mermaid block was checked as described in the pull request.
- Better Stack saved log queries and Sentry saved searches could not be listed with the available tools, so a saved search that matches a status string in an error message would be found only after the change.
- The ticker run times in the worked example come from `TARGET_EVERY_MINUTES` and the offset table in `lib/cron/schedule.ts`; the exact minute a run fires can drift by up to a minute.

## Deprecated & Superseded Approaches

- **Three status enums.** `DeliveryStatus`, `EmailDeliveryStatus` and `RetryStatus` are replaced by `OutboxStatus`. An agent that finds any of the three in code or a doc written after the rebuild should delete the leftover.
- **`SUCCESS` and `SUCCEEDED` as outbox outcomes.** Both become `SENT`. `SUCCEEDED` remains the word for `Payment`, `Refund` and `DigitalProductPurchase` and is not an outbox value.
- **`RetryStatus.FAILED` as "will retry".** Replaced by `RETRY`. The older meaning survives in decision records dated before this one.
- **The D1 mapping that sent every `RetryStatus.FAILED` to `RETRY`.** It could not express "gave up" and is corrected above. The D1 record's own D2 section points here.
- **"A webhook delivery ends `FAILED` after its last attempt."** Written in the webhook page and the job catalogue; the worker writes `DEAD_LETTER`, and `FAILED` is the permanent rejection.

### Alternatives weighed on 8 December 2026 and not chosen

- **Drop `IN_FLIGHT`, or give the webhook table its own enum** (decision 1). A four-value shared enum is cleaner on paper, but the webhook claim is a real state and one shared set matches Oban and River.
- **Move terminal refusals to `FAILED`** (decision 2). It would let `DEAD_LETTER_EMAIL_WHERE` lose its prefix list and make `DEAD_LETTER` mean exactly "retries ran out", at the price of rewiring the email and notification operator queues, the held-mail digest, the admin replay and the retention prune. It can be a later follow-up and is not part of D2.
- **Keep the D1 mapping of every `RetryStatus.FAILED` to `RETRY` and add a column to tell a gave-up row apart** (decision 3). That is the extra state the new value exists to avoid.
- **Inline status literals at each call site** (decision 4). Fewer files, and the same bug surface that the red-first test exists for.
- **No sidecar CHECK, relying on test 1** (decision 5). A test finds the mistake once; the constraint refuses it on every write.
- **A one-statement `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED LIMIT n) RETURNING` claim for the webhook drainer** (decision 6). It would replace one claim round trip per row (about 63 ms each from the Singapore functions to the Mumbai database) with one per batch. It is a performance change that needs raw SQL; revisit it on the triggers in the no-message-broker record.
- **A separate table for storage deletions** (decision 9). It would duplicate the status, attempts, due time, cap and re-arm machinery that `VendorErasureOutbox` already has, and the completion rule would have to learn a third table. A `STORAGE` vendor value reuses all of it.
- **A wait column or a `WAITING` status** (decision 10). `PENDING` with a future `nextRetryAt` already means "staged, not due yet" to the drainer, and `lastError` already reaches the operator.
- **Keeping the step owed while any `TRANSFERRING` row or live grant exists** (decision 10). The scrub itself moves a copying row to `EXPIRED` to stop it publishing, so the row no longer says a copy is running, and a signed upload URL is recorded nowhere. A fixed window needs neither.
- **A synchronous hard failure** (decision 9): refusing the erasure, or rolling the scrub back, until every stored file is confirmed deleted. Storage can be briefly unreachable while the database scrub has already succeeded, and the transactional outbox exists so that the commit does not wait on a remote call; the step row keeps the obligation durable instead.
- **Expand and contract with a second column and a dual write** (decision 7). The repository rules forbid the dual write, and it buys nothing when the data is disposable.
