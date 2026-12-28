# Concurrency, Load Capacity, and Queue Architecture Report

**Generated:** 2026-06-11  
**Stack:** Next.js 15 · Supabase (PostgreSQL + Supavisor) · Netlify · Upstash Redis  
**Scope:** Pre-MVP; all data is mock/dev data in a shared Supabase project

> **Reading note (December 2026).** This is a June 2026 snapshot. Its load-testing and connection-pool sections still apply. Its description of background work does not: scheduled work now runs on the single five-minute ticker (`netlify/functions/cron-tick.mts`) with Postgres leases, and no GitHub Actions workflow schedules a job. The queue verdicts in section 6 were re-checked on 8 December 2026 and are summarised in [the no-broker decision](../jobs/05-outboxes-and-owed-work.md#why-no-message-broker); the older QStash and Inngest recommendations are under "Deprecated & Superseded Approaches" at the end.

---

## 1. Executive Summary

This report answers five questions: whether the stack can handle concurrent workloads, whether a message queue is needed now, which queue tool to choose if so, how to load-test the platform, and what must be hardened before launch. The short answers are:

1. **The core architecture is well-designed for concurrency.** Distributed Redis locks, idempotency keys on every money flow, conditional-UPDATE atomic guards, and Prisma serializable-retry are already in place. The platform will not silently corrupt data under concurrent load.
2. **The primary bottleneck at scale is the Supabase connection pool (60 direct connections), not the application logic.** Every Netlify serverless function that opens a Prisma connection competes for a pool slot. This is the single most important thing to validate before launch.
3. **You do not need Kafka, RabbitMQ, BullMQ, or Amazon SQS.** Their consumers are long-lived processes, and the platform has no always-on worker to host them. A broker would also still need the outbox tables, because Postgres and a broker cannot commit together.
4. **No hosted queue (QStash, Inngest) is planned.** The decision of 31 October 2026 rejected both, and the 8 December 2026 record lists the triggers that would reopen it. (Email retry, the original QStash use case, was closed by the `EmailOutbox` without a queue; see Risk 5.)
5. **Add k6 load tests now.** k6 runs as a single binary locally and in GitHub Actions with no Kubernetes required. A minimal smoke-test suite targeting the five endpoints the script below actually exercises (auth sign-in, slot availability, health, expert search, checkout context) will expose the connection-pool ceiling before real users do.

---

## 2. Platform Architecture Overview

The production topology is as follows. Incoming HTTP requests hit Netlify's edge network, which invokes a Next.js server handler packaged as a serverless function (AWS Lambda under the hood). Each function invocation is ephemeral — it starts cold, handles one request, and terminates. There is no shared process memory between requests.

```
Browser / Mobile
      │
      ▼
Netlify Edge Network  ──── Upstash Redis (rate-limit, maintenance cache)
      │
      ▼
Next.js Server Handler (Netlify Serverless Function)
      │                    │                    │
      ▼                    ▼                    ▼
  Prisma ORM          Upstash Redis        External APIs
  (DATABASE_URL       (distributed         (Razorpay, Stripe,
   → Supavisor)        locks, circuit        Stream.io, Resend,
      │                 breaker)             Novu)
      ▼
  Supabase PostgreSQL
  (direct: 60 conns,
   pooler: 200 conns)

Background Work:
  Netlify scheduled function cron-tick.mts (every 5 minutes)
    → HTTP calls to /api/cleanup/<job> (CRON_SECRET bearer)
    → one Postgres lease per job (SystemJobExecution)
```

The ticker plus the state-as-outbox tables (a nullable stamp or a retry row on the domain table, re-read by a sweep) are the platform's substitute for a job queue. The registry in `lib/cron/cleanup-registry.ts` lists every job, and the schedule in `lib/cron/schedule.ts` lists when each is due. The architecture is appropriate for the current scale; see [the no-broker decision](../jobs/05-outboxes-and-owed-work.md#why-no-message-broker).

---

## 3. Hard Platform Limits

These are the concrete constraints imposed by the hosting and database providers, not by the application code. Every load-testing exercise should be designed to find where the platform hits these walls.

| Constraint                            | Value                           | Tier             | Risk Level                          |
| ------------------------------------- | ------------------------------- | ---------------- | ----------------------------------- |
| Netlify function timeout              | 10 seconds                      | Free             | 🔴 Will fail on slow DB queries     |
| Netlify function timeout              | 26 seconds                      | Pro/Business     | 🟡 Adequate for most operations     |
| Netlify background function timeout   | 15 minutes                      | Pro+             | 🟢 For long-running jobs            |
| Netlify concurrent invocations        | **125 per site**                | All paid         | 🟡 Flash-sale ceiling               |
| Netlify function memory               | 1,024 MB                        | All plans        | 🟢 Sufficient                       |
| Netlify cold start latency            | ~3 seconds                      | All plans        | 🟡 Affects first-user UX            |
| Supabase direct connections           | **60**                          | Free + Pro Micro | 🔴 Primary bottleneck               |
| Supabase Supavisor pool               | **200**                         | Free             | 🟡                                  |
| Supabase Supavisor pool               | Dedicated (scales with compute) | Pro+             | 🟢                                  |
| Supavisor sustained TPS (benchmarked) | ~21,700 TPS                     | Single node      | 🟢 Plenty for MVP                   |
| Supabase realtime concurrent users    | 200                             | Free             | 🟡                                  |
| Supabase realtime concurrent users    | 500                             | Pro              | 🟢                                  |
| Upstash Redis REST latency            | ~100–200 ms per call            | All plans        | 🟡 Adds latency on lock-heavy paths |

### What these numbers mean in practice

At 125 concurrent Netlify functions, each making one Prisma call, the pool request queue behind Supavisor's 200 connections will not be exhausted — the pooler acts as a buffer. However, if a subset of those requests hit slow queries (e.g., the reconciliation cron does a large sequential scan), long-held pool connections can back up. The Netlify timeout of 26 seconds on a paid plan is the hard ceiling; any request still waiting for a DB connection at second 26 returns a 504 to the user.

The 60-connection direct limit matters only for migrations (`DIRECT_URL`) and for any code path accidentally using the direct URL at runtime. The application should always route through Supavisor at runtime.

---

## 4. Current Concurrency Mechanisms

The codebase already implements several concurrency safeguards. This section catalogues them so the load-testing strategy can verify each one holds under pressure.

### 4.1 Distributed Locking (Upstash Redis)

Cron jobs do not lock in Redis. `withCronLock` (`lib/cron/with-cron-lock.ts`) takes a Postgres lease, one `RUNNING` row per job in `SystemJobExecution`, so a second invocation of the same job (a retried tick, an operator's manual run) answers 409 instead of running a duplicate batch. Money and recovery jobs fail closed when the lease cannot be granted.

Redis (`lib/redis.ts`, `utils/appointmentlock.ts`) holds only the short interactive locks, such as the checkout and slot locks, behind a circuit breaker. A Redis outage therefore stops those interactive paths, not the job fleet.

### 4.2 Rate Limiting (Upstash + Arcjet)

These rate-limit rules run at the Netlify edge before the request reaches the Next.js handler. These rules use Upstash's sliding-window algorithm, which survives Redis restarts because the window is stored in Redis sorted sets:

| Endpoint                                     | Limit        | Window   | Key     |
| -------------------------------------------- | ------------ | -------- | ------- |
| `GET /api/user/experts`                      | 60 requests  | 1 minute | IP      |
| `GET /api/trials/check-eligibility`          | 100 requests | 1 hour   | IP      |
| `POST /api/newsletter/subscribe`             | 30 requests  | 1 hour   | IP      |
| `GET /api/scheduling/availability/*`         | 60 requests  | 1 minute | IP      |
| `POST /api/organizations/invitations/accept` | 60 requests  | 1 hour   | IP      |
| `GET /api/auth/sso/domain-check`             | 120 requests | 1 hour   | IP      |
| `POST /api/checkout`                         | 5 requests   | 1 minute | User ID |

Sign-in, sign-up and password reset are not limited at the edge. BetterAuth's own limiter (`lib/auth/rate-limit.ts`, Upstash-backed, keyed on IP + path) covers every `/api/auth/*` path; `/sign-in/email` allows 30 requests per 15 minutes.

All rules are configured to fail open: if Upstash is unreachable, the request passes rather than being blocked. This is the correct choice for availability, but it means the rate limit does not protect against a Redis outage coinciding with a brute-force attempt.

### 4.3 Idempotency

Every money flow has an idempotency key that prevents duplicate processing on retry:

- **Checkout**: `clientIdempotencyKey @unique` on the `Payment` model; the route returns the existing payment if the key is already present (`replayByIdempotencyKey`).
- **Webhooks**: `WebhookEvent` table stores a hash of the raw payload. Any webhook redelivery with the same body hash returns 200 without reprocessing.
- **Ledger**: `LedgerTransaction.idempotencyKey @unique` prevents duplicate journal entries.
- **Cron jobs**: Conditional UPDATEs (`WHERE status = 'PENDING' AND processedAt IS NULL`) act as distributed claim gates; the first runner wins, subsequent runners find no rows to process.

### 4.4 Race Condition Guards for Slot Booking

A test endpoint at `POST /api/test-race-condition` demonstrates the booking safety guarantee: N concurrent requests for the last available slot should produce exactly one 201 Created and N−1 409 Conflict responses. This is enforced by a unique constraint on `(slotId, tentativeUserId)` in the `AppointmentOccurrence` table, combined with a Redis lock acquired in `utils/appointmentlock.ts` before the Prisma write.

### 4.5 Serializable Transaction Retry

The file `lib/db/serializable-retry.ts` wraps any operation that requires Postgres `SERIALIZABLE` isolation. If the transaction fails with error code `P2034` (serialization failure), it retries up to 3 times with jittered exponential backoff. This is used on the program-assignment increment and wallet-debit paths, where two concurrent requests must not both pass the cap check.

### 4.6 Maintenance Mode Gate

The file `lib/maintenance-edge.ts` reads a maintenance state from Upstash (30-second in-memory cache) at the edge before the request reaches the database. In `DEGRADED` mode, all non-GET requests return 503 immediately, protecting the database from writes during a partial outage. In `OFFLINE` mode, all requests are blocked. This gate can be toggled without a code deploy via `POST /api/admin/maintenance`.

---

## 5. Concurrency Risk Register

The following risks are ordered by estimated impact at launch-scale load. The mitigation status reflects what is already in the codebase versus what still needs verification.

### Risk 1 — Supabase Connection Pool Exhaustion (Severity: HIGH)

**What can go wrong.** The Supabase free tier and the Pro Micro compute tier both cap PostgreSQL at 60 direct connections. Supavisor, the connection pooler, raises the effective limit to 200 concurrent client connections by multiplexing them across the 60 physical connections. However, Supavisor's transaction-mode pooling means each SQL statement holds a connection only for its duration. If the application uses session-mode pooling instead (the default for some Prisma configurations), each Prisma client holds a connection for the lifetime of the HTTP request, which on a 26-second Netlify timeout can mean 125 concurrent functions × 1 held connection = 125 connections, exceeding the 60-connection physical limit.

**Current mitigation.** The `DATABASE_URL` in `.env.sample` includes Supavisor's connection string. Whether it is configured for transaction mode or session mode depends on the `?pgbouncer=true&connection_limit=1` parameters appended to the URL.

**Verification needed.** Confirm `DATABASE_URL` ends with `?pgbouncer=true&connection_limit=1` to force transaction-mode pooling. Run the k6 scenario below with its spike stage raised to 150 virtual users (the script peaks at 100 by default — bump the last non-zero `stages` target) to trigger pool pressure, and observe whether `P1001` errors appear.

### Risk 2 — ProgramAssignment Concurrent Increment (Severity: HIGH)

**What can go wrong.** When two requests concurrently attempt to book the last remaining engagement under a program, both read `engagementsUsed = cap - 1`, both determine there is one slot left, and both attempt to increment. If the guard is a read-then-write pattern (`SELECT … UPDATE`), both writes succeed and the cap is over-consumed. The current implementation uses `updateMany(WHERE engagementsUsed < cap)` which is a conditional UPDATE — a single atomic SQL statement that acts as a distributed mutex. However, this only works if the Prisma client is not wrapping this in a broader transaction at `READ COMMITTED` isolation, which would allow phantom reads.

**Current mitigation.** `lib/db/serializable-retry.ts` exists and is intended for this path. Whether it is actually applied to the `updateMany` call requires code-level verification.

**Verification needed.** This one is answered in the code, so the check is a read rather than an investigation. `lib/api/organizations/program-helpers.ts:256-259` states the intent outright — the racy part is the increment, performed as a conditional UPDATE so two concurrent bookings cannot both pass the cap check — and the `BLOCK` branch at `:426-432` is exactly that: one `updateMany({ where: { id, engagementsUsed: { lte: cap - delta } }, data: { engagementsUsed: { increment: delta } } })`, with `res.count === 0` raising the limit error. Checking the cap and incrementing the same row in a single statement is the whole guard.

There is therefore no `(a) lone statement **or** (b) SERIALIZABLE` choice to make. A conditional UPDATE takes a row lock, and when a concurrent updater commits first Postgres re-evaluates the `WHERE` against the updated row, so the second writer's predicate fails and it gets `count === 0`. That reasoning holds under `READ COMMITTED`. The allocation callers do not select an isolation level explicitly — `program-helpers.ts` receives an already-open `tx` and never sets one — so this path inherits whatever its enclosing transaction declares rather than asking for `serializableRetry`. `SERIALIZABLE` earns its keep on the paths that read a count and then act on it in separate statements, which is what the money paths under `lib/payments/` do.

No scenario under `tests/typescript/race-conditions/` exercises this path, so the reasoning above rests on the implementation rather than on an executed race. Seat and program-assignment over-allocation is staged work under scenario 14c in the [chaos test runbook](../enterprise/50-operations/06-chaos-test-runbook.md).

### Risk 3 — BillingAccount Wallet Over-Draft (Severity: HIGH)

**What can go wrong.** The `BillingAccount.walletBalancePaise` field is a denormalized cache of the sum of all ledger entries for that account. If the debit path is a read-then-write (fetch balance → check balance >= amount → write debit), two concurrent requests can both read the same balance, both pass the check, and both write, resulting in a negative balance.

**Current mitigation.** The code is expected to use a conditional `UPDATE billingaccounts SET walletBalance = walletBalance - amount WHERE walletBalance >= amount` as a single statement. A replayed posting is refused by `LedgerTransaction.idempotencyKey @unique`.

**Verification needed.** Locate the wallet debit function in `lib/payments/` and confirm the UPDATE is atomic and not a two-step fetch-then-write.

### Risk 4 — Serial Invoice Generation at Scale (Severity: MEDIUM)

**What can go wrong.** The subscription invoice cron (`jobs/billing/generate-subscription-invoices.ts`) iterates every `BillingSubscription` row with `nextInvoiceAt <= now` in a sequential for-loop. At 50 orgs this is trivial; at 500 orgs with non-trivial per-org computation (GST breakdown, sequential invoice numbering, ledger posting), the total runtime could exceed the Netlify function timeout (about 26 seconds at the edge) of the `/api/cleanup/generate-subscription-invoices` call the ticker makes.

**Current mitigation.** None for the sequential processing pattern.

**Acceptable pre-launch.** At pre-MVP scale this is not a blocker. If the loop ever outgrows one tick, the decided path is a bounded slice per run, or the Prisma `Job` table claimed with `SKIP LOCKED` (see the no-broker decision), not a hosted workflow engine.

### Risk 5 — Email Dispatch Without Retry (Severity: MEDIUM, superseded by #474 and #1298)

**What can go wrong (historical).** At the time this report was written, email sending via Resend was implemented as direct `async` calls in `lib/email.ts`. If Resend returned a transient error (5xx, timeout, rate limit), the call threw, the error was logged, and the email was silently dropped. There was no dead-letter queue, no retry schedule, and no admin visibility into failed emails.

**Current mitigation.** As of #474 and #1298 this risk is closed without QStash. `lib/email/deliver.ts` is now the single send core behind all eleven senders in `lib/email/index.ts`: a transient Resend failure, and a missing or invalid `RESEND_API_KEY`, are both captured to the `EmailOutbox` table instead of dropped, and `jobs/email/retry-failed-emails.ts` replays a stored message on a one-minute/five-minute/thirty-minute/two-hour/eight-hour backoff, using a content-hash Idempotency-Key so a retry cannot double-send. A terminal failure (dead key, unverified domain) dead-letters on the first attempt and pages through Sentry rather than walking the ladder. See [docs/notifications/01-architecture.md](../notifications/01-architecture.md) for the current pipeline.

**Acceptable pre-launch?** Yes, now that the mitigation above is in place. Payment confirmation emails and org invitation emails are on this path, and a transient Resend outage at checkout time now delays the confirmation by the backoff schedule instead of losing it. The earlier recommendation to route email dispatch through Upstash QStash is superseded; the QStash evaluation in section 6.5 stands only for the other use cases listed there.

### Risk 6 — Netlify 125-Function Concurrency Ceiling (Severity: LOW)

**What can go wrong.** Netlify allows a maximum of 125 concurrent function invocations per site on standard paid plans. A sudden traffic spike — a viral moment, a featured listing, a B2B client importing 200 users simultaneously — can saturate this limit. Excess requests do not fail immediately; Netlify queues them, which increases latency for all users until the backlog drains.

**Current mitigation.** Edge rate limiting prevents the most common abuse patterns. Application-level rate limits (checkout: 5/min per user) limit legitimate high-frequency usage.

**Acceptable pre-launch.** Yes. At 125 concurrent functions the platform serves hundreds of simultaneous users comfortably. This becomes relevant at post-Series-A traffic scale. If Netlify Pro proves too constrained, the upgrade path is Netlify Enterprise (custom concurrency) or migration to a platform with higher limits.

### Risk 7 — Upstash Redis Latency on Hot Paths (Severity: LOW)

**What can go wrong.** The Upstash REST API adds 100–200 ms of round-trip latency per call. The appointment booking path acquires a Redis lock before writing to the database. On the hot path this means: edge rate-limit check (one Redis call) + maintenance mode check (one Redis call, cached 30 s) + appointment lock acquisition (one Redis call) = potentially 300–600 ms added to the booking request before the DB write begins.

**Current mitigation.** The 30-second in-memory cache on the maintenance check eliminates one Redis call from most requests. The circuit breaker allows the lock to fail open for non-financial operations, skipping the Redis round-trip entirely if Redis is down.

**Acceptable pre-launch.** Yes. 300–600 ms additional latency on booking is noticeable but not blocking. The Upstash free tier supports 10,000 commands per day; the paid plan ($10/month) removes this cap.

---

## 6. Message Queue Decision Matrix

The following analysis covers each queue technology the question named. The verdict reflects whether the tool is appropriate for this specific stack (Next.js on Netlify, not AWS Lambda, not a self-hosted server).

### 6.1 Apache Kafka — Verdict: Do Not Use

Kafka is a distributed event-streaming platform designed for sustained throughput in the millions of messages per second range. It is operated as a long-running cluster of broker processes, each maintaining persistent TCP connections to producers and consumers. This architecture does not fit Netlify's serverless model, for one reason that matters and one that does not.

A Netlify function can open an outbound TCP socket (the Postgres driver does), so a Kafka _producer_ can run inside one. The reason that matters is the consumer: a Kafka consumer is a long-running process that polls a topic continuously, and a Netlify function ends after one request. There is no mechanism to keep a consumer alive between invocations, and an always-on worker tier was rejected on cost (decision of 31 October 2026).

The second reason is the dual-write problem. Postgres and Kafka cannot commit together, so the usual pattern is an outbox table read by change-data-capture into Kafka. The platform would keep every outbox table and add a broker, a connector and consumers on top.

The appropriate use cases for Kafka — telemetry ingestion, real-time analytics, event sourcing at millions-of-events-per-day scale — are not present in the current platform. Adding Kafka would introduce a managed broker cost ($100+/month via Confluent Cloud), an operational burden, and a fundamentally incompatible runtime model, all for capabilities that the ticker, the outbox tables and the webhook inbox already cover.

**If Kafka-style event streaming is ever needed**, Upstash Kafka (HTTP-based) is the only viable option for a Netlify deployment. It wraps Kafka topics behind an HTTP API, removing the need to run a client. The throughput ceiling on the free tier is 10,000 messages per day.

### 6.2 RabbitMQ — Verdict: Do Not Use

RabbitMQ is a message broker implementing the AMQP protocol. Like Kafka, it requires a persistent broker process and consumers that maintain long-lived AMQP connections. The AMQP Node.js library (`amqplib`) uses persistent TCP, which is incompatible with serverless for the same reasons as Kafka.

RabbitMQ is well-suited for task queues in always-on containerised deployments (Docker, Kubernetes, EC2). The familiarise platform is not deployed on any of these; it runs entirely on Netlify's managed serverless infrastructure. Introducing RabbitMQ would require provisioning a persistent message broker (e.g., CloudAMQP, or self-hosted on a VPS), which adds infrastructure management that is out of scope and unnecessary at current scale.

### 6.3 BullMQ — Verdict: Do Not Use

BullMQ is a popular Redis-based job queue for Node.js. It is the natural first choice for developers familiar with the Node.js ecosystem. However, BullMQ requires worker processes — long-running Node.js processes that consume jobs from a Redis queue continuously. These workers cannot run inside Netlify Functions because the function terminates after each HTTP request.

BullMQ also requires raw TCP access to Redis on port 6379. Upstash Redis (the project's Redis provider) exposes a REST HTTP API, not a raw TCP socket. While Upstash has recently added TCP compatibility for some features, BullMQ's internal blocking list operations (`BLPOP`) are not supported over the Upstash REST API.

The architecture required to use BullMQ — a persistent worker server — would mean running a separate Node.js process on a VPS or container runtime, which defeats the purpose of a serverless deployment.

### 6.4 Amazon SQS — Verdict: Not Appropriate for This Stack

Amazon SQS is a fully managed message queue service that integrates natively with AWS Lambda. When a message is enqueued, Lambda automatically invokes a consumer function to process it. This is an excellent architecture for applications already deployed on AWS.

The familiarise platform is deployed on Netlify, not AWS. SQS is not a Netlify-native service, and there is no direct trigger mechanism equivalent to the Lambda-SQS event source mapping. To use SQS with Netlify, one would need to either poll SQS from the ticker (effectively replicating what the outbox tables already do) or deploy a Lambda-based consumer alongside the Netlify deployment, introducing an AWS footprint.

The ticker and the outbox tables already provide what SQS would offer in this context: retryable, scheduled invocation of background jobs, with the retry state committed in the same Postgres transaction as the business change. SQS would add AWS account management, IAM policies, and billing complexity with no material benefit at current scale.

### 6.5 Upstash QStash — Verdict: Do Not Adopt (decision of 31 October 2026)

QStash is the one tool in this list that works without a long-lived process: a publisher POSTs to QStash, and QStash calls a Next.js route back with retries. It was still rejected on 31 October 2026 ([ticker scale path and queue](../jobs/06-background-job-runtime-options.md#7-target-design-planned), decisions 2 and 3), for four reasons:

- It calls back into our own Singapore functions, so it leaves the roughly 95 ms per database statement unchanged.
- It would be a second scheduler beside the ticker, which root `AGENTS.md` §1.4 forbids.
- It would hold money-adjacent state with a vendor.
- The job-runtime experiments measured a 30-second function behind real QStash being retried and writing three side effects from one message ([why the ticker at launch](../jobs/06-background-job-runtime-options.md#why-the-ticker-at-launch-then-a-choice-between-two-options), [the measurements](../jobs/07-job-runtime-measurements.md#5-netlify-and-the-services-that-call-it)).

The outbound webhook worker (`lib/enterprise/outbound-webhooks/worker.ts`) is drained by the `drain-webhook-outbox` job every 15 minutes, and a delivery row waits as `PENDING` or `RETRY` until then. That latency is accepted. The triggers that would reopen the question are in [the no-broker decision](../jobs/05-outboxes-and-owed-work.md#why-no-message-broker).

### 6.6 Inngest — Verdict: Do Not Adopt

Inngest is a durable workflow platform with the same property as QStash: it calls back into our own functions, so it neither shortens the database path nor removes the need for the ticker. The job-runtime experiments measured it on serverless ([the measurements](../jobs/07-job-runtime-measurements.md#5-netlify-and-the-services-that-call-it)), and the 31 October decision rejected hosted job services as a class.

The sequential subscription-invoice loop (`jobs/billing/generate-subscription-invoices.ts`) stays a bounded sweep on the ticker. If one job ever needs durable fan-out, the decided path is a Prisma `Job` table claimed with `SKIP LOCKED`, not a vendor.

---

## 7. Load Testing Strategy

### 7.1 Tool Recommendation

**k6 is the recommended tool** for this project. It is distributed as a single statically-linked binary (no Node.js, no npm install), test scripts are written in plain JavaScript, and it produces structured JSON output that integrates with GitHub Actions without additional tooling. Crucially, k6 does not require Kubernetes to run — it is a CLI tool that runs on a developer's laptop or in a CI runner.

Artillery is a valid alternative and is easier to start with for simple scenarios because its YAML configuration is more readable than k6's JavaScript. k6 is preferred here because the test scenarios require custom authentication logic (BetterAuth session cookies), custom idempotency keys per virtual user, and conditional assertions on response bodies — all of which are cleaner in JavaScript than YAML.

Kubernetes-based load testing tools (JMeter in a pod, k6 Operator, Locust on EKS) are not appropriate at this stage. They solve the problem of distributing millions of virtual users across multiple machines, which is a concern at production traffic scale. Pre-MVP validation requires verifying behaviour under hundreds of concurrent users, which runs comfortably on a single machine.

### 7.2 Installing k6

```bash
# macOS
brew install k6

# Linux
sudo gpg -k
sudo gpg --no-default-keyring \
  --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
  --keyserver hkp://keyserver.ubuntu.com:80 \
  --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] \
  https://dl.k6.io/deb stable main" \
  | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt-get update && sudo apt-get install k6

# Docker (no install required)
docker run -i grafana/k6 run - <script.js
```

### 7.3 Ready-to-Run k6 Load Test Script

Save this file as `load-tests/smoke.js` in the project root. Before running, set the environment variables `BASE_URL`, `TEST_EMAIL`, `TEST_PASSWORD`, and `EXPERT_ID` (the names the script reads via `__ENV`) to point at the environment under test.

```javascript
// load-tests/smoke.js
// Smoke test: auth sign-in (setup), slot availability, health, expert
// search, and checkout context under moderate concurrency.
// Run: k6 run --env BASE_URL=https://dev.familiarise.com \
//            --env TEST_EMAIL=test@example.com \
//            --env TEST_PASSWORD=testpassword123 \
//            --env EXPERT_ID=clxxx123 \
//            load-tests/smoke.js

import http from "k6/http";
import { check, sleep, group } from "k6";
import { Rate, Trend } from "k6/metrics";

const errorRate = new Rate("errors");
const slotAvailabilityTrend = new Trend("slot_availability_duration");
const checkoutTrend = new Trend("checkout_duration");

// Test configuration: ramp to 20 VUs over 30s, hold 50 for a minute,
// spike to 100 for 30s, ramp down (matches the stages block below).
// Adjust vus and duration for more aggressive tests.
export const options = {
  stages: [
    { duration: "30s", target: 20 }, // warm-up ramp
    { duration: "60s", target: 50 }, // sustained load
    { duration: "30s", target: 100 }, // spike test
    { duration: "30s", target: 0 }, // ramp down
  ],
  thresholds: {
    // 95th percentile response time must be under 3 seconds
    http_req_duration: ["p(95)<3000"],
    // Error rate must stay under 5%
    errors: ["rate<0.05"],
    // Slot availability must be fast (it is rate-limited to 60/min/IP)
    slot_availability_duration: ["p(95)<1500"],
  },
};

const BASE_URL = __ENV.BASE_URL || "http://localhost:3000";
const TEST_EMAIL = __ENV.TEST_EMAIL || "test@example.com";
const TEST_PASSWORD = __ENV.TEST_PASSWORD || "testpassword123";
const EXPERT_ID = __ENV.EXPERT_ID || "replace-with-real-id";

// Login happens once in setup(), but as a POOL of sessions distributed
// across VUs, not a single shared cookie: one cookie for 100 VUs makes the
// run effectively single-user (skews per-user rate limits and hides
// concurrency bugs), while a naive login-per-VU trips the sign-in limiter
// (30/15min per IP — see §4.2) from a single load generator. A pool of up to
// 8 sessions stays under the limiter and still exercises distinct sessions.
const SESSION_POOL_SIZE = 8;

export function setup() {
  const sessions = [];
  for (let i = 0; i < SESSION_POOL_SIZE; i++) {
    const loginRes = http.post(
      `${BASE_URL}/api/auth/sign-in/email`,
      JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD }),
      { headers: { "Content-Type": "application/json" } },
    );
    const cookie = loginRes.cookies["better-auth.session_token"]?.[0]?.value;
    if (!cookie) {
      // Fail fast: without a session every request 401s and the run
      // measures nothing but noise.
      throw new Error(
        `setup login ${i + 1}/${SESSION_POOL_SIZE} failed (status ${loginRes.status}) — check TEST_EMAIL/TEST_PASSWORD against ${BASE_URL}`,
      );
    }
    sessions.push(cookie);
  }
  return { sessions };
}

export default function (data) {
  const sessionCookie = data.sessions[__VU % data.sessions.length];
  const headers = {
    "Content-Type": "application/json",
    Cookie: `better-auth.session_token=${sessionCookie}`,
  };

  // ── 1. Slot Availability (public, rate-limited 60/min/IP) ──────────────────
  group("slot_availability", function () {
    const res = http.get(
      `${BASE_URL}/api/scheduling/availability/${EXPERT_ID}`,
      { headers },
    );
    slotAvailabilityTrend.add(res.timings.duration);
    const ok = check(res, {
      "availability 200": (r) => r.status === 200,
      "availability has slots": (r) => {
        try {
          return Array.isArray(JSON.parse(r.body));
        } catch {
          return false;
        }
      },
    });
    errorRate.add(!ok);
  });

  sleep(0.5);

  // ── 2. Health check (60s cached, should always be fast) ────────────────────
  group("health", function () {
    const res = http.get(`${BASE_URL}/api/health`);
    const ok = check(res, {
      "health 200": (r) => r.status === 200,
      "health db ok": (r) => {
        try {
          return JSON.parse(r.body).db === "ok";
        } catch {
          return false;
        }
      },
    });
    errorRate.add(!ok);
  });

  sleep(0.5);

  // ── 3. Expert search (public, rate-limited 60/min/IP) ──────────────────
  group("expert_search", function () {
    const res = http.get(`${BASE_URL}/api/user/experts?limit=20&page=1`, {
      headers,
    });
    const ok = check(res, {
      "search 200": (r) => r.status === 200,
    });
    errorRate.add(!ok);
  });

  sleep(0.5);

  // ── 4. Checkout context (currency + tax resolution) ────────────────────────
  group("checkout_context", function () {
    const res = http.get(`${BASE_URL}/api/checkout/context`, { headers });
    checkoutTrend.add(res.timings.duration);
    const ok = check(res, {
      "checkout context 200": (r) => r.status === 200,
    });
    errorRate.add(!ok);
  });

  sleep(1);
}

// Summary displayed after the run.
export function handleSummary(data) {
  return {
    stdout: JSON.stringify(
      {
        vus_max: data.metrics.vus_max?.values?.max,
        http_req_duration_p95:
          data.metrics.http_req_duration?.values?.["p(95)"],
        error_rate: data.metrics.errors?.values?.rate,
        total_requests: data.metrics.http_reqs?.values?.count,
        slot_availability_p95:
          data.metrics.slot_availability_duration?.values?.["p(95)"],
      },
      null,
      2,
    ),
  };
}
```

**Running the smoke test against the local dev server:**

```bash
# Start the dev server in another terminal first
npm run dev

# In a second terminal
k6 run \
  --env BASE_URL=http://localhost:3000 \
  --env TEST_EMAIL=<your-dev-email> \
  --env TEST_PASSWORD=<your-dev-password> \
  --env EXPERT_ID=<any-consultant-id-from-seed-data> \
  load-tests/smoke.js
```

**Running against the deployed dev environment (no separate staging exists today):**

```bash
k6 run \
  --env BASE_URL=https://dev.familiarise.com \
  --env TEST_EMAIL=$STAGING_TEST_EMAIL \
  --env TEST_PASSWORD=$STAGING_TEST_PASSWORD \
  --env EXPERT_ID=$STAGING_EXPERT_ID \
  load-tests/smoke.js
```

### 7.4 Concurrent Booking Race-Condition Test

This secondary script stress-tests the slot booking path specifically, verifying that the distributed lock and unique constraint hold under concurrent booking attempts. It is not a throughput test; it validates correctness.

```javascript
// load-tests/booking-race.js
// Run with low VU count and high iteration rate to create genuine concurrent bookings.
// Expected: exactly 1 VU receives 201, all others receive 409.
// Run: k6 run --env BASE_URL=http://localhost:3000 \
//            --env SLOT_ID=<a-slot-id-with-1-seat-available> \
//            load-tests/booking-race.js

import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const created = new Counter("booking_created");
const conflicted = new Counter("booking_conflicted");
const other = new Counter("booking_other");

export const options = {
  // 20 VUs all firing simultaneously — this creates the race condition
  vus: 20,
  iterations: 20,
};

const BASE_URL = __ENV.BASE_URL || "http://localhost:3000";
const SLOT_ID = __ENV.SLOT_ID || "replace-with-a-real-slot-id";

// In a real test, each VU would authenticate independently.
// For simplicity this script uses a pre-seeded auth token.
const AUTH_TOKEN = __ENV.AUTH_TOKEN || "replace-with-session-token";

export default function () {
  const res = http.post(
    `${BASE_URL}/api/scheduling/appointments`,
    JSON.stringify({ slotId: SLOT_ID }),
    {
      headers: {
        "Content-Type": "application/json",
        Cookie: `better-auth.session_token=${AUTH_TOKEN}`,
      },
    },
  );

  if (res.status === 201) created.add(1);
  else if (res.status === 409) conflicted.add(1);
  else other.add(1);

  check(res, {
    "status is 201 or 409": (r) => r.status === 201 || r.status === 409,
  });
}

export function handleSummary(data) {
  const c = data.metrics.booking_created?.values?.count || 0;
  const x = data.metrics.booking_conflicted?.values?.count || 0;
  const o = data.metrics.booking_other?.values?.count || 0;

  const pass = c === 1 && x === 19 && o === 0;
  return {
    stdout: JSON.stringify(
      {
        result: pass
          ? "PASS — exactly 1 booking succeeded"
          : "FAIL — race condition detected",
        created: c,
        conflicted: x,
        unexpected: o,
      },
      null,
      2,
    ),
  };
}
```

### 7.5 Adding k6 to GitHub Actions CI

```yaml
# .github/workflows/load-test.yml
name: Load Test (Smoke)

on:
  workflow_dispatch: # manual trigger only — do not run on every PR
  schedule:
    - cron: "0 6 * * 1" # optional: weekly Monday 6 AM UTC

jobs:
  smoke:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Install k6
        run: |
          sudo gpg --no-default-keyring \
            --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
            --keyserver hkp://keyserver.ubuntu.com:80 \
            --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
          echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] \
            https://dl.k6.io/deb stable main" \
            | sudo tee /etc/apt/sources.list.d/k6.list
          sudo apt-get update && sudo apt-get install k6

      - name: Run smoke test
        env:
          BASE_URL: ${{ secrets.STAGING_URL }}
          TEST_EMAIL: ${{ secrets.LOAD_TEST_EMAIL }}
          TEST_PASSWORD: ${{ secrets.LOAD_TEST_PASSWORD }}
          EXPERT_ID: ${{ secrets.LOAD_TEST_EXPERT_ID }}
        run: k6 run load-tests/smoke.js
```

---

## 8. Recommended Pre-Launch Hardening

The following four actions address the highest-severity risks identified in this report. None of them require new dependencies or schema changes at this stage.

### Action 1 — Verify Supabase Connection Mode (Priority: Critical)

Open the `.env` file (or Netlify environment variable settings) and confirm the `DATABASE_URL` uses Supavisor's transaction-mode pooler URL, not the session-mode URL or the direct URL. The transaction-mode URL from the Supabase dashboard contains the port `6543` and typically includes `pgbouncer=true` in the query string. Session-mode uses port `5432`. The direct URL (also port `5432`) bypasses Supavisor entirely and should only be present in `DIRECT_URL` for Prisma migrations.

```
# Correct (transaction-mode pooler)
DATABASE_URL="postgresql://postgres.projectref:password@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?pgbouncer=true&connection_limit=1"

# Also correct in prisma.schema:
datasource db {
  provider  = "postgresql"
  url       = env("DATABASE_URL")
  directUrl = env("DIRECT_URL")
}
```

The `connection_limit=1` parameter tells Prisma to open only one physical connection per serverless function invocation rather than its default pool of 5–10. This is critical in serverless environments because each function invocation is isolated and does not benefit from connection pooling at the Prisma level.

### Action 2 — Run the Race-Condition Test Suite (Priority: High)

The repository already contains race-condition tests at `tests/typescript/race-conditions/`. Run them against the dev database before launch to confirm that concurrent booking behaves correctly — categories 01, 06, 07 and 11 cover it. Concurrent wallet debits and concurrent program-assignment increments are **not** covered by any scenario; see Risk 2 above and scenario 14c in the [chaos test runbook](../enterprise/50-operations/06-chaos-test-runbook.md):

```bash
npm run test:race
npx tsx tests/typescript/test-race-condition-fix.ts
```

Each scenario asserts independently on the expected success count, the expected conflict count, and zero unexpected errors — and on the real-API paths, that no PENDING hold is left behind. Read the failure against the guard that actually protects the path. For same-slot consultations it is the interval-granular Redis lock in `utils/appointmentlock.ts`, which contends on 30-minute atoms; the `occurrence_no_confirmed_overlap` exclusion in `prisma/sql/check-constraints.sql` is a separate database backstop whose own `WHERE` clause skips `isTentative` rows, so it does not stand in for the lock while a booking is still tentative. For webinar and class seats the guard is the per-event checkout lock plus the tentative-inclusive participant count. A wrong conflict count, an unexpected 5xx or a leftover hold is a different fault again. None of these scenarios exercises the program-assignment or wallet `serializableRetry` paths, so an overbooking failure here says nothing about them.

### Action 3 — Upgrade to Netlify Pro Before Launch (Priority: High)

The Netlify free tier caps serverless function timeout at 10 seconds. Several routes in the codebase — payout processing, invoice generation API triggers, and the reconciliation crons — can take longer than 10 seconds under normal load. Netlify Pro ($19/month) raises this to 26 seconds and adds background function support (15-minute timeout). This upgrade should be in place before any real user traffic is routed to the platform.

### Action 4 — Add a k6 Smoke Test to the Pre-Launch Checklist (Priority: Medium)

Before the MVP launch, run the smoke test script above against the deployed environment. The script ramps 20 → 50 → 100 virtual users over roughly 2.5 minutes (its `stages` block) and must pass its own thresholds: p95 response time under 3 seconds and an error rate under 5%. Tighten the thresholds and lengthen the soak only after the first pass is green. If the test reveals `P1001` (connection refused) errors from Prisma, the Supabase connection pool is being exhausted and Action 1 has not been applied correctly.

---

## 9. Post-MVP Scale Roadmap

The following improvements are not needed for launch but should be scheduled in the first two post-MVP sprints.

### Sprint 1: Reliability Hardening

No queue work is planned. Email retry is the `EmailOutbox` plus `drain-email-outbox`, and outbound webhooks are the `WebhookOutbox` plus `drain-webhook-outbox`.

### Sprint 2: Batch Job Parallelisation

**Upgrade Supabase compute if needed.** Once real usage data is available, examine Supabase's connection metrics dashboard. If average pool utilisation is consistently above 80%, upgrade from the Micro ($0) to the Small ($15/month) or Medium ($50/month) compute tier. Each tier upgrade roughly doubles the connection ceiling.

### Longer Term

At sustained production load (>1,000 daily active users, >10,000 bookings per month), revisit the following:

- **Netlify concurrency ceiling.** If 125 concurrent functions is a regular ceiling rather than a spike ceiling, evaluate Netlify Enterprise or migrate to a platform with higher limits (e.g., Vercel, Railway, or Fly.io).
- **Read replicas.** Supabase Pro supports read replicas. High-traffic read-only endpoints (expert search, slot availability) can be routed to a read replica to reduce load on the primary.
- **CDN caching for public endpoints.** Expert search results and topic/domain lists change infrequently and could be cached at the CDN layer with a 60-second TTL, eliminating DB calls entirely for most traffic.

---

## Appendix A: External Service Throughput Reference

| Service        | Limit                    | Plan     | Notes                                   |
| -------------- | ------------------------ | -------- | --------------------------------------- |
| Resend         | 100 emails/day           | Free     | $20/month for 50k/month                 |
| Upstash Redis  | 10,000 commands/day      | Free     | $10/month for 10M/month                 |
| Upstash QStash | 1,000 messages/day       | Free     | $1 per 100k messages                    |
| Stream.io      | 100 MAU, 5 GB storage    | Free     | Scales with usage                       |
| Novu           | 30,000 events/month      | Free     | Cloud-hosted                            |
| Razorpay       | No published QPS limit   | Standard | Contact support for burst limits        |
| Stripe         | No published QPS limit   | Standard | 25 events/second on webhooks by default |
| BetterStack    | 1 monitor, 1 status page | Free     | Paid tiers from $20/month               |

---

## Deprecated & Superseded Approaches

- **GitHub Actions crons as the job queue** (the original sections 2 and 6.4: "58 cron .yml files", "41 scheduled operations"). The fleet workflows were deleted; every registered job runs on the Netlify ticker, and no workflow schedules a job.
- **Redis locks for cron jobs** (the original section 4.1). Job mutual exclusion is a Postgres lease (`withCronLock`); Redis keeps only interactive locks.
- **"QStash and Inngest are recommended post-MVP"** (the original sections 6.5, 6.6 and 9). Rejected on 31 October 2026 and re-checked on 8 December 2026; see the two decision records linked above.
- **The `net.connect is not a function` rationale against Kafka** (the original section 6.1). A Netlify function can open an outbound TCP socket. The real obstacles are the consumer process and the dual write.

---

_Report generated from a six-agent codebase scan and web research pass on 2026-06-11. All platform limits should be verified against current provider documentation before a production capacity planning exercise, as these limits change with plan updates._
