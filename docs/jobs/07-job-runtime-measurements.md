---
title: Job runtime measurements
type: reference
band: maintenance
audience: engineers who need a number behind a runtime choice, or want to run a probe again
status: live
last-reviewed: 2026-12-24
---

# Job runtime measurements

Experiments of 31 October and 1 November 2026, never re-run; [the decisions are here](06-background-job-runtime-options.md). Figures are measured unless marked **DOCS**, **ESTIMATE** or **UNVERIFIED**. Brackets name the report ([section 11](#11-repeating-a-probe)).

## 1. Conditions

- **Database:** the then-shared Supabase project in Mumbai (mock data), through the transaction pooler (port 6543) unless said. Probes dropped their `lab_` schemas.
- **Common probe:** connect time, 50 `SELECT 1` trips in turn, a mix of 20 reads, and a ten-trip row lock (`SELECT ... FOR UPDATE`, eight statements, `COMMIT`).
- **Client:** raw `pg` without Prisma. Several probes turned TLS verification off, never acceptable in production.
- **Laptop:** an Indian residential line, about 40 ms from Mumbai. A best case only.
- **Local dev servers** stood in for Inngest and the first QStash round, not the cloud services.

## 2. Distance to the database

| Where the code ran                        | A trip     | Connect    | Ten-trip lock hold      | 20-read mix    |
| ----------------------------------------- | ---------- | ---------- | ----------------------- | -------------- |
| Netlify Singapore, function (05)          | 62–64 ms   | 371–405 ms | 676–707 ms              | 1,450–3,686 ms |
| Netlify background function (10)          | 63.9 ms    | 388 ms     | 704 ms                  | 1,753 ms       |
| Netlify Async Workloads (12)              | 63.4 ms    | -          | 698 ms                  | -              |
| Trigger.dev Frankfurt (02, 04)            | 125 ms     | 742–777 ms | 1,258 ms                | 2,605–3,679 ms |
| Trigger.dev `us-east-1` (02)              | 185 ms     | 1,123 ms   | -                       | 3,986 ms       |
| Trigger.dev `us-west-2` (02)              | 232 ms     | 1,408 ms   | -                       | 4,811 ms       |
| Vercel `bom1` (07)                        | 1.0–2.1 ms | 12–36 ms   | 10.6–19.6 ms            | 305–507 ms     |
| Cloudflare, default placement (09)        | 97–100 ms  | 397–412 ms | 1,009–1,036 ms          | 2,470–3,859 ms |
| Cloudflare pinned, TLS off (09)           | 2–3 ms     | 10–41 ms   | 65–75 ms                | 336–439 ms     |
| Cloudflare pinned through Hyperdrive (09) | 4 ms       | 2–6 ms     | 36–39 ms                | 383–627 ms     |
| Cloudflare Hyperdrive, verified TLS (14)  | 4 ms       | 3–4 ms     | 60–89 ms, 14 statements | -              |
| Laptop in India (02, 04)                  | 39.5 ms    | 251–277 ms | 395 ms                  | 1,050–1,132 ms |

- The verified-TLS hold is report 14's 14-statement workload; compare the common probe's 36–39 ms with other holds.
- A connection costs about six trips, so reuse it. The session pooler (5432) was within 5 ms of the transaction pooler.
- **Prisma is not the slow part in `bom1`** (08). A bare Prisma 7.10 client with its `pg` adapter added 0.1 ms or less a statement. It cost 1.9 ms to build and its first query on a cold instance took 180–221 ms. The app's client, model queries and a Netlify cold path were not exercised, so 95 ms (through the app) against 62–64 ms (raw) is unexplained.

**What a held lock costs** (04). A simulated user updated the locked row about 5 times a second. With no job the median update took 37.6 ms. During a laptop-run hold it took 275 ms (95th percentile 368 ms), and during a Frankfurt-run hold 1,110 ms (1,272 ms). The loop undercounts a crowd: at five arrivals a second, a 1.26 s hold queues about six writes. Two concurrent Serializable copies, 20 times over, gave 20 commits and 20 failures (`SQLSTATE 40001`) from both places.

## 3. Time limits and clocks

| Limit or clock                   | What happened                                                                                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Netlify function behind the edge | 504 at about 26 s on production and about 30 s on a throwaway site. The function ran on and wrote its effect. Support also named one at 37–38 s |
| Netlify Background Function      | A 202 in 0.3–0.85 s. Runs of 60, 300 and 840 s completed, one across two redeploys. A 960 s run was killed at 900 s. Ten ran at once            |
| Vercel Hobby in `bom1`           | 290 s passed. 310 s returned 504 at 300.2 s. A `*/5` cron and an 800 s maximum were refused at deploy                                           |
| QStash schedule                  | Once a minute, 0.9–1.4 s late. A 30 s delay ran 1.7–2.1 s late to Netlify and 0.55 s late to `bom1`                                             |
| Cloudflare Cron                  | 13 fires in 13 minutes, started 1.6–2.8 s late. After removal it fired for about 4 more minutes, and about 9 in a second round                  |
| Netlify ticker in production     | Over 36 hours 3 of about 4,350 calls failed, and the slowest tick took 18.5 s                                                                   |
| Job durations on the ticker (15) | Median 490 ms for `reconcile-payment-status` and 275 ms for `reconcile-orphaned-confirmations`                                                  |

## 4. Vercel

**Fluid compute** (08), with a pool of five and a 0.3 s query for each request:

| Burst of requests      | Instances used, Fluid on | Fluid off | Median latency on and off |
| ---------------------- | -----------------------: | --------: | ------------------------- |
| 20, first after deploy |                       17 |        20 | 1,193 and 1,214 ms        |
| 20, warm               |                        7 |        20 | 538 and 516 ms            |
| 50, first after deploy |                       43 |        50 | 850 and 944 ms            |
| 50, warm               |                       13 |        50 | 889 and 938 ms            |

A cold first burst barely benefits. The database pooler held 15–16 backends through every burst. `"fluid": false` in `vercel.json` had no effect, and only the project API changed the setting.

**QStash to `bom1`** (08). All twenty messages arrived, about 350 ms after publish-ack. A 310 s target got a 504 at 300 s, was retried after 11 s and about 141 s, and went to the dead-letter queue: three starts and no ends. A function that had answered 504 at 300 s still wrote its last row at 400 s.

**Upstash Workflow** (08). Three steps made four requests, a 30 s step used one invocation, and nothing ran during a 10 s sleep. `context.call` to a 290 s endpoint succeeded. To a 400 s endpoint it returned 504, yet the step and the run were marked successful, so code must check the status itself.

**Vercel Workflows** (08). Steps ran in our own `bom1` functions at 2.3–3.2 ms a query. `start()` took about 60 ms warm and 599 ms cold. The first step began 0.31–0.36 s later warm, and 1.08 s cold. Three steps used one invocation, and a 10 s sleep woke after 10.69 s. A crashed step was retried after 1.44 s; completed steps did not rerun. DOCS: 10,000 steps and 25,000 events a run, a 50 MB payload, 240 s of replay, no limit on run length.

**The real app** (15), at `dev` on the Hobby plan. The default build ran out of memory. With `CI_LEAN_BUILD=true` and a 6,144 MB heap it built in 14 minutes, then every route answered 500 `MIDDLEWARE_INVOCATION_FAILED` because the built middleware did not load as an ES module on Node 26. On Node 22 the build hung at static page generation three times, once with the database unreachable. Cause unknown; no Vercel latency was measured. The Netlify baseline was a median of 330–760 ms to first byte, with a 95th percentile up to 2 s.

## 5. Netlify and the services that call it

**Inngest** (01, 05). It only calls a route we host.

- With checkpointing (the default) three 1 s steps made one request, and four without it. Ten 5 s steps made seven requests at the default 10 s cap and five at 20 s. The cap is checked between steps, never inside one.
- The timeouts came from a test proxy that cut at 26 s. With no cap the last step ran twice. A 40 s step with checkpointing off wrote its effect three times and then failed. With it on, the result got through a side channel and the effect ran once, which is not guaranteed.
- On real Netlify a 30 s step got a 504 and ran twice. Checkpointing did not combine steps there (the function could not reach the dev server): one request a step. The dev server needed a manual sync and polled about every 5 s, each poll billed.
- Inngest holds sleeps and cron.

**QStash EU** (06). Twenty messages arrived with a median of 1,366 ms from publish (95th percentile 2,115 ms). It retries only non-2xx, three times by default (DOCS). A 30 s function got a 504 at 30.1 s and was retried at about 12 s, 160 s and 33 min: three effects from one message. That is not a ceiling: the message was cancelled before its fourth attempt.

**Upstash Workflow** (05, 06). A three-step run made four requests. Each request replays the handler while step bodies run once, so code outside a step repeats. A run took 9.6 to 13.2 s, and about 20 s with a 10 s sleep. Two tests ran on the local QStash dev server, through a tunnel, with retries 0 (05): a 30 s step failed at 31.4 s, and `context.call` to a 40 s address still hit the edge limit.

**Background Functions** (10). The caller gets an empty 202, so only our run row shows the result. A modern default-export handler that threw was not retried in 20 minutes. A legacy handler that threw, `process.exit(1)` and the 900 s kill were retried after about 1 and then 2 minutes, three attempts, each repeating its effect, and then the job was dropped silently. The difference in styles is inferred. They ran on a draft deploy (pull-request preview untried). Logs arrive minutes late.

**Async Workloads** (12), package 0.0.106. It needs a linked repository; a command-line deploy lacks its functions.

| Test                      | Result                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| Warm event to first line  | Median 1.21 s, cold about 3.5 s                                                                   |
| One throw                 | Retried after 34 s, not the documented 5 s. The effect ran twice                                  |
| Always throwing           | Five attempts, gaps of 31, 58, 121 and 120 s, then a dead letter about 5.5 minutes in             |
| Delay of 30 s, 10 s sleep | 50–94 s late, and 76–85 s late, because a scheduler polls every 60 s                              |
| Each new step             | 25–60 s, so three quick steps took 2–3 minutes                                                    |
| Duplicates                | Concurrent invocations of one event and attempt were frequent                                     |
| Crash in a multi-step run | One run ran step 1 five times and step 3 29 times. Misuse of the step API is not ruled out        |
| A step of 30 s or more    | A standard workload never completed it and ran it up to five times. The background type ran 840 s |

Past a pending limit (2,000 by default; from source, untested) the processor plans nothing, so an outage backlog could stop draining until an operator acts. Deleting owed work to get under it is no recovery. The verdict was: warm fire-and-forget work only, after backlog alerts and a recovery drill, and no money flow on its step memory.

## 6. Cloudflare

Free plan (09, 14, 16).

- **Placement** applies to request handlers only (DOCS). Queues, cron and Workflow steps ran anywhere, at 125–266 ms a statement. Smart Placement never moved a Worker after about 600 requests. Only an explicit region did.
- **The workaround** is a second Worker pinned to Mumbai, called over `fetch`: 4–6 ms a query, plus a hop of 144–289 ms (median about 180 ms) on every step, so it pays only from two statements a step. A 13-statement lock transaction took 67–70 ms. The same binding called as an RPC method is **not** pinned: 167–264 ms a query, and about 1.9 s for that transaction.
- **TLS:** `pg` and `postgres.js` cannot connect from a Worker: it cannot trust or skip Supabase's private certificate authority. Only Hyperdrive with that certificate and `verify-full` worked, and a wrong certificate was rejected.
- **Queues:** median 404 ms to the consumer at batch size 1 (the first six 2.3–4.6 s). Batches of 10 with a 5 s wait gave 4,046 ms. A throw was redelivered after 2.4 s and the effect ran twice. With two retries it ran three times and was dead-lettered after 21 s. A 300 s consumer was not redelivered while it ran.
- **Workflows:** a failed step was retried after about 2.3 s and completed steps did not run again, but a write inside the failing step ran twice. A 10 s sleep took 10.01 s.
- **A transaction** must sit inside one pinned call. It cannot span steps.
- **Free-plan CPU** is 10 ms (DOCS). Enforcement was looser, and a long spin was killed. Real jobs need the paid plan.

## 7. Trigger.dev and Restate

**Trigger.dev** (02). Runs on its own machines. Only Frankfurt and two US regions were accepted, Mumbai and Singapore were refused, and a run with no region landed in `us-east-1`. A warm run started in about 250 ms. Its variables API returns values in clear text.

**Restate Cloud, Europe, calling `bom1`** (13).

- A ping took a median of 348 ms end to end, of which the European entry point was about 178 ms and the hop to Vercel 92 ms.
- Three steps made four invocations about 155 ms apart. The handler replays from the top each time, and completed steps did not run again.
- A 10 s sleep suspended the function, waking 0.1 s late. A repeated idempotency key ran once.
- A 310 s step was killed at 300 s and retried every 300 s with no limit: three starts in 607 s.
- It has no cron. A job that schedules its own next run drifted about 1 s each time.
- A failed step runs again, an effect can land before it is journaled, and keys are remembered only for the retention period.
- The test endpoint had request-identity checks off, so it was not production-safe.

## 8. pg-boss and DBOS

Versions 12.38.0 and 5.4.0, on local Postgres 16 behind PgBouncer, then on the Supabase poolers (03).

| Check                                                           | pg-boss                                                                                                    | DBOS                                                                              |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Enqueue in the caller's transaction                             | Rollback left no job, commit left one                                                                      | The same                                                                          |
| Cron with two workers, local                                    | One job a minute                                                                                           | One a minute, and a duplicate id is refused                                       |
| First minute of a new schedule, Supabase                        | A second job 30 s later, in 2 of 2 runs, cause not found                                                   | Once a minute on 6543                                                             |
| Limit of two, two workers                                       | Four at once: the limit is per process                                                                     | Two at once                                                                       |
| `kill -9` during step 2 of 3                                    | The whole job ran again after 65 s, and step 1 twice. About 15 min with default settings (source, not run) | Resumed after 3 s without repeating step 1. Only the same executor id recovers it |
| Enqueue to start, local, median                                 | 964–1,020 ms polling, 7 ms with `LISTEN`/`NOTIFY` set on both the instance and the queue                   | 203 ms polling                                                                    |
| Enqueue to start, Supabase from the laptop, median (6543, 5432) | 472 and 307 ms                                                                                             | 845 and 725 ms                                                                    |
| A job delayed 30 s, local                                       | 11–1,422 ms late                                                                                           | 461 ms late                                                                       |
| Through the transaction pooler                                  | Works by polling                                                                                           | `LISTEN` failed and it fell back to polling                                       |
| Operator view                                                   | A free dashboard                                                                                           | SQL only without the paid product                                                 |
| Connections for each idle worker                                | 3 to 5                                                                                                     | 3 or 4, one idle in a transaction                                                 |

- **DBOS has a pool floor.** A pool of 2 crashed on both poolers, because a lock transaction was starved and killed. A pool of 10 was stable. Sizes between were not tried.
- **Pin the DBOS application version.** A worker that was not on the latest version stopped taking queued work.
- **Both need idempotent handlers.** DBOS repeats a step that crashed between its effect and its checkpoint (DOCS).

**Draining pg-boss from short functions** (14). With `supervise`, `schedule` and `registerInstance` off, three drainers processed 600 jobs with no duplicates. In `bom1` a start took 17–115 ms, a job 0.8–1.9 ms and 2,000 jobs 3.8 s. About 10,000 jobs in a 20 s tick is an ESTIMATE from that.

- A plain `fetch()` never redelivers an abandoned job. The tick must call `supervise()`, which cost 28–34 ms when idle and 249–564 ms when its monitor was due.
- An abandoned job comes back after the larger of `expireInSeconds` and `monitorIntervalSeconds`, rounded up to the next tick, so set the monitor near the tick. It expires after 15 minutes by default, so set that just above the handler's budget.
- Run from the laptop with `expireInSeconds` 15, it came back after 18.7 s with a 5 s monitor and 59.4 s with the default 60 s.
- Without `supervise()` there is also no archiving or monitoring, and pg-boss's own cron is off.

## 9. The dual write

| Runtime                       | Commit, then fail before telling it | Tell it, then roll back                       |
| ----------------------------- | ----------------------------------- | --------------------------------------------- |
| QStash (05, 08)               | A row and no message                | Not tried                                     |
| Vercel Workflows (08)         | A row and no run                    | All steps ran for an order that was not there |
| Cloudflare Queues (09)        | A row and no message                | Not tried                                     |
| Cloudflare Workflows (09, 16) | A row and no instance               | The workflow ran anyway                       |
| Async Workloads (12)          | A row and no event                  | The event was delivered anyway                |
| Restate (13)                  | A row and no invocation             | The handler ran anyway                        |
| pg-boss and DBOS (03)         | Nothing to fail: one transaction    | No job                                        |

## 10. Fixed addresses, and what was not measured

DOCS, read 31 October 2026: RazorpayX allowlists up to 20 addresses, live mode only. Fixed addresses: Netlify by Enterprise add-on (Ohio, Frankfurt, London), Vercel on Pro (`bom1` UNVERIFIED), Trigger.dev on paid plans, Lightsail Mumbai, and Cloud Run with Cloud NAT. Fly listed no Mumbai region. QuotaGuard in Mumbai is UNVERIFIED; no proxy latency was measured.

Not measured: Inngest Cloud; any Mumbai virtual machine; the app's latency on Vercel; per-minute cron and fixed addresses on Vercel Pro; DBOS drained from short functions; and any cost as an actual bill.

## 11. Repeating a probe

Commit `d227cf2388` holds the reports and `source-code.md` (scripts, credentials redacted). The scripts for report 16 were never stored.

```bash
git ls-tree --name-only d227cf2388 docs/jobs/experiments/2026-10-31-job-runtime/
git show d227cf2388:docs/jobs/experiments/2026-10-31-job-runtime/source-code.md
```

1. Copy a script to a scratch directory outside the repository.
2. Use a local disposable Postgres, or a separate disposable project with its own credentials. Probes create and drop schemas, which `AGENTS.md` forbids on hosted projects without the owner's separate approval.
3. Pass the database address only through an environment variable, keep certificate verification on, and never copy production secrets. A variable set for production only left a draft deploy with no address.
4. Pin the region (`ap-southeast-1` or `bom1`) and check it inside the function. Protect any public test endpoint.
5. Record versions, dates and conditions, then drop the schema and delete the throwaway project. Removing a variable does not revoke a credential, and an older deployment can still hold it.

## Where in code

- `netlify/functions/cron-tick.mts`, `lib/cron/schedule.ts`
- `lib/db/serializable-retry.ts`
- `lib/payments/payouts/razorpay-payouts.ts`

## Deprecated & Superseded Approaches

- **95 ms a statement from Netlify,** measured through the app. Raw `pg` measured 62–64 ms.
- **Cloudflare figures with TLS off** as evidence of what production would do. Use the verified Hyperdrive row.
