---
title: Outboxes and owed work
type: explanation
band: maintenance
audience: engineers who add a side effect to a transaction, or find a message, a refund or an erasure that never happened
status: live
last-reviewed: 2026-12-24
---

# Outboxes and owed work

A booking or a payment change is one database transaction. The email, the bell, the webhook and the vendor call that follow cannot join that transaction. So the transaction writes down what is owed, as a row, and something else does it afterwards. Those rows are the queue. This page says how a side effect survives a crash, what each row's status means, and why there is no message broker. The clock that drains the rows is on [the dispatch page](02-cron-and-reconciliation-reference.md), and what one run does is on [the run and lease page](03-job-machinery-catalog.md).

| Word        | Meaning                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| Outbox      | A table of deliveries still to be made, written in the same transaction as the change that causes them |
| Inbox       | `WebhookEvent`, a table of vendor events received and not yet processed                                |
| Owed marker | Columns on a business row that say a step is still owed, such as a refund                              |
| Drainer     | The registered job that reads due rows and delivers them                                               |
| CAS         | Compare-and-set: a write whose `WHERE` names the state the writer read, so a row that moved on is left |
| Dead letter | A row the system has stopped retrying, which now waits for a person                                    |

## 1. From a transaction to a vendor

Look for the two ways a row is delivered: at once after the commit, and later by a job that finds whatever is left.

```mermaid
flowchart TB
  accTitle: How a side effect leaves the platform
  accDescr: A request's transaction changes booking or money rows and writes outbox rows. After the commit the response returns and an attempt is made at once. Vendor webhooks are stored in an inbox. Every five minutes the ticker runs drainer and sweep jobs that pick up whatever is still owed.
  Req["Request or job"] --> Tx["prisma.$transaction"]
  Tx -->|"same commit"| Domain[("Booking and money rows,<br/>owed markers")]
  Tx -->|"same commit"| Out[("Outbox rows")]
  Tx -->|"commit"| After["after(): first attempt"]
  Hooks["Razorpay, Stream webhooks"] --> Inbox[("WebhookEvent")]
  Tick["cron-tick"] --> Jobs["Drainers and sweeps"]
  Out --> Jobs
  Domain --> Jobs
  Inbox --> Jobs
  After --> Vendors["Resend, Novu, Stream,<br/>Razorpay, customer endpoints"]
  Jobs --> Vendors
```

No vendor is called inside a database transaction. A helper inside `prisma.$transaction` uses `tx` only, because a global-client query would not be rolled back and, on a pool of one, would time out.

Delivery is **at least once**. A crash between the vendor accepting and the row being marked means a second attempt, so every delivery carries something the receiver can de-duplicate on: a Resend idempotency key, a Novu `transactionId`, a webhook delivery id, or a gateway refund idempotency key.

### The outbox tables

| Table                    | What it holds                                   | Drained by                                    |
| ------------------------ | ----------------------------------------------- | --------------------------------------------- |
| `EmailOutbox`            | Every email, staged before it is sent           | `drain-email-outbox`, every 15 minutes        |
| `EmailBatchOutbox`       | Newsletter batch requests                       | `drain-email-outbox`, 5 rows a run            |
| `NotificationOutbox`     | The in-app bell (Novu)                          | `drain-notification-outbox`, every 10 minutes |
| `WebhookOutbox`          | Organisation customers' webhooks                | `drain-webhook-outbox`, every 15 minutes      |
| `StreamRevocationOutbox` | Stream access to take away, and recording stops | `drain-vendor-revocations`, every 30 minutes  |
| `VendorErasureOutbox`    | Erasure steps at vendors and in storage         | `drain-vendor-revocations`                    |

### Owed work that is not an outbox table

| What is owed                                   | Where it is written                                     | Driven by                                       |
| ---------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------- |
| A refund a booking door decided                | `Payment.refundOwed*` columns                           | `retry-auto-refunds`                            |
| A refund of a capture that pays for no booking | `Payment.description` starting `Auto-refund pending:`   | `retry-auto-refunds`                            |
| A paid booking that never confirmed            | A successful payment whose sessions are still tentative | `reconcile-orphaned-confirmations`              |
| A moderation step that failed after the action | `ModerationAction.sideEffects`                          | `drain-vendor-revocations`, 6 attempts or 72 h  |
| A chat channel whose membership is out of date | `ChatChannelDirtyMark`, `ChatChannel.dirtyAt`           | `reconcile-chat-channels`                       |
| A vendor event whose processing died or failed | `WebhookEvent` with `isProcessed` false                 | `sweep-stuck-webhook-events`, gives up at 168 h |

The inbox works the same way in reverse. The Razorpay and Stream routes verify the signature, store the event and acknowledge it, then process it in `after()`. The sweep re-drives an event left unprocessed for 6 minutes. After 168 hours it stamps the event `gave up:`, and an operator can requeue it. The Resend webhook is different: it writes the `EmailEvent` row inside the request and answers 5xx on failure, so Resend retries it.

## 2. Staging and the first attempt

A producer writes the row inside its transaction: `stage()` or `stagePreparedEmails()` for email, `stageBell()` for a bell. A rollback takes the row with it. Payment confirmation renders its emails **before** the transaction opens, so that the pooled connection is not held while React Email runs.

A staged email or bell is due 60 seconds later (`INLINE_ATTEMPT_LEASE_MS`). The first attempt belongs to the request: after the commit, `flushNotificationsAfter()` sends in `after()`. The 60 seconds stop the drainer from sending the same row while that attempt is still running.

| Rule                                                                                    | Enforced by                                                |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| A retried email sends the stored request, with its headers and tags, under the same key | `storedRequestOf()`, `idempotencyKeyFor()`                 |
| The key is `<EMAIL_TYPE>/failed-email/<row id>`, so two identical mails are two sends   | `idempotencyKeyFor()`                                      |
| An email first attempted 23 hours ago or more is not replayed                           | `providerWindowRefusal()`, because Resend keeps a key 24 h |
| Mail carrying a code or a sign-in link is never replayed, and its body is not stored    | `carriesCredential()`                                      |
| Mail held before launch, or to a suppressed address, is born `DEAD_LETTER`              | `stage()`                                                  |
| A bell respects the recipient's preferences, rechecked at the first attempt             | `stageBell()`, `attemptTrigger()`                          |
| A time-bound bell whose moment has passed is dropped, not sent late                     | `expiredBellReason()`                                      |

A sweep runs on a fixed cadence, which is an upper bound on how soon it can act. Work whose delay a person notices is therefore driven where the event happens, and the job is the safety net. Payment confirmation at the webhook is the model.

## 3. What a row's status means

Every outbox table uses one enum, `OutboxStatus`. Look for the two states that wait for a person, `FAILED` and `DEAD_LETTER`, and the one that only the webhook table uses, `IN_FLIGHT`.

```mermaid
stateDiagram-v2
  accTitle: Status of an outbox row
  accDescr: A row is staged as pending, or born a dead letter when held or suppressed. The webhook drainer claims it as in flight. An attempt ends it as sent, retry, failed or dead letter. An operator or a new revocation can put a settled row back to pending.
  [*] --> PENDING: staged in the transaction
  [*] --> DEAD_LETTER: held or suppressed
  PENDING --> IN_FLIGHT: runDispatchTick claims
  RETRY --> IN_FLIGHT: runDispatchTick claims
  PENDING --> SENT: accepted
  PENDING --> RETRY: transient failure
  PENDING --> DEAD_LETTER: refused
  RETRY --> SENT: accepted
  RETRY --> DEAD_LETTER: attempts spent
  IN_FLIGHT --> SENT: 2xx
  IN_FLIGHT --> RETRY: 5xx, 408, 429, network
  IN_FLIGHT --> DEAD_LETTER: fifth failure
  IN_FLIGHT --> FAILED: other 4xx
  FAILED --> PENDING: redeliver
  DEAD_LETTER --> PENDING: replay or re-arm
  SENT --> PENDING: webhook redeliver
```

A webhook row whose endpoint is no longer active also goes from `PENDING` or `RETRY` to `FAILED`. A new revocation for the same person and plan puts an open row back to `PENDING` with its attempts at zero (`enqueueStreamRevocationRetries`).

| Value         | Meaning                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------- |
| `PENDING`     | Staged, not yet settled. It may wait for `nextRetryAt` or `notBeforeAt`                  |
| `IN_FLIGHT`   | Claimed by one webhook attempt. Claimable again after 10 minutes without a write         |
| `RETRY`       | An attempt failed in a way that may pass. It always has a `nextRetryAt`                  |
| `SENT`        | The vendor or receiver accepted it                                                       |
| `FAILED`      | The receiver rejected it for good, or the endpoint was switched off                      |
| `DEAD_LETTER` | The system stopped: attempts ran out, or a rule refused it. The reason is in `lastError` |

`lib/outbox/status.ts` names the sets that code reads: drainable (`PENDING`, `RETRY`, `IN_FLIGHT`), delivered (`SENT`), parked (`FAILED`, `DEAD_LETTER`), and owed, which is everything that is not `SENT`.

### How long a row is retried

| Rows                  | Attempts | Waits between them             | Then                                                                              |
| --------------------- | -------- | ------------------------------ | --------------------------------------------------------------------------------- |
| Email, by the drainer | 5        | 5 min, 30 min, 2 h, 8 h        | `DEAD_LETTER`; a terminal error such as a dead key, at once                       |
| Bell, by the drainer  | 5        | 5 min, 30 min, 2 h, 8 h        | `DEAD_LETTER`; most 4xx answers, at once                                          |
| Webhook               | 5        | 1 min, 5 min, 30 min, 2 h      | `DEAD_LETTER`; a permanent 4xx writes `FAILED` at once                            |
| Vendor erasure step   | 6        | 1 min, 5 min, 30 min, 2 h, 8 h | `DEAD_LETTER`                                                                     |
| Stream revocation     | 6        | the same                       | Kinds that leave someone with access retry daily for ever; the rest `DEAD_LETTER` |

The shared ladder is `BACKOFF_MS` in `lib/retry/backoff.ts`; the webhook worker has its own, with up to 15 % jitter either way. The email and bell drainers count only their own attempts, and the inline attempt is not one, so their first wait is 5 minutes.

A wait is a floor, not a time of delivery: a due row is taken at the drainer's next run. A quota or rate refusal from Resend stops all sending until a deadline and spends no attempt, except an unexplained 429 ([email](../email/README.md)). A Novu 429 makes the row wait at least as long as Novu asks, capped at an hour, and ends the run.

A webhook endpoint is switched off after 25 deliveries in a row that end `FAILED` or `DEAD_LETTER`. More than 200 due webhook rows writes a warning system event.

### Where a parked row is put right

| Parked work              | Operator's way out                                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Email dead letter        | Replay in the console (`compliance.manage`). Refused for held, suppressed, credential or possibly-sent mail                            |
| Bell dead letter         | No replay button. Fix the cause; the source event is not re-sent                                                                       |
| Webhook delivery         | The organisation redelivers it, if the endpoint is active                                                                              |
| Vendor erasure step      | Process the erasure request again, which re-arms its dead-lettered steps                                                               |
| Inbound webhook given up | Requeue it from the Backlog tab                                                                                                        |
| Owed refund              | Refund by hand ([refunds](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#a-hand-refund-settles-the-owed-refund)) |

How long sent and dead rows are kept is on [retention and alerting jobs](housekeeping-bounds.md).

**Example.** On Tuesday 12 January 2027, Priya cancels Hannah's one-hour consultation, paid at ₹1,180.00 (118,000 paise), inside the 50 % tier. At 10:02 IST one transaction records the cancellation, the ₹590.00 (59,000 paise) refund that is owed, an `EmailOutbox` row and a `NotificationOutbox` row. The first attempts run after the commit. Resend is down, so the email stays `PENDING`. The 10:05 run tries again and fails, and the row becomes `RETRY`. Later runs follow at about 10:20, 10:50, 12:50 and 20:50, and the fifth drainer failure dead-letters it. Priya's refund and the booking are untouched throughout, because the email was never part of them.

## 4. Why state in Postgres is the queue

**Enforced by** the transaction itself: `stage()` and `stageBell()` take the caller's `tx`, and each drainer settles its rows by CAS.

Writing to two systems that cannot commit together is called a dual write. If the database commits and the publish fails, the event is lost; if the publish succeeds and the database rolls back, the event announces something that never happened. A row written in the same transaction has neither fault. The row is also visible to the operator, with its attempts and last error, which a message inside a vendor is not.

| Considered                                  | Why not                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Send after the commit, with nothing written | A frozen function or a vendor outage loses the message                                          |
| One generic outbox table                    | Email, bells, webhooks and erasure each need their own retry and key rules                      |
| An outbox table for every kind of owed work | A refund is already a fact about a payment, and a marker on that row commits and clears with it |

**Look again when** one of the triggers in [the next section](#why-no-message-broker) fires.

## 5. Why a broker would not replace the outbox

### Why no message broker

**Decided** 7 December 2026 by the owner: no Kafka, RabbitMQ, BullMQ, Amazon SQS or QStash. **Enforced by** review; `lib/cron/AGENTS.md` keeps one scheduler and one implementation for each job.

A broker would sit after the outbox, not in place of it. Every outbox table would stay, and a broker, a connector and consumers would come on top. Kafka, AMQP and BullMQ consumers are long-lived processes, and a serverless function ends with its request. The volume is small: a review on 30 October 2026 estimated a few thousand state changes a minute even at hundreds of thousands of users, which a Postgres queue covers with a wide margin. One team owns one codebase, so nobody needs to read, replay or stream the same events independently. A seat-booking platform does use Kafka, for fan-out to other teams and analytics, but its seat lock stays synchronous, as ours does.

| Considered                     | Why not                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Kafka or Redpanda              | Needs outbox, change-data-capture and Kafka to reach what the outbox already does, plus a consumer to run |
| RabbitMQ or BullMQ             | An enqueue inside a transaction is a dual write, and it needs an always-on worker, rejected on cost       |
| Amazon SQS                     | The same dual write, plus a poller and credentials in a second cloud                                      |
| Upstash QStash (measured)      | Rejected 31 October 2026, for the four reasons below                                                      |
| Novu uses BullMQ, so we should | That is Novu's own queue. We reach Novu over HTTPS for the bell only                                      |

QStash was rejected because it calls back into our own functions, so each database statement costs the same round trip as before; it is a second scheduler; it would hold money state with a vendor; and in a measured test a 30-second function behind it was retried and wrote three side effects from one message ([runtime options](06-background-job-runtime-options.md)). Managed broker prices: value kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend).

Circuit breakers stay per instance too (`createCircuitBreaker` in `lib/redis.ts`), so each cold instance finds an outage itself. Sharing their state through Redis was rejected because it would spend Redis commands.

**Example.** Priya's email above. With a broker, the transaction would still need the `EmailOutbox` row, and a publish step would follow the commit. If that publish failed, only the row would remember the email.

**Look again when** one of these is true. The outbox tables stay in every row, and you measure again before adopting anything.

| Trigger                                                                       | What to adopt                                                          |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| An always-on worker exists, or retries must happen in seconds                 | A Postgres `Job` table claimed with `FOR UPDATE SKIP LOCKED` (planned) |
| One job needs exact-time or per-message delivery and there is still no worker | QStash for that job only                                               |
| Several independent teams or services, event replay, or a warehouse feed      | Outbox, then change-data-capture, then Kafka or Redpanda               |
| Sustained load above about one thousand queue jobs a second                   | Measure first, then choose                                             |

## 6. Why outboxes are named `<Thing>Outbox`

**Decided** 7 December 2026 by the owner. **Enforced by** review. `checkJobCoverage()` also fails the build when a rename reaches the registry but not the schedule.

An outbox table is `<Thing>Outbox` and its drainer is `drain-<thing>-outbox`, so a reader knows from a job's name which table it empties. `WebhookEvent` is an inbox and keeps its name. One drainer may empty two tables of a family: `drain-email-outbox` does both email tables, and `drain-vendor-revocations` does the revocation and erasure tables. A job's name is its key in `lib/cron/cleanup-registry.ts`, its entry in `TARGETS`, its `withCronLock` name and its `/api/cleanup/<job>` path.

| Considered                                    | Why not                                                    |
| --------------------------------------------- | ---------------------------------------------------------- |
| Keep names such as `FailedEmail`              | It was the main send path, not a list of failures          |
| Rewrite old job names in the run history      | A backfill nobody reads; a renamed job starts a new series |
| Rename files and variables in the same change | A wide diff with no effect on the database or the wire     |

**Example.** An operator who sees `drain-vendor-revocations` fail looks in `StreamRevocationOutbox` and `VendorErasureOutbox`.

Some old words remain in index and constraint names (`FailedEmail_active_outbox_idx`, `failed_email_retry_has_due_time`), in file names (`jobs/email/retry-failed-emails.ts`, `app/api/admin/failed-emails/`) and in the email idempotency key.

## 7. Why one status enum

### Why one `OutboxStatus`

**Decided** 8 December 2026 by the owner. **Enforced by** the enum `OutboxStatus`, the sets in `lib/outbox/status.ts` with `__tests__/lib/outbox-status.test.ts`, six `..._retry_has_due_time` CHECK constraints and the partial unique index `stream_revocation_retry_open_key`.

Three enums had grown up with conflicting meanings. `FAILED` meant "rejected for good" on a webhook row and "will be retried" on a revocation row. A delivered row was spelled three ways. A capped erasure row that gave up read the same as one due in two minutes. The decision has these parts:

1. The six values above are shared, and a table reaches only the values its drainer writes.
2. A refusal (held before launch, suppressed, expired idempotency window, revoked audience) is `DEAD_LETTER`, not `FAILED`. `FAILED` is only the receiver's permanent rejection or a switched-off endpoint. The operator queues leave the expected refusals out by their `lastError` prefix.
3. A row that runs out of attempts is `DEAD_LETTER` with no `nextRetryAt`, never `RETRY`.
4. Code reads the named sets, not its own list of literals.
5. Postgres refuses `RETRY` without a `nextRetryAt`, so a stuck retry cannot be written.
6. The claim model stays simple: one drainer for each job under a lease, CAS settles and vendor keys, and no `SKIP LOCKED`. Only the webhook table marks a claimed row `IN_FLIGHT`, because its job may run when the lock table cannot be read.

| Considered                           | Why not                                                                            |
| ------------------------------------ | ---------------------------------------------------------------------------------- |
| Four values, without `IN_FLIGHT`     | The webhook claim is a real state a reader of the column needs                     |
| Move refusals to `FAILED`            | It would rewire the email and bell operator queues, the digest, replay and pruning |
| A second column to say a row gave up | That is what the separate value avoids                                             |
| A test instead of the CHECK          | A test finds the mistake once; the constraint refuses it on every write            |
| `FOR UPDATE SKIP LOCKED` claims      | It pays off with several consumers of one table, and there is one                  |

**Example.** On Monday 11 January 2027 at 10:00 IST Priya asks for erasure, and Novu refuses every time. The scrub makes the first attempt at once. The drainer, which runs at :25 and :55, then makes attempts at about 10:25, 10:55, 11:25, 13:25 and 21:25. The sixth failure writes `DEAD_LETTER` with no next time, and Priya's erasure request stays `IN_PROGRESS`. A customer endpoint that answers 410 to a webhook writes `FAILED` on the first attempt; one that answers 503 every time reaches `DEAD_LETTER` on the fifth, at least 2 h 36 min after the first.

**Look again when** a second consumer of one outbox exists, or the webhook drainer's one claim round trip per row becomes the limit.

## 8. Erasure as owed work

An account erasure scrubs the person's own rows at once. What other systems hold is owed, and each piece is a row in `VendorErasureOutbox` or `StreamRevocationOutbox`.

### Why an erasure completes only when every step is `SENT`

**Decided** 9 and 11 December 2026 by the owner. **Enforced by** `completeErasureRequestIfSettled()` in `lib/compliance/erasure/request-completion.ts`, which moves `IN_PROGRESS` to `COMPLETED` in one conditional write that also requires no outbox row of the request to be owed.

"Owed" includes `FAILED` and `DEAD_LETTER`, so a step the system gave up on keeps the request open. The retry sweep and the admin route both complete through this one write, and it stages the completion notice with it. While a step is owed the route answers 202 with `owedSteps`, and processing the request again puts its dead-lettered vendor steps back to `PENDING`.

- **Every external effect is a step,** stored files included. The vendors are `STREAM`, `NOVU`, `RAZORPAY`, `STORAGE` and, for a self-service deletion, `ACCOUNT`.
- **Outcomes never overwrite each other.** `recordVendorStep()` writes only over the status and attempt count it read, and works them out again when another attempt moved first. A second scrub never resets a settled step.
- **A step is claimed before it runs,** by moving its `nextRetryAt` 45 minutes ahead, so one that outlasts the function goes behind the others.
- **`ACCOUNT` runs last.** It waits, looking again each hour, until every other step is done. The account row stays, pseudonymous, when money, tax, support or booking history or somebody else's record hangs off it.
- **An empty listing is believed only after three hours** (`LATE_WRITE_WINDOW_MS`), counted from the erasure or the last recording it removed. A Supabase signed upload URL lives two hours, and the third hour covers a body still arriving. Until then `STORAGE` stays `PENDING`, the reason is shown to the operator, and waiting spends no attempt.
- **A listing that fails leaves the step owed,** as does a missing setting.
- **A missing product bucket is believed only for a product with no file rows.** With any `DigitalProductAsset` row, purged or not, the R2 bucket name is taken as wrong and the step stays owed.
- **A revocation run does one thing at a time,** because the pool holds one connection and work run side by side times out waiting for it. After the moderation actions it starts Stream revocations for at most 7 seconds, then runs the oldest due vendor step, then the rest of both.

The clean pass proves each place empty by listing it, never by trusting a row that should name a file:

| Place                                                                                           | What the pass does                                               |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Profile buckets: photos, display images, cover and intro video                                  | Empties the person's folders                                     |
| `plan-images` of their personal plans and products                                              | Clears the column, then empties the folders                      |
| `documents`: certificates, verification, materials of plans that leave with them, booking files | Empties the folders; booking files are purged row by row as well |
| `blog-submissions`                                                                              | Empties their folder                                             |
| `upload-staging`                                                                                | Empties the staged copy of every folder above, first             |
| R2 recordings of 1:1 sessions and trials                                                        | Lists `recordings/<id>/` until empty                             |
| Stream's copies of 1:1 sessions of the last 15 days (Stream keeps 14)                           | Lists and deletes each call's recordings                         |
| R2 product files                                                                                | Empties `products/<id>/`                                         |
| Unfinished multipart uploads                                                                    | Aborts them and deletes their keys                               |

Some things stay by rule: recordings of webinars and classes, materials of plans whose learners can still open them, an organisation's own images, statutory invoices, and files on a support case, which are evidence until the case passes retention ([privacy](../compliance/02-dpdp-and-privacy.md)).

The closing pass does not check two other places. An organisation's data export bundle names its members and expires after seven days. Objects of a never-sold product that was deleted before the erasure have no row left, and `reconcile-digital-product-storage` removes them once they are a day old.

| Considered                                   | Why not                                                                                   |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Refuse or roll back until every file is gone | Storage can be briefly down while the database scrub has succeeded                        |
| A separate table for storage deletions       | It would copy attempts, due time, cap and re-arm, and completion would need a third check |
| A `WAITING` status or a wait column          | `PENDING` with a later `nextRetryAt` already says it                                      |
| Wait while any recording is still copying    | The scrub expires that row to stop it publishing, and upload URLs are recorded nowhere    |
| Check only the files that rows point at      | A file with no row, or a settled-looking row, would outlive a `COMPLETED` request         |

**Example.** Priya deletes her account on Monday at 10:00 IST. Her files are deleted at once, but `STORAGE` is held until 13:00. The 13:25 sweep lists every place again, finds nothing and marks the step `SENT`. The request completes when the other steps are `SENT` too. The worst case for a clean run is three and a half hours, or about seven if the closing pass finds a late recording and waits once more.

**Look again when** a new place can hold a person's files: add it to the closing pass in the same change.

## 9. Owed refunds

A booking door that owes a refund stamps `refundOwedKey`, the amount, the reason and the time on the `Payment` row in the commit that ends the booking. The door then tries at once. `retry-auto-refunds` drives whatever is left: ten rows a run, only once a marker is 15 minutes old, so that the door's own attempt can finish.

A payment carries one owed refund at a time. What a second door does, how a hand refund settles a marker and what alerts fire are on [the owed refunds page](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#a-hand-refund-settles-the-owed-refund).

### Why an owed refund backs off, and the queue that comes next

**Enforced by** `bumpOwedAttempt()` in `lib/payments/operations/owed-refund-failure.ts`, a CAS on the marker's key and the attempt count, and by the sweep's `refundOwedNextAt` condition.

Without a wait, a 45-minute gateway outage spent all the attempts and paged an operator once for every refund owed. So the first failure waits 1 hour and the second 4 hours, and the third (`MAX_REFUND_OWED_ATTEMPTS`) pages, about 5 hours after the stamp. A refusal that no retry can pass, such as a payment the gateway does not hold, spends all the attempts at once. Markers older than six hours are also reported once a day. A buyer can wait up to 5 hours for a refund that then succeeds.

| Considered                                     | Why not                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| Raise the attempt cap                          | It still pages at a fixed time, and each attempt adds a `FAILED` `Refund` row |
| Work out the wait from the stamp and the count | Arithmetic in the sweep's `WHERE` that nobody can read at a glance            |
| A hosted queue (QStash, Upstash Workflow)      | Money state would live with a vendor, outside the transaction that stamps it  |
| Move to a `Job` table now                      | A change to every door; two columns stopped the paging storm                  |

**Example.** Charlotte cancels at 10:00 IST during a Razorpay outage, and ₹590.00 (59,000 paise) is owed. The door's attempt fails and the next is due at 11:00. The 11:10 run fails too, and the next is due at 15:10. If that run fails, an operator is paged.

**Look again when** the `Job` table is built (planned): owed refunds move to it, and `refundOwedAttempts` and `refundOwedNextAt` leave `Payment`.

## Where in code

- `lib/outbox/status.ts`, `lib/retry/backoff.ts`, `lib/retry/provider-window.ts`
- `lib/email/deliver.ts`, `jobs/email/retry-failed-emails.ts`
- `lib/novu/stage-bell.ts`, `lib/novu/outbox.ts`, `lib/novu/stage-then-attempt.ts`, `lib/api/after-safe.ts`, `jobs/notifications/drain-notification-outbox.ts`
- `lib/enterprise/outbound-webhooks/worker.ts`, `scripts/cleanup/dispatch-outbound-webhooks.ts`
- `scripts/cleanup/retry-moderation-enforcement.ts`, `lib/stream/revocation-intents.ts`, `lib/stream/revocation-retry-policy.ts`
- `lib/compliance/erasure/request-completion.ts`, `vendor-step.ts`, `storage-hold.ts`, `scrub-user.ts`
- `lib/payments/operations/refund-owed.ts`, `owed-refund-failure.ts`, `scripts/payments/retry-auto-refunds.ts`
- `lib/webhooks/event-log.ts`, `scripts/cleanup/sweep-stuck-webhook-events.ts`

## Deprecated & Superseded Approaches

- **QStash as the pre-approved escalation** (11 June 2026), then **"the QStash migration is authorised"** (28 July 2026, after GitHub Actions delivered sub-hourly schedules about every 100 minutes). Both are superseded: the jobs moved to the five-minute ticker, and QStash is rejected.
- **GitHub Actions schedules as the job queue.** No workflow schedules a registry job.
- **"A Netlify function cannot reach Kafka" because it cannot open a socket.** It can; the obstacles are the consumer process and the dual write.
- **`DeliveryStatus`, `EmailDeliveryStatus` and `RetryStatus`,** and the values `SUCCESS` and `SUCCEEDED` for an outbox row. `SUCCEEDED` is still right for `Payment` and `Refund`.
- **The names `FailedEmail`, `FailedEmailBatch`, `OutboundWebhookDelivery`, `StreamRevocationRetry` and `VendorErasureRetry`,** and the jobs `retry-failed-emails`, `dispatch-outbound-webhooks` and `retry-moderation-enforcement`.
- **A webhook delivery ending `FAILED` after its last attempt.** It ends `DEAD_LETTER`.
- **Support-case attachments deleted by the erasure's storage step.** They are kept as evidence.
- **Retrying an owed refund every 15 minutes with no wait,** and any manual refund clearing the whole marker.
