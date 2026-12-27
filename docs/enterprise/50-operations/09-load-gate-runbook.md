---
title: Load gate runbook
type: how-to
band: 50-operations
audience: engineers running the k6 load and storm drills against a deployed build
status: built-not-executed
last-reviewed: 2026-12-24
---

# Load gate runbook

How do I run the k6 gate without damaging anything, and how do I read what it says? The harness under `load-tests/booking/` runs drills 6 (load ramp to twice the expected peak), 14c (organisation allocation race) and 17 (flash-sale storm) of [the chaos test runbook](06-chaos-test-runbook.md). The separate read-traffic test is [the load test plan](10-load-test-plan.md).

It is the gate before launch for concurrent booking. It has never been run, so no number here is a measurement.

## 1. Do not dispatch it yet

The scripts have fallen behind the application. A run today could report a pass while testing nothing.

| Fault                                                                                                                                      | What a run would show                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `checkout-consultation.js` sends `slotOfAvailabilityWeeklyId` or `…CustomId`. Checkout expects `availabilityWindowWeeklyId` or `…CustomId` | Every consultation checkout gets 400, which the harness counts as an honest loss. The hot-slot storm passes with no booking at all |
| `cleanup.js` looks for `slotsOfAppointment` on each row. `GET /api/appointments` returns `occurrences`                                     | Cleanup finds nothing and reports `CLEAN`                                                                                          |
| `verify-integrity.js` calls `GET /api/slots/appointments`, a route that does not exist (the route is `/api/scheduling/appointments`)       | The expert-time check fails whenever `EXPERT_PROFILE_IDS` is set                                                                   |
| Sign-in by e-mail looks for the cookie `better-auth.session_token`. The app sets `__Secure-better-auth.session_token`                      | Setup stops with an error. Cookies supplied in advance are not affected                                                            |
| `verify-integrity.js` also reads `slotsOfAppointment`, but that route returns `occurrences`                                                | With only the address repaired, the double-booking check passes having seen nothing                                                |

Fix the first two together, because repairing checkout alone would create consultations that cleanup cannot find. Fix the address and the field in `verify-integrity.js` together too.

## 2. What a run writes, and where

A run writes real rows into the database of the deploy it targets: appointments on an expert's calendar, event seats and, on a development server, `SUCCEEDED` payments with `ExpertEarnings` rows.

Run it only against this project's own preview or `dev` site, and check the address twice. A `k6 run` by hand checks no address at all (default `http://localhost:3000`), and the workflow cannot tell which database a deploy uses.

So, before every run:

1. Use a deploy-preview URL, and confirm in Netlify that its context points at `familiarise-dev`.
2. Use only seeded experts, events and buyers. A real expert's calendar makes this a customer incident.
3. Pick a quiet time. Function concurrency, the database pooler and the Redis budget are shared with everyone else using them.

## 3. The run

Look at what still happens after the storm fails: the check and the cleanup run anyway.

```mermaid
sequenceDiagram
  accTitle: One dispatch of the load gate
  accDescr: The operator dispatches the workflow, which validates the target, pins the booking window, runs the storm, then the integrity check, then cleanup, and fails the run if any of the three failed or cleanup was skipped.
  actor Op as Operator
  participant WF as Load Gate workflow
  participant K6 as k6
  participant App as Target deploy
  Op->>WF: base_url, peak_vus, scenario
  alt target or peak_vus refused
    WF-->>Op: fail before any request
  else accepted
    WF->>WF: pin WINDOW_START
    WF->>K6: scenarios.js
    K6->>App: sign in, then the storm
    WF->>K6: verify-integrity.js (always)
    K6->>App: read slots and event roster
    WF->>K6: cleanup.js (unless skip_cleanup)
    K6->>App: cancel, release seats, drop holds
    WF-->>Op: summary and artifacts, red if anything failed
  end
```

| What happens                    | Result                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------- |
| A k6 threshold is breached      | The run fails, after the check and cleanup have run                                                |
| The check finds an over-booking | The run fails. Treat it as an incident, not as a slow run                                          |
| Cleanup fails                   | The run fails and rows remain. Run `cleanup.js` by hand                                            |
| `skip_cleanup` is set           | The run fails on purpose, because its rows are still in the database. Use it only to debug cleanup |
| Two dispatches at once          | The second waits. Two storms on the same fixtures would make every count unreadable                |
| The job passes 45 minutes       | GitHub stops it                                                                                    |

## 4. Choose the target mode

`POST /api/checkout` honours `isMockPayment` only when the server runs with `NODE_ENV=development`. A deploy preview is a production build, so it silently ignores the flag and creates a Razorpay test-key order. No setting turns mock payments on elsewhere.

| Target             | What one checkout leaves behind                                                      | What the run measures                                        |
| ------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Development server | A confirmed booking and a `SUCCEEDED` payment in one request. The mock sleeps 500 ms | The whole path. Subtract 500 ms from checkout latency        |
| Deploy preview     | A `PENDING` payment with a deadline and held sessions                                | Locks, capacity checks and the transaction, not confirmation |

Record which one you ran. A development server on your machine means running k6 by hand.

## 5. Prepare

Install k6 0.52 or newer. The workflow installs its own.

### 5.1 Credentials

The write routes accept only a signed-in session, so every virtual user replays a session cookie. Supply cookies in advance: the sign-in limit is 30 per 15 minutes per IP and a whole run comes from one runner. Each value is a full cookie pair, `__Secure-better-auth.session_token=…`, and several are separated by `|`.

Drill 14c needs several different organisation administrators. `ORG_ADMIN_RACERS` virtual users (default 10) share the cookies you supply, and one administrator retrying is not the race. The e-mail fallback signs in at most four.

The seeded password is `SEED_PASSWORD` as it was when the project was seeded, else `DEFAULT_SEED_PASSWORD` in `prisma/seedFiles/config.ts`. Operator accounts use `SEED_OPERATOR_PASSWORD` instead (ask the lead).

A deploy preview trusts its own origin (`next.config.mjs` adds it at build), so leave `LOAD_GATE_AUTH_ORIGIN` unset unless sign-in answers 403 `INVALID_ORIGIN`.

| Repository secret                                                                  | Holds                                                                                                 | Needed                    |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------- |
| `LOAD_GATE_AUTH_TOKEN`                                                             | Buyer cookies                                                                                         | Yes, or the e-mail pair   |
| `LOAD_GATE_VERIFY_TOKEN`                                                           | One cookie for the expert who owns the fixtures, or an operator account. The check reads only its own | Yes                       |
| `LOAD_GATE_ORG_ADMIN_TOKEN`                                                        | Organisation admin cookies                                                                            | Drill 14c                 |
| `LOAD_GATE_CONSULTANT_TOKEN`                                                       | Cookies of the experts who own the reschedule fixtures. Only the other party may answer a proposal    | For the reschedule answer |
| `LOAD_GATE_BUYER_EMAILS`, `LOAD_GATE_ORG_ADMIN_EMAILS`, `LOAD_GATE_BUYER_PASSWORD` | Seeded accounts, used when no cookie is given. At most four of each sign in                           | Fallback                  |
| `LOAD_GATE_AUTH_ORIGIN`                                                            | The origin to send instead of `base_url`                                                              | Rarely                    |

### 5.2 Fixtures

These are repository variables, not secrets, because an id is not a secret. Every name starts `LOAD_GATE_`.

| Variable after `LOAD_GATE_`                      | What it points at                                                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `CONSULTANT_IDS`, `PLAN_IDS`                     | Expert profiles to browse and their consultation plans, paired by position                                             |
| `CONSULTANT_PROFILE_IDS`                         | Profiles the check sweeps for double-booked times                                                                      |
| `SLOT_AVAILABILITY_WEEKLY_ID` or `…_CUSTOM_ID`   | A published availability row of the target expert. Set exactly one                                                     |
| `HOT_PLAN_ID`, `HOT_SLOT_STARTS_AT`, `…_ENDS_AT` | The one contested time: ISO instants 30 minutes apart, inside published availability                                   |
| `EVENT_ID`, `EVENT_PLAN_ID`, `EVENT_TYPE`        | The webinar or class for the event storm (`WEBINAR` or `CLASS`)                                                        |
| `CLASS_SESSIONS_SHOWN`                           | Class only: the session numbers its checkout page shows now, such as `3,4,5`. Reset it when a session starts           |
| `EVENT_CAPACITY`                                 | Its seat limit                                                                                                         |
| `EVENT_EXCLUDE_USER_IDS`                         | The host's user id, or the roster reads one seat over                                                                  |
| `ALLOCATE_EVENT_IDS`, `ALLOCATE_EVENT_KIND`      | What the admins race over, and `consultations`, `mentorships`, `webinars` or `classes`. Every racer takes the first id |
| `CANCEL_APPOINTMENT_IDS`                         | Cancellable appointments of the buyers. A run uses them up                                                             |
| `RESCHEDULE_APPOINTMENT_IDS`                     | The buyers' appointments, owned by experts whose cookies are supplied                                                  |
| `CONSULTEE_PROFILE_IDS`                          | Optional learner profiles, paired with the buyers, for dropping unpaid holds                                           |
| `WINDOW_START`                                   | Optional start of the booking window. Set it here, not through `fixture_overrides`                                     |

The availability row id only proves ownership: the time itself must be published. Outside it, checkout answers 400, which also counts as a loss. Check the fixtures before reading a result.

## 6. Run it

In GitHub, open Actions, choose **Load Gate (chaos 6 / 14c / 17)** and press Run workflow.

| Input               | Meaning                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| `base_url`          | The deploy to hit                                                                                        |
| `peak_vus`          | The **expected** peak, default 25. Drill 6 ramps to twice it. Digits only, because a shell calculates it |
| `duration`          | Time held at each plateau, default `3m`                                                                  |
| `scenario`          | `6`, `14c`, `17` (default) or `all`                                                                      |
| `skip_cleanup`      | Debugging only                                                                                           |
| `fixture_overrides` | `KEY=VALUE` lines laid over the variables for this run, named as the scripts name them (`EXPERT_IDS`)    |

Naming one scenario is a claim about what was measured, so a missing fixture stops the run. `all` skips what it cannot run.

To shake out fixtures on a development server:

```bash
k6 run --summary-trend-stats "avg,med,p(95),p(99),max" \
  --env BASE_URL=http://localhost:3000 --env SCENARIO=17 \
  --env BUYER_COOKIES='__Secure-better-auth.session_token=…' \
  --env PLAN_IDS=… --env HOT_PLAN_ID=… --env EVENT_ID=… --env EVENT_PLAN_ID=… \
  --env SLOT_AVAILABILITY_WEEKLY_ID=… \
  load-tests/booking/scenarios.js
```

Without `--summary-trend-stats` the report has no p99. `checkout-consultation.js`, `checkout-event.js`, `allocate.js`, `cancel.js` and `reschedule.js` run one write path alone.

## 7. What passes

The verdict is the k6 exit code (`load-tests/booking/lib/thresholds.js`). The 26 s figure is the edge's receive limit: a buyer past it gets a 504.

| Measure                             | Pass when                          |
| ----------------------------------- | ---------------------------------- |
| Timeouts (502, 504 or no answer)    | None                               |
| Server errors, except 503           | None, and a rate under 5 %         |
| 503 from an unreachable lock store  | None                               |
| k6 checks                           | Over 99 %                          |
| Hot-time winners, hot-event winners | At most 1, at most the seats       |
| Browse reads                        | p95 under 2 s                      |
| Checkout                            | p95 under 8 s, and never over 26 s |
| Allocate, cancel                    | p95 under 10 s and 8 s             |
| Reschedule and its answer           | p95 under 6 s                      |
| Every request                       | p99 under 26 s                     |
| Integrity violations                | None                               |

The latency numbers, other than the browse read and the 26 s limit, are first guesses. Tighten them after a real run.

A losing racer is supposed to fail. What is graded is how:

| Answer                           | Graded as                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 2xx                              | A winner                                                                                                |
| 409, including busy and sold out | Pass. A `SERIALIZATION_CONFLICT` 409 is counted on its own: the retries ran out and nothing was charged |
| 400                              | Pass, as a slot refusal                                                                                 |
| 429                              | Pass for the check, but the run met a limiter and not the booking path                                  |
| 401, 403, 404, 405, 422          | Fail: the request never reached the guard                                                               |
| 503                              | Fail: the run measured the lock store                                                                   |
| 502, 504, no answer, other 5xx   | Fail. A 504 means a lock or its retries outlived the platform limit                                     |

Drill 6 records four gauges. The summary gives function duration, as latency, and the retry-exhaustion count (`p2034Conflicts`). Watch pooler connections in Supabase and lock retries in Upstash while it runs. Exhaustion is the launch metric.

**Worked example** (once the faults in section 1 are fixed). On Monday 11 January 2027 at 15:00 IST you dispatch `17` against a preview, with 200 buyer cookies. The window is pinned to 04:00 UTC (09:30 IST) on Tuesday. Fifty buyers ask for the same 30 minutes of Hannah's time: one gets 200 and holds it with a `PENDING` payment, and 49 get 409 or 400. Two hundred ask for a 20-seat webinar: 20 get seats and 180 are told it is sold out or busy.

## 8. Limiters

These shape every run (`lib/rate-limit.ts`, `lib/auth/rate-limit.ts`).

| Limit                  | Budget                                | Effect                                                        |
| ---------------------- | ------------------------------------- | ------------------------------------------------------------- |
| Sign-in                | 30 per 15 minutes per IP              | Supply cookies                                                |
| Availability grid      | 120 per minute per IP                 | Browse reads run at their own rate, `BROWSE_RPM` (default 25) |
| Expert search          | 60 per minute per IP                  | `SEARCH_RPM`, default 50                                      |
| Checkout               | 5 per minute per user                 | Sustained load needs many buyers                              |
| Event changes          | 10 per minute per user                | Caps cancel, reschedule, allocate and cleanup                 |
| Reschedule             | 5 per 10 minutes per booking and user | A short fixture list soon measures 429                        |
| Participant roster     | 30 per minute per user                | Caps the integrity check                                      |
| Cancel unpaid checkout | 10 per minute per user                | Paces cleanup pass 3                                          |

Virtual users share the cookies you supply. With only a few, most answers in a storm are 429 from the checkout limit, the k6 checks still pass and little was measured, so read the rate-limited count. One runner also cannot measure read capacity beyond the per-IP limits.

## 9. Check and clean up

**The integrity check** reads through public routes, so it is limited:

- No endpoint reports capacity. It counts the distinct users on the roster (`GET /api/participants/{webinar,class}/[id]`) and compares that with the instance's or plan's `maxParticipants`, else `EVENT_CAPACITY`.
- Every seat counts, unpaid holds included.
- The public availability route lists only free times, so it cannot prove a double booking.

The check exists because a 2xx is only a claim. The storm's thresholds count winners from the request side, and this check is meant to read what was written (today it cannot, see section 1).

**Cleanup** finds its own rows by time, because checkout returns no appointment id. Every consultation is booked inside one window of 48 half-hours. The workflow pins its start once, to 04:00 UTC the next day, so a run that crosses midnight cleans what it booked. A run by hand must set `WINDOW_START` itself, the same for all three scripts.

| Pass | What it does                                                                | Notes                                                                                                                   |
| ---- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1    | Cancels each buyer's consultations and mentorships that start in the window | Safe to repeat. 6.5 s between cancels, for the 10-a-minute limit                                                        |
| 2    | Releases each buyer's event seat                                            | A started event refuses, and a person must undo that seat                                                               |
| 3    | Drops unpaid holds, when `LEARNER_PROFILE_IDS` is set                       | Previews only: a mock purchase is `SUCCEEDED`, so this route answers 409 for it. Skipping is safe, because holds expire |

Cleanup reads at most five pages of 100 appointments per buyer and cancels at most `CLEANUP_MAX_PER_USER` (40). Reaching either limit reports `NEEDS ATTENTION`: raise the number and run it again.

```bash
k6 run --env BASE_URL=… --env BUYER_COOKIES=… --env WINDOW_START=… \
  --env EVENT_ID=… --env EVENT_TYPE=WEBINAR load-tests/booking/cleanup.js
```

For a class fixture set `EVENT_TYPE=CLASS`, or its seats are not released. `CLEAN` means only that no call failed. It covers the supplied buyers and that window, so look at the fixtures' calendar afterwards.

## 10. Record the result

Post one block per drill on issue #874, with the link to the workflow run. The run summary and artifacts hold most of the figures. The artifacts are kept for 7 days, so download them.

| Target and mode | Expected peak | Plateau | Workflow run |
| --------------- | ------------- | ------- | ------------ |
|                 |               |         |              |

| Path               |   n | p50 | p95 | p99 | max |
| ------------------ | --: | --: | --: | --: | --: |
| checkout           |     |     |     |     |     |
| allocate           |     |     |     |     |     |
| cancel             |     |     |     |     |     |
| reschedule         |     |     |     |     |     |
| reschedule/respond |     |     |     |     |     |
| reads (browse)     |     |     |     |     |     |

| Result                            | Value |
| --------------------------------- | ----- |
| Winners (2xx)                     |       |
| Conflicts (409), and busy         |       |
| Serialization conflicts (`P2034`) |       |
| Sold out                          |       |
| Rate limited (429)                |       |
| Lock unavailable (503)            |       |
| Timeouts (502/504)                |       |
| Other 5xx                         |       |
| Pooler connections at peak        |       |
| Redis lock retries at peak        |       |
| Integrity (`PASS` or `FAIL`)      |       |
| Cleanup (`CLEAN` or not)          |       |
| Thresholds breached               |       |
| Verdict and notes                 |       |

## Where in code

- Workflow: `.github/workflows/load-gate.yml`.
- Harness: `load-tests/booking/scenarios.js`, `verify-integrity.js`, `cleanup.js`, and `lib/` (`config.js`, `metrics.js`, `session.js`, `thresholds.js`, `window.js`).
- Checkout body: `schemas/checkout.ts`, `app/api/checkout/route.ts`.

## Deprecated & Superseded Approaches

- A deploy preview once refused sign-in from its own origin, so the production URL had to be sent. Previews now trust their own.
- The availability read the harness uses was limited to 30 a minute. It is the grid route, at 120.
