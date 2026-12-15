# ADR: No message broker: state-as-outbox tables and the single ticker stand in for one

- **Status**: Accepted by the owner on 7 December 2026 (tracker issue #3265, section 1, row "Infra scope", which puts the #3114 part D record in the docs pass). The reassessment behind it was a read-only review of `dev` on 1 December 2026.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: [Architecture at scale review](2026-10-30-architecture-at-scale-review.md), [Ticker through launch, the scale path, the phase 2 queue and the database plan](2026-10-31-ticker-scale-path-and-queue.md), [Job-runtime experiments](2026-10-31-job-runtime-experiments.md), [ADR 27](../enterprise/70-design-decisions/27-state-as-outbox-and-scheduled-ticker.md), issue #3114.
- **Supersedes**: the queue parts of [ADR 14](../enterprise/70-design-decisions/14-async-queue-posture.md) (QStash as the pre-approved escalation) and [ADR 22](../enterprise/70-design-decisions/22-queue-posture-revisited-with-measurements.md) (the QStash migration is authorised). Both are marked superseded.

## Context

The owner asked whether the platform should be event-driven, with QStash, RabbitMQ or Kafka, the way a large seat-booking platform is. The question keeps coming back, so this record answers it once with the facts of 1 December 2026, checked in code.

**What the system is.** One Next.js deployable on Netlify, one Supabase Postgres in Mumbai, and code grouped by domain under `lib/`. It is event-driven at the edges and polled inside:

- **Inbound webhooks.** Razorpay and Stream events are verified, stored in `WebhookEvent` (the inbox) and acknowledged, then processed after the response in `after()` (`app/api/webhooks/razorpay/route.ts`, `lib/stream/webhook-receipt.ts`). The job `sweep-stuck-webhook-events` re-drives any event whose processing died. Resend events are different: the route verifies the signature and writes the `EmailEvent` row (unique on `svixId`) inside the request, and answers 5xx on a failure so the sender retries (`app/api/webhooks/resend/route.ts`).
- **Inside a request**, the emails and bells a transaction staged are delivered right after it commits (`flushNotificationsAfter` in `lib/novu/stage-then-attempt.ts`, which uses `after()`).
- **Everything else** is a registered job in `lib/cron/cleanup-registry.ts` (`lib/cron/schedule.ts` has the count; `npm run cron:reference` regenerates the [generated reference](../jobs/01-cron-jobs-reference.md)). One Netlify scheduled function, `netlify/functions/cron-tick.mts`, fires every five minutes and calls each due job. The ticker admits at most twelve targets per tick (`MAX_TARGETS_PER_TICK`), and any overflow is deferred by name. Each job holds a Postgres lease (`withCronLock`, `SystemJobExecution`), so two runs of one job normally do not overlap. The lease is not a fence: a timeout or a lost lease does not cancel a vendor call already in flight, so every money effect also carries compare-and-set status writes and vendor idempotency keys, and a run that notices it has lost its lease stops before its next batch (from #3273).

```mermaid
flowchart LR
  WH["Razorpay / Stream / Resend webhooks"] --> INBOX[("WebhookEvent inbox")]
  INBOX -->|"after()"| H["single-writer handlers"]
  REQ["User request"] --> TX["prisma.$transaction"]
  TX --> CAS["CAS status update<br/>Payment, Appointment, Refund, Payout"]
  TX --> OUT[("Outbox rows<br/>email, bell, outbound webhook,<br/>Stream revocation, vendor erasure")]
  TX -->|"commit"| FAST["after(): deliver the staged rows now"]
  TICK["cron-tick every 5 min"] --> JOBS["registered jobs"]
  JOBS -->|"drain leftovers with backoff,<br/>expire holds, reconcile vendors, pay out"| OUT
  FAST --> V["Resend, Novu bell, Stream, Razorpay, RazorpayX"]
  JOBS --> V
```

**An outbox in one paragraph.** A "dual write" is changing two systems that cannot commit together, such as Postgres and a broker. If the database write commits and the publish fails, the event is lost. If the publish succeeds and the database write rolls back, the event announces something that never happened. An outbox avoids it: the event is written as a row in the same database transaction as the change, and a separate step delivers the row later and marks it done. Delivery is then at least once, so every receiver must tolerate a repeat, which they do through vendor idempotency keys and compare-and-set (CAS) status updates.

**The outbox tables today.**

| Table                    | What it holds                                          | Drained by                                     |
| ------------------------ | ------------------------------------------------------ | ---------------------------------------------- |
| `EmailOutbox`            | Every email, staged first (the main email outbox)      | `drain-email-outbox`, every 15 minutes         |
| `EmailBatchOutbox`       | The newsletter broadcast outbox                        | `drain-email-outbox`                           |
| `NotificationOutbox`     | The in-app bell (Novu)                                 | `drain-notification-outbox`, every 10 minutes  |
| `WebhookOutbox`          | Enterprise customer webhooks                           | `drain-webhook-outbox`, every 15 min           |
| `StreamRevocationOutbox` | Stream permission revocations                          | `drain-vendor-revocations`                     |
| `VendorErasureOutbox`    | Data-protection erasure requests to vendors            | `drain-vendor-revocations`                     |
| `WebhookEvent`           | The inbound inbox (not an outbox, listed for symmetry) | `sweep-stuck-webhook-events`, every 15 minutes |

These names come from [rename D1](2026-12-08-outbox-and-drainer-renames.md). The database tables keep their older names (`FailedEmail`, `OutboundWebhookDelivery` and so on) until the cutover.

A failed delivery waits on the schedule in `lib/retry/backoff.ts` (`BACKOFF_MS`: 1 minute, 5 minutes, 30 minutes, 2 hours, then 8 hours) and ends dead-lettered for a person to replay.

## Decision

**The platform adopts no message broker: no Kafka, RabbitMQ, BullMQ, Amazon SQS or QStash.** The outbox tables and the single ticker do the broker's job. Adding a broker would not replace the outbox; it would sit after it. Every outbox table would stay, and the broker, a connector and consumers would come on top.

### Why

1. **Postgres and a broker cannot commit together.** This is the dual-write problem above. The industry pattern is outbox table, then change-data-capture (a tool such as Debezium reading the database log), then Kafka. We would run all three layers to reach the state we already have.
2. **There is nowhere to run a consumer.** Kafka, AMQP and BullMQ consumers are long-lived processes, and a Netlify function ends with its request. An always-on worker tier was rejected on cost (decision 2 of [the 31 October record](2026-10-31-ticker-scale-path-and-queue.md)).
3. **The volume is small.** The [2026-10-30 review](2026-10-30-architecture-at-scale-review.md) estimates a few thousand state changes a minute even at hundreds of thousands of users. A Postgres queue claimed with `SELECT … FOR UPDATE SKIP LOCKED` (rows locked by one worker are skipped by the others) covers that with a large margin.
4. **One team, one codebase.** Kafka pays off when many independent teams or services read the same events, replay them, or stream them into analytics. None of that applies yet.
5. **QStash was measured and rejected.** The owner decided "No QStash" on 31 October 2026, for four reasons:
   - It calls back into our own Singapore functions, so the cost of about 95 ms per database statement is unchanged.
   - It adds a second scheduler, which root `AGENTS.md` §1.4 forbids.
   - It puts money state with a vendor.
   - The [job-runtime experiments](../jobs/experiments/2026-10-31-job-runtime/README.md) measured a 30-second function behind real QStash being retried and writing three side effects from one message ([experiment 06](../jobs/experiments/2026-10-31-job-runtime/06-netlify-real-qstash.md)).
6. **Novu's own queue is not a reason.** Open-source Novu runs its workers on BullMQ and Redis, but that is Novu's internal queue. We reach Novu over HTTPS for the in-app bell only (`lib/novu/client.ts`). Email goes straight to Resend, and money and booking never touch Novu. It does show that a notification vendor chose a job queue, not an event log, for delivery.

The price of Confluent, MSK and similar services is vendor reasoning kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend); it is not repeated here.

### Compared with a seat-booking platform

The booking flow has the same shape as one at BookMyShow-style companies, and the part that matters is already copied:

| Step              | Seat-booking platform          | Familiarise                                                                                                                            |
| ----------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Hold              | Seat lock with a time-to-live  | A Redis checkout and slot lock (`utils/appointmentlock.ts`, `CHECKOUT_LOCK_TTL_MS`) and a tentative hold row                           |
| Pay               | Gateway order                  | Razorpay `orders.create`                                                                                                               |
| Confirm           | Callback marks the seat booked | `handlePaymentSuccess` (single writer, CAS)                                                                                            |
| Expire            | Lock expiry and a sweeper      | The lock's time-to-live plus the `abandoned-payments` and `expire-*` sweeps                                                            |
| No double booking | Constraint on (show, seat)     | The database refuses overlapping confirmed sessions (`occurrence_no_confirmed_overlap` in `prisma/sql/check-constraints.sql`) plus CAS |

At such companies Kafka fans events out to many teams and analytics. It is not on the seat-lock correctness path, which stays synchronous, as ours does. What differs is flash-sale contention and organisation size, not the booking design.

### Worked example

Priya cancels Hannah's one-hour consultation (₹1,180, or 118,000 paise, paid) and is owed a ₹590 (59,000 paise) refund at the 50 % tier. In one transaction the refund moves from its prior status with a CAS `updateMany`, and the confirmation email and the bell are staged as a `EmailOutbox` row and a `NotificationOutbox` row. The transaction commits at 10:02 IST. `after()` tries Resend at once.

- **Resend is up.** The email is sent and its row is marked sent. Nothing waits for a ticker.
- **Resend is down.** The row stays `RETRY` with `nextRetryAt` about a minute out. The `drain-email-outbox` run at 10:05 IST picks it up. If Resend is still down, the failure count is two, the row waits 5 minutes (`BACKOFF_MS`) and the 10:20 IST run tries again. After the last slot it is dead-lettered. At no point is Priya's refund or the booking state affected, because the email was never part of the transaction.

A broker would add a publish step after that commit, and the unsent row would still need to exist to cover a failed publish.

## Slow transactions and vendor outages: what already holds

- **No vendor call inside a database transaction** in the checkout, webhook and refund paths (a text search and a read of those paths on 1 December 2026 found none). Root `AGENTS.md` §2.1 requires every helper inside `prisma.$transaction` to use `tx`.
- **Refunds run in three phases** (`lib/payments/operations/refund.ts`): a reservation transaction, the gateway call with an idempotency key (`X-Refund-Idempotency`), then a settle transaction.
- **Webhooks are stored before they are acknowledged.** A database outage returns 503 and Razorpay retries.
- **Circuit breakers are per instance.** `createCircuitBreaker` in `lib/redis.ts` keeps its state in memory, so each cold instance discovers an outage itself. Sharing the state through Redis would spend Redis commands, so it is not proposed.
- **What makes transactions long** is the statement round trip from the Singapore functions to the Mumbai database. A broker does not change it; the hosting move does ([the scale path](2026-10-31-ticker-scale-path-and-queue.md), decision 2).

## When to revisit

The outbox tables stay in every row below. Re-measure before adopting anything.

| Trigger                                                                                          | What to adopt                                                                           |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| An always-on worker exists, or retries must happen in seconds rather than at the next relay tick | The decided Prisma `Job` table with `SKIP LOCKED` (decision 4 of the 31 October record) |
| One job needs exact-time or per-message delivery and there is still no worker                    | QStash for that job only (issue #2503)                                                  |
| Several independent teams or services, event replay, or change-data-capture into a warehouse     | Outbox, then change-data-capture, then Kafka or Redpanda                                |
| Sustained load above about one thousand queue jobs a second                                      | Re-measure first, then choose                                                           |

## Consequences

- Retries wait for the next relay run (10 to 15 minutes). That is acceptable for email and bells.
- Two schedulers never coexist. A new job is one entry in `lib/cron/cleanup-registry.ts` and one in `lib/cron/schedule.ts`.
- A proposal that cites "we need a queue" must name which trigger above has fired.
- Related follow-ups owned elsewhere: the one status enum for every outbox (rename D2 in [the rename record](2026-12-08-outbox-and-drainer-renames.md)), and failing fast when Razorpay order creation hangs (issue #3114 part A).

## Deprecated & Superseded Approaches

- **QStash as the pre-approved escalation** (ADR 14) and **"the QStash migration is authorised"** (ADR 22). Rejected on 31 October 2026 and again here.
- **The `net.connect is not a function` rationale against Kafka on Netlify.** A Netlify function can open an outbound TCP socket (the Postgres driver does). The real obstacles are the consumer process and the dual write.
- **GitHub Actions crons as the job queue.** The fleet workflows were deleted. No workflow schedules a registry job.
- **A single generic outbox table.** Rejected: per-vendor tables keep per-vendor retry rules ([ADR 27](../enterprise/70-design-decisions/27-state-as-outbox-and-scheduled-ticker.md)).
