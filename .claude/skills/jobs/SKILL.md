---
name: jobs
description: Background jobs and their runtime plumbing for this Next.js-on-Netlify repo — the state-as-outbox cron architecture and the five-minute Netlify scheduled ticker, every job's CRON_SECRET-gated HTTP twin under app/api/cleanup/*, Netlify environment-variable sync, how App Router routes render/cache/revalidate on Netlify, keeping the Prisma seed suite in sync with the schema, and serverless-only failure modes (react-pdf two-React clash, the PG_POOL_MAX=1 deadlock, after() as best-effort, CodeRabbit mechanics, strict-protection PR trains). Use when the user says "cron", "scheduled job", "Netlify env", "ISR", "revalidate", "seed data", "500 only on the deployed build", "maintenance mode", "DEGRADED", "OFFLINE", "maintenance state unreadable", "health check", "fleet switch", or is touching netlify/functions/, app/api/cleanup/, app/api/health/, jobs/, lib/cron/, lib/maintenance*.ts, or prisma/seed.ts.
---

# Jobs

Use this skill for scheduled and background jobs, the health probes and the maintenance gates, and for the deployment chores listed in the table at the end. These are orders. How the parts work, and why, is in [the jobs docs](../../../docs/jobs/README.md). Read [`lib/cron/AGENTS.md`](../../../lib/cron/AGENTS.md) before editing under `lib/cron/`, `app/api/cleanup/`, `app/api/admin/system-jobs/` or `netlify/functions/`.

## Rules

### One job, one implementation, one scheduler

- **Register one implementation in `lib/cron/cleanup-registry.ts`.** Never add a route file, a `scripts/` or `jobs/` wrapper, or a workflow for it: wrappers drift, and a job with no ticker target runs nowhere.
- **Add no second scheduler**, no GitHub Actions schedule for a registry job, no QStash and no hosted job engine. Two clocks can run one job twice.
- **Keep `netlify.toml` and `netlify/functions/cron-tick.mts`.** Netlify is the standby for failback.
- **Put cadence, offset, window, row limit, timeout and background target in `lib/cron/schedule.ts`.** The registry has no such fields. The schedule imports no worker, database or environment code, because health checks and the inventory generator read it.
- **Never hand-list a freshness budget.** It is derived from the schedule for every target. A new job needs no hand run after its release: it is `pending` for one budget, then pages if it never ran.
- **Run operational work on the ticker** (captures, refunds, payouts, billing, delivery, recording copies, retention, compliance deadlines). Actions is for code checks, security scans, drift checks and load or race tests started by hand. Delete an old schedule only after its bounded replacement is seen to make progress. Never schedule a load test against the shared database.
- **Write a reconciler only across a vendor boundary** or for a recomputable cache. Postgres constraints already refuse the rest.
- **Name an outbox `<Thing>Outbox` and its drainer `drain-<thing>-outbox`**, use `OutboxStatus`, and take status sets from `lib/outbox/status.ts`. Read [outboxes and owed work](../../../docs/jobs/05-outboxes-and-owed-work.md) before changing a status, a claim, a settle or a status partial index.

### Leases, replay and failure

- **Lock with `withCronLock`** (a Postgres lease). Add no Redis lock: the lease is already the exclusion.
- **Make a money job `failMode: "closed"`** and list it in `FINANCIAL_JOB_NAMES`. An unlocked double run of money code is worse than a missed one. Use `open` only where a double run is harmless. `sweep-stuck-webhook-events`, `reconcile-orphaned-confirmations`, `sweep-orphaned-topup-captures` and `abandoned-org-top-ups` move money and are left off the list on purpose, because they only re-drive what DEGRADED already lets through ([money gate](../../../docs/finance/70-operations/03-maintenance-gate-and-recovery.md#who-enforces-it)): do not add them.
- **A money or recovery job takes the lease signal** (`({ signal }) => core(signal)`) and checks it, or `untilAborted()`, before each row and vendor call. A lost lease cancels nothing already sent.
- **Assume replay and overlap.** Different jobs touch the same rows, and the fleet switch fails open. Use compare-and-swap status writes, stage owed work in the same transaction through `tx`, and give vendors an idempotency key.
- **Bound every run for every caller:** `parseLimitParamOrDefault()`, a bound inside the job, a start deadline (`lib/cron/run-deadline.ts`) and a saved cursor. Move unchanged or failed rows to the back so they cannot starve the rest.
- **A retention delete is bounded for every caller, and its final write repeats the eligibility condition**, so a requeued row survives.
- **The ticker answers 200 when a target fails.** A 5xx makes Netlify run every due target again.
- **`hasMore` means continuation, not failure**, and a successful run does not prove the backlog drained.
- **Report failures once a run**, never once a row (`createRunFailureReporter()`, `reportStandingFinding()`), because all errors share one Sentry quota.
- **Never answer 202 for a deferred admin run before its `AdminRunRequest` row commits**, or a lost instance loses the run.
- **Write what identifies a run when it starts** (the tick, the trigger, the deployment), not when it ends: a run that dies is the one you will look for.
- **A 200, a 202, a heartbeat or an expired lease proves neither completion nor cancellation.** Check the run row and the business row.

### Maintenance gates

- **A new money or booking write goes on `WRITE_BLOCKED_IN_DEGRADED`.** A refund that runs after the commit is gated before it with `moneyEffectRefusal()` or `assertMoneyEffectMayRun()`. Never add a money write to `OPEN_IN_DEGRADED`.
- **Change maintenance state only through `setMaintenanceState()` and write the Redis mirror only through `publishMaintenanceMirror()`.** Never log Upstash error text.

### Production state

- **Off production jobs refuse** (`jobsMayRunHere()`). Gate any new write to state that another deploy would flip with `mayWriteProductionState(key)`. Rate-limit keys, slot locks and payout mutexes stay shared on purpose.
- **Set the fleet switch only through `POST /api/admin/system-jobs/fleet-switch`** (audited), or Upstash when the app is down. Read its state, never assume it.
- **Never test a money, retention or alerting job by running it against the shared database.** Use mocks or a disposable one.
- **Never retrieve `CRON_SECRET` or paste it anywhere.** Rotate it by [the runbook](../../../docs/maintenance/09-secret-rotation-runbook.md#7-cron_secret). Run a job by hand only for what the owner asked.
- **Netlify variables:** `.env` holds non-production values; never print a value; report and wait for approval before a change; pass `--context production`.
- **A new log-like table gets a retention window and a prune** inside `prune-audit-logs` (audit) or `prune-system-job-executions` (everything else), not a new ticker target.

## Add or change a job

1. Read [adding or changing a job](../../../docs/jobs/02-cron-and-reconciliation-reference.md#8-adding-or-changing-a-job) and the job's row in [worker recovery](../../../docs/jobs/04-worker-recovery.md#job-by-job). For a changed job, also read its section in [recovery rules](references/recovery-rules.md).
2. Write one job function that takes its lease with `withCronLock()` under the name `jobNameFor()` gives.
3. Register it in `CLEANUP_JOB_BUILDERS`, wrapped in `cleanupRoute()`:
   - a `// @cleanup-twin <slug>` comment above the entry (the coverage check reads it);
   - `meta`: the title, descriptions, category and manual-run mode, in plain words;
   - an `items` hook or a recognised counter, so the run row has counts;
   - `idle`: a `has...Work` probe exported by the job's module that reuses the claim query's `...Where` builders and checks `outOfTime()` before each statement and answers "has work" when it is true (`if (outOfTime()) return true;`; the drift test does not check the returned value), or `{ alwaysRun: "<reason>" }`.
4. Money: add the **lease name** to `FINANCIAL_JOB_NAMES`, unless the job only re-drives what DEGRADED lets through (see the rules above). If a run by hand can refund, pay or cancel, add the **slug** to `MANUAL_RUN_WORDS` (`lib/backoffice/manual-run-words.ts`).
5. Add it to `TARGETS` in `lib/cron/schedule.ts`. The cadence test keeps one of the 12 places free on every tick, and no cadence from 5 to 90 minutes has a free offset, so use a calendar window, a rarer slot, or move another job. A missed calendar window needs its own recovery.
6. Add it to `WATCHED_TARGETS` (`lib/cron/operational-health.ts`) only if it is housekeeping. Every other target pages.
7. Run `npm run cron:reference`, and update the job's row and recovery steps in `docs/jobs/`.
8. Test overlap with itself, a race with another job, a second run, an interrupted staging, an ambiguous vendor answer, a lost lease, a dependency that is down, a missed slot and a backlog over one slice.

Document triggers, leases, failure, recovery, prerequisites, verification and rollback in `docs/`, and fix this skill, in the same pull request. Keep [the infrastructure orientation](../../../docs/start-here/09-infra-and-maintenance-sre-orientation.md) true about guarantees, limits and which scheduler is active. Counts belong to the generated inventory.

## Verify

```bash
npx vitest run __tests__/maintenance/cron-tick-targets.test.ts __tests__/maintenance/cleanup-job-scheduler-drift.test.ts
npx vitest run __tests__/maintenance/cron-lock-registry.test.ts __tests__/maintenance/with-cron-lock.test.ts
npx vitest run __tests__/maintenance/idle-probe-drift.test.ts __tests__/maintenance/cleanup-registry-meta.test.ts __tests__/maintenance/cron-reference.test.ts
npm run cron:coverage && npm run cron:reference:check
# maintenance gates
npx vitest run __tests__/maintenance/money-write-coverage.test.ts __tests__/maintenance/phase-convergence.test.ts __tests__/maintenance/degraded-write-block.test.ts
```

Mocking traps are in [testing jobs](references/testing-jobs.md). These checks do not show that a job runs in production, drains its backlog or alerts anyone. After the release, confirm completed production run rows and a shrinking backlog ([what counts as ready](../../../docs/jobs/08-monitoring-and-tracing-failures.md#5-what-counts-as-ready)).

## What to open

| Task                                                             | Open                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which jobs exist, schedules and limits                           | [Job inventory](../../../docs/jobs/01-cron-jobs-reference.md) (generated, never edit)                                                                                                                                                                                                                                                          |
| Ticker, run contract, idle probes, background workers            | [references/cron-ticker.md](references/cron-ticker.md)                                                                                                                                                                                                                                                                                         |
| Changing a particular job's claim, retry or retention            | [references/recovery-rules.md](references/recovery-rules.md)                                                                                                                                                                                                                                                                                   |
| Maintenance mode, money gates, health probes                     | [references/maintenance-and-health.md](references/maintenance-and-health.md)                                                                                                                                                                                                                                                                   |
| Writing or fixing tests for jobs                                 | [references/testing-jobs.md](references/testing-jobs.md)                                                                                                                                                                                                                                                                                       |
| A job failed or did not run; pause or resume the fleet           | [Monitoring and failures](../../../docs/jobs/08-monitoring-and-tracing-failures.md)                                                                                                                                                                                                                                                            |
| Run a job by hand, rotate `CRON_SECRET`, add a vendor monitor    | [references/cron-ticker.md](references/cron-ticker.md#by-hand-secrets-and-monitors)                                                                                                                                                                                                                                                            |
| Someone proposes Inngest, QStash, pg-boss, DBOS or Vercel `bom1` | [references/job-runtime-options.md](references/job-runtime-options.md)                                                                                                                                                                                                                                                                         |
| Netlify environment variables                                    | [references/netlify-env-sync.md](references/netlify-env-sync.md)                                                                                                                                                                                                                                                                               |
| `dynamic`, `revalidate`, ISR, a slow or empty SSR page           | [references/nextjs-netlify-caching.md](references/nextjs-netlify-caching.md)                                                                                                                                                                                                                                                                   |
| Seeds fail to compile or need coverage                           | [references/prisma-seed-sync.md](references/prisma-seed-sync.md)                                                                                                                                                                                                                                                                               |
| A 500 only on the deployed build, server PDFs, PR trains         | [references/serverless-gotchas.md](references/serverless-gotchas.md)                                                                                                                                                                                                                                                                           |
| Money jobs; storage and recording workers                        | [Scheduled money jobs](../../../docs/finance/70-operations/01-scheduled-jobs.md), [Stream webhooks and jobs](../../../docs/stream/40-platform/03-webhooks-and-jobs.md), [storage map](../../../docs/storage/01-storage-map-and-buckets.md), [the recording transfer runbook](../../../docs/stream/30-recordings/06-transfer-worker-runbook.md) |
