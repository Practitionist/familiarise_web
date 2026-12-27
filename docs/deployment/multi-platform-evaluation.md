---
title: Why this host
type: explanation
audience: engineers and the owner, weighing a change of host
status: live
last-reviewed: 2026-12-26
---

# Why this host

This page answers one question: why does the app run on Netlify, what was rejected, and what would make us look again? [The deployment overview](./README.md) shows where everything runs today. Which runtime the background jobs use is decided on [where background jobs could run](../jobs/06-background-job-runtime-options.md), with [its measurements](../jobs/07-job-runtime-measurements.md). Anything marked **(planned)** is not built.

Claims are labelled **MEASURED** (an experiment ran it) or **ESTIMATE** (arithmetic or judgement, no run). Vendor limits are as read in 2026 and can change. Vendor prices and plan choices are kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend).

## 1. What the current layout costs

The app's functions run on Netlify in Singapore, and the database is Supabase Postgres in Mumbai. The distance between them matters more than anything else about the host, because a request pays it once for every statement, in sequence.

| Layout                                                   | One statement   | Network time for 30 statements | Basis                              |
| -------------------------------------------------------- | --------------- | ------------------------------ | ---------------------------------- |
| Today: app in Singapore, database in Mumbai              | 62 to 95 ms     | about 1.9 to 2.9 s             | MEASURED                           |
| App in Mumbai (Vercel `bom1`), database in Mumbai        | 1.0 to 2.1 ms   | about 30 to 60 ms              | MEASURED with a probe, not the app |
| App in Singapore, database in Singapore (never measured) | about 1 to 3 ms | about 30 to 90 ms              | ESTIMATE                           |

The lower figure for today was measured with a raw client and the higher one through the app, on 31 October 2026. The gap between them is unexplained.

The third layout would need no app migration. Its cost is that [the privacy page](<../../app/(pages)/privacy/page.tsx>) says the database is hosted in Mumbai, and whatever weight Indian buyers put on in-country storage. The production project stayed in Mumbai, by a decision of 11 December 2026, so this layout is research and not a pending choice.

What the distance means for a user, warm (ESTIMATE):

| Page                | Statements | Time on the database path |
| ------------------- | ---------- | ------------------------- |
| A light public page | 5 to 10    | 0.5 to 1 s                |
| A dashboard         | 30 to 100  | 3 to 9 s                  |

The first user-facing ceiling is expected at about 300 to 500 concurrent active users, from pooler clients and round-trip time (ESTIMATE, on [the capacity ladder](../enterprise/50-operations/08-capacity-ladder.md)). A job service does not move it.

Netlify's other limits that shape the app, with the numbers on [Netlify limits and build](./netlify-limits-and-build.md):

- There is no Mumbai functions region on any plan (Netlify support, in writing, 11 November 2026). The nearest is Singapore.
- One function instance serves one request, so its database pool is [exactly one connection](./database-connections.md).
- Edge functions run at Indian points of presence, but their runtime cannot hold a Prisma connection pool, so database work cannot move there.
- Functions have short time limits and a small request body, so long work goes to background functions, which do not run on deploy previews, and large files go straight to storage.
- [A cold instance](./netlify-limits-and-build.md#3-cold-starts) takes about 2.7 s before a bare route runs and 6.4 s or more before a signed-in route runs (MEASURED on production, 13 November 2026). Moving the app next to the database would not fix this. Instances that serve more than one request, more CPU, or a smaller sign-in import graph would.

## 2. The decision

### Why the app stays on Netlify at launch

**Decided** on 31 October 2026. **Enforced by** `netlify.toml` and the one scheduler, `netlify/functions/cron-tick.mts`.

The app is live on Netlify, and the worst cold-start stall was not the host's fault: it was [Next.js preloading every route](./netlify-limits-and-build.md#why-route-preloading-is-off) on each new instance. That preload is now off. With the stall gone, nothing forced a move before launch. After launch the choice is between two options, set out on [the jobs page](../jobs/06-background-job-runtime-options.md#why-the-ticker-at-launch-then-a-choice-between-two-options):

- **Option 1 (planned):** Vercel in Mumbai (`bom1`), with Vercel Workflows for the jobs.
- **Option 3 (planned):** a Mumbai virtual machine running DBOS, a durable-workflow library that keeps its state in Postgres.

It waits for a test of the real app on `bom1` and a test on a Mumbai machine. Whichever host takes traffic, Netlify stays the standby, and [failback](./emergency-failback-runbook.md) is a routing change and a switch.

| Considered                                              | Why not                                                                                                  |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Move to Mumbai before launch                            | Nothing forced it once the stall was fixed, and the real app had not run on any candidate host           |
| Move the database to Singapore instead                  | Never measured, and the production project stayed in Mumbai                                              |
| A container for web and worker in Mumbai                | Rejected on cost                                                                                         |
| One always-on Mumbai VM for web and jobs, before launch | A dissenting review recommended it. One machine is a single point of failure that we patch and restart   |
| Remove the Netlify configuration after a move           | A platform incident would then need several pull requests reverted and a fresh build, not a route change |

**Example.** A request that runs 30 statements in sequence spends about 1.9 to 2.9 s on the network today, and about 30 to 60 ms from a function in Mumbai.

**Look again when** any of the triggers in [section 4](#4-what-would-make-us-look-again) is observed.

## 3. What was rejected

A scored ranking of ten platforms was made before the decision. Its reasons are still useful; its scores are not used.

| Rejected                                       | Why                                                                                                                                 |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare Workers for the whole app           | A 128 MB isolate memory limit and no native modules (`sharp`, `bcrypt`). It is also the largest migration                           |
| Google Cloud Run in Mumbai                     | A container, rejected on cost                                                                                                       |
| Fly.io                                         | A container, rejected on cost. It listed no Mumbai region on 31 October 2026, though an earlier comparison assumed one              |
| DigitalOcean in Bangalore                      | Not Mumbai (12 to 25 ms to the database, ESTIMATE), and a 100 s cap on a synchronous response                                       |
| Railway and Render                             | No India region. From Singapore the database stays 45 to 75 ms away (ESTIMATE)                                                      |
| AWS with OpenNext or SST in Mumbai             | Eight or more AWS services for each pull request preview, 5 to 8 minute deploys, one request per function, a 6 MB upload limit      |
| AWS Amplify Hosting                            | A 30 s server-rendering timeout that cannot be changed, and a 220 MB artefact limit against an app with several hundred routes      |
| AWS App Runner                                 | Closed to new customers on 30 April 2026                                                                                            |
| Rewriting the app in Spring Boot               | 4 to 12 s of cold JVM start and three to six engineer-months (ESTIMATE), for no runtime gain over running this app on a warm server |
| A full rewrite or reconstruction               | The domain rules and invariants are correct and expensive to rediscover. The problems are in where code runs                        |
| Microservices, Kubernetes or a separate broker | One Postgres-backed queue and one worker cover the throughput with far less to operate                                              |
| Keeping everything and only raising limits     | Enough for launch traffic, not for hundreds of thousands of users                                                                   |

The last three come from a review of 30 October 2026 that was proposed and never accepted as a whole. It argued for keeping the domain and changing the runtime.

Hosted job services are not places to run the web tier. Some call a route we host, and the one that runs code itself had no Asian region for the account tested: [the trip times](../jobs/07-job-runtime-measurements.md#2-distance-to-the-database).

For the virtual machine of option 3, research of 31 October 2026 put AWS Lightsail in Mumbai first, because it is in the same AWS region as the database (1 to 3 ms, ESTIMATE, not probed) and includes a fixed address. It has no service level agreement. It ruled out Hetzner (no India region), Azure in India (Pune, not Mumbai), Oracle's free tier (capacity, and idle machines reclaimed) and E2E Networks (no small enough plan). The image is built elsewhere and pushed, because a machine of 1 to 2 GB cannot build this app. An always-on host also means owning the preview environments and the deploy pipeline.

## 4. What would make us look again

Each trigger on the left leads to one next step. None of them moves anything by itself.

```mermaid
flowchart LR
  accTitle: Triggers for looking at the host again
  accDescr: Test reports, traffic near 300 concurrent users, or the database path becoming the bottleneck lead to choosing between option 1 and option 3. A growing backlog, slow ticks, a busy pooler or unrepeatable multi-step flows reopen the job runtime. Any move first meets the conditions for another host.
  T1["Both host tests report"] --> D["Choose option 1<br/>or option 3"]
  T2["About 300 concurrent users"] --> D
  T3["Pool or round trip<br/>is the bottleneck"] --> D
  J1["Backlog, slow ticks<br/>or a busy pooler"] --> J["Reopen the<br/>job runtime"]
  J2["A flow needs durable steps"] --> J
  J --> D
  D --> M["Meet the conditions<br/>for another host"]
```

| Trigger                                                                                                    | Next step                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Both tests report, or traffic nears about 300 concurrent users, whichever comes first                      | Compare option 1 and option 3 on measured cost and latency. The `bom1` test covers per-minute cron, duration and compute cost               |
| The one-connection pool or the Singapore round trip becomes the bottleneck                                 | Option 1's Mumbai region, where one instance serves several requests, was named as the natural upgrade                                      |
| A backlog keeps ageing between ticks, or a flow gains three or more external steps that cannot be repeated | [The job runtime's own conditions](../jobs/06-background-job-runtime-options.md#why-the-ticker-at-launch-then-a-choice-between-two-options) |
| A job's backlog grows for a week, tick p99 stays above 24 s, or pooler use stays above 60% of its cap      | Move jobs off the ticker sooner. These are thresholds from earlier research, not a decision                                                 |

## 5. Conditions any new host must meet

The work list is on the overview: [what another host still needs](./README.md#what-another-host-still-needs). These conditions limit which host is worth choosing.

- **Compute in India, next to the database.** A host without it keeps the cost in section 1.
- **A fixed outbound address for live payouts, or the proxy.** RazorpayX accepts live calls only from listed addresses. Netlify functions have no fixed one, so the calls go through the proxy named by `RAZORPAYX_EGRESS_PROXY_URL` and are refused without it (`apiRequest` in `lib/payments/payouts/razorpay-payouts.ts`). A host with its own address could replace the proxy only for code that runs there, by a reviewed change, keeping a route for failback. Before relying on it, check that the address a call leaves from is the one on the RazorpayX list.
- **One cache for all instances.** In containers, ISR and tag caches are per instance: `revalidateTag` and `revalidatePath` reach only the instance that ran them. The app calls both, so more than one web instance needs a shared cache handler **(planned)**.
- **The real app has to build and serve there.** On 31 October 2026 it did not on Vercel without build changes ([the attempt](../jobs/07-job-runtime-measurements.md#4-vercel)), so option 1 is not a configuration switch.
- **CPU after the response.** Routes work in `after()` and the database pool keeps timers, so a host that throttles an idle container stalls both.
- **A database budget.** A host that serves several requests per instance holds a larger pool in each, so size the database first: [connections](./database-connections.md).

Some of the groundwork is built: uploads go from the browser to storage through signed links (`lib/storage/upload-staging.ts`), the client address is read per host (`lib/request-ip.ts`), and the pool is attached to the runtime where the host supports it (`lib/prisma.ts`).

## 6. A risk to the database vendor, not verified

An earlier note records that in February 2026 Indian internet providers could not reach `*.supabase.co` domains, and that the block was later lifted. Nothing in this repository confirms it. The note's answers, in order, were a Supabase custom domain or a proxy, then another Postgres such as Neon or AWS RDS in Mumbai. None of this is decided.

## Where in code

- `netlify.toml` and `netlify/functions/cron-tick.mts`: the host and its clock.
- `next.config.mjs`: the preload flags and the per-host build settings.
- `lib/runtime-host.ts` and `lib/db/pool-size.ts`: what the code knows about its host.

## Deprecated & Superseded Approaches

- **A ranked scorecard that put Cloud Run first.** Replaced by the choice between option 1 and option 3.
- **A Mumbai container for web and worker as the first step after launch.** Superseded on cost.
- **A trial of Vercel Cron alone before about 300 users.** Now part of option 1.
- **Upload routes, client address and pool attachment as blockers to a move.** All three are built.
- **A cold start of about 1 to 2 s.** A measurement with a wider route set replaced it: see section 1.
