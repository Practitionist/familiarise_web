# ADR: Every instance enforces a published maintenance phase within one 15-second cache period

- **Status**: Accepted for review. Built in the pull request for issue #2770 part B ("OFFLINE convergence"), on top of pull request #3268 (merged), which added the Postgres fallback for jobs and the money gate.
- **Date**: 2026-12-08
- **Author**: Platform engineering
- **Amended by**: [the Redis blip and absent key decision](./2026-12-11-maintenance-redis-blip-and-absent-key.md): an edge isolate whose refresh fails follows its last confirmed phase for one minute before it fails closed.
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

**The bound.** It holds for refreshes that reach Upstash; during a Redis outage an edge isolate keeps its last confirmed state for up to 15 minutes, marked unreadable, so money and booking writes stay closed but other writes follow that state until Redis answers. Once a phase is committed to Postgres:

- every gate that reads it through `readMaintenancePhase()` enforces it within 15 seconds: the cleanup twins and the remediation worker through their 15-second cache; the money gate and the System Jobs pre-check at once, because they read uncached;
- every reader of the Redis mirror (the edge middleware, and the back-office doors that use the edge module in Node) enforces it within 15 seconds of the mirror holding it. On a healthy Redis the control publishes the mirror before it answers, so that is within 15 seconds of the operator's successful response;
- lifting the phase converges within the same 15 seconds.

Until the mirror is confirmed current, the money and booking writes the edge covers stay closed: a mirror whose published revision is behind a recorded transition is treated as unreadable (section 4). The constant is `MAINTENANCE_CACHE_MS` in `lib/maintenance-keys.ts`. A request admitted before the change finishes under the old phase; admission is not cancellation.

| Change                                         | Before                                              | After                                                                                             | Enforced by                                            |
| ---------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| One cache period                               | 180 s at the edge, 60 s in jobs                     | 15 s everywhere; an edge failure is held 15 s too, a Node failure 5 s                             | `MAINTENANCE_CACHE_MS`                                 |
| Who decides in Node                            | The Redis mirror                                    | The Postgres window, on every refresh; the mirror answers only when Postgres cannot               | `readMaintenancePhase()`                               |
| A mirror that disagrees with the window        | Stays wrong until an operator retries               | The next Node phase read rewrites it                                                              | `readMaintenancePhase()`, `publishMaintenanceMirror()` |
| A transition the mirror has not caught up with | Invisible to the edge                               | A recorded intent ahead of the published revision; the edge keeps money and booking writes closed | `maintenance:intent`, `mirrorBehindIntent()`           |
| Revisions                                      | None                                                | A counter above every revision Postgres or Redis holds, stored in its audit row                   | `setMaintenanceState()`                                |
| How the mirror is written                      | Two `SET`s from the writer's own transaction result | One script of the committed window and its revision; a revision below the stored one is refused   | `publishMaintenanceMirror()` in `lib/maintenance.ts`   |
| How the edge reads it                          | Two `GET`s per refresh                              | One `MGET` of phase, config, revision and intent                                                  | `readMaintenanceState()` in `lib/maintenance-edge.ts`  |
| Money writes after commit                      | The phase, Redis first                              | The window must read OFF **and** the mirror must be readable and current                          | `moneyEffectRefusal()`                                 |
| System Jobs pre-check                          | The edge module's cached mirror                     | The window, uncached, before any run request is stored                                            | `app/api/admin/system-jobs/run/route.ts`               |

### 1. One short cache period

Every cache that enforces the phase holds a successful read for 15 seconds. The edge isolate, the Node instances that use the edge module, and the job reader all use the same constant, so the bound is one number. The edge holds a failed read for 15 seconds before it tries Upstash again; the job reader holds a failed read for 5 seconds, as before.

Worked example after the change: X reads OFF at t0 − 1 s. The operator publishes OFFLINE at t0, and the mirror holds OFFLINE at about t0 + 0.2 s. X's cache expires at t0 + 14 s, and the first request after that reads OFFLINE and is refused. J's cache expires at t0 + 14 s as well, and its next job call reads the Postgres window and holds.

### 2. Postgres decides in Node, and Node keeps the mirror honest

On each refresh, `readMaintenancePhase()` reads the Postgres window (through `getMaintenanceState()`, the same query #3268 uses for its fallback) and the Redis mirror in parallel. The mirror is read through `maintenanceRedis` (`lib/redis.ts`), a client that makes one attempt and aborts it after one second with a fresh `AbortSignal` per request, so, unlike the earlier `Promise.race`, the caller stops waiting. The reader's mirror read makes one more attempt after a failure, because a fresh instance's first connection can outlast the first second; the caller waits at most two seconds, and a mirror that fails both attempts is reported once. The writes are never retried. A request already sent can still be applied by Upstash after the abort; for a read that is harmless, and for a write the revision fence in section 3 refuses it. The window's phase is the answer. When the mirror disagrees with the window, or is behind its recorded intent, the reader republishes it through `publishMaintenanceMirror()` before it returns; a failed repair is reported, never thrown. The repair reads the window again under the lock, and that second snapshot is the answer: a transition that commits while the read is in flight leaves the first window read older than the mirror the repair just confirmed, and the money gate must not pair a current mirror with that older phase. The repair also takes the mirror's currency from the publish script itself, not from the intent it read before the repair: a transition can record a newer intent after the repair's snapshot, commit, and fail its own publish. Worked example: the repair snapshots OFF at revision 5; OFFLINE then records intent 6, commits, and fails to publish; the repair's script still writes OFF at revision 5, sees intent 6 and reports the mirror behind, so the money gate refuses. When Postgres cannot be read, the mirror's phase answers and is held for 5 seconds; when neither can be read, the answer is `null`, which refuses the job with 503 `MAINTENANCE_STATE_UNREADABLE`.

This keeps the owner's decision of 7 December: when Redis is down, jobs use the Postgres window, and they keep #3268's 5-second hold and single window query. Money writes are stricter (section 6).

### 3. Revisions, intents and one fenced writer

Each transition takes a revision under the `platform-maintenance` advisory lock: one more than the highest of the `revision` in the `maintenance.transition` audit rows (`OpsActionLog`), the mirror's published revision and its intent, and writes it into that transition's own audit row. It is a counter, not a clock, so two transitions in the same millisecond, or across a clock that steps backward, still get strictly increasing revisions. Ending a window that Postgres already shows ended takes a revision too, so it can republish OFF over a mirror left ahead. No schema change is needed.

The high-water mark survives in two places. Audit retention (`scripts/cleanup/prune-audit-logs.ts`) deletes console actions after two years but always keeps the newest `maintenance.transition` row, so the revision a repair republishes never falls back to 0. Reading Redis as well covers a database restore, which can drop the newest audit rows while Redis keeps what they published. Worked example: the last transition, revision 7, published OFF; a restore takes the audit table back to revision 5. The next OFFLINE takes revision 8, not 6, so the publish script accepts it. Without the Redis read it would take 6, the script would refuse it as older than 7, and the edge would keep reading OFF.

As the last step before its commit, still under the lock, the transition records its revision as the mirror's **intent** (`maintenance:intent`, through a script that only raises it). If Redis cannot record the intent, the transaction rolls back and the control answers 503: nothing is committed, so Postgres and the mirror cannot diverge in a way the edge cannot see.

After the commit, `publishMaintenanceMirror()` reads the committed window and the newest revision under the same lock, then runs one Lua script (`-- maintenance-mirror-publish`) outside the transaction. The script sets phase, configuration and `maintenance:revision` together unless the stored revision is higher: a lower one is refused, and an equal one is the same transition's content, which lets a repair restore a key that went missing. In the same atomic step it reads `maintenance:intent` and answers 0 (refused), 1 (applied, no newer intent) or 2 (applied, a newer intent is recorded); only 1 counts as current, for the money gate and for the control. The write goes through `maintenanceRedis`, so it is aborted after one second with no retry. A request already on the wire can still be applied after the abort, after the lock is gone and after a newer publish; the script refuses it. A refused write means a newer transition is already there. Every mirror write, from the control or from a reader's repair, goes through this function. The control checks the script's answer: a refused publish, like a failed one, throws `MaintenancePublishError`, which means the window committed but the mirror does not hold it, and the control answers 503 rather than success. Off the production deploy it writes nothing, because previews and development share the production Redis. A failed intent or write throws an error that names only the error type: Upstash's error text repeats the command, and the configuration carries the bypass secret.

### 4. When Redis fails

- **Redis is down when the operator publishes.** The intent cannot be recorded, so the transition rolls back and the control answers 503. During the outage the edge already treats the state as unreadable and keeps the money and booking writes closed; jobs follow the unchanged window. Retry once Redis answers.
- **The mirror write fails after the commit.** Worked example: the operator publishes OFFLINE at t0; the intent (revision 7) is recorded and the window commits; the mirror write fails; the control answers 503. Redis answers again holding OFF at revision 6.
  - Every Node gate reads OFFLINE from the window within 15 seconds.
  - Every edge isolate reads OFF with revision 6 behind intent 7, so it treats the state as unreadable and keeps money and booking writes closed. It does so with edge traffic alone, and for as long as the mirror stays behind. Other writes and pages follow the shown phase, as the owner's rule for an unreadable edge state allows.
  - The exit is a confirmed publish: the operator's retry of the control (for OFF, **Retry Recovery**), or any Node phase read on the production deploy (a guarded job call, a System Jobs run, a money-gate check), which republishes revision 7. Every edge isolate then enforces OFFLINE within 15 seconds.
- **A failed OFF publish.** The mirror still says OFFLINE behind its intent, so the edge keeps refusing the calls that would repair it. **Retry Recovery** (the DELETE control, exempt from maintenance) is the exit, and the edge reopens within 15 seconds of its successful publish.
- **The transaction fails, or the process dies, after the intent is recorded.** The intent is ahead of every committed revision, and a repair cannot clear it: lowering the intent outside the lock could erase a newer transition's intent. The next transition takes a revision above the stranded intent, so its publish catches the mirror up. Until then the edge keeps money and booking writes closed. The control's 503 is the prompt to retry, and a Node read that cannot catch the mirror up reports `maintenance-cron:mirror-behind-intent` to Sentry, throttled, so a person learns of it even if the request died.

### 5. The Better Stack incident follows the committed window

The control opens the OFFLINE incident and resolves it only after the transition commits. Starting OFFLINE (or moving DEGRADED to OFFLINE) commits the window, then opens the incident and records its id on that window with a compare-and-set (`betterstackIncidentId` still null). Lifting OFFLINE, to OFF or to DEGRADED, resolves the incident after the commit. A rollback (for example, Redis cannot record the intent) changes no incident, so an OFFLINE start that rolls back leaves no incident with no window to close it, and a lift that rolls back leaves the incident open beside the OFFLINE window. A commit whose publish failed still opens or resolves it, because the window really changed.

One gap is accepted: a process that dies between the commit and the Better Stack call loses that open or resolve, because nothing records the pending call. The owner accepted it on 8 December: transitions are rare and operator-driven, and the runbooks ([before maintenance](../maintenance/05-pre-maintenance-checklist.md) step 7, [recovery](../maintenance/06-post-maintenance-recovery.md) step 4) have the operator confirm the incident matches the window and fix it by hand. A durable obligation written in the transition's transaction and retried after commit was considered and not built: it needs a schema change or a new job for a failure the operator sees at once.

The control's two 503 answers say which happened. `MAINTENANCE_PUBLISH_PENDING` means the change is saved and only the publish is missing: retry the same action. The plain "Maintenance change is incomplete" answer means nothing committed, or a later setup step failed: reload the page, which reads the window, and retry.

The mirror's configuration carries only what the edge reads (reason, estimated end and bypass secret), not the incident id, so recording the id after the commit does not make Node readers rewrite the mirror.

### 6. What each caller receives

| Caller                                                                                                                                                      | Reads                                                                                                                               | Converges within                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `middleware.ts`                                                                                                                                             | Edge module: the mirror; behind its intent counts as unreadable                                                                     | 15 s after the mirror holds the phase                           |
| `assertMoneyDoorsOpen` and `assertBookingDoorsOpen` (`lib/backoffice/maintenance-gate.ts`)                                                                  | Edge module in Node; unreadable or behind refuses                                                                                   | 15 s after the mirror                                           |
| System Jobs run door (`app/api/admin/system-jobs/run/route.ts`)                                                                                             | `readMaintenancePhase()` uncached before storing a run request; unreadable refuses                                                  | At once after the commit                                        |
| Cleanup twins and the remediation worker (`assertNotInMaintenance`)                                                                                         | `readMaintenancePhase()`: the window, mirror repaired                                                                               | 15 s after the commit                                           |
| Money gate (`moneyEffectRefusal`, `assertMoneyEffectMayRun`): support overturn, moderation ban and suspend, Team suspend, reconcile runner, incident settle | `readMaintenancePhase()` uncached with `requireCurrentMirror`: the window must read OFF and the mirror must be readable and current | At once after the commit; refuses while Redis is down or behind |
| Health, admin maintenance and refund-now routes, the meeting action                                                                                         | `getMaintenanceState()`, Postgres directly, uncached                                                                                | At once                                                         |
| Maintenance banner and maintenance page                                                                                                                     | `/api/health` through the CDN                                                                                                       | Presentation only: up to the CDN's 30 seconds                   |

The money gate refuses while Redis is unreadable even when the window reads OFF, matching the edge's rule for money writes; the jobs keep their Postgres fallback. The two back-office doors still read the mirror rather than the window; they already refuse while it is unreadable or behind, so they cannot open early.

## Cost

Each refresh of an edge isolate that is receiving traffic costs one Upstash command every 15 seconds, against two every 180 seconds before: about four commands a minute per busy isolate instead of two-thirds of one. One isolate busy all month costs about 172,800 commands, about $0.35 at the pay-as-you-go price of $0.20 per 100,000 commands. An idle isolate costs nothing, because it refreshes only when a request arrives. A Node refresh costs one indexed window query and one `MGET`. A transition adds one intent script; a publish or repair adds one short transaction (reading the window and the maintenance audit rows) and one script call.

## Alternatives not chosen

- **Let a transition commit when the intent cannot be recorded.** Rejected: after Redis recovered, the edge would read the old phase with nothing marking it stale, and admit checkout inside an OFFLINE window for as long as no Node read happened.
- **A durable incident obligation, written in the transition's transaction and retried after commit.** Rejected by the owner: a schema change or a new job for a rare, operator-driven step that the runbooks check by hand (section 5).
- **Let the edge confirm the phase from Postgres through a Node route.** Sound, but it adds a function invocation and a round trip to every covered write or every refresh, which costs Netlify invocations and checkout latency for a failure the intent already makes visible.
- **A revision from the database clock.** Rejected: two transitions in the same millisecond tie, and a clock that steps backward lets an older phase win. The counter cannot do either.
- **A version column on the window.** Rejected: a schema change, when the audit row each transition already writes can carry the counter.
- **Ordering writers by the advisory lock alone.** Rejected: a write can reach Upstash after the lock is released.
- **A scheduled repair job that copies the window to Redis every tick.** Rejected: it adds a job, it would be held by its own maintenance gate during OFFLINE, and it would not run while the fleet is paused.
- **Keeping Redis first in Node, as #3268 did.** Rejected: a Redis that answers but holds a stale phase is never noticed.
- **Letting the edge read Postgres.** Rejected, as in #3268: the edge middleware has no database client.
- **A cache period of 30 or 60 seconds to save commands.** Rejected: the cost at 15 seconds is cents a month per busy isolate.

## Verification

`__tests__/maintenance/phase-convergence.vt.test.ts` loads two edge isolates and two Node instances as separate module copies with their own memory, sharing only an in-memory Postgres (which rolls a failed transaction back) and Redis, and moves the clock:

- "an OFFLINE publish reaches every instance within one cache period".
- "lifting maintenance converges within the same period".
- "a Redis outage when the operator publishes refuses the transition, so window and mirror never disagree".
- "a mirror write that fails after the commit keeps money and booking writes closed at the edge until a confirmed publish, with edge traffic alone": only edge isolates read, at 15 seconds, 45 seconds and 10 minutes, and stay closed; the operator's retry then publishes and both enforce OFFLINE within 15 seconds.
- "revisions strictly increase when the clock repeats or goes backward".
- "a Node read restores a mirror key that went missing, at the same revision".
- "publishes phase and configuration together, and the edge reads them in one command".
- "a mirror write aborted at its deadline that lands late cannot replace a newer publish".
- "a failed mirror write never reports the bypass secret".
- "a transition after audit retention removed every revisioned row still publishes above the mirror's revision".
- "a publish Redis refuses as older than its stored revision fails the transition, which stays committed".
- "ending a window Postgres already shows ended republishes OFF above the revision and intent Redis holds".
- "the money gate answers from the snapshot its mirror repair published, not an older window read": a transition commits between the gate's window read and its mirror read.
- "a repair that publishes after a newer transition recorded its intent does not let the money gate through": OFFLINE records intent 6, commits and fails to publish between the repair's snapshot and its script.

Each case failed before its fix.

- `__tests__/maintenance/safe-maintenance-control.test.ts` pins the incident: no incident on a rolled-back start, the incident opened after the commit and recorded on the window when the publish failed, no resolve on a rolled-back lift (to OFF or to DEGRADED), and a resolve when OFF committed but its publish failed.
- `__tests__/maintenance/housekeeping-bounds.test.ts` pins the prune keeping the newest maintenance transition.

- `__tests__/maintenance/money-gate-uncertain.test.ts` pins the money gate: it refuses while Redis is down although Postgres reads OFF (the jobs still run), refuses while the mirror is behind its intent, and allows when both agree.
- `__tests__/maintenance/recording-admin-dispatch.test.ts` pins the System Jobs pre-check: OFFLINE in the window refuses a deferred payout run before any request is stored, even with the edge's last good phase OFF, and an unreadable phase refuses too.
- `__tests__/maintenance/assert-not-in-maintenance.test.ts` pins the job reader.
- `__tests__/maintenance/maintenance-redis-client.vt.test.ts` pins the client: no retry, and a fresh abort signal per request.

The Lua scripts run on Upstash; the tests emulate their semantics.

## Consequences

- An operator waits 15 seconds after a successful publish before checking enforcement or starting schema work; see [before maintenance](../maintenance/05-pre-maintenance-checklist.md).
- Maintenance cannot be started or ended while Redis is down: the control answers 503 and commits nothing. During the outage the edge already keeps money and booking writes closed and jobs follow the window.
- A 503 `MAINTENANCE_PUBLISH_PENDING` means the window committed and only the publish is missing; any other 503 "incomplete" committed nothing, or failed in a setup step after the commit. Reload the admin Maintenance page, which reads the window, and retry the control until it succeeds; until then the edge keeps money and booking writes closed.
- Audit retention keeps the newest maintenance transition row past its two-year window.
- A process that dies between a committed transition and its Better Stack call leaves the incident out of step with the window; the operator checks it after every start and end and fixes it by hand.
- A Node phase read writes Redis when the mirror is wrong or behind. It writes only on the production deploy and only what Postgres holds, so it can also restore a missing `maintenance:phase` key from the window.

## Deprecated & Superseded Approaches

- **A 180-second edge cache and a 60-second job cache.** Replaced by one 15-second period.
- **The job reader trusting Redis while it answered.** Replaced by the Postgres window deciding on every refresh.
- **A `Promise.race` cut-off on the job reader's Redis call.** Replaced by `maintenanceRedis`, which aborts the request itself.
- **Two `SET`s from the writer's own transaction result, configuration first.** Replaced by a recorded intent, a counter revision and one fenced script of the committed window.
- **A revision counted from the audit rows alone, and a setter that ignored a refused publish.** Replaced by a counter above Postgres and Redis, the newest transition row kept past retention, and `MaintenancePublishError`.
- **Judging a repair current against the intent read before it.** Replaced by the publish script reporting currency against the intent at the moment it writes.
- **Opening the OFFLINE incident before the transition, and resolving it before the lift.** Replaced by incident changes after the commit.
