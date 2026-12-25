---
title: Platform Architecture — The Load-Bearing Ideas
type: explanation
band: index
audience: sde1
status: live
last-reviewed: 2026-12-24
---

# Platform Architecture — The Load-Bearing Ideas

This page covers the layer under [the booking design](./01-booking-system-hld.md) and [the money design](./02-money-system-hld.md): the decisions every other subsystem inherits, and the database rules, scheduler and reconcilers that keep them true. It needs no code.

## What Familiarise is

Familiarise is a marketplace where people book time with experts. An expert publishes offerings in five shapes.

| Offering     | What one purchase buys                             |
| ------------ | -------------------------------------------------- |
| Consultation | One live session                                   |
| Mentorship   | A fixed number of live sessions over a term        |
| Webinar      | A seat at one scheduled broadcast                  |
| Class        | A seat in a series of scheduled sessions           |
| Trial        | One session, free or priced, that can lead to more |

An **enterprise layer** lets an organisation sponsor its members with licensed seats, a credit pool, a wallet or a monthly invoice. An **expert** publishes offerings, sets availability, places sessions and is paid out. A **learner** books, pays and asks for changes. An **organisation member** holds an `OrgRole` (`OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `SUPPORT` or `MEMBER`), and whether they act as an expert or a learner is `OrgMembership.persona`. **Staff** and **admins** run the back office: moderation, support, refunds, disputes, payouts, filings and jobs.

## The seven decisions everything else inherits

### 1. The database is the last line of defence

Prisma's schema language cannot say what makes this system safe, such as a `CHECK`, an `EXCLUDE` constraint or a deferred constraint trigger. Those are hand-written SQL in the migration history (`prisma/migrations/`), applied to a database only by running it. Money columns cannot be negative, a ledger transaction must balance at `COMMIT`, one expert cannot have two overlapping confirmed sessions, and a payment's funding legs must add up to its amount. When you ask what stops something, the answer is often a named object in a migration, not a service function, so search there before writing a guard.

### 2. No message broker, and no generic outbox

The state an outbox would hold already exists on the domain rows. `WebhookEvent` is the inbox. `EmailOutbox`, `NotificationOutbox` and `WebhookOutbox` hold what is still to be sent. A follow-up that must survive a crash is a **stamp on the row it belongs to**: an appointment whose chat channel is still missing has no `chatChannelEnsuredAt`, and a sweep does the step and stamps it. Money follow-ups hang off a `Payment`, `Refund` or `WalletTopUp` that already exists. What this needs is a scheduler reliable enough to re-check the rows, not a broker ([why state in Postgres is the queue](../jobs/05-outboxes-and-owed-work.md#4-why-state-in-postgres-is-the-queue), [the no-broker decision](../jobs/05-outboxes-and-owed-work.md#why-no-message-broker)).

### 3. One implementation, one HTTP route, one scheduler

A scheduled job is one function, registered once in `lib/cron/cleanup-registry.ts` and served at `/api/cleanup/<slug>` by one dynamic route. A second copy under `jobs/` or `scripts/` is banned, because copies drift and only one gets updated. One Netlify function, `netlify/functions/cron-tick.mts`, fires every five minutes and dispatches every target (`TARGETS` in `lib/cron/schedule.ts`). No GitHub Actions workflow schedules a registry job, so a job missing from the ticker runs nowhere, and a test fails when a registered job has neither a target nor a manual-only entry.

### 4. Status changes are compare-and-set

A money or booking status is changed by one conditional update that names the status it expects, such as `updateMany({ where: { id, paymentStatus: "PENDING" }, ... })`. Zero rows means someone else moved it, and the caller does nothing. `lib/booking/transitions.ts` lists, per target state, the states a booking row may come from, and writes a `BookingStatusHistory` row in the same transaction. `lib/enterprise/transitions.ts` does the same for organisation-side states. Inside a transaction every query goes through `tx`, because on Netlify the pool is one connection and a second client would wait for itself.

### 5. One writer for a captured booking

Only `handlePaymentSuccess()` (`lib/payments/webhooks/handlers.ts`) confirms a captured booking order, so there is one place to read when you ask how a payment became confirmed. The rails with no card, and the overage and digital-product sales, write `SUCCEEDED` in their own handlers; the [money HLD](./02-money-system-hld.md#1-the-pipeline-in-one-picture) lists all five writers.

### 6. Job locks are Postgres leases, not Redis keys

`withCronLock` (`lib/cron/with-cron-lock.ts`) inserts a `RUNNING` row into `SystemJobExecution`, and a partial unique index allows one per job name. Redis was taken off this path after 21 September 2026, when locking eighteen targets had used about 430,000 of the account's 500,000 monthly commands. A killed run leaves its row until a later run sweeps it, so a lease lasts at most 90 seconds and a live run renews it every 30. A money job fails closed when it cannot get a lease; a harmless cleanup may run without one if the lock table is the problem.

### 7. Money is integer paise

Every money column is a `BigInt` of paise, converted to a `number` at the Prisma boundary (`lib/prisma.ts`). `scripts/ci/check-money-columns.ts` fails a `Paise` column that is not `BigInt`, and `__tests__/lib/prisma-money-extension.test.ts` fails a column missing from the conversion map. There is no floating-point money, and settlement is in rupees only.

## Three layers of enforcement

Look for which layer a rule lives in before you add to another.

```mermaid
flowchart TD
  accTitle: Three layers of enforcement
  accDescr: An application guard refuses early with a clear message. The database refuses the commit if a rule is broken. A read-only sweep compares with a vendor or a cached figure and reports.
  A["Route or<br/>service"] --> B{"Application<br/>guard"}
  B -->|"refuses"| R["Typed refusal"]
  B -->|"passes"| D{"Database rule<br/>at COMMIT"}
  D -->|"refuses"| R
  D -->|"holds"| F["Row written"]
  F --> G["Reconciler<br/>sweep"]
  G --> H["Alert or<br/>needs-human queue"]
```

The guard gives the clearest message but only sees what the caller loaded. The database rule cannot be bypassed, and the booking doors map its errors to a typed refusal, so an overlapping session is a 409 and not a 500. A reconciler exists for two things only: a vendor that can disagree with us, and a cached figure that can drift from its source. Do not write a sweep that re-checks what the database already refuses; it is waste and it rots.

## How scheduled work runs

Look for the three places a tick can stop: the deploy, the fleet switch and the maintenance gate.

```mermaid
flowchart TB
  accTitle: One scheduled job run
  accDescr: The production ticker reads the fleet switch, claims its five-minute slot and posts each due target. The route checks the secret and maintenance state, then the job takes a lease and records the run.
  T["Ticker,<br/>production only"] --> S{"Fleet switch<br/>names this host?"}
  S -->|"no"| X["Skip the tick"]
  S -->|"yes, absent<br/>or unreadable"| C["Claim slot, drop<br/>idle, cap at 12"]
  C --> R["/api/cleanup/slug<br/>CRON_SECRET"]
  R --> M{"Maintenance<br/>allows it?"}
  M -->|"no"| H["503"]
  M -->|"yes"| L["withCronLock"]
  L --> J["Core job,<br/>run row"]
```

- **The fleet switch** is the Upstash key `ops:active_cron_platform`. `netlify` runs the ticker, any other value stands it down, and `paused-prelaunch` is the pre-launch pause, so check the key before reading silence as a fault. An absent or unreadable key lets the tick run, which is why every job must tolerate being run twice.
- **The cap** admits at most twelve targets a tick and defers the rest by name, the ledger report first, because it resumes from its cursor. A test walks 400 days of ticks and keeps one slot free on every one of them.
- **Jobs run only on production** (and on a local machine). Previews and branch deploys refuse with 409.
- **The maintenance gate** reads the Postgres maintenance window. `OFFLINE` holds every job and `DEGRADED` holds the money jobs. When neither the window nor its Redis mirror can be read, the job is refused.
- **Bounds.** The route compares the secret in constant time, rejects a malformed `?limit=` with 400 and clamps the rest to 500. The per-row jobs supply a default batch.

| Status | Meaning                                                                               |
| ------ | ------------------------------------------------------------------------------------- |
| `200`  | Clean run                                                                             |
| `207`  | It ran, but a person must look: a failed item or a finding                            |
| `409`  | Another run holds the lease, or this deploy does not run jobs                         |
| `503`  | Held by maintenance (with `phase`), maintenance state unreadable, or no lease to take |
| `400`  | Malformed request                                                                     |
| `401`  | Missing or wrong secret                                                               |
| `500`  | The run failed                                                                        |

Failure is tested before attention, so a run that failed and also found a problem never answers a 2xx. The ticker itself always answers 200, whatever its targets did. Netlify re-invokes a scheduled function that answers 5xx up to three times within seconds, and every retry re-fires every due target; production once ran the whole ticker at triple rate for weeks that way. Failures go to a log line and a Sentry cron monitor instead. How a job that never ran is noticed is in [how we know a job did not run](./08-how-we-know-a-job-did-not-run.md).

## What a reconciler may do

**Vendor-boundary reconcilers** compare a row with the one outside system allowed to disagree, and adopt its answer: `reconcile-payment-status` (Razorpay), `reconcile-payout-status`, `handle-stuck-payouts`, `reconcile-disputes`, `reconcile-refunds`, `reconcile-orphaned-recordings` (Stream) and `reconcile-document-storage` (Supabase Storage). **Cache reconcilers** re-derive a figure the platform computed and cached; `reconcile-ledgers` compares cached balances and counters with the journal, writes a report and repairs nothing, though it freezes a drifted wallet.

## Failure modes and recovery

| Failure                                     | What catches it                   | What happens                                                                                                                    |
| ------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Two buyers take the same time               | `occurrence_no_confirmed_overlap` | The second commit is refused with a typed 409                                                                                   |
| Money captured, process died                | The row is still `PENDING`        | `reconcile-payment-status` reads Razorpay and runs the same writer                                                              |
| Refund owed, process died                   | An owed marker on the payment     | `retry-auto-refunds` sends it                                                                                                   |
| Refund reserved, never settled              | A `PENDING` refund row            | `reconcile-refunds` asks Razorpay, re-sends or fails it                                                                         |
| A posting would not balance                 | `ledger_txn_balanced` at `COMMIT` | Nothing is written; the caller retries                                                                                          |
| A job is killed mid-run                     | The lease expires                 | A later run sweeps the stale row and takes over                                                                                 |
| Redis unreachable                           | Checks on each path               | Checkout and payouts fail closed, the fleet switch fails open, and the edge refuses money writes once its last reading is stale |
| A sweep finds a state the app never permits | The sweep's own findings          | A needs-human queue or an alert; never a silent repair                                                                          |

**Where load would bite first (an estimate, not a measurement).** A sponsored booking updates one row, `BillingAccount.walletBalancePaise`, and every booking posts to the same few platform ledger accounts. One organisation booking more than about 50 seats a second would queue on its wallet row. The remedy is to split that balance into several rows, not to add a cache.

## Glossary

- **Compare-and-set.** An update that names the status it expects, so a concurrent writer matches zero rows.
- **Lease.** A time-limited right to run a job, held as a `SystemJobExecution` row.
- **Sweep.** A periodic job that finishes, expires or reports rows a request left unfinished.
- **Occurrence.** One scheduled session of a booking; a five-session mentorship is one `Appointment` with five occurrences.
- **Leg.** One source of funding in a payment; referral credit plus a card charge is two legs.
- **Basis points.** Hundredths of a percent: 2,000 bps is 20 %.

## Where to read next

| Question                              | Page                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| Worked bookings with real numbers     | [the machinery guide](./03-booking-and-money-machinery.md)                           |
| Every job, lock mode and status code  | [cron and reconciliation reference](../jobs/02-cron-and-reconciliation-reference.md) |
| How the database is built and changed | [database page](./12-how-the-database-is-built-and-changed.md)                       |
| Entity diagrams                       | [schema map](../prisma/00-schema-map.md)                                             |
| Why Postgres does the concurrency     | [ADR 13](../enterprise/70-design-decisions/13-postgres-native-concurrency.md)        |

## Where in code

- `netlify/functions/cron-tick.mts`, `lib/cron/schedule.ts`, `lib/cron/cleanup-registry.ts`, `lib/cron/cleanup-route.ts`
- `lib/cron/with-cron-lock.ts`, `lib/cron/fleet-switch.ts`, `lib/maintenance-cron.ts`
- `lib/booking/transitions.ts`, `lib/enterprise/transitions.ts`, `lib/prisma.ts`, `prisma/migrations/`

## Deprecated & Superseded Approaches

Delete anything that shows a generic outbox table with a queue worker, a Redis cron lock, a keep-warm pinger for the ticker (the `preloadEntriesOnStart: false` settings in `next.config.mjs` replaced it, and a test asserts the pinger stays deleted), a `jobs/` entrypoint run by GitHub Actions, or SQL "sidecars" applied by hand (`prisma/sql/` is frozen and nothing applies it). A constraint name in prose that does not appear in `prisma/migrations/` is wrong; verify it before building on it.
