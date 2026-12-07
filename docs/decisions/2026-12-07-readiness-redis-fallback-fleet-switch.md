# ADR: Liveness and readiness, a Postgres fallback when Redis is down, and an audited fleet switch

- **Status**: Accepted by the owner on 7 December 2026 (tracker issue #3265, section 1, rows "Health", "Redis outage" and "Fleet switch"). Built in pull request #3268.
- **Date**: 2026-12-07
- **Author**: Platform engineering
- **Related**: issue #3257, section 5.3 "3b. Readiness and Redis-outage pull request"; issue #2707 (the earlier combined pull request this replaces in part); issue #3007 (the standalone sale open in DEGRADED).
- **Supersedes**: the fail-closed-everywhere rule for unreadable maintenance state in [DEGRADED and OFFLINE](../maintenance/02-degraded-vs-offline.md) and [the money gate](../finance/70-operations/03-maintenance-gate-and-recovery.md).

## Context

Four facts held on `dev` before this change.

1. **One health route did two jobs.** `GET /api/health` read Postgres, Redis, Stream and the maintenance window, and always answered 200; a broken database showed only as `"status": "degraded"` in the body. The Docker `HEALTHCHECK` in `Dockerfile` and `Dockerfile.prod` probed that same route, so on a container host a database outage would have marked every healthy container unhealthy, while the Better Stack monitor, which reads only the status code, never paged.
2. **A Redis outage stopped every job.** `readMaintenancePhase()` in `lib/maintenance-cron.ts` read only the Upstash key `maintenance:phase`. A Redis error, or an absent key, returned `null`, so `assertNotInMaintenance` refused every `/api/cleanup/*` job with 503 `MAINTENANCE_STATE_UNREADABLE`, including the money recovery sweeps, although the Postgres `MaintenanceWindow` row that Redis mirrors was readable.
3. **A Redis outage stopped every write at the edge.** With the state unreadable and no last good state, `isFailClosedWhenUnreadable()` in `lib/maintenance-edge.ts` answered 503 to every non-exempt write: profile edits, notification reads and the ticker's own job calls alike.
4. **The fleet switch failed open silently, and nothing wrote it.** `otherActivePlatform()` in `netlify/functions/cron-tick.mts` treats an unreadable `ops:active_cron_platform` as "run", which is right, but it left no trace, so a tick that ran through the `paused-prelaunch` pause was invisible. The key itself was set by hand in the Upstash console, with no audit row.

## Decisions

| Area                                 | Before                                                | After                                                                                                                                           | Enforced by                                                                      |
| ------------------------------------ | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Liveness                             | No liveness route; `HEALTHCHECK` probed `/api/health` | `GET /api/health/live` answers 200 `{"status":"ok"}`, `no-store`, with no dependency read; both `HEALTHCHECK` lines probe it                    | `app/api/health/live/route.ts`, `Dockerfile`, `Dockerfile.prod`                  |
| Readiness, Postgres down             | 200, `degraded` in the body                           | **503**, same body, `no-store`                                                                                                                  | `app/api/health/route.ts`                                                        |
| Readiness, Redis down                | 200, `degraded`                                       | 200, `degraded` (unchanged): jobs and the edge fall back without Redis                                                                          | `app/api/health/route.ts`                                                        |
| Readiness, healthy cache             | `public, s-maxage=30, stale-while-revalidate=60`      | `public, s-maxage=30`, never served stale                                                                                                       | `app/api/health/route.ts`                                                        |
| Jobs, Redis unreadable or key absent | Every guarded job refused (503 unreadable)            | The Postgres window decides: no active window runs every job, DEGRADED refuses the financial jobs, OFFLINE refuses all                          | `readMaintenancePhase()` through `getMaintenanceState()` in `lib/maintenance.ts` |
| Jobs, Redis and Postgres unreadable  | Refused (503)                                         | Refused (503 `MAINTENANCE_STATE_UNREADABLE`), unchanged                                                                                         | `assertNotInMaintenance()`                                                       |
| Edge, state unreadable               | Every non-exempt write 503                            | Only the `WRITE_BLOCKED_IN_DEGRADED` money and booking writes, and `GET /api/checkout/verify?sync=true`, answer 503; every other write proceeds | `isFailClosedWhenUnreadable()`                                                   |
| Fleet switch unreadable              | Ran the fleet, silently                               | Runs the fleet, logs one `cron-tick-fleet-switch-unreadable` line with a reason, and the tick summary carries `fleetSwitch: "unreadable"`       | `otherActivePlatform()` in `netlify/functions/cron-tick.mts`                     |
| Setting the fleet switch             | By hand in the Upstash console                        | `POST /api/admin/system-jobs/fleet-switch` with a documented value and a reason, production only, one `OpsActionLog` row                        | `app/api/admin/system-jobs/fleet-switch/route.ts`                                |

### 1. Liveness checks the process; readiness checks dependencies

`/api/health/live` proves only that the Node process answers. It is what a container runtime should restart on. The edge middleware returns it before its own Upstash read, so not even the maintenance mirror sits in front of it. `/api/health` stays the readiness and monitoring route: it answers 503 when the database probe fails, which is the one dependency without which no booking or payment can happen. The Better Stack monitor stays on `/api/health`, so it now pages on a database outage. Its Redis heartbeat read, which doubles as the Redis probe, is cut off after one second and reported as `UNAVAILABLE`, so a stalled Upstash cannot hold either the 200 or the 503 past the monitor's timeout. A maintenance-window read that fails while the database probe passes (a schema fault, not an outage) stays 200 with `degraded`, because the owner's rule names only an unreachable Postgres.

Only a healthy answer is cached, for 30 seconds. `stale-while-revalidate` was removed: during that window a CDN may keep serving the stale 200 while each background revalidation returns a `no-store` 503, so a database outage could hide from the monitor for up to 90 seconds. Now any check made more than 30 seconds after the failure gets the 503; the monitor's 3-minute interval and 1-minute confirmation still decide when it pages. The maintenance page and the error boundary that poll this route read the JSON body whatever the status, so they work unchanged.

### 2. Jobs fall back to Postgres

The `MaintenanceWindow` row is the source of truth that Redis mirrors, so when Redis fails or the key is absent, `readMaintenancePhase()` asks `getMaintenanceState()` for the newest platform window (`organizationId: null`, phase not `OFF`; no row means `OFF`). It reuses that reader rather than adding a second query. The Redis read is cut off after one second, because the shared Upstash client retries with backoff and has no request timeout, so a stalled Redis would otherwise hold the job past the ticker's dispatch deadline before the fallback ran. It refuses (returns `null`, which becomes `MaintenanceUnavailableError` and a 503) only when Postgres cannot answer either. A Redis answer is cached for 60 seconds; a fallback answer is cached for 5 seconds, the same as a failure, so the job path returns to Redis as soon as it recovers.

Worked example: Upstash is down, and an operator opened a DEGRADED window an hour ago. The 10:05 IST tick calls `release-earnings` (on `FINANCIAL_JOB_NAMES`) and `cleanup-auth-tokens` (not on it). Both read the window from Postgres: `release-earnings` answers 503 with `phase: "DEGRADED"`, a planned hold, and `cleanup-auth-tokens` runs. Before this change both answered 503 `MAINTENANCE_STATE_UNREADABLE` and the tick counted both as failed.

### 3. Money and booking writes fail closed at the edge; other writes proceed

The edge middleware cannot read Postgres, so it does not try. When it has no readable state, it refuses exactly the writes that DEGRADED refuses, because those are the writes that must never run inside a maintenance window it cannot see, plus the capture synchronisation `GET /api/checkout/verify?sync=true`. Every other write proceeds. A `/api/cleanup/*` job call passes the edge whenever the state is unreadable, even if the edge still holds a stale OFFLINE from before the failure, because its route reads the Postgres window itself; a readable OFFLINE still holds it at the edge. Example: with Redis down and no last good state, `PATCH /api/user/profile` reaches its route, and `POST /api/checkout` gets 503 `MAINTENANCE_STATE_UNREADABLE` with `Retry-After: 30`. The back-office money doors keep their own check (`assertMoneyDoorsOpen` in `lib/backoffice/maintenance-gate.ts`), which still refuses while the state is unreadable.

### 4. The fleet switch still fails open, and says so

An unreadable switch must never stop production silently, so a tick that cannot read `ops:active_cron_platform` still runs. It now logs `{"event":"cron-tick-fleet-switch-unreadable","reason":...}` with `reason` one of `timeout` (no answer within one second), `http` (with the `status`), `unreadable` (a network error or a reply that does not parse) or `missing-credentials`, and the tick's console line and its Better Stack `cron-tick summary` event carry `fleetSwitch`: `read`, `absent` or `unreadable`. The switch's meaning, the standby ticker, the Postgres tick claim and the 90-second job leases are unchanged.

### 5. The fleet switch has an audited control

`GET /api/admin/system-jobs/fleet-switch` returns the current value and whether the Netlify ticker runs. `POST` takes `{ "platform": "netlify" | "paused-prelaunch", "reason": "<at least 5 characters>" }`, behind the `systemJobs.manage` surface (ADMIN only), like the System Jobs Run door. It refuses with 409 `FLEET_SWITCH_PRODUCTION_ONLY` off the production deploy, because the key is shared by every deploy. Its exact path is maintenance-exempt at the edge, so an operator can pause or resume the fleet during an OFFLINE window; neighbouring paths stay gated. It writes one `OpsActionLog` row (`action: "fleet-switch.set"`, `before.value`, `after.value`) as `REQUESTED` before touching the key, answers 503 `FLEET_SWITCH_AUDIT_UNAVAILABLE` without writing when that row cannot be stored, writes the key through the app's Upstash client, and settles the same row as `SUCCEEDED` or `FAILED`. The values are a `z.enum` of the two documented ones; a future host adds its own name when its ticker adapter exists, because any other value already stands Netlify down. The second-approver proposal flow (`lib/backoffice/ops-proposals.ts`) prices a door in paise against a money threshold; this door moves no money, so, like the maintenance control, it needs one ADMIN, a reason and the audit row.

## Industry basis

- Kubernetes documents the split this follows: "Liveness probes determine when to restart a container", while "Readiness probes determine when a container is ready to accept traffic", and "Incorrect implementation of liveness probes can lead to cascading failures". When an app depends on back-end services, "the liveness probe passes when the app itself is healthy, but the readiness probe additionally checks that each required back-end service is available" ([Liveness, Readiness, and Startup Probes](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/)).
- Docker's `HEALTHCHECK` "tells Docker how to test a container to check that it's still working", and after `--retries` (default 3) consecutive failures the container is `unhealthy` ([Dockerfile reference, HEALTHCHECK](https://docs.docker.com/reference/dockerfile/#healthcheck)). A dependency outage is not a container fault, so the probe must not read a dependency.
- Money paths fail closed and the rest fail open: a write that can move money or confirm a booking during a window nobody can see risks an inconsistency that costs a refund or a reconciliation, while a refused profile edit or housekeeping job only costs availability. This is the same split the repository already draws between fail-closed money leases and fail-open housekeeping leases (`failMode` in `lib/cron/with-cron-lock.ts`).

## Alternatives not chosen

- **Readiness 503 when Redis is down.** Rejected by the owner: jobs and the edge now work without Redis, so paging, or pulling instances from a load balancer, for a Redis-only fault would turn a degraded state into an outage.
- **Keep `stale-while-revalidate` on the healthy answer.** Rejected: it can hide a 503 from the monitor for up to 90 seconds. Dropping the cache altogether was not needed, because the maintenance page polls this route during a window.
- **Let the edge read Postgres.** Rejected: the edge middleware has no database client, and a database read on every request is the cost the Redis mirror exists to avoid.
- **Fail the edge open for every write when the state is unreadable.** Rejected: a checkout could then run inside a DEGRADED window the edge cannot see.
- **Cache a fallback answer for 60 seconds like a Redis answer.** Rejected: the fallback should give way to Redis as soon as it recovers, and a 5-second hold costs at most one indexed query per instance every 5 seconds during the outage.
- **Fail the fleet switch closed.** Rejected by the owner: a Redis outage would then stop the whole fleet silently.
- **A free-text switch value or a delete action.** Rejected: a typo would stop the fleet. Setting `netlify` is equivalent to deleting the key.

## Verification

The drills the owner's 4 December review asked for are automated:

- (a) and (b): `__tests__/maintenance/assert-not-in-maintenance.test.ts`, "drill (a): the Redis mirror is down, Postgres decides" (OFF runs both jobs; DEGRADED refuses the financial one and runs the other; OFFLINE refuses both) and "drill (b): refuses with a 503 when Postgres is unreadable too".
- (c): `__tests__/maintenance/middleware-unreadable-write.test.ts`, "drill (c): the maintenance mirror is unreadable with no last good state".
- (d): `__tests__/maintenance/health-route.test.ts`, "drill (d): liveness answers 200 while readiness answers 503 with the database down".
- (e): `__tests__/maintenance/cron-tick-outcomes.test.ts`, "drill (e): an unreadable fleet switch still runs the tick, logs it and counts it in the summary".
- (f): `__tests__/db/fleet-switch-leases.db.test.ts` on real Postgres: a second host cannot take a lease the first holds, two hosts racing for a free lease run the job once, and two dispatches of one five-minute slot get one tick claim.

### 6. Every money write is on the DEGRADED list, and a test keeps it so

Review found money writes missing from `WRITE_BLOCKED_IN_DEGRADED`, which the narrower edge rule would have opened while the state is unreadable, and which were already open in a readable DEGRADED: `POST /api/digital-products/[productId]/purchase`, `POST /api/digital-products/[productId]/claim`, `POST /api/digital-products/purchases/[purchaseId]/verify` (which can confirm a capture), every write under `/api/consultant/payout-accounts` (create, change, delete, freeze, reverse penny drop), `PATCH /api/organizations/[orgId]/expert-payout-routing` and `PATCH /api/organizations/[orgId]/billing-account` (funding source and credit limit; its admin twin was already on the list). None checks maintenance itself. The owner decided on 7 December to add them to the list, so they are refused in DEGRADED, in OFFLINE and while the phase is unreadable. `__tests__/maintenance/money-write-coverage.test.ts` walks every `app/api` route file that exports `POST`, `PUT`, `PATCH` or `DELETE` under a path naming money and fails unless the write is on the list, is maintenance-exempt (webhooks), or is on an exemption list with a reviewed reason: `POST /api/payments/discounts/validate` (writes nothing), `POST /api/incidents/remedies/[remedyId]/refund-now` (only brings the remedy's due date forward; the settle job that refunds is held), `POST /api/admin/sessions/[occurrenceId]/attendance` (re-reads attendance and returns a verdict; stamps no outcome), `POST /api/dev/mock-webhook` (development only), `PUT /api/organizations/[orgId]/cancellation-policy` (saves terms) and `POST /api/admin/organizations/[orgId]/verify` (releases a sponsor's trust park to READY or PENDING, which pays nobody; kept open by an earlier decision and raised with the owner). One prefix pattern, `/api/organizations/*/billing-account`, now covers the account and the wallet top-ups, invoices and purchase orders under it, as its admin twin does.

Review also found writes whose effect is money but whose path names none: the admin session confirm and overturn (`POST /api/admin/sessions/[occurrenceId]/confirm` and `/outcome`), which can start a refund through `lib/backoffice/session-outcomes.ts`, and the participant incident rebook (`POST /api/incidents/remedies/[remedyId]/rebook`), which replaces a pending refund with a booking and recomputes the earnings hold. They are on the list too. The coverage test therefore checks effects as well as names: a write route that imports a writer module directly (anything under `lib/payments/operations`, `payouts`, `webhooks` or `checkout`, `lib/backoffice/session-outcomes.ts`, `lib/booking/incident-rebook.ts`) must be on the list or exempt with a reason. It looks at direct imports only; following one more hop flags about 37 more routes that reach those modules through shared helpers, which need their own review rather than blanket exemptions.

## Consequences

- The `/api/health` Better Stack monitor pages on a database outage. It does not page on a Redis-only outage; read `redis.status` in the body for that.
- While Redis is down, a tick that ran through `paused-prelaunch` is visible in the logs and in Better Stack (`fleetSwitch: "unreadable"`).
- Operators set the fleet switch through the admin route; the Upstash console stays the break-glass path when the app itself is down, and such a change leaves no audit row.

## Deprecated & Superseded Approaches

- **Every non-exempt write failed closed on unreadable state**, including job calls and profile edits. Replaced by the money-and-booking-only rule above.
- **Jobs refused whenever Redis failed.** Replaced by the Postgres fallback.
- **The `HEALTHCHECK` probed `/api/health`.** Replaced by `/api/health/live`.
- **The fleet switch was set only by hand in the Upstash console.** The admin route is now the normal path.
