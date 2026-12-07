# ADR: Every instance enforces a published maintenance phase within one 15-second cache period

- **Status**: Accepted for review. Built in the pull request for issue #2770 part B ("OFFLINE convergence"), on top of pull request #3268 (merged), which added the Postgres fallback for jobs and the money gate.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Related**: issue #2770 (finding 1, "Maintenance convergence and the OFFLINE barrier"); tracker issue #3265 (section 1, rows "Redis outage" and "Infra scope"); [maintenance architecture](../maintenance/01-architecture.md); [DEGRADED and OFFLINE](../maintenance/02-degraded-vs-offline.md); [before maintenance](../maintenance/05-pre-maintenance-checklist.md).
- **Supersedes**: the three-minute edge cache and the one-minute job cache described in [the money gate and recovery reference](../finance/70-operations/03-maintenance-gate-and-recovery.md); and, in [the readiness decision](./2026-12-07-readiness-redis-fallback-fleet-switch.md) section 2, the job reader trusting Redis whenever it answers, with Postgres only on a Redis failure.

## Context

The `MaintenanceWindow` row in Postgres is the platform's maintenance state. The admin control (`/api/admin/maintenance`) commits the row and its audit inside one transaction, then copies the phase and its configuration to two Upstash keys, `maintenance:phase` and `maintenance:config`, which the edge middleware reads because it has no database client. On `dev` with #3268 merged and before this change, these caches stood between that commit and the code that enforces it:

| Layer                          | Where                                                                                                                | Worst-case staleness before this change                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Edge isolate memory            | `getMaintenanceState()` in `lib/maintenance-edge.ts`, called by `middleware.ts`                                      | 180 seconds after its last successful read; a failed read was held 30 seconds     |
| The same module in Node memory | the money and booking doors (`lib/backoffice/maintenance-gate.ts`) and the System Jobs run door                      | 180 seconds, the same module and cache                                            |
| Node job memory                | `readMaintenancePhase()` in `lib/maintenance-cron.ts`, called by every cleanup twin through `assertNotInMaintenance` | 60 seconds of a Redis answer; a Postgres fallback or a failure was held 5 seconds |
| Money gate                     | `moneyEffectRefusal()` (`lib/maintenance-money-gate.ts`), the same reader uncached                                   | None while Redis is right; indefinitely while Redis answers with a stale phase    |
| The Redis mirror itself        | `maintenance:phase` and `maintenance:config`, written without an expiry                                              | Unbounded: a publish that failed after the commit was never repeated              |

Two other layers hold the phase but do not enforce it. Next's data cache holds nothing here: the edge reads Upstash with `cache: "no-store"`, the `@upstash/redis` client defaults to `cache: "no-store"`, and Prisma reads are never cached by Next. The CDN caches a healthy `/api/health` answer for 30 seconds, which only delays the maintenance banner and the maintenance page's return to the site.

The writer also invalidated only its own Node cache, wrote the configuration and the phase as two separate Redis commands, and wrote whatever its own transaction had returned, so a slower publisher could overwrite a newer one. The job reader's one-second cut-off was a `Promise.race`, which stopped waiting but left the Upstash read and its retries in flight.

### Worked timeline before this change

An operator publishes OFFLINE at time t0.

- Edge isolate X last read OFF at t0 − 1 s. It serves OFF until t0 + 179 s, so for about three minutes it admits every write, including checkout, and lets every page render. OFFLINE setup itself takes up to about 12 seconds, so X keeps admitting writes for more than two and a half minutes after the control reports that OFFLINE setup succeeded.
- Job instance J last read OFF at t0 − 1 s. Its `assertNotInMaintenance` passes until t0 + 59 s, so a cleanup twin that the ticker calls in that minute runs against a database that may be mid-migration.
- Node instance M serves a support money door through the edge module. It read OFF at t0 − 1 s, so the door stays open until t0 + 179 s.
- If Upstash failed between the configuration write and the phase write, Postgres says OFFLINE while Redis still says OFF. The control answers 503, but until an operator retries, every edge isolate reads OFF indefinitely. The jobs and the money gate read Postgres only while Redis is failing; once Redis answers again, its stale OFF wins for them too, so a refund-after-commit door reopens inside an OFFLINE window.

Lifting is symmetrical: an edge isolate that read OFFLINE just before the operator published OFF keeps showing the maintenance page for up to three minutes.

## Decision

**The bound.** Once a phase is committed to Postgres, every gate that reads it through `readMaintenancePhase()` enforces it within 15 seconds: the cleanup twins and the remediation worker through their 15-second cache, and the money gate at once, because it reads uncached. Every reader of the Redis mirror (the edge middleware, and the back-office doors and System Jobs pre-check that use the edge module in Node) enforces it within 15 seconds of the mirror holding it; a mirror left stale by a failed write holds it only after a republish or a repair, as section 4 explains. On a healthy Redis the control publishes the mirror before it answers, so every instance enforces the new phase within 15 seconds of the operator's successful response. Lifting the phase converges within the same 15 seconds. The constant is `MAINTENANCE_CACHE_MS` in `lib/maintenance-keys.ts`. A request admitted before the change finishes under the old phase; admission is not cancellation.

| Change                                  | Before                                              | After                                                                                                                    | Enforced by                                            |
| --------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| One cache period                        | 180 s at the edge, 60 s in jobs                     | 15 s everywhere; an edge failure is held 15 s too, a Node failure 5 s                                                    | `MAINTENANCE_CACHE_MS`                                 |
| Who decides in Node                     | The Redis mirror                                    | The Postgres window, on every refresh; the mirror answers only when Postgres cannot                                      | `readMaintenancePhase()`                               |
| A mirror that disagrees with the window | Stays wrong until an operator retries               | The next Node phase read rewrites it                                                                                     | `readMaintenancePhase()`, `publishMaintenanceMirror()` |
| How the mirror is written               | Two `SET`s from the writer's own transaction result | One guarded script of the committed window and a revision read under the transition's lock; an older revision is refused | `publishMaintenanceMirror()` in `lib/maintenance.ts`   |
| How the edge reads it                   | Two `GET`s per refresh                              | One `MGET` per refresh                                                                                                   | `readMaintenanceState()` in `lib/maintenance-edge.ts`  |

### 1. One short cache period

Every cache that enforces the phase holds a successful read for 15 seconds. The edge isolate, the Node instances that use the edge module, and the job reader all use the same constant, so the bound is one number. The edge holds a failed read for 15 seconds before it tries Upstash again; the job reader holds a failed read for 5 seconds, as before.

Worked example after the change: X reads OFF at t0 − 1 s. The operator publishes OFFLINE at t0, and the mirror holds OFFLINE at about t0 + 0.2 s. X's cache expires at t0 + 14 s, and the first request after that reads OFFLINE and is refused. J's cache expires at t0 + 14 s as well, and its next job call reads the Postgres window and holds.

### 2. Postgres decides in Node, and Node keeps the mirror honest

On each refresh, `readMaintenancePhase()` reads the Postgres window (through `getMaintenanceState()`, the same query #3268 uses for its fallback) and the Redis mirror in parallel. The mirror is read through `maintenanceRedis` (`lib/redis.ts`), a client that makes one attempt and aborts it after one second with a fresh `AbortSignal` per request, so, unlike the earlier `Promise.race`, nothing stays in flight behind the caller. The window's phase is the answer. When the mirror disagrees with the window, the reader rewrites it through `publishMaintenanceMirror()` before it returns. When Postgres cannot be read, the mirror's phase answers and is held for 5 seconds; when neither can be read, the answer is `null`, which refuses the job with 503 `MAINTENANCE_STATE_UNREADABLE`.

This keeps the owner's decision of 7 December: when Redis is down, jobs and the money gate use the Postgres window. It keeps #3268's 5-second hold for an answer that did not come from Postgres, and its single window query. It goes one step further than #3268's fallback, because a Redis that answers can still be wrong. A publish that failed while Upstash was down leaves Redis holding the old phase after it recovers, and only a reader that also sees Postgres can notice.

The reader compares content: Postgres is the only authority, so "the mirror says what the window says" is the whole condition for leaving it alone. With the phase at OFF, the configuration is ignored, because the edge ignores it too.

### 3. One fenced writer

`publishMaintenanceMirror()` opens a short transaction, takes the same advisory lock as a transition (`pg_advisory_xact_lock(hashtext('platform-maintenance'))`), and reads the committed window together with a revision from the database clock (`clock_timestamp()` in milliseconds). Because transitions commit under the same lock, a copy read later always carries a higher revision and a window at least as new. The transaction then commits, and the Redis write happens outside it, so neither the connection nor the lock waits on Upstash.

The write is one Lua script (`-- maintenance-mirror-publish`) that sets `maintenance:phase`, `maintenance:config` and `maintenance:revision` together only when its revision is higher than the stored one. The revision is a fencing token. The write goes through `maintenanceRedis`, so it is aborted after one second with no retry, but a request already on the wire can still be applied after the abort, after the lock is gone and after a newer publish; the script refuses it. A refused write means a newer copy is already there, so it is not an error. Every mirror write, from the control or from a reader's repair, goes through this function. Off the production deploy it writes nothing, as `setMaintenanceState` already did, because previews and development share the production Redis.

A failed write throws an error that names only the error type. Upstash's error text repeats the failed command, and the configuration in it carries the window's bypass secret, so the raw text never reaches the logs or Sentry.

`setMaintenanceState()` commits the window, then calls `publishMaintenanceMirror()`, then invalidates its own Node cache. If the publish fails, the control still answers 503 "incomplete", the window stays committed, and the operator's retry republishes it.

### 4. A Redis outage during the publish

Worked example: Upstash is down when the operator publishes OFFLINE at t0. The window commits; the mirror write fails; the control answers 503.

- Every Node gate reads the window at its next refresh, so all of them hold OFFLINE by t0 + 15 s.
- The edge cannot read Postgres. Its refresh fails, so it serves its last confirmed state marked `unreadable`, which keeps the money and booking writes on `WRITE_BLOCKED_IN_DEGRADED` closed (the owner's rule for an unreadable edge state). Other writes and pages follow that last confirmed state until the mirror is readable again.
- Upstash recovers at t1, still holding OFF. The first Node phase read on the production deploy after t1 sees OFF in the mirror and OFFLINE in the window and rewrites the mirror. While the edge still believes OFF, the ticker's cleanup calls pass it, and each one reads the phase through `assertNotInMaintenance`, so with the fleet running this happens within one five-minute tick. A System Jobs run or a money-gate check (a support overturn, a moderation ban, the reconcile runner, an incident settle) reaches the same reader, and the operator's retry of the 503 republishes directly; any of them does it sooner.
- Every edge isolate enforces OFFLINE within 15 seconds of that repair.

The edge bound after an outage is therefore "15 seconds after the first Node phase read, or the first republish, that follows Redis recovery". Nothing schedules that read: with the job fleet paused, as before launch, it comes from a System Jobs run, a money-gate check or the operator's retry, and the control's 503 is the prompt to retry.

Lifting is not symmetrical here. If publishing OFF fails, the mirror still says OFFLINE, so the edge refuses the cleanup calls and the System Jobs door before they reach Node, and the back-office doors read the mirror too. Node gates follow the closed window within 15 seconds, but the edge reopens only after **Retry Recovery** (the DELETE control, which is exempt from maintenance) republishes OFF, and then within 15 seconds.

### 5. What each caller receives

| Caller                                                                                                                                                      | Reads                                                          | Converges within                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------- |
| `middleware.ts`                                                                                                                                             | Edge module, Redis mirror only                                 | 15 s after the mirror holds the phase                   |
| `assertMoneyDoorsOpen` and `assertBookingDoorsOpen` (`lib/backoffice/maintenance-gate.ts`)                                                                  | Edge module in Node memory; unreadable Redis refuses           | 15 s after the mirror holds the phase                   |
| System Jobs run door (`app/api/admin/system-jobs/run/route.ts`)                                                                                             | Edge module for its DEGRADED pre-check, then the job gate      | 15 s after the mirror; the job itself 15 s after commit |
| Cleanup twins and the remediation worker (`assertNotInMaintenance`)                                                                                         | `readMaintenancePhase()`: the window, mirror repaired          | 15 s after the commit                                   |
| Money gate (`moneyEffectRefusal`, `assertMoneyEffectMayRun`): support overturn, moderation ban and suspend, Team suspend, reconcile runner, incident settle | `readMaintenancePhase()` uncached: the window, mirror repaired | Immediately after the commit                            |
| Health, admin maintenance and refund-now routes, the meeting action                                                                                         | `getMaintenanceState()`, Postgres directly, uncached           | Immediately                                             |
| Maintenance banner and maintenance page                                                                                                                     | `/api/health` through the CDN                                  | Presentation only: up to the CDN's 30 seconds           |

The two back-office doors and the System Jobs pre-check still read the mirror rather than the window. They converge with the edge, and a mirror left stale by a failed publish is repaired by the job reader. Moving them to the window would change their documented refusal while Redis is unreadable, which #3268 kept; that is a separate change.

## Cost

Each refresh of an edge isolate that is receiving traffic now costs one Upstash command every 15 seconds, against two every 180 seconds before: about four commands a minute per busy isolate instead of two-thirds of one. One isolate busy all month costs about 172,800 commands, about $0.35 at the pay-as-you-go price of $0.20 per 100,000 commands. An idle isolate costs nothing, because it refreshes only when a request arrives. A Node refresh costs one indexed window query and one `MGET` every 15 seconds per instance that runs a guarded job; a publish or repair adds one short transaction and one script call.

## Alternatives not chosen

- **A version stored on the window, which readers compare instead of content.** Rejected: it needs a new column, and readers still have to see Postgres to notice a failed publish. The revision here lives only in Redis, as a fencing token for writers, and comes from the database clock under the lock, so no schema change is needed.
- **Ordering writers by the advisory lock alone, writing Redis inside the transaction.** Rejected: the Upstash client keeps retrying after the deadline, so a write can land after the lock is released; and the transaction would hold its connection and the lock while waiting on Upstash.
- **Writing Redis before the Postgres commit, inside the transaction, so a Redis failure rolls the transition back.** Rejected: an operator could not enter maintenance while Upstash was down, which is when maintenance is often needed; a publish during a Redis outage must still take effect through Postgres.
- **A scheduled repair job that copies the window to Redis every tick.** Rejected: it adds a job, it would be held by its own maintenance gate during OFFLINE, and it would not run while the fleet is paused. The job reader already runs on every tick and sees both stores.
- **Keeping Redis first in Node, as #3268 did, and falling back to Postgres only when Redis fails.** Rejected for this part: a Redis that answers but holds a stale phase is never noticed, so the jobs would return to the wrong phase as soon as Upstash recovered. The fallback query stays the same query; it now runs on every refresh instead of only on a Redis error.
- **Letting the edge read Postgres.** Rejected, as in #3268: the edge middleware has no database client, and a database read per request is the cost the mirror exists to avoid.
- **A cache period of 30 or 60 seconds to save commands.** Rejected: the cost at 15 seconds is cents a month per busy isolate, and an operator waits for the bound before starting schema work, so a shorter bound is worth it.

## Verification

`__tests__/maintenance/phase-convergence.test.ts` loads two edge isolates and two Node instances as separate module copies with their own memory, sharing only an in-memory Postgres window and Redis, and moves the clock:

- "an OFFLINE publish reaches every instance within one cache period": each instance read OFF just before the publish; 15 seconds after it, all four read OFFLINE.
- "lifting maintenance converges within the same period": the reverse, OFFLINE to OFF.
- "a Redis outage during the publish still converges through Postgres": the Node instances read OFFLINE through Postgres within 15 seconds while the edge reports the state unreadable; after Redis recovers holding OFF, the next Node read rewrites it, and 15 seconds later every instance reads OFFLINE.
- "publishes phase and configuration together, and the edge reads them in one command".
- "a mirror write aborted at its deadline that lands late cannot replace a newer publish": a DEGRADED write is aborted for its caller, OFFLINE is published, then the aborted write reaches the store and is refused.
- "a failed mirror write never reports the bypass secret".

Each case failed on `dev` before the change. `__tests__/maintenance/maintenance-redis-client.test.ts` pins the client: no retry, and a fresh abort signal per request. `__tests__/maintenance/assert-not-in-maintenance.test.ts` pins the job reader: the window decides, a disagreeing mirror is rewritten, a matching one is left alone, an aborted Redis read leaves the window to answer, the mirror answers when Postgres cannot, and both failing refuses the job.

## Consequences

- An operator waits 15 seconds after a successful publish before checking enforcement or starting schema work; see [before maintenance](../maintenance/05-pre-maintenance-checklist.md).
- A control request that answers 503 "incomplete" may or may not have committed the window: the same answer covers a failed transition. Reload the admin Maintenance page, which reads the window, to see which phase is committed, and retry the control until it succeeds before relying on the edge.
- A Node phase read writes Redis when the mirror is wrong. It writes only on the production deploy and only what Postgres holds, so it can also restore a missing `maintenance:phase` key from the window.

## Deprecated & Superseded Approaches

- **A 180-second edge cache and a 60-second job cache.** Replaced by one 15-second period.
- **The job reader trusting Redis while it answered.** Replaced by the Postgres window deciding on every refresh.
- **A `Promise.race` cut-off on the job reader's Redis call.** Replaced by `maintenanceRedis`, which aborts the request itself.
- **Two `SET`s from the writer's own transaction result, configuration first.** Replaced by one revision-guarded script of the committed window.
