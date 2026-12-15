# ADR: A short Redis fault refuses no payment, and an absent maintenance key is repaired from Postgres

- **Status**: Proposed, for the owner's review in the pull request for finding L4 of issue #3276.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: [the convergence decision](./2026-12-08-maintenance-phase-convergence.md), which this amends in one point; [the readiness decision](./2026-12-07-readiness-redis-fallback-fleet-switch.md); [maintenance architecture](../maintenance/01-architecture.md).

## Context

The edge cannot read Postgres, so it reads the maintenance phase from Redis, and it refuses booking and payment writes when it cannot. That rule stands. But three ordinary faults refused every buyer, and nothing told us:

1. A read that took longer than 500 ms failed, so a Redis in a distant region refused every payment.
2. One failed refresh marked the state unreadable at once, although the isolate had confirmed it seconds before.
3. A Redis with no `maintenance:phase` key (a new one, or one that was flushed) failed every read until something wrote the key.

## Decision

1. **A read waits one second, then retries once for half a second.** A hung Redis costs a request at most 1.5 seconds, once per 15-second cache period per isolate.
2. **The last confirmed state holds for one minute.** In that minute a refresh that gets no answer changes nothing, for money and booking writes too. After it they fail closed, as before, until Redis answers. A refresh that finds the key missing gets no minute (decision 3).
3. **An absent key is never read as OFF.** It stays closed, and it is repaired from the Postgres window. `GET /api/health`, which Better Stack polls every 3 minutes, now reads the phase through `readMaintenancePhase()`, which rewrites the mirror on production.
4. **A refusal alerts.** The first one in an isolate reports `maintenance-edge:fail-closed` to Sentry with its cause, at most once per 15 minutes per isolate.

**Worked example.** At 10:00:00 an isolate confirms OFF. Redis stops answering at 10:00:05. A buyer pays at 10:00:40: the refresh fails, the confirmed OFF is 40 seconds old, and the payment goes through. A buyer pays at 10:01:10: the confirmed state is too old, so the answer is 503 `MAINTENANCE_STATE_UNREADABLE` and one Sentry event is sent. Redis returns at 10:02:00 and payments reopen within 15 seconds.

## Why an absent key is not OFF

The question was whether reading an absent key as "no maintenance" is safe during a real OFFLINE window. It is not. The window is in Postgres and the edge cannot see it. A flush takes the phase and the recorded intent together, so nothing left in Redis says an OFFLINE was in force, and checkout would write to a database that may be in the middle of a migration. The earlier decisions already say so ("never default missing or unreadable state to OFF in the readers"), and this one keeps it.

## Consequences

- An operator who starts maintenance waits 60 seconds, not 15, before touching the database. Every isolate that can reach Redis still enforces the phase in 15 seconds; the minute covers one that cannot.
- A transition cannot commit while Redis is down for everyone, because recording its intent is the last step before the commit. So the one case the minute opens is an isolate that cannot reach Redis while the operator's function can.
- A deploy that is not production never writes the mirror, so a new Redis for previews or development needs its key set once by hand ([checklist](../maintenance/05-pre-maintenance-checklist.md#first-deployment-prerequisites)).

## Alternatives not chosen

- **Read an absent key as OFF.** Rejected above.
- **Ask Postgres through a Node route from the edge, only while the key is absent.** Sound, and it would also cover previews. Rejected for now because the health poll closes the same gap on production with no new route. The convergence decision rejected the wider form of it for cost.
- **A longer grace.** Each extra minute is a minute an isolate cut off from Redis could write during OFFLINE. One minute outlasts a blip and a failover.

## Not verified

The 1-second and 500 ms figures come from the readings in issue #3276 (25 ms from Singapore, about 650 ms from a distant region), not from Netlify's edge against the production Redis.
