# Background jobs

This folder describes the scheduled and background jobs: how they are started, what one run does, what happens to work a run did not finish, and how to tell that a job did not run.

Read [infrastructure and maintenance](../start-here/09-infra-and-maintenance-sre-orientation.md) first for the whole shape, and [how we know a job did not run](../start-here/08-how-we-know-a-job-did-not-run.md) for the detectors.

## Which page to read

| Your question                                                        | Page                                                                   |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Which jobs exist, when does each run, and with what limits?          | [01, job inventory](./01-cron-jobs-reference.md) (generated)           |
| How does a tick decide what to call, and what does each answer mean? | [02, ticker dispatch](./02-cron-and-reconciliation-reference.md)       |
| What does one run do, hold and leave behind?                         | [03, runs and leases](./03-job-machinery-catalog.md)                   |
| What happens to work a run did not finish?                           | [04, worker recovery](./04-worker-recovery.md)                         |
| How does a side effect survive a crash, and what is the queue?       | [05, outboxes and owed work](./05-outboxes-and-owed-work.md)           |
| A job failed or did not run. Who is affected, and what do I do?      | [10, monitoring and failures](./10-monitoring-and-tracing-failures.md) |
| What do the retention and alerting jobs delete or send?              | [Retention and alerting jobs](./housekeeping-bounds.md)                |

Where jobs could run instead is research, not the current design: [06, runtime options](./06-background-job-runtime-options.md), [07, layers and stacks](./07-job-runtime-layer-matrix.md), [08, machinery and portability](./08-job-machinery-and-portability.md), [09, target design (planned)](./09-target-architecture-and-roadmap.md) and the [experiment reports](./experiments/2026-10-31-job-runtime/README.md).

## Next door

- The money jobs: [scheduled money jobs](../finance/70-operations/01-scheduled-jobs.md).
- Maintenance windows, and which jobs each phase holds: [maintenance](../maintenance/README.md).
- The monitors and heartbeats that watch the ticker: [Better Stack setup](../maintenance/00-betterstack-setup.md).
- Recording copies: [the recording worker](../stream/recording-background-worker.md).
- Hosts and failback: [deployment](../deployment/README.md).

## Changing a job or these pages

The inventory is written from the code. After a change to the registry or the schedule, run `npm run cron:reference`; `npm run cron:reference:check` and `__tests__/maintenance/cron-reference.test.ts` fail when the file is stale. Never edit it by hand. The steps for adding a job are in [page 02](./02-cron-and-reconciliation-reference.md#8-adding-or-changing-a-job).

Test a job for overlap with itself, races with other jobs, a second run after the first, a lost lease, a dependency that is down and a backlog larger than one slice. Use mocks or a disposable database. A passing test does not show that the job runs in production, drains its backlog or raises its alert; check those separately.

The numbered pages are contiguous. When a page is added or removed, renumber the pages after it and update every link in the same commit.

## Where in code

- `lib/cron/`: the schedule, the registry, the route wrapper and the lease
- `netlify/functions/`: the ticker and the background functions
- `scripts/maintenance/generate-cron-reference.ts`: the inventory generator

## Deprecated & Superseded Approaches

These pages used to sit in `docs/maintenance`, and the skill for them was named `maintenance`. Both are now `jobs`, so treat a `docs/maintenance/1x-*` path or a `maintenance` skill reference as stale.
