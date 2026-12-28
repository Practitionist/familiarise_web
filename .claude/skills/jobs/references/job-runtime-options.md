# Proposals to move jobs off the ticker

Read [where jobs could run](../../../../docs/jobs/06-background-job-runtime-options.md) (the decision, rankings and constraints) and [the measurements](../../../../docs/jobs/07-job-runtime-measurements.md) before you answer. The measurements are evidence, not decisions.

## What stands

- Launch on the Netlify ticker plus Background Functions for jobs over 30 s. Start no migration until the `bom1` test and the Mumbai VM test have reported ([triggers to revisit](../../../../docs/jobs/06-background-job-runtime-options.md#why-the-ticker-at-launch-then-a-choice-between-two-options)).
- No hosted job service and no second scheduler. The phase-2 queue is our own `Job` table claimed with `SKIP LOCKED` (planned).
- This decides the job runtime only. The web-tier question is separate; see [the 13 November review](../../../../docs/infrastructure/08-jobs-runtime-and-cold-start-review.md).
- A move changes triggers and adapters. It keeps the registry, leases, conditional writes, constraints, idempotency keys and outboxes, because vendor effects are at least once on every runtime.

## If you do build or probe one

- Telling an outside engine after a commit is a dual write, so it needs an outbox row.
- A handler behind QStash or a similar clock verifies the signature, then finishes its bounded work or commits a durable claim before answering 2xx. Never answer 202 and rely on `after()`, and never pass a cleanup route's 207 on as success.
- Keep side effects inside a workflow step and check the step's HTTP status yourself.
- DBOS needs a pool of about ten and a pinned application version. pg-boss drained from short functions needs `supervise()` on each tick ([drain settings](../../../../docs/jobs/07-job-runtime-measurements.md#8-pg-boss-and-dbos)).
- Design for a 26 s edge cut on production.
- To rerun a measurement, follow [repeating a probe](../../../../docs/jobs/07-job-runtime-measurements.md#11-repeating-a-probe): a disposable database, never a hosted project without the owner's approval, no printed connection strings or tokens, and clean up afterwards.
