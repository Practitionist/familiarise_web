---
title: Load test plan for 100, 300 and 1,000 virtual users
type: how-to
band: 50-operations
audience: engineers and the owner, before the first staged load test of the site
status: planned-not-executed
last-reviewed: 2026-12-24
---

# Load test plan

How will the first staged read test run, and when does it stop? It measures whether the database path survives user-shaped reading. Booking correctness under concurrency is a different test, [the load gate](09-load-gate-runbook.md). The reasoning behind the numbers is in [the capacity ladder](08-capacity-ladder.md), which expects the first ceiling at about 300 to 500 concurrent users.

**Nothing on this page has been run, and the ten-route script does not exist yet (planned).**

> **Run it only against this project's own preview or `dev` site, never production, and check the address twice.** No tool here enforces that. Even on the right target, a run loads the development database's pooler, which other people are using.

## 1. Before the first stage

1. Fix the sign-in in `load-tests/smoke.js`. It reads the cookie `better-auth.session_token`, but the app sets `__Secure-better-auth.session_token`, so setup stops with "Login failed".
2. Pick a deploy preview or branch deploy, and confirm in Netlify that its context points at `familiarise-dev`.
3. Seed that project from `prisma/seedFiles/` (the owner runs the seed), so every virtual user is a seeded user reading a seeded expert. Mint session cookies there.
4. Put the compute under test on the project: Micro, the size production will start on. A change of plan or compute needs the owner's approval. Write the size down, because Micro admits 200 pooler clients and Small 400.
5. Check the budget of the non-production Redis database. Previews use their own ([vendor separation](../../deployment/vendor-environment-separation.md#32-upstash-redis-one-database-per-environment)), a run spends commands from it, and a database at its cap rejects them. The run's rate-limit counters stay out of production's.
6. Book a quiet window with the owner watching the dashboards in section 5.

## 2. The limiters decide the design

The app limits public routes per client IP (`middleware.ts`, `lib/rate-limit.ts`). A k6 run from one machine is one IP, and no deployed target lets it through.

| Route                                            | Limit                |
| ------------------------------------------------ | -------------------- |
| `/api/user/experts`                              | 60 a minute per IP   |
| `/api/scheduling/availability/*`                 | 30 a minute per IP   |
| `/api/scheduling/availability-with-allocation/*` | 120 a minute per IP  |
| `/api/checkout/context`                          | 30 a minute per user |

**Worked example.** At stage 1, 100 users who pause 3 seconds on average send about 30 requests a second, or 1,800 a minute. Expert search has 10 % of the mix, so 180 a minute arrive at a limit of 60 and two in three are refused. The stage would fail criterion 3 having measured the limiter.

So either spread the run over several source IPs (several runners, or load zones), or accept that limited routes measure nothing. Never leave 429 answers inside a latency figure.

## 3. Stages

Each stage ramps up for two minutes, holds for ten and ramps down for two.

| Stage | Virtual users | Purpose                                                                   |
| ----- | ------------- | ------------------------------------------------------------------------- |
| 1     | 100           | Baseline. It proves the script and the dashboards before the load is real |
| 2     | 300           | The lower edge of the expected ceiling. Watch pooler clients              |
| 3     | 1,000         | Past the ceiling. It may fail; what matters is which limit breaks first   |

The diagram shows what lets the next stage start and what stops a run at once.

```mermaid
flowchart TD
  accTitle: Stage gates and abort rules
  accDescr: After the prerequisites each stage runs in turn. An abort rule ramps the run down at once. A stage that meets all four pass criteria opens the next one, and a failed stage ends the test until it is understood.
  P["Prerequisites met"] --> R["Run the stage:<br/>100, then 300, then 1,000"]
  R --> A{"Any abort rule<br/>during the hold?"}
  A -->|yes| X["Ramp down, record why,<br/>wait for pooler clients<br/>to return to idle"]
  A -->|no| C{"All four pass<br/>criteria met?"}
  C -->|no| F["Record which limit broke<br/>and stop here"]
  C -->|yes| N{"Another stage left?"}
  N -->|yes| R
  N -->|no| D["Record the results"]
```

The mix is the same at every stage. Each user picks a route by weight and then pauses 1 to 5 seconds. The weights are a first guess, to be replaced with analytics when there is traffic, and each run records the ones it used.

| #   | Route                                                         | What it tests                                                   | Weight |
| --- | ------------------------------------------------------------- | --------------------------------------------------------------- | ------ |
| 1   | `GET /`                                                       | Landing page, cached and regenerated every 3,600 s              | 15 %   |
| 2   | `GET /explore/experts`                                        | Discovery listing, regenerated every 300 s                      | 15 %   |
| 3   | `GET /explore/experts/[expertId]`                             | Expert profile, where a booking starts, regenerated every 300 s | 15 %   |
| 4   | `GET /api/user/experts?limit=20&page=1`                       | The heaviest public read                                        | 10 %   |
| 5   | `GET /api/scheduling/availability-with-allocation/[expertId]` | The booking grid, through the scheduling engine                 | 10 %   |
| 6   | `GET /api/plans/consultations/[consultationPlanId]`           | Plan detail before checkout                                     | 5 %    |
| 7   | `GET /api/auth/get-session`                                   | The session lookup every signed-in request performs             | 15 %   |
| 8   | `GET /api/checkout/context`                                   | Tax and credits at checkout, signed in                          | 3 %    |
| 9   | `GET /dashboard/learner/[learnerId]`                          | A server-rendered dashboard, signed in                          | 6 %    |
| 10  | `GET /api/dashboard/learner/[learnerId]/events`               | The dashboard's appointments feed, for that learner only        | 6 %    |

The script also polls `GET /api/health` once a second as a probe, outside the ten. It reports whether the database answers. Checkout writes are left to the load gate.

The cached pages mostly test the cache. The API routes and the signed-in pages test the database path.

## 4. Pass and abort

A stage passes only if all four hold.

| #   | Pass criterion                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | Supabase pooler clients stay under 150 for the whole hold, which leaves a quarter of Micro's 200 free             |
| 2   | p95 under 5 s on each of the ten routes, counted on successful answers only, so fast errors cannot pass for speed |
| 3   | On each route at least 95 % of requests answer without 429, and at least 99 % of those are 2xx or 3xx             |
| 4   | No job answers `CRON_LOCK_UNAVAILABLE`, the 503 that means user traffic starved the jobs of connections           |

A stage in which limiters refused more than 5 % of a route's requests is run again from more source addresses before it counts. A route that mostly errors, with 404s included, fails the stage.

**Criterion 4 cannot be measured on an allowed target today.** Only the production-context deploy runs jobs, and its database is production's; a preview refuses every job with `JOB_RUN_PRODUCTION_ONLY` before asking for a lease. Record the criterion as not run. When it can be measured, count the ticker's answers with that code. It counts only if every ticker slot in the hold shows completed `SystemJobExecution` rows, with job timeouts and other failures recorded beside it.

Stop at once, by ramping down, if any of these happens:

1. Pooler clients pass 180.
2. The health probe fails three times in a row.
3. Any route answers 5xx for more than 10 % of requests for one minute.
4. Any request reaches production. Stop, undo nothing, and check the environment variables first.
5. The owner calls it.

After an abort, wait for pooler clients to return to idle, and record the reason.

## 5. What to watch

| Where                                | What to read                                                               |
| ------------------------------------ | -------------------------------------------------------------------------- |
| Supabase dashboard, dev project      | Pooler clients, active connections, CPU, memory, disk IO and slow queries  |
| Netlify function logs for the deploy | Duration, cold starts, 502 and 504 (the edge gives up at about 26 to 38 s) |
| Netlify concurrency                  | The limit on concurrent functions, which may bite before the database does |
| Sentry, `preview` environment        | Error rate by route, filtered so that production errors are not mixed in   |
| k6 output                            | p95 by route, the 429 and 5xx counts and the probe's failures              |

## 6. Tooling

Use k6, already in the repository.

- `load-tests/smoke.js` is the starting point. Its sign-in (once fixed), structure and availability request carry over. Its ramp to 100 users matches stage 1 only.
- `.github/workflows/load-test.yml` runs that script by hand. It takes `base_url` and `consultant_id` (an expert profile id) and the `LOAD_TEST_EMAIL` and `LOAD_TEST_PASSWORD` secrets.
- `load-tests/booking/lib/` has shared helpers for sessions, metrics and reports. Reuse them.
- Set one threshold per route, such as `http_req_duration{route:<name>}: ["p(95)<5000"]`, so that a stage fails by itself.

Run the load gate after stage 2 passes, on the same database, so reads and writes are both exercised. Its own faults must be fixed first.

## 7. Results

One row per stage, kept with the date, compute size, commit and Netlify deploy id.

| Stage | Date (IST) | Compute | Pooler clients, peak | Slowest route p95 | 5xx rate | 429 count | `CRON_LOCK_UNAVAILABLE` | Verdict |
| ----- | ---------- | ------- | -------------------- | ----------------- | -------- | --------- | ----------------------- | ------- |
| 100   |            |         |                      |                   |          |           |                         |         |
| 300   |            |         |                      |                   |          |           |                         |         |
| 1,000 |            |         |                      |                   |          |           |                         |         |

## Where in code

- `load-tests/smoke.js`, `load-tests/booking/lib/`, `.github/workflows/load-test.yml`.
- Limits: `middleware.ts`, `lib/rate-limit.ts`.
- Job refusal off production: `lib/cron/dispatch-refusal.ts`.

## Deprecated & Superseded Approaches

- Load testing the database that previews and production shared. The two are now separate projects.
- Running k6 from a laptop because the GitHub Actions budget was spent. The repository is public and its runners are free.

Related issues: #2466, #2460.
