# Maintenance window and operations runbooks

Start with the [infrastructure architecture and operating model](../start-here/09-infra-and-maintenance-sre-orientation.md). It explains scheduler ownership, durable obligations, leases, cross-job races, bounded progress, reconciliation, operational health, maintenance recovery and portability. This directory holds the maintenance-window runbooks: the DEGRADED and OFFLINE policy, the checklists before and after a window, webhook behaviour during maintenance, SDK updates and secret rotation. The background-job pages (the generated inventory, the ticker and worker contracts, the runtime research and the monitoring guide) moved to [docs/jobs](../jobs/README.md). GitHub review comments record decisions and evidence; they are not the architecture manual.

## Runtime model

The active platform ticker dispatches the registered bounded jobs; how that works is described in the [jobs index](../jobs/README.md). What this directory adds is the maintenance state that gates them. Postgres `MaintenanceWindow` is the authoritative state, and Redis holds the edge projection that the middleware reads.

| Maintenance state        | Policy                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------ |
| OFF                      | Normal traffic and job admission                                                                       |
| DEGRADED                 | Reads remain available; classified financial mutations/jobs are held                                   |
| OFFLINE                  | Non-exempt traffic and cleanup work are held; explicit webhook, health and admin recovery doors remain |
| Missing/unreadable state | Mutations fail closed; operator bootstrap/recovery is required                                         |

Activation never implicitly cancels bookings. Cancellation requires a separate explicit preview and confirmation. ETA never automatically reopens traffic. The additive schema and persistent edge phase must exist before deploying readers; follow the pre-maintenance rollout prerequisites.

## Reading order

| Reference                                                                               | Purpose                                                                                                                                                                        |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [00 — BetterStack setup](./00-betterstack-setup.md)                                     | Existing incident/status-page integration and operator setup                                                                                                                   |
| [01 — Architecture](./01-architecture.md)                                               | Maintenance state, durable remediation and dependency boundaries                                                                                                               |
| [02 — DEGRADED and OFFLINE](./02-degraded-vs-offline.md)                                | Request and job admission policy                                                                                                                                               |
| [03 — Business risks](./03-business-risks.md)                                           | Domain risks to consider before planned work                                                                                                                                   |
| [04 — Webhooks](./04-webhook-behavior.md)                                               | Recording external truth during maintenance                                                                                                                                    |
| [05 — Before maintenance](./05-pre-maintenance-checklist.md)                            | Schema/edge bootstrap, activation, active-work checks and confirmed remediation                                                                                                |
| [06 — Recovery](./06-post-maintenance-recovery.md)                                      | Explicit reopening, dependency checks and durable recovery                                                                                                                     |
| [07 — SDK updates](./07-sdk-update-guide.md)                                            | Package-specific verification guidance                                                                                                                                         |
| [08 — Further work](./08-future-improvements.md)                                        | Proposals; check current source before treating an item as outstanding                                                                                                         |
| [09 — Secret rotation runbook](./09-secret-rotation-runbook.md)                         | Inventory of every production credential, the pre-launch rotation plan, and the ordered procedures with vendor-cited steps and rollbacks                                       |
| [10 — Incident and breach runbook](./10-incident-and-breach-runbook.md)                 | How bad it is, who acts, the first 15 minutes, and whom we must tell by when                                                                                                   |
| [Remediation schema](./maintenance-remediation-schema.sql)                              | Operator SQL for a fresh environment: five nullable columns, two tables, six indexes and three foreign keys, no backfill; applied only through the approved database procedure |
| [Jobs index](../jobs/README.md)                                                         | The generated job inventory, schedule catalog, ticker and worker contracts, runtime research and monitoring guide                                                              |
| [Job inventory](../jobs/01-cron-jobs-reference.md)                                      | Source-derived roster, schedules, bounds and declared lease policy                                                                                                             |
| [the recording transfer runbook](../stream/30-recordings/06-transfer-worker-runbook.md) | Narrow background adapter, source expiry and activation evidence                                                                                                               |
| [Deployment/failback](../deployment/README.md)                                          | Runtime differences, one active scheduler and standby recovery                                                                                                                 |

Link a worker guide when its implementation is present; keep proposed activation work separate from the current inventory.

## Verification and maintenance of these docs

Keep this index and the architecture guide focused on behavior and invariants. After a job registry or schedule change, regenerate the inventory as described in the [jobs index](../jobs/README.md). A future developer should be able to understand the design without reading historical issues.

Use the repository Vitest configuration, a matching isolated Prisma client when a worktree schema differs, TypeScript, lint and changed-file formatting. Validate the maintenance phases against mocks or a disposable database. Accepted deployed execution and real alert delivery remain separate rollout checks.

The numbered pages here are contiguous from 00. When a page is inserted or removed, renumber the pages after it and update every link in the same commit.

## Deprecated & Superseded Approaches

The job pages formerly numbered 04 and 10 to 18, the schedule catalog, the retention guides and the 2026-10-31 experiment reports lived here and moved to `docs/jobs`; the webhook, checklist, recovery, SDK and future-work pages (05 to 09) and the secret rotation runbook (19) were renumbered to 04 to 09. A `docs/maintenance/1x-*` path is stale. The former index led with historical flaw diagrams, stale workflow counts, fail-open maintenance and an unimplemented target architecture. Those descriptions were easy to mistake for the active system. Current contracts and runbooks take precedence; history belongs in this small footer and source control.
