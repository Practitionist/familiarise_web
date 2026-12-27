---
title: Where background jobs could run
type: explanation
band: maintenance
audience: engineers and the owner, deciding whether a host, queue or job engine should change
status: live
last-reviewed: 2026-12-24
---

# Where background jobs could run

Every scheduled job runs from one Netlify clock in Singapore, against Postgres in Mumbai. This page says why, and what would reopen that choice; [the measurements page](07-job-runtime-measurements.md) holds the evidence. How jobs run today is on [ticker dispatch](02-cron-and-reconciliation-reference.md), [runs and leases](03-job-machinery-catalog.md), [worker recovery](04-worker-recovery.md) and [outboxes and owed work](05-outboxes-and-owed-work.md). Anything marked **(planned)** is not built.

Claims are labelled **MEASURED** (an experiment ran it), **DOCS** (a vendor page said so), **ESTIMATE** (arithmetic, no run) and **UNVERIFIED** (no primary source).

## 1. The decision

### Why the ticker at launch, then a choice between two options

**Decided** 31 October 2026 by the owner, and kept on 1 November 2026. **Enforced by** the one-scheduler rule in `AGENTS.md` and `lib/cron/AGENTS.md`: the only scheduler is `netlify/functions/cron-tick.mts`.

Launch on **option 4**: the Netlify ticker, plus Background Functions for jobs that need more than 30 s. Later, choose between **option 1** (planned), Vercel Pro in Mumbai (`bom1`) with Vercel Workflows, and **option 3** (planned), a Mumbai virtual machine running DBOS, a durable-workflow library that keeps its state in Postgres. The choice waits for a real-app test on `bom1` and a test on a Mumbai machine to report cost and latency, both after launch. The `bom1` test must cover per-minute cron, the duration cap and compute cost at our traffic.

|                       | Option 4 (launch)                                | Option 1 (planned)                               | Option 3 (planned)                       |
| --------------------- | ------------------------------------------------ | ------------------------------------------------ | ---------------------------------------- |
| One database trip     | 62 to 64 ms (MEASURED)                           | 1 to 2.3 ms (MEASURED)                           | 1 to 2 ms (ESTIMATE)                     |
| Longest job           | 900 s in a Background Function                   | 300 s a step on Hobby, 800 s on Pro (DOCS)       | No limit                                 |
| After a crash         | The next run reads the rows again                | Completed steps are not run again                | Resumes at the first unfinished step     |
| Enqueue with a change | The state is the queue                           | Needs an outbox row                              | In the same transaction                  |
| Main cost             | The most job code, and the slowest database path | A second platform and a second programming model | We patch, restart and fail over a server |

| Also considered                                        | Outcome                                                                                                                                            |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| A hosted engine for all jobs                           | Rejected. Its code runs on our host or farther from the database than Singapore, and it adds a vendor and a second programming model to money jobs |
| A QStash pilot, or any second scheduler, before launch | Rejected. Two clocks can run one job twice ([why no broker](05-outboxes-and-owed-work.md#why-no-message-broker))                                   |
| Netlify Async Workloads                                | Rejected. Steps repeated in a crash run, and timed work ran about 70 s late                                                                        |
| Cloudflare, for jobs or the whole app                  | Rejected. The largest migration (an earlier evaluation had ruled it out), and a network hop on every workflow step                                 |
| Restate Cloud                                          | Rejected. Regions in the US and Europe only                                                                                                        |
| Trigger.dev                                            | Not adopted until a job needs more than 25 s (owner, 1 November 2026), though a Background Function covers 15 minutes                              |
| A container for web and worker in Mumbai               | Rejected on cost                                                                                                                                   |
| An external clock instead of the Netlify one           | Deferred (planned): [section 2](#2-clock-or-engine)                                                                                                |

Organisation invoicing was to stay off until dunning staged its notices with its claim; it now does (`stageOverdueNotices()`).

**Example.** A five-minute recording copy runs today as a Background Function, with no queue vendor.

**Look again when** any of these is observed:

- both tests report, or traffic nears about 300 concurrent users, whichever comes first;
- a job's backlog keeps ageing between ticks. The known ceiling is `transfer-recordings`: one recording for each 15-minute run, at most 96 attempts a day, with retries using the same places. Faster SQL does not raise it. Judge a worker pilot on arrival rate, copy time and size, retry rate, the oldest pending item against its source expiry, and the room to recover. A fresh, green run does not show that the backlog drains, here or in any sliced queue. A throughput and poison-row audit of each job is planned;
- a flow gains three or more external steps that cannot be repeated and that an idempotency key cannot make safe, or many items must each wait hours or days.

See [why this host](../deployment/multi-platform-evaluation.md), [the two databases](../deployment/database-environment-facts.md) and [what reaches Sentry](../observability/01-ownership-sentry-betterstack.md). Vendor prices are kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend).

## 2. Clock or engine

A **clock** only wakes our endpoint. An **engine** also holds the retries, the steps and the state. Look for where the state lives.

```mermaid
flowchart LR
  accTitle: A clock compared with an engine
  accDescr: A clock calls our endpoint and the job state stays in Postgres. An engine schedules and retries our steps and keeps its own journal of them, beside our database.
  subgraph CLOCK["Clock"]
    C1["Scheduler"] --> C2["Our endpoint"]
    C2 --> C3[("Postgres:<br/>lease, rows, outbox")]
  end
  subgraph ENGINE["Engine"]
    E1["Vendor"] --> E2["Our steps"]
    E2 --> E3[("Postgres")]
    E1 --> E4[("Vendor journal")]
  end
```

| Replacement for the ticker                                                   | What changes                                     | Verdict                                                                                                                          |
| ---------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| An external clock (QStash, Cloudflare Cron or a Trigger.dev schedule)        | Only the trigger                                 | Viable later, as a thin trigger adapter (planned)                                                                                |
| Supabase `pg_cron` with `pg_net`                                             | Only the trigger                                 | In reserve: it survives a host change unchanged, but its answers land in a table nothing watches. Not used while the ticker runs |
| An engine (Inngest, Trigger.dev tasks, Upstash Workflow or Vercel Workflows) | Jobs rewritten as steps, and an outbox is needed | Only for a few flows with several steps, ideally in Mumbai                                                                       |
| Netlify Background Functions                                                 | Long jobs get 15 minutes                         | In use for five jobs                                                                                                             |

The one-scheduler rule bans a second clock beside the ticker, not a different one. An external clock would call one endpoint that runs whatever is due (planned), which cannot be a `_due` folder under `app/api/cleanup/`, because Next.js never routes a folder whose name starts with an underscore. Such a swap needs four things:

- the database guards stay, and exactly one scheduler runs;
- the endpoint answers 200 even when a job failed, as the tick does now, because QStash retries any answer outside 2xx;
- removing a schedule is checked afterwards: a removed Cloudflare cron kept firing for about 4 to 9 minutes;
- an independent heartbeat watches it.

A clock calling Netlify saves no invocations.

### Why no hosted engine shortens the database path

**Decided** 31 October 2026. **Enforced by** there being no engine SDK among the dependencies.

Inngest, QStash and Upstash Workflow call our own route, so statements still cross to Mumbai under the host's time limit. Trigger.dev runs code itself, but its nearest region was Frankfurt, at 125 ms a trip. Only code that runs in Mumbai removes the cost.

| Considered                            | Why not                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Splitting work into an engine's steps | It splits a list of short steps, never one long step, and a 30 s step on real Netlify ran twice |

**Example.** A ten-trip transaction holds its row lock about 690 ms from Netlify, whether the ticker or an Inngest call started it.

**Look again when** a hosted engine offers compute in India and a job needs durable steps.

## 3. How the runtimes rank

Our reading, not a decision. "Without" ignores latency and judges correctness, limits, operations and migration.

| Runtime                                 | With | Without | What decides its place                                                                                  |
| --------------------------------------- | ---: | ------: | ------------------------------------------------------------------------------------------------------- |
| Vercel Workflows in `bom1`              |    1 |       2 | Managed durable steps, but starting a run is outside our transaction                                    |
| Vercel Cron and functions in `bom1`     |    2 |       - | Today's design next to the data, on a Pro plan                                                          |
| DBOS on a Mumbai machine (not measured) |    3 |       1 | Transactional enqueue and step recovery, but we run the server                                          |
| pg-boss drained from `bom1`             |    4 |       5 | No duplicates, but each tick must call `supervise()`                                                    |
| Cloudflare pinned to Mumbai             |    5 |       9 | 4 ms a trip, but only request handlers can be pinned                                                    |
| Restate Cloud in Europe, calling `bom1` |    6 |       3 | Journaled steps, open source and self-hostable, hence third without latency; a European hop and no cron |
| Netlify ticker and Background Functions |    7 |       4 | Built already, but 62 to 64 ms a trip and the most job code                                             |
| Upstash Workflow or QStash on Netlify   |    8 | 6 or 10 | Reliable delivery, cut at about 30 s                                                                    |
| Inngest on Netlify                      |    9 |       8 | Good timers, which the vendor owns                                                                      |
| Netlify Async Workloads                 |   10 |      11 | Native, but coarse timers and repeated steps                                                            |
| Trigger.dev                             |   11 |       7 | No time cap, and no Asian region                                                                        |

## 4. Correctness when two copies overlap

No tested runtime removes these.

| Problem                                                              | What we saw                                                                                           | What answers it                                                                                         |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Dual write:** we commit, then tell a second system to start        | A committed row with no message, and a workflow that ran for a rolled-back order                      | The state is the queue ([outboxes](05-outboxes-and-owed-work.md)), or an enqueue inside the transaction |
| **Repeats:** a timeout or crash is retried after the effect happened | One message wrote at least three effects on QStash. One Async Workloads crash run ran a step 29 times | Conditional writes and idempotency keys                                                                 |
| **Time limit:** an edge answers 504 while the function runs on       | The caller records a failure and the function records a success                                       | Small slices, and handlers that are safe to run twice                                                   |

The state is the queue only where the obligation is written in the same transaction as the change. A side effect fired after a commit, with no row, cannot be found.

These guards hold on any host:

| Guard                                                                                                             | What it does                       | What it does not do                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The lease (`withCronLock()`)                                                                                      | Admits one holder of a job         | It is not a fence. A run that lost it can still finish the row in flight ([why](03-job-machinery-catalog.md#why-a-lost-lease-stops-the-run)). Some jobs run unlocked when the lease table is unreachable |
| Conditional writes on the expected status                                                                         | The loser updates no rows          | It says nothing about a vendor call already made                                                                                                                                                         |
| Idempotency keys, such as the unique `Refund.dedupeKey`, and reconcilers                                          | Stop or repair a repeat at vendors | They make nothing exactly-once                                                                                                                                                                           |
| `ledger_txn_balanced`, `payment_legs_sum_to_amount` and `occurrence_no_confirmed_overlap` in `prisma/migrations/` | Refuse an invalid state at commit  | They do not stop a valid repeat                                                                                                                                                                          |

An engine's concurrency limits only save wasted work. A remote worker's transaction is not distributed, only held open longer: locks wait longer, and two Serializable copies of one write lose one of the pair at any distance, which `withSerializableRetry()` (`lib/db/serializable-retry.ts`) retries.

Under load a Postgres queue backs up but never gives one claim to two workers, and a job aborted in a deadlock runs on a later tick.

### One owed refund

Priya cancels her consultation with Hannah on Monday 4 January 2027 at 10:00 IST, and ₹590.00 (59,000 paise) is owed.

| Step | Time      | What happens                                                                                  | State after                                                   |
| ---- | --------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1    | 10:00 IST | The cancel route commits the cancellation and `refundOwedPaise` = 59000 (`stampRefundOwed()`) | Cancelled, refund owed                                        |
| 2    | 10:00 IST | The function dies before it sends the refund                                                  | Unchanged, and no `Refund` row                                |
| 3    | 10:10 IST | `retry-auto-refunds` is due, but the debt is younger than 15 minutes                          | Unchanged                                                     |
| 4    | 10:25 IST | The next due run takes the lease and drives the refund under the debt's own key               | Refund sent, and the debt clears once it is no longer pending |

- **What if the 10:25 tick is missed?** The debt is still a row, and the 10:40 run takes it.
- **What if two runs overlap?** The second is refused the lease, and the refund's unique key stops a second refund.
- **What if an engine was told after the commit and the message was lost?** Only a sweep that reads the row still pays it.
- **What if Razorpay is down?** The debt [backs off](05-outboxes-and-owed-work.md#why-an-owed-refund-backs-off-and-the-queue-that-comes-next).

Distance lengthens a competing write's wait. In a lab transaction of ten trips on a scratch table, the lock was held about 690 ms from Netlify, 1,258 ms from Frankfurt and 10.6 to 19.6 ms from `bom1` (MEASURED).

**Open:** may a worker more than about 100 ms from the database hold locks on booking rows, or must it keep to short transactions?

## 5. Which choices constrain each other

Five rules limit the mixes:

1. **A durable engine is tied to its compute.** Managed Vercel Workflows run on Vercel, Cloudflare Workflows on Workers and Trigger.dev on its own machines, so failing back to Netlify cannot resume their runs. The self-hosted Postgres World for Vercel's library is DOCS only, untested, and needs a long-running server. Inngest, Upstash Workflow and Restate call a route on any host.
2. **An in-process engine or schedule needs a long-lived process.** This covers Inngest `connect`, DBOS and pg-boss's own cron. DBOS needs a pool of about ten, which a Netlify function (a pool of one) cannot give.
3. **Any queue can be drained by a periodic trigger,** at the cost of up to one tick of delay.
4. **Only a queue inside Postgres enqueues in our transaction.** Everything else needs an outbox row.
5. **The correctness layer never changes.**

| Stack                                    | A database trip                     | Time cap                        | Outbox needed      | Status                     |
| ---------------------------------------- | ----------------------------------- | ------------------------------- | ------------------ | -------------------------- |
| S1: ticker, HTTP fan-out, lease row      | 62 to 64 ms                         | About 26 s at the edge          | No, state is queue | Current                    |
| S2: a `Job` table drained by the tick    | As S1                               | As S1                           | No                 | Decided, not built         |
| S3: Netlify Background Function          | 63.9 ms                             | 900 s                           | Yes                | Current for five jobs      |
| S4: Netlify Async Workloads              | 63 ms                               | 30 s a step, more in background | Yes                | Rejected                   |
| S5: QStash or Inngest calling Netlify    | 62 to 64 ms                         | About 30 s                      | Yes                | Not adopted                |
| S6: Vercel Cron in `bom1`                | 1 to 2.3 ms                         | 300 s Hobby, 800 s Pro          | No                 | Part of option 1 (planned) |
| S7: Vercel Workflows in `bom1`           | 2.3 to 3.2 ms                       | Per step as S6, run unlimited   | Yes                | Part of option 1 (planned) |
| S8: Cloudflare Queues or Workflows       | 4 ms pinned, 125 to 266 ms unpinned | 15 minutes for a consumer       | Yes                | Rejected                   |
| S9: Trigger.dev                          | 125 ms or more                      | None stated                     | Yes                | Not adopted                |
| S10: DBOS or pg-boss on a Mumbai machine | 1 to 2 ms (ESTIMATE)                | None                            | No                 | Option 3 (planned)         |
| S11: Restate Cloud calling `bom1`        | 2 to 3 ms, plus a European hop      | The host's cap                  | Yes                | Rejected                   |

## 6. What a host move removes

A move replaces the trigger and its packing. The jobs, the money logic and every guard in section 4 stay.

| Code (lines on 24 December 2026)                                                                 | On a move                                           |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `netlify/functions/cron-tick.mts` (1,055)                                                        | Mostly removed                                      |
| `lib/cron/schedule.ts` (764)                                                                     | The packing goes, the cadences stay                 |
| `dispatch-background.ts`, `background-worker.ts` and the two background functions (271 together) | Removed if the time limits lift                     |
| `lib/cron/run-deadline.ts` (66)                                                                  | Stays. Its 16 s budget is re-set for the new caller |
| `lib/cron/cleanup-registry.ts` (3,400), the route wrapper, the lease and the run records         | Stays on every host                                 |

About 1,500 to 2,000 lines go (ESTIMATE, 31 October 2026). Another scheduler can call each job's HTTP route with the bearer secret; Vercel Pro allows 100 cron jobs a project (DOCS). Host-specific besides the trigger: `lib/runtime-host.ts`, `lib/db/pool-size.ts`, `lib/cron/dispatch-refusal.ts`, `lib/cron/dispatch-background.ts`, `lib/url.ts`, `lib/api/cdn-cache.ts`, `lib/blog/loader.ts`, `sentry.server.config.ts`, `scripts/ci/migrate-gate.ts`, `next.config.mjs`, and the health and two expert routes that set `Netlify-Vary` themselves. Limits, region and egress stay configuration, not code branches.

Before another host takes the schedule:

- It must set the Sentry environment (`NEXT_PUBLIC_SENTRY_ENVIRONMENT`) to `production`, or `jobsMayRunHere()` refuses every job.
- The five background jobs need equivalents there. Until then Netlify keeps the ticker.
- Netlify stays the hot standby ([deployment](../deployment/README.md)), and the two schedulers must never both fire. The fleet switch offers only `netlify` and `paused-prelaunch`, and only the Netlify ticker obeys it.
- The real app must run there. On Vercel it did not without build changes ([the attempt](07-job-runtime-measurements.md#4-vercel)), so option 1 is not a configuration switch.
- RazorpayX live calls need a fixed outbound address. Netlify has none, so they go through the proxy named by `RAZORPAYX_EGRESS_PROXY_URL` and are refused without it (`apiRequest()` in `lib/payments/payouts/razorpay-payouts.ts`). A host with its own address could replace the proxy, only for the code that runs there. Removing it needs a reviewed direct-egress change and a kept failback route, because Netlify has no fixed address ([the conditions a new host must meet](../deployment/multi-platform-evaluation.md#5-conditions-any-new-host-must-meet)).

## 7. Target design (planned)

A fresh-start proposal, not a decision: compute next to the database, correctness in Postgres, the job written with the business change, and one long-lived worker with no 30-second slicing.

```mermaid
flowchart TB
  accTitle: Target design for jobs, planned
  accDescr: In Mumbai the web tier writes the business row and the job in one transaction. A long-lived worker with a second replica claims jobs, calls vendors from a fixed address and sends a heartbeat.
  subgraph MUM["Mumbai (planned)"]
    WEB["Web tier"]
    PG[("Postgres:<br/>rows and jobs")]
    WK["Worker, 2 replicas"]
  end
  WEB -->|"one transaction:<br/>change and job"| PG
  WK -->|"claim with SKIP LOCKED"| PG
  WK -->|"fixed address"| V["Razorpay, Stream, Resend"]
  WK -->|"heartbeat"| BS["Better Stack"]
```

| Concern   | Today                              | Planned                                                                 |
| --------- | ---------------------------------- | ----------------------------------------------------------------------- |
| Runtime   | Serverless, sliced under 30 s      | One long-lived worker with a standby                                    |
| Queue     | Business rows read by timed sweeps | A queue in Postgres, with slow sweeps as backstops                      |
| Scheduler | The ticker and HTTP fan-out        | The worker's own cron, de-duplicated in the database                    |
| Removed   | -                                  | Fan-out, packing, background adapters, the fleet switch and the proxy   |
| Kept      | -                                  | The registry, leases (to choose a leader), guards, keys and run records |

The engine would be DBOS, or pg-boss as the fallback. Jobs would move to a Mumbai DBOS worker first, and the web tier after a spike. Delayed jobs would replace frequent polls, and each item would get a run log. A step that dies before its checkpoint runs again, so every vendor step stays idempotent.

A move to a machine is estimated at 5 to 7 days of work plus a web spike, and 1 to 2 hours a month to run the server (ESTIMATE). It should not happen before launch, and each step must be reversible to the ticker.

```mermaid
flowchart LR
  accTitle: Path from launch to option 1 or 3
  accDescr: Launch on option 4. After launch, test the real app on Vercel and test a Mumbai machine. The owner then picks option 1, option 3, or stays on the ticker.
  L["Launch on option 4"] --> T1["Test the app on bom1<br/>(planned)"]
  L --> T3["Test a Mumbai machine<br/>(planned)"]
  T1 --> D{"Owner decides"}
  T3 --> D
  D -->|"managed steps"| O1["Option 1"]
  D -->|"our own server"| O3["Option 3"]
  D -->|"neither pays off"| L
```

### Why the next queue is our own `Job` table (planned)

**Decided** 31 October 2026. **Enforced by** nothing yet: no such table exists, and owed work stays on business rows.

When jobs move from timed sweeps to work queued at the change, the queue is one Prisma model and a small worker, drained by the ticker first. The job row is written in the change's own transaction and claimed with `FOR UPDATE SKIP LOCKED`. Retries back off, a key prevents double work, finished rows are pruned, and a job that runs out of retries is parked for a person. It must take back a crashed claim within a minute or two, hold a concurrency limit across workers and survive a duplicate start. The sweeps stay as safety nets. What was measured for pg-boss is on [the measurements page](./07-job-runtime-measurements.md#8-pg-boss-and-dbos).

| Considered                 | Why not                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| pg-boss or graphile-worker | Each keeps its own schema, outside Prisma and our migrations                              |
| A Redis queue              | Publish and subscribe drops messages, and a stream is a second write outside the database |

**Example.** Priya's refund would get a job row in the cancellation's transaction, so a worker could send it within seconds instead of at 10:25.

**Look again when** option 3 is chosen, since DBOS brings its own tables.

## Where in code

- `netlify/functions/cron-tick.mts`, and `TARGET_BACKGROUND_FUNCTIONS` in `lib/cron/schedule.ts`
- `lib/cron/cleanup-registry.ts`, `lib/cron/with-cron-lock.ts`, `lib/cron/fleet-switch.ts`
- `lib/payments/operations/refund-owed.ts`, `scripts/payments/retry-auto-refunds.ts`
- `lib/db/serializable-retry.ts`, `lib/db/pool-size.ts`, `lib/runtime-host.ts`

## Deprecated & Superseded Approaches

- **GitHub Actions as the job scheduler,** with a wrapper script for each job. Delete any wrapper that survives.
- **Treating QStash, Inngest and Trigger.dev only as engines,** and so calling them unusable. As a clock they are viable.
- **Quoting 95 ms a statement for Netlify.** That was measured through the app. Raw `pg` measured 62 to 64 ms, and the gap is unexplained.
- **A trial of Vercel Cron alone before about 300 users,** now part of option 1.
