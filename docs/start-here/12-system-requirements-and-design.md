---
title: System Requirements and Design — FR, NFR, HLD, LLD and the Consistency Model
type: explanation
band: index
audience: sde1
status: live
last-reviewed: 2026-12-01
---

# System Requirements and Design

This is the one page that states, for the whole platform, **what Familiarise must do** (functional requirements), **how well it must do it** (non-functional requirements), **how it is built** (high-level design) and **how the parts work inside** (low-level design). It ends with the platform's consistency and availability model, an architecture review, and the changes proposed from it.

It is a map, not a copy. Each section states the requirement or design in a few lines and points to the domain document that owns the detail. Where a statement names a rule, it also names the thing that enforces it, so a reader can check the code.

Every requirement carries a status: **Live** (built and enforced), **Partial** (built with a known gap), or **Planned** (decided, not built). A requirement with no enforcer is marked so.

---

## 1. Context and scope

Familiarise is an India-first marketplace where people book time with experts. An expert publishes **offerings** in five shapes: a consultation (one live session), a subscription (a fixed number of sessions over a term), a webinar (a seat at one broadcast), a class (a seat in a series) and a trial (one free session that can convert). Experts also sell **digital products**. An **enterprise layer** lets an organisation sponsor its members through licensed seats, a credit pool, a wallet or a consolidated invoice.

| Actor               | What they do                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| Consultee (learner) | Discovers experts, books, pays, joins sessions, chats, uploads documents, reviews, asks for refunds   |
| Consultant (expert) | Publishes offerings and availability, approves or allocates sessions, hosts, earns, is paid out       |
| Organisation member | One of `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `EXPERT`, `LEARNER`, `SUPPORT` in an org    |
| Staff and admin     | Support cases, moderation, refunds, disputes, payouts, compliance filings, scheduled-job operations   |
| External systems    | Razorpay and RazorpayX (money in and out), Stream (chat and video), Resend and Novu (email and bells) |

Out of scope today: multi-currency settlement (INR only), native mobile apps, and any region outside India for data processing.

---

## 2. Functional requirements

IDs are stable; add new ones at the end of their group. "Owner doc" is where the detail lives.

### 2.1 Identity and access

| ID     | Requirement                                                                                                   | Status | Enforcer / owner doc                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------- |
| FR-1.1 | A user signs up and signs in with email and password or a social provider; staff accounts require 2FA         | Live   | Better Auth (`lib/auth.ts`); `docs/authentication/`                          |
| FR-1.2 | An organisation can sign members in through SSO with just-in-time provisioning                                | Live   | `docs/enterprise/`, `docs/start-here/07-enterprise-system-design.md`         |
| FR-1.3 | Every route authorises the actor for the specific resource and organisation it touches (explicit org scoping) | Live   | `lib/auth-guard.ts`, the org role matrix; `docs/authorization/`              |
| FR-1.4 | Sign-in and sensitive endpoints are rate limited per client IP                                                | Live   | `lib/rate-limit.ts`; IP from `x-familiarise-client-ip` (`lib/request-ip.ts`) |
| FR-1.5 | An expert must be verified before learners can book them                                                      | Live   | `docs/decisions/2026-11-21-unverified-experts-cannot-be-booked.md`           |

### 2.2 Discovery and offerings

| ID     | Requirement                                                                                               | Status | Enforcer / owner doc                          |
| ------ | --------------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------- |
| FR-2.1 | Anyone can browse experts, organisations and programs by domain, with reviews and ratings                 | Live   | `app/explore/`, `lib/data/explore-experts.ts` |
| FR-2.2 | An expert creates, drafts, publishes and retires offerings in the five shapes                             | Live   | `lib/offerings/`, `docs/booking/`             |
| FR-2.3 | An expert publishes weekly and custom availability; the system derives bookable slots on a 30-minute atom | Live   | `utils/scheduling-engine/`; booking HLD       |
| FR-2.4 | An expert or org sells digital products (files, videos) with download access after payment                | Live   | `docs/digital-products/`                      |

### 2.3 Booking

| ID     | Requirement                                                                                                             | Status | Enforcer / owner doc                                                                  |
| ------ | ----------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------- |
| FR-3.1 | A learner books a consultation, subscription, webinar or class seat, or a trial, in instant or request-and-approve mode | Live   | `lib/booking/`; `01-booking-system-hld.md`                                            |
| FR-3.2 | An expert's confirmed time never overlaps                                                                               | Live   | `occurrence_no_confirmed_overlap` exclusion constraint plus host-time locks           |
| FR-3.3 | A webinar or class never sells more seats than its capacity                                                             | Live   | Serializable seat count with retry (`lib/db/serializable-retry.ts`)                   |
| FR-3.4 | Either side can reschedule or cancel within the offering's rules; the refund follows the cancellation policy            | Live   | `lib/booking/`, refund front doors in `lib/payments/`                                 |
| FR-3.5 | An unpaid or unapproved request expires on its deadline and releases its hold                                           | Live   | Expiry sweeps on the ticker                                                           |
| FR-3.6 | A sold-out event offers a waitlist and "notify me"                                                                      | Live   | `lib/booking/event-waitlist.ts`; `docs/growth/`                                       |
| FR-3.7 | Every booking status change is recorded with actor and time                                                             | Live   | `BookingStatusHistory` written in the same transaction (`lib/booking/transitions.ts`) |

### 2.4 Money

| ID     | Requirement                                                                                                           | Status  | Enforcer / owner doc                                               |
| ------ | --------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------ |
| FR-4.1 | The server derives every price; the client never supplies an amount                                                   | Live    | `lib/payments/pricing/`; `02-money-system-hld.md`                  |
| FR-4.2 | A learner pays by card, UPI or netbanking through Razorpay, or an org funds it from wallet, invoice or licence        | Live    | Payment legs; `payment_legs_sum_to_amount` trigger                 |
| FR-4.3 | A captured payment confirms its booking exactly once, however many signals arrive (webhook, client verify, reconcile) | Live    | One writer, `handlePaymentSuccess()`; CAS on `PENDING`             |
| FR-4.4 | Every money movement posts a balanced double-entry ledger transaction                                                 | Live    | `ledger_txn_balanced` deferred constraint trigger                  |
| FR-4.5 | Refunds go through one of three front doors, are idempotent, and retry until done or dead-lettered for a human        | Live    | `reconcile-refunds`; refund idempotency key                        |
| FR-4.6 | Experts and organisations are paid out in batches through RazorpayX, net of platform fee and TDS                      | Partial | Built; live payouts gated by `ENABLE_LIVE_PAYOUTS` (go-live skill) |
| FR-4.7 | The platform issues GST invoices and credit notes and records Section 194-O TDS                                       | Live    | `lib/compliance/`, `docs/finance/`                                 |
| FR-4.8 | Disputes and chargebacks are tracked and reconciled with the gateway                                                  | Live    | `reconcile-disputes`                                               |

### 2.5 Sessions, communication and content

| ID     | Requirement                                                                                               | Status | Enforcer / owner doc                                                       |
| ------ | --------------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------- |
| FR-5.1 | Booked parties get a chat channel and a video room; access is revoked when the booking or membership ends | Live   | `lib/stream/`; `06-chat-and-video-system-hld.md`                           |
| FR-5.2 | Sessions can be recorded, with consent, and replayed by entitled viewers within the retention window      | Live   | `11-files-and-media-hld.md`                                                |
| FR-5.3 | The system settles attendance and session outcomes (held, no-show) from Stream's record                   | Live   | `docs/decisions/2026-11-22-session-outcomes-from-settled-stream-record.md` |
| FR-5.4 | Users receive email and in-app notifications, respecting their preferences                                | Live   | Outboxes plus Novu and Resend; `docs/notifications/`                       |
| FR-5.5 | Learners review sessions; experts reply                                                                   | Live   | `lib/reviews*.ts`                                                          |

### 2.6 Support, trust and compliance

| ID     | Requirement                                                                                               | Status | Enforcer / owner doc                               |
| ------ | --------------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------- |
| FR-6.1 | A user opens a support case; staff decide, the owning domain executes, decisions are appealable           | Live   | `05-support-system-design.md`                      |
| FR-6.2 | Staff moderate content and remove users for conduct                                                       | Live   | `lib/moderation/`                                  |
| FR-6.3 | A user can withdraw consent and request erasure; data is retained per class and purged on schedule (DPDP) | Live   | `lib/compliance/`; `docs/compliance/`              |
| FR-6.4 | Staff operate scheduled jobs, read job health and trace one customer's item end to end                    | Live   | Back office; `08-how-we-know-a-job-did-not-run.md` |

### 2.7 Growth

| ID     | Requirement                                                      | Status | Owner doc         |
| ------ | ---------------------------------------------------------------- | ------ | ----------------- |
| FR-7.1 | Newsletter with double opt-in and marketing consent              | Live   | `docs/growth/`    |
| FR-7.2 | Referrals with fraud controls, a review hold and chargeback void | Live   | `docs/referrals/` |

---

## 3. Non-functional requirements

The "Today" column is measured or read from code; "Target" is what the platform should commit to. A blank enforcer means nothing enforces the target yet — that is a finding, listed again in section 7.

| ID     | Quality                   | Target                                                                                    | Today                                                                                                     | Enforcer                                                               |
| ------ | ------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| NFR-1  | Money correctness         | Zero double charges, zero unbalanced ledger entries, zero lost captures                   | Enforced at commit by triggers and CHECK constraints; reconcilers adopt gateway truth                     | `prisma/sql/*.sql`, single capture writer, reconcilers                 |
| NFR-2  | Booking correctness       | Zero double-booked host time; zero oversold seats                                         | Exclusion constraint for confirmed 1:1 time; Serializable count for seats; host-time locks in transaction | `occurrence_no_confirmed_overlap`, `withSerializableRetry`             |
| NFR-3  | Idempotency               | Every external call and every inbound webhook is safe to repeat                           | Gateway idempotency keys; `WebhookEvent` inbox dedupes by event id, falling back to body hash             | `app/api/webhooks/razorpay/route.ts`                                   |
| NFR-4  | Availability (web)        | 99.9 % monthly for browse and book                                                        | Single region, single database; hot-standby Netlify with a documented failback under 90 s                 | `docs/deployment/README.md` — no SLO monitor yet                       |
| NFR-5  | Latency                   | p95 under 1 s for page loads and booking writes                                           | Each statement pays about 95 ms (functions in Singapore, database in Mumbai)                              | None yet; statement-count work in the performance skill                |
| NFR-6  | Capacity                  | 300 concurrent users at launch; a path to 10× without rewrite                             | First ceiling estimated at 300–500 concurrent users (pooler clients × one connection per instance)        | Scale path: `docs/decisions/2026-10-31-ticker-scale-path-and-queue.md` |
| NFR-7  | Background-work freshness | Every job runs within its derived freshness budget; a missed run pages                    | Budgets derived from `lib/cron/schedule.ts`; Better Stack heartbeat and per-tick summary                  | `lib/cron/operational-health.ts`, build-time coverage check            |
| NFR-8  | Durability and recovery   | RPO ≤ 5 min, RTO ≤ 1 h for the database                                                   | Not documented in the repo                                                                                | —                                                                      |
| NFR-9  | Security                  | OWASP top 10 covered; secrets server-only; constant-time secret compare; 2FA for staff    | Constant-time `CRON_SECRET`, signed webhooks, Turnstile, rate limits, 2FA                                 | Route guards, middleware                                               |
| NFR-10 | Privacy and compliance    | DPDP consent, erasure and retention; GST and TDS; data processed in India                 | Consent gate fails closed; retention engine; Mumbai database                                              | `lib/compliance/`                                                      |
| NFR-11 | Observability             | Every failure attributable to a user, org and job run; "did not run" detected out of band | Sentry (escalations only), Better Stack heartbeats, run rows with counters                                | `docs/observability/`                                                  |
| NFR-12 | Cost                      | Stay inside vendor free tiers until revenue; no surprise bills                            | Sentry 5,000 events a month shared; Redis command budget protected by moving cron locks to Postgres       | billing-guardrails skill                                               |
| NFR-13 | Portability               | Every commit builds on the active host and on hot-standby Netlify                         | Dual-boot rule                                                                                            | Root `AGENTS.md` §2.5                                                  |
| NFR-14 | Maintainability           | Strict types, Zod at every boundary, one implementation per job                           | ESLint bans inline escapes; registry drift tests                                                          | `eslint.config.mjs`, `__tests__/maintenance/`                          |

---

## 4. High-level design

### 4.1 System context

```mermaid
flowchart LR
  U["Learners, experts,<br/>org members, staff"] --> EDGE["Edge middleware<br/>auth gate, client IP, maintenance"]
  EDGE --> WEB["Next.js app<br/>pages, server actions, route handlers"]
  WEB --> PG[("Postgres (Supabase, Mumbai)<br/>system of record")]
  WEB --> RDS[("Upstash Redis<br/>rate limits, booking fast-refusal locks,<br/>maintenance and fleet flags")]
  WEB --> RZP["Razorpay / RazorpayX"]
  WEB --> STR["Stream chat and video"]
  WEB --> STO["Supabase Storage and R2<br/>files and recordings"]
  TICK["Ticker every 5 min<br/>netlify/functions/cron-tick.mts"] --> WEB
  RZP -- "signed webhooks" --> WEB
  STR -- "signed webhooks" --> WEB
  WEB --> MAIL["Resend email, Novu bells"]
  WEB --> OBS["Sentry, Better Stack"]
```

### 4.2 Architectural style

A **modular monolith**: one Next.js codebase and one Postgres database, with domain modules under `lib/<domain>/`. There are no microservices and no message broker. This is deliberate and correct at this scale — the reasoning, and the alternatives rejected, are in `docs/decisions/2026-10-30-architecture-at-scale-review.md`.

Five load-bearing choices (detail in [04-platform-architecture.md](./04-platform-architecture.md)):

1. **Postgres is the arbiter.** Invariants live in CHECK constraints, exclusion constraints and deferred triggers (`prisma/sql/`), not only in application code.
2. **State-as-outbox.** A follow-up that must survive a crash is a nullable stamp or status on the domain row, re-checked by a sweep. Dedicated outboxes exist for email, notifications and outbound webhooks; `WebhookEvent` is the inbox.
3. **One scheduler, one registry.** About 80 jobs registered in `lib/cron/cleanup-registry.ts`, all dispatched by one five-minute ticker, each guarded by a Postgres lease.
4. **Compare-and-set transitions.** Every status change names its expected prior status in `WHERE`.
5. **Vendors are reconciled, not trusted.** Razorpay, Stream and Storage can disagree with us; reconcilers adopt the vendor's terminal answer.

### 4.3 Data ownership

| Data                                            | Owner (source of truth)         | Copies and how they converge                                                    |
| ----------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------- |
| Users, offerings, bookings, money, ledger       | Postgres                        | Caches below; never the other way round                                         |
| Whether money actually moved                    | Razorpay / RazorpayX            | `Payment`, `Refund`, payout rows, converged by webhooks plus reconcilers        |
| Chat messages, call state, recordings in flight | Stream                          | Postgres keeps membership intent and settled outcomes; revocation is durable    |
| File bytes                                      | Supabase Storage, Cloudflare R2 | Postgres keeps metadata; `reconcile-document-storage` and recording reconcilers |
| Rate-limit counters, fast-refusal locks, flags  | Redis                           | Disposable; losing them must never corrupt Postgres                             |
| Public pages (explore, home, pricing)           | Postgres, rendered via ISR      | Rebuilt every 300 s (explore) or 3,600 s (static marketing pages)               |

### 4.4 Deployment topology

- **Web tier:** Next.js 15 on Netlify functions (Singapore) with edge middleware. Vercel Pro in Mumbai is the decided scale path, with Netlify as hot standby; `ops:active_cron_platform` chooses which host's scheduler runs.
- **Database:** one Supabase Postgres project in Mumbai, through the Supavisor pooler, `PG_POOL_MAX=1` per function instance.
- **Jobs:** the ticker calls `/api/cleanup/<slug>` over HTTP; six long Stream and recording jobs run as Netlify background functions.
- **Environments:** production, previews and dev share one database until after launch (`10-environment-split.md`).

### 4.5 Key flow: book and pay

```mermaid
sequenceDiagram
  participant L as Learner
  participant A as App (route handler)
  participant R as Redis
  participant P as Postgres
  participant Z as Razorpay
  L->>A: choose slot, checkout
  A->>R: tryLockSlotBatch (fast refusal)
  A->>P: BEGIN; host-time lock; re-check conflicts; insert Appointment + Payment PENDING; COMMIT
  A->>Z: create order (idempotency key)
  A-->>L: order id
  L->>Z: pay
  Z-->>A: payment.captured webhook (at least once)
  A->>P: insert WebhookEvent (dedupe)
  A->>P: handlePaymentSuccess: CAS PENDING to SUCCEEDED, confirm booking, post ledger
  L->>A: client verify (may arrive first or second)
  A->>P: handlePaymentSuccess: CAS matches 0 rows, no-op
  Note over A,P: reconcile-payment-status re-polls Razorpay for aged PENDING rows
```

The same capture can arrive three ways (webhook, client verify, reconcile sweep). All three call the one writer, and the compare-and-set on `PENDING` lets exactly one of them win.

---

## 5. Low-level design

### 5.1 Module map

| Layer           | Where                                                                                                   | Rule                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Routes          | `app/api/**/route.ts`, server actions in `actions/`                                                     | Parse with Zod (`schemas/**`), authorise, call one domain function         |
| Domain          | `lib/booking/`, `lib/payments/`, `lib/enterprise/`, `lib/stream/`, `lib/support/`, `lib/compliance/`, … | Own the transitions and invariants for their aggregates                    |
| Scheduling math | `utils/scheduling-engine/`                                                                              | Pure functions over availability and the 30-minute atom                    |
| Persistence     | `lib/prisma.ts`, `prisma/schema.prisma` (179 models), `prisma/sql/`                                     | Money columns are `BigInt` paise mapped to `number` at the client boundary |
| Jobs            | `lib/cron/cleanup-registry.ts` → `app/api/cleanup/[job]/route.ts`                                       | One implementation per job; Postgres lease via `withCronLock`              |
| Integrations    | `lib/payments/core/razorpay.ts`, `lib/stream/`, `lib/email/`, `lib/novu/`                               | Idempotency key on every call; webhooks verified, deduped, dispatched      |

### 5.2 Core state machines

**Payment** (`PaymentStatus`): `PENDING → SUCCEEDED | FAILED | EXPIRED`. Only the five named writers may set `SUCCEEDED` (money HLD, section 1); every write is `updateMany` with `paymentStatus: "PENDING"` in `WHERE`.

**Appointment request** (`AppointmentStatus`): `PENDING → APPROVED → COMPLETED`, with `REJECTED`, `CANCELLED` and `EXPIRED` as exits. The allowed prior states for each target live in `lib/booking/transitions.ts` and are pasted into `WHERE`; each success writes one `BookingStatusHistory` row in the same transaction.

Refund, payout, invoice and dispute machines follow the same pattern; their tables are in `docs/finance/` and `lib/enterprise/transitions.ts`.

### 5.3 Concurrency protocol for a write that makes an expert busy

1. Outside the transaction: one all-or-nothing `tryLockSlotBatch` in Redis over every party's time atoms. A held atom answers 409 immediately; no wait.
2. First statement inside the transaction: the matching Postgres host-time locks (`lockHostTimeInTx`).
3. Then waiting advisory locks, then row locks, then compare-and-set writes — always in that order, so two writers can never deadlock on lock order.
4. Multi-row rules (seat capacity) run at Serializable isolation inside `withSerializableRetry`, which retries serialization failures a bounded number of times.
5. At `COMMIT`, the exclusion constraint and deferred triggers have the final word; a violation becomes a typed 409 (`SCHEDULE_CONFLICT`), never a 500.

Inside any `prisma.$transaction`, every helper receives `tx`; a call on the global client deadlocks under `PG_POOL_MAX=1`.

### 5.4 Ledger

Double entry, integer paise. A transaction may be unbalanced while its lines are inserted, but `ledger_txn_balanced` refuses the `COMMIT` if it is still unbalanced. Cached balances (for example `BillingAccount.walletBalance`, kept for an atomic debit guard) are re-derived and compared by `reconcile-ledgers`.

### 5.5 Webhook ingest

Verify the signature → insert a `WebhookEvent` row keyed by the vendor's event id (body hash as fallback) → dispatch to a handler → mark processed. A duplicate insert is a no-op. `sweep-stuck-webhook-events` re-drives rows left unprocessed by a crash. Handlers must tolerate out-of-order events because they act through compare-and-set on the current status, not on event order.

### 5.6 Job execution

Ticker → `CRON_SECRET` checked in constant time → maintenance gate → `withCronLock` inserts a `RUNNING` `SystemJobExecution` row (a partial unique index allows one per job) → the core runs a bounded slice (`?limit=`, a deadline, a saved cursor) → the row is closed `COMPLETED` or `FAILED`. Response codes: 200 clean, 207 a human must look, 409 lease held, 503 maintenance. Full reference: `docs/maintenance/10-cron-and-reconciliation-reference.md`.

### 5.7 API conventions

Bodies and query strings are parsed with Zod; refusals are typed (`code` plus HTTP status); 409 means a concurrent writer or a held resource and is safe to retry from the UI; 429 carries `Retry-After`. The client IP is read only from the middleware-stamped header.

---

## 6. Consistency and availability: what we actually chose

### 6.1 The short answer

**Familiarise is not "eventual" or "strong" as a whole. It is strongly consistent for every write that decides money or time, and deliberately eventually consistent for reads that only display.** When the two conflict, the platform chooses consistency over availability (CP) for money and booking writes, and availability over freshness (AP) for browsing.

This is the industry-standard posture for payments and reservations: choose consistency per operation, not per database. A payment status or the last seat in a class needs linearisable decisions; a listing page can be a few minutes old, as long as anything that moves money or allocates a seat re-reads the authoritative source.

In PACELC terms: with one Postgres primary there is no replica to partition from, so the database itself is **PC/EC** — during a failure it refuses rather than diverges, and in normal operation it pays latency (about 95 ms a statement today) rather than serve stale data. The eventual consistency in this system lives at the **edges**: the vendor boundaries, the caches and the background sweeps.

### 6.2 The model, operation by operation

| Operation                                                | Model                              | Mechanism                                                                          | Staleness bound                                                     |
| -------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Booking an expert's time                                 | Strong (serialised)                | Host-time locks in transaction, exclusion constraint at commit                     | None                                                                |
| Selling a webinar or class seat                          | Strong (Serializable)              | Serializable count with retry                                                      | None                                                                |
| Any status transition (payment, booking, refund, payout) | Strong (linearisable per row)      | Compare-and-set in `WHERE`                                                         | None                                                                |
| Ledger posting                                           | Strong (atomic, balanced)          | Deferred trigger at `COMMIT`                                                       | None                                                                |
| Our `Payment` row vs Razorpay's truth                    | Eventual, convergent               | Webhook (at least once) + client verify + `reconcile-payment-status`               | Seconds normally; up to one sweep interval when the webhook is lost |
| Refund and payout completion                             | Eventual, convergent               | Owed markers, retries with dead letter, reconcilers                                | One sweep interval; a dead letter needs a human                     |
| Chat and video access after a booking ends               | Eventual, durable                  | Revocation recorded in Postgres first, applied to Stream, retried                  | One sweep interval                                                  |
| Emails and in-app notifications                          | Eventual, at least once            | Outbox rows drained by relays on the ticker                                        | Up to about five minutes                                            |
| Public explore and home pages                            | Eventual (cached)                  | ISR and `unstable_cache`                                                           | 300 s for explore, 3,600 s for static pages                         |
| Slot availability shown to a learner                     | Fresh on load, re-checked on write | The expert page fetches availability on mount; the write path re-checks under lock | The write always re-checks                                          |
| A user's own dashboard data                              | Read-your-writes in practice       | Primary-only reads, React Query `staleTime` of 60 s, invalidated after mutations   | Up to 60 s for an un-invalidated query                              |
| Rate limits, maintenance flag, fleet switch              | Best effort                        | Redis; reads fail open                                                             | Not guaranteed                                                      |

### 6.3 Is it correctly implemented?

Mostly yes, and the core is better than most systems at this stage. The money and booking writes do what the table claims, and the claim is enforced by the database, not by convention. The gaps are about **availability on the strong path** and **undocumented guarantees**, not about correctness:

1. **A Redis outage stops bookings, though Redis is not the arbiter.** `acquireGuarded` in `utils/appointmentlock.ts` throws `BookingLockUnavailableError` when Redis is unavailable or its circuit breaker is open. But `lib/booking/AGENTS.md` states that the database arbitrates host time and Redis is only the fast refusal. So the platform pays an availability cost (bookings down when a non-authoritative cache is down) for no correctness gain. See proposal P1.
2. **The fleet switch is not leader election.** `ops:active_cron_platform` fails open when unreadable, so during a failover both hosts' tickers can fire. Postgres leases make that safe (the loser answers 409), so this is acceptable — but it must stay true that **no job relies on the switch for correctness**. Keep it written down in the job registry rules.
3. **Eventual paths have no stated staleness budget for users.** Ops has freshness budgets per job; product does not. "How long can a captured payment show as pending to the learner?" has an answer only by reading the code.
4. **Read replicas are on the roadmap without a read-routing rule.** The moment a replica exists, a dashboard read after a write can go backwards in time. That rule must exist before the replica does (P4).

---

## 7. Architecture review and proposals

Written as a principal-architect review. Each proposal is **Proposed**: nothing here is accepted until the owner records a decision, in the format of `docs/decisions/`.

### 7.1 What is right and must be kept

- **The database as the last line of defence.** Exclusion constraints, deferred balance triggers and CHECKs are the strongest guarantee available and cost almost nothing to run.
- **One capture writer and compare-and-set everywhere.** This is exactly how mature payment systems turn at-least-once delivery into an effectively-once outcome: deduplicate the event, and make the state change idempotent.
- **Modular monolith on one Postgres.** Splitting into services would turn today's local transactions into distributed sagas and add failure modes without removing the real bottleneck.
- **Reconcilers only at vendor boundaries.** The rule against re-checking database-enforced invariants keeps the job fleet from growing without bound.

### 7.2 What I would change, ranked by risk

| #   | Proposal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Why                                                                                                                  | Effort |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------ |
| P1  | **Let booking degrade to database-only when Redis is down**, instead of refusing. Skip the fast-refusal lock, keep the in-transaction host-time locks and the commit-time constraint, and log the degraded mode once per run. First, confirm that every writer that takes `tryLockSlotBatch` also takes the matching Postgres host-time lock, because the exclusion constraint does not cover tentative holds, co-host seats or an expert booking as a client, and those rely on the locks. | Removes a whole vendor from the booking availability path without weakening correctness.                             | S–M    |
| P2  | **Write down RPO and RTO and buy the plan that meets them** before the first real payment: Supabase Pro with point-in-time recovery, and a tested restore drill.                                                                                                                                                                                                                                                                                                                            | NFR-8 has no enforcer. A lost ledger cannot be rebuilt from Razorpay alone (fees, TDS, holds).                       | S      |
| P3  | **Split the production database from previews and dev at launch, not after.** A preview can write production rows and consume invoice numbers.                                                                                                                                                                                                                                                                                                                                              | Invoice numbering is a statutory sequence; a gap or a test invoice is a compliance problem.                          | M      |
| P4  | **Adopt a read-routing rule before any read replica**: money, booking and "just changed it" reads go to the primary; only back-office reports and exports go to the replica, and every replica read is labelled as up to N seconds old.                                                                                                                                                                                                                                                     | Prevents read-your-writes anomalies the day the replica arrives.                                                     | S      |
| P5  | **Publish user-facing staleness SLOs** for the eventual paths in section 6.2 (for example: a captured payment is confirmed within 60 s at p99; revocation within 15 min) and alert on them.                                                                                                                                                                                                                                                                                                 | Turns "eventually" into a number that can page.                                                                      | S      |
| P6  | **Co-locate compute with the database** (the decided Vercel Mumbai trial) before about 300 concurrent users.                                                                                                                                                                                                                                                                                                                                                                                | The 95 ms statement round trip is the main cause of slow pages and the capacity ceiling.                             | M      |
| P7  | **Move money follow-ups from timed sweeps to the planned Postgres job queue** (`SKIP LOCKED`, written in the same transaction as the state change), keeping sweeps as safety nets.                                                                                                                                                                                                                                                                                                          | Seconds instead of up to five minutes; real retries; frees the ticker's nearly full slots.                           | L      |
| P8  | **Move the in-memory Stream caches** (`lib/stream-cache.ts`) to Redis or delete them once compute pools on one host.                                                                                                                                                                                                                                                                                                                                                                        | Per-instance caches only save calls on a warm instance; they are a correctness hazard if anyone ever relies on them. | S      |

### 7.3 What I would not change

- No Kafka, no microservices, no hosted workflow engine: none removes the latency or pool bottleneck, and each adds a second scheduler or a new failure mode.
- No move from "strong on writes" to eventual consistency for bookings to gain availability. A double-booked expert or a double charge costs more trust than a short outage.

---

## 8. Where to read next

| Question                          | Document                                                     |
| --------------------------------- | ------------------------------------------------------------ |
| The platform's load-bearing ideas | [04-platform-architecture.md](./04-platform-architecture.md) |
| Booking end to end                | [01-booking-system-hld.md](./01-booking-system-hld.md)       |
| Money end to end                  | [02-money-system-hld.md](./02-money-system-hld.md)           |
| Scale path and queue decisions    | `docs/decisions/2026-10-31-ticker-scale-path-and-queue.md`   |
| Environment split                 | [10-environment-split.md](./10-environment-split.md)         |
| Every job and its response codes  | `docs/maintenance/10-cron-and-reconciliation-reference.md`   |

## Deprecated & Superseded Approaches

- **Redis as the cron mutual-exclusion lock.** Replaced by the `SystemJobExecution` Postgres lease, which costs no Redis commands and survives a Redis outage.
- **A Mumbai container for web plus worker.** Superseded on cost by the Vercel Mumbai trial with Netlify as hot standby.
