---
title: Infrastructure and maintenance
type: explanation
band: start-here
audience: sde1
status: live
last-reviewed: 2026-12-24
---

# Infrastructure and maintenance: architecture and operating model

This page explains how scheduled work, recovery and maintenance hold together, and what must survive a move to another host. Read it before changing a cron, a reconciliation query, maintenance admission or hosting. Cadences and the job roster are in [the job inventory](../jobs/01-cron-jobs-reference.md). How a job that never ran is noticed is in [the previous page](./08-how-we-know-a-job-did-not-run.md).

## 1. The shape

The clock asks for work. It never owns the obligation. A refund owed, an unsent notification or an unfinished recording copy is a row in Postgres, so it is still there after a missed tick, a deploy or a crash.

```mermaid
flowchart TD
  accTitle: From clock to obligation to health
  accDescr: Requests and webhooks write business state and obligations in one transaction. A ticker and an admin button call the same job through a protected route. The job takes a Postgres lease, claims a bounded slice of obligations, calls the vendor and confirms or retries. Its run row is what the health probe reads.
  Req["Requests and webhooks"]
  State[("Business rows<br/>and obligations")]
  Ticker["Ticker"]
  Admin["Admin run button"]
  Door["Cleanup route"]
  Core["One job function"]
  Lease[("Lease and run rows")]
  Vendor["Vendors"]
  Probe["Health probe"]
  Req -->|"one transaction"| State
  Ticker --> Door
  Admin --> Core
  Door --> Core
  Core --> Lease
  Core -->|"claim a slice"| State
  Core --> Vendor
  Vendor -->|"confirm or retry"| State
  Lease --> Probe
```

| Part                 | Does                                                                        | Source                                             |
| -------------------- | --------------------------------------------------------------------------- | -------------------------------------------------- |
| Domain operation     | Checks access, claims the transition, writes state and obligations together | Domain services, [money](./02-money-system-hld.md) |
| Schedule             | Cadence, offsets, windows, batch limits and waiting bounds                  | `lib/cron/schedule.ts`                             |
| Ticker               | Reads the fleet switch once, chooses due targets, dispatches, reports       | `netlify/functions/cron-tick.mts`                  |
| Cleanup registry     | One authenticated HTTP and admin mapping to each job                        | `lib/cron/cleanup-registry.ts`, `cleanup-route.ts` |
| Job function         | Bounds its reads and effects, claims work, records progress and failures    | One per job                                        |
| Lease                | One owner per job at a time, and the run history                            | `lib/cron/with-cron-lock.ts`, `SystemJobExecution` |
| Health probe         | Notices work that did not happen                                            | `app/api/health/jobs/route.ts`                     |
| Database constraints | Invariants that hold at commit whatever the code does                       | `prisma/migrations/`                               |

A job has **one** implementation, registered in the registry. Do not add a script, a wrapper and an API route for the same work. A background adapter is justified only when the execution limit differs, and it calls the same function and lease.

## 2. Which clock owns what

The five-minute Netlify ticker owns every registered job: reconciliation, payouts and billing slices, statutory exports, delivery retries, booking recovery and housekeeping. Some targets run every 15 minutes or only inside a daily or calendar window, so read the schedule instead of guessing from the tick. GitHub Actions owns source checks, the drift and security checks and the heartbeat that watches them. No workflow schedules a registry job, and GitHub documents that scheduled workflows can be delayed or dropped, so it is unsuitable for a short business deadline.

Keep one automatic owner for each job. A lease does not make two schedulers safe: a second run after the first finishes can repeat effects. The standby question is separate. Each tick reads the Upstash key `ops:active_cron_platform`. Any value but this host's (including `paused-prelaunch`) suppresses the tick, and an absent or unreadable key runs it, so a Redis outage never stops production silently. This is an operator's preference, not leader election, so during a failover an old worker may still be running. See [deployment and failback](../deployment/README.md).

At most twelve targets start in one tick (`MAX_TARGETS_PER_TICK`). The rest wait for their next due tick, and the checkpointed `reconcile-ledgers` yields first.

## 3. Admission and execution have different lifetimes

There are four bounds, and none implies the others: the ticker's own wall-clock budget, its abort timeout for each target, the job's limits on rows and vendor calls, and the lease's lifetime. An aborted request does not cancel work already started, and an expired lease does not stop a process. A job must stop admitting work in time, pass cancellation to the vendor where the vendor supports it, and refuse to publish a late result.

A Netlify scheduled function runs for at most 30 seconds. A background function runs up to 15 minutes and answers 202 at once, so a 202 is an invocation receipt, not a finished job. Netlify retries a background function that throws, so these adapters never throw (`runBackgroundWorker`). The adapters import a narrow set of modules on purpose, because importing the whole registry grows the bundle. Never run the 12-minute recording transfer through an ordinary request.

## 4. What each protection guarantees

| Protection                                  | Prevents                                       | Does not establish                                               |
| ------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------- |
| Unique `RUNNING` row for a job name         | Two owners of one job at once                  | Exclusion across jobs, or exactly-once effects                   |
| Conditional update on the expected state    | A stale writer winning that transition         | Delivery to a vendor                                             |
| Serializable transaction                    | A decision that contradicts concurrent changes | A rolled-back vendor call, or no retries                         |
| Obligation written through the same `tx`    | A state change that loses its obligation       | Delivery without a running relay                                 |
| Stable vendor idempotency key               | A replay repeating the same external operation | Atomicity between Postgres and the vendor                        |
| Claim identity checked at final publication | An old attempt overwriting a newer one         | Cleanup of every unpublished stored object                       |
| Database constraints and triggers           | Their declared invariant at commit             | External truth, or application conflicts outside their predicate |

`withCronLock` expires a stale owner, creates a new `RUNNING` row, and on the same row later records success or failure, and only while it still owns it. The lease lasts at most 90 seconds on every host and is renewed every third of that. If a renewal finds the lease taken, the job's abort signal fires, but a stalled process or database outage can outlive it, so claims and attempt-specific identities still matter. A job declares what happens when the lease cannot be checked: `closed` jobs refuse, and `open` jobs, only for repeat-safe work, run unlocked. A connection or pool failure always refuses.

Different jobs can touch the same payment, appointment or recording, so their safety comes from shared transitions and row claims, not from their separate leases. Inside a database transaction every helper uses `tx`, because a global read on a one-connection pool waits for the connection the transaction holds, and on any pool it cannot see the uncommitted writes. Vendor calls stay outside transactions, and a retried Serializable transaction must not publish anything from an attempt that aborted.

## 5. Bounded progress and fair recovery

A destructive cleanup repeats its age and status condition in the final write, because a row can change between selection and deletion. A poll that only takes the first N oldest rows can re-read the same stuck rows forever, so payment, refund and top-up reconciliation order by a last-attempt cursor, which changes neither business age nor liability. Stamp what was attempted, leave unstarted work alone, and make failed pages visible: a failed cursor write does not mean the backlog drained.

Count what was examined, not only what changed. One booking can hold many occurrences, participants, payments and notices. A windowed job needs a way to recover a missed window, and a daily window of a few slices is not proven sufficient until backlog age and completion rate are measured. Report failures once per run with bounded samples, never per row.

## 6. Reading outcomes without confusing them with health

| Observation                        | Meaning                                                                           |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| HTTP 200                           | Read the job's typed result                                                       |
| HTTP 207                           | A finding or a partial failure; the ticker treats it as failed only for some jobs |
| HTTP 409                           | The lease was refused; it says nothing about the current owner's health           |
| HTTP 503                           | A maintenance hold, or a job that could not take its lease; read the body         |
| Background HTTP 202                | An invocation receipt only                                                        |
| `COMPLETED` run row                | A successful slice, not an empty backlog                                          |
| Shared heartbeat                   | The fleet is alive; one job can hide another's absence                            |
| Fresh probe plus an old obligation | Workers run, and the business deadline can still be at risk                       |

The result's explicit `success` or `overallSuccess` verdict wins; a hold (`skipped` or `held`) is its own outcome; otherwise failed-item counters decide. A run row is `COMPLETED` for success, `FAILED` for failure or partial failure and `CANCELLED` for a hold.

## 7. Money boundaries

Amounts are integer paise, and Postgres enforces journal balance, immutability and payment-leg sums. Do not write a JavaScript sweep to re-prove them. Reconcile only where the database cannot see: Razorpay, Stream, Resend and storage. A failed refund attempt is not a new liability: the owed marker drives the retry, and exhausted attempts need a person. A wallet drift report freezes spending on that account until a later audit finds cache and journal equal again, and an operator's own freeze is never released automatically. See [reconciliation](../jobs/02-cron-and-reconciliation-reference.md) and [money](./02-money-system-hld.md).

## 8. Maintenance is an operator-controlled workflow

| Phase                       | Behaviour                                                                                           |
| --------------------------- | --------------------------------------------------------------------------------------------------- |
| `OFF`                       | Normal                                                                                              |
| `DEGRADED`                  | Reads work; money mutations and financial jobs are held                                             |
| `OFFLINE`                   | Non-exempt traffic and cleanup work are held; webhook, health and admin recovery stay open          |
| State missing or unreadable | Money and booking writes fail closed; only a read confirmed within the last minute keeps that state |

A start needs an explicit phase and a reason, and every later change keeps one. `OFFLINE` drains calls and freezes channels in bounded passes, but cancels no booking: remediation is a separate preview, confirmation and queued request with caps per booking. An estimated end time never reopens traffic. Ending maintenance checks dependencies and reverses the freezes before going to `OFF`. Work already running has to finish, since admission cannot stop it.

Phases, publishing and remediation are in [maintenance architecture](../maintenance/01-architecture.md), with a [checklist before](../maintenance/05-pre-maintenance-checklist.md) and a [recovery runbook after](../maintenance/06-post-maintenance-recovery.md). Schema changes and their order against a deploy are in [how the database is built and changed](./12-how-the-database-is-built-and-changed.md). Rolling back code never undoes effects already committed, so prefer a forward repair that keeps the obligations.

## 9. Stream workers and changing hosts

Recording and lifecycle jobs are dispatched by the ticker to Netlify background functions (`recording-transfer-background`, `stream-maintenance-background`). Keeping Netlify as a standby does not make those targets portable: another host needs a compatible long-worker destination before it takes over the clock. Stream deletes its managed recording files after two weeks, so copy lag must be measured against each recording's own expiry even while runs succeed. Claim identities, attempt accounting and the source-expiry alarm are in [the recording transfer runbook](../stream/30-recordings/06-transfer-worker-runbook.md). Do not exercise shared-data workers from a preview.

To reuse the design elsewhere, keep the contracts and swap the providers: one business database, obligations committed with their state change, one automatic owner per job, authenticated dispatch, bounded idempotent jobs and independent deadline-aware health.

| What a host change must re-decide      | Evidence to collect                                                        |
| -------------------------------------- | -------------------------------------------------------------------------- |
| Synchronous slice or background worker | Object sizes, vendor latency, cancellation support, execution limit        |
| Batch limit, window and concurrency    | Arrival rate, backlog age, throughput, vendor quotas, database pool        |
| Lease policy                           | Which work tolerates an unlocked replay, and the longest admitted run      |
| Retry identity and retention           | The vendor's idempotency contract and source expiry                        |
| Maintenance exemptions                 | Which ingress must keep recording external truth                           |
| Health expectations                    | Required jobs, calendar windows, oldest acceptable obligation, alert route |
| Failback                               | Traffic switch, pool size, upload path, secrets and in-flight workers      |

A new host changes the scheduler and long-running adapter, trusted client-IP headers, pool limits, upload behaviour and packaging. It changes no outbox, conditional transition or reconciliation. Keep the Netlify standby intact and prove the new adapter before retiring the old clock.

## Glossary

- **Obligation:** a stored row that says something is still owed.
- **Lease:** a time-limited record that one run owns a job.
- **Bounded slice:** the most one run takes, so it finishes inside its limits.
- **Fleet switch:** the Upstash key that names which host's ticker runs the jobs.
- **Fail closed:** refuse the work when the safety check cannot be read.

## Where in code

- `lib/cron/schedule.ts`, `cleanup-registry.ts`, `cleanup-route.ts`, `with-cron-lock.ts`, `fleet-switch.ts`, `background-worker.ts`
- `netlify/functions/cron-tick.mts`, `recording-transfer-background.mts`, `stream-maintenance-background.mts`
- `lib/maintenance.ts`, `lib/maintenance-cron.ts`, `lib/maintenance-edge.ts`, `lib/maintenance-remediation.ts`
- `lib/db/pool-size.ts`

## Deprecated & Superseded Approaches

- A successful cron request or one shared heartbeat was treated as proof the fleet ran. Use run rows, freshness budgets and backlog deadlines.
- A lock acquisition that failed to import Prisma could run unlocked, and a late finish could overwrite a newer run's history.
- Maintenance chose an implicit cancellation window and treated the estimated end as recovery.
- Scheduled GitHub workflows alongside the ticker were called a recovery guarantee.
- SQL files applied by hand were the database rules; migrations are now.
