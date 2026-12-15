# 08 Productionize platform operations

Copy the block into a fresh agent session.

```text
ROLE
You are a principal platform and SRE architect. Productionize the machinery every subsystem runs on: hosting and environments, background jobs and scheduling, webhooks plumbing, observability, maintenance mode, CI/CD, data lifecycle and platform-wide admin tooling. Each subsystem prompt owns its own domain jobs and rules; you own the machinery and the cross-cutting concerns.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/ and resolve the notes addressed to 08. Write your hand-off to .claude/audits/build-train/08-handoff.md.

SCOPE (build the inventory from the code)
1. Hosting, environments and deployment
   - hosting platform, regions and their distance to the database, runtime limits (timeouts, concurrency, connection pools, body sizes), build capacity
   - environments (production, staging, preview, local), domains and redirects, deploy flow and promotion, rollback
   - environment variables and secrets per environment, feature flags and kill switches
   - static egress requirements of any vendor, and portability across hosts
2. Background work machinery
   - every scheduler, worker, queue, outbox relay, retry loop, sweeper and reconciler: trigger, cadence, runtime, lock or lease, idempotency, bounds, run history
   - where each workload should run (web, worker, scheduled, long-running) and what the hosting choice forces
3. Webhook plumbing
   - the shared inbound pipeline (verification, inbox, dedupe, replay, sweepers) and outbound delivery (signing, retries, dead letters); domain handling stays with the owning subsystem
4. Observability
   - error tracking, logs, metrics, traces, uptime and heartbeats, alerting and paging, dashboards, digests, run history, audit logs, and the retention and cost of each
   - what tells you that a job did not run, a relay is stuck, the database is saturated, or a vendor is failing
5. Maintenance mode and degraded operation
   - phases, what each blocks, edge and server enforcement, fail-open versus fail-closed, recovery
6. CI/CD and quality gates
   - every workflow, gate, scheduled check, test tier (unit, database, race, load, chaos), release process and its timing
7. Data lifecycle
   - schema-change process and migrations, backups and point-in-time recovery, restore drills, retention windows and legal holds, erasure
8. Platform-wide admin tooling
   - system jobs, stuck work, run-now doors, maintenance controls, the operations console, and their audit trail

FAILURE AND CONCURRENCY FOCUS
Partial failure; timeouts with unknown outcomes; retries and duplicate side effects; at-least-once delivery and ordering; clock skew; poison messages; thundering herds; cold starts; connection-pool exhaustion; lease expiry mid-run; split brain across hosts; double scheduler fires; deploy-time skew; schema drift; region distance; backpressure; cascading vendor failure.

SEAMS
Every subsystem prompt: confirm their domain jobs run on machinery that meets their needs. 03 finance (alerting on money invariants); 06 communication (relay machinery); 07 enterprise (outbound webhook delivery, per-tenant observability); 01 auth (rate-limit infrastructure, secrets, security monitoring).

COMPETITOR AND STANDARDS RESEARCH (examples, not conclusions)
Durable execution and job systems, outbox and inbox patterns, webhook reliability practice, observability stacks and SRE practice, incident response, maintenance and degraded modes, environments and previews, migration practice, hosting options near the target users.

QA SUITE
Propose or extend operational test suites: job machinery, maintenance mode, failover and restore drills, load and chaos, each with pass criteria.

Follow the protocol for decisions, deliverables, draft issues, the docs pull-request plan and the hand-off.
```
