# Maintenance gates and health probes

How it works: [maintenance architecture](../../../../docs/maintenance/01-architecture.md), [DEGRADED and OFFLINE](../../../../docs/maintenance/02-degraded-vs-offline.md) and [the money gate](../../../../docs/finance/70-operations/03-maintenance-gate-and-recovery.md).

## Phase reads and writes

- The Postgres window decides; Redis is the edge copy. Cache a good read for `MAINTENANCE_CACHE_MS` only. Add no longer phase cache, second constant or second window query.
- Change state only through `setMaintenanceState()` and write the mirror only through `publishMaintenanceMirror()`. The revision is a counter taken under the `platform-maintenance` lock, and the intent is recorded before commit ([convergence](../../../../docs/decisions/2026-12-08-maintenance-phase-convergence.md)).
- Keep these Redis calls on `maintenanceRedis`, and never log Upstash's error text.
- Open or resolve Better Stack incidents only after the transition commits.
- A cached phase stops nothing already in flight.
- The only blocked read is `GET /api/checkout/verify?sync=true`; keep the plain status poll readable.

## Adding a money or booking write

- Put it on `WRITE_BLOCKED_IN_DEGRADED` (`lib/maintenance-edge.ts`). There is no separate list for an unreadable state: `isFailClosedWhenUnreadable()` stays "not exempt and blocked in DEGRADED".
- `OPEN_IN_DEGRADED` holds the two conduct removals and the two payout brakes, which only hold money. Never add a write that moves money.
- The fleet-switch route is exempt by exact path. Never widen it to a prefix.
- A money effect that the path cannot reveal (it refunds after its commit) is gated in the handler before the commit with `moneyEffectRefusal()` or `assertMoneyEffectMayRun()`, both of which need a current mirror. An ops door does it in the `precheck` of `withOpsAction`, never with a global-client read inside a `tx` door.
- `__tests__/maintenance/money-write-coverage.test.ts` fails on an ungated writer. List a handler-gated route in its `HANDLER_GATED`.
- `middleware.ts` answers `/api/health/live` before the maintenance read and lets `/api/cleanup/*` past an unreadable state, so the route reads Postgres.

## Maintenance controls

- Every change needs a non-empty reason, an ETA-only edit included, and it is the audit and incident text.
- A retry keeps the active window's configuration and repeats OFFLINE setup until its completion stamp exists.
- Recovery checks the database, Redis and chat before it resolves the incident and changes the phase.
- Keep session and channel admission checks and vendor batches sequential and paced, writes on `tx`, and sidecar statements in order. Await inside a loop where the next step depends on the last one or on the time left.
- Selecting OFFLINE never cancels bookings. The ETA only informs: only a successful recovery publishes OFF.
- A first deployment of fail-closed readers needs the [edge bootstrap](../../../../docs/maintenance/05-pre-maintenance-checklist.md#first-deployment-prerequisites) first, run by the release owner. Never overwrite an active window with OFF.
- Bypass cookies are short-lived HMAC tokens. Keep the raw secret out of cookie values.

## Health

Reasons: [readiness decision](../../../../docs/decisions/2026-12-07-readiness-redis-fallback-fleet-switch.md).

- `/api/health/live` reads no dependency and is the only `HEALTHCHECK` target.
- `/api/health` answers 503 only when the database probe fails, caches only a healthy answer and never serves it stale, and cuts its Redis read off after 1 s.
- The fleet switch `POST` writes once, with `SET … GET` through `redisSingleAttempt` (`retries: 0`; the SDK's `retry: false` still resends), and records as `before` the value that write replaced.
