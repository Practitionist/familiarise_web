# ADR: A run that loses its lease stops, and each tick leaves claim, timing and backlog evidence

- **Status**: Accepted on 2026-12-07. Ships in the pull request that adds this record.
- **Date**: 2026-12-07
- **Author**: Platform engineering
- **Related**: [Job machinery catalog, sections 1.1 and 2.1](../maintenance/11-job-machinery-catalog.md#21-the-lease-time-to-live-renewal-and-takeover), [Worker recovery](../maintenance/12-worker-recovery.md), [Readiness and operating gates](../maintenance/13-readiness-and-operating-gates.md), [The ticker skips targets that have no work](2026-11-01-ticker-skip-idle-targets.md)

## Context

Every scheduled job runs inside `withCronLock` (`lib/cron/with-cron-lock.ts`), a Postgres lease: one `RUNNING` row in `SystemJobExecution` per job, renewed every third of its 90-second time-to-live. When a run stalls for longer than that (a frozen function instance, a database that cannot answer the renewal), the next run sweeps the stale row to `FAILED` and takes the lease. Until now the old run was never told. Its renewer logged a warning and counted `leaseLost`, and its core kept starting rows: two workers then drove the same sweep, and only the per-row compare-and-set writes kept them from doubling an effect.

The infrastructure audit of 1 December 2026 also found that the ticker's evidence could not separate claim, timing and capacity, or activity from backlog. The slot claim probed before it inserted its row, so duplicate ticks spent probes, and a lost reply after the commit looked the same as an unreachable database. The slot came from the delivery time rounded to a minute, so a delivery more than 30 seconds early served the previous, already-claimed slot. The cap dropped only the ledger report and could not bound any other overflow. The queue gauges were read inside the admission budget and were simply absent when they failed. The jobs probe folded completed runs, partial runs and idle skips into one "last completed" time.

## Decision

1. **The lease is a signal** (owner decision, 7 December 2026). Every way a run learns it lost the lease (a renewal that matches no row, or a finish write that matches no `RUNNING` row, whether the core returned or threw) goes through one transition: it aborts the signal, marks the swept row and throws `CronLeaseLostError`. `withCronLock` hands the core a `CronLease`; its `signal` aborts with a `CronLeaseLostError` when a renewal finds the row no longer `RUNNING`. Cores check it where they already checked their start deadline (`untilAborted` in `lib/cron/run-deadline.ts`), or between rows and before each gateway or vendor call, and stop. The finish write stays a compare-and-set on the run id and `RUNNING`, so the old run writes no finish and no checkpoint; it adds `aborted: "lease-lost"` to the swept row, keeps the taker's `FAILED` verdict, and throws `CronLeaseLostError` so every caller, including a direct admin or CLI caller, sees an incomplete run. A finish compare-and-set that matches zero rows (a takeover after the last renewal) is the same loss. The route answers 207 `partial_failure`. No money status rule changes, and `failMode` keeps its meaning.
2. **Worked example.** A sweep at row 40 of 100 loses its lease while row 40 is in flight. Row 40 finishes, the loop checks the signal and stops before row 41, rows 1 to 40 stay done, and the run that took over works from its own due predicate or checkpoint.
3. **Which cores read it.** Every `FINANCIAL_JOB_NAMES` lock except `maintenance-booking-remediation` (one remediation item per run), enforced by the coverage guard in `__tests__/maintenance/with-cron-lock.test.ts`. The console's one-occurrence `settle-cancelled-sessions` run reads it too: one occurrence refunds every paid seat, so the seat loop checks the signal before each refund and an interrupted occurrence stays unstamped for the taker. The payout rails check it at the send boundary, immediately before each Razorpay or RazorpayX call, and leave a staged, unsent row as it was for the stuck-payout job; the organisation re-drive checks it before dispatching the batch it read; plus the recovery sweeps (stuck webhooks, orphaned top-up captures, abandoned org top-ups, email retries, notification outbox) and three Stream lifecycle jobs (orphaned recordings, user sync, organisation wind-down).
4. **Claim before probing.** The claim route inserts the slot row first, with the invocation's own `attempt` id, and answers `owned` or `duplicate`; the ticker reads no answer as `uncertain`, still runs every target under the accepted single-host fail-open policy, and says so on its summary. The row records the host, the ticker's deploy, the app's build and the receipt skew.
5. **One slot function.** `slotOf()` in `lib/cron/schedule.ts` serves the scheduled boundary from one minute early to four minutes late; selection, window starts and the tick id all read it.
6. **Named deferral.** `capToTick` admits at most twelve targets and defers the rest by name, the ledger report first and then the catalog's tail.
7. **A finish report.** After fan-out the claiming invocation (matched by `attempt`) writes its admitted, deferred, ok, accepted, held and failed counts, the targets it skipped as idle, and `finishedAt` onto the claim row. Those skipped names are the only idle evidence freshness reads, so a claim whose reply was lost (dispatched as uncertain, skipping nothing) advances no job's freshness. The report gets back the queue gauges sampled outside admission, with their sample time; a missing sample is `pendingAgesUnknown` on the summary.
8. **Activity and backlog apart.** `/api/health/jobs` keeps its verdict on activity (a completed run, a partial run or an idle skip inside the schedule-derived budget) and publishes each kind separately, plus the gauges sampled uncached with `sampledAt` and the gauges past their limit. Backlog does not change the probe's status; it pages through the gauge alerts.

## Industry basis

A lease without fencing protects admission only. Kleppmann's analysis of distributed locks shows that a client paused past its lease can resume and act as if it still held it, and that the protection must be checked where the effect happens ([How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)). Leader-election libraries make the same choice this record makes: the Kubernetes client's leader elector cancels the leader's context when renewal fails, so work stops on lost leadership rather than on the next crash ([client-go leaderelection](https://pkg.go.dev/k8s.io/client-go/tools/leaderelection)). Here the fence at the effect is the existing per-row compare-and-set and the gateway idempotency keys; the signal stops the old run from starting more of them. The Node `AbortSignal` is the standard cancellation primitive for that ([Node.js AbortSignal](https://nodejs.org/api/globals.html#class-abortsignal)).

## Alternatives considered

- **Throw from the renewer.** A timer cannot throw into a running core; it would only crash the process and leave a row half done.
- **Check ownership with a database read before each row.** Exact, but it adds one round trip per row on a single-connection pool, and the per-row compare-and-set already fences the effect itself.
- **Fencing tokens on every money row.** The strongest form, but it is a schema change across every money table; the owner did not choose it.
- **Keep logging only.** Leaves the overlap the audit found.
- **A new tick table or a second scheduler for the claim evidence.** The audit asks for neither; the existing claim row and summary carry the new fields.

## Consequences

- A run that loses its lease is visible three ways: `aborted: "lease-lost"` on its swept row, `leaseLost` on the run's counters, and a 207 to its caller.
- A row in flight when the signal aborts still finishes, so the taker can still meet one overlapping row; its compare-and-set loses.
- The idle probe no longer reads the gauges, so slot admission never waits on them; the gauges now describe the queues after the tick's dispatch.
- Not in this record: the maintenance OFFLINE convergence (a later pull request) and the public `/api/health` dependency view.

## Follow-up decisions (owner, 7 December 2026)

1. **A required config skip.** Before launch, a paging job that skips for a missing setting keeps paging only after seven days, as the 2 November 2026 digest record set. At go-live it switches to prompt paging. The go-live runbook line lands in the docs pass for the infrastructure re-cut; this record only notes the decision.
2. **A ledger-report save in flight after a lost lease.** There is no database fence on the report write. A run that loses its lease stops before its next page and saves nothing more, but one save already in flight can still land after the taker resumes. The worst case is that the next run re-scans pages: the report is idempotent, and no money row changes.
3. **Second-host admission, and claim replies across releases.** One admission policy for two writing hosts, and whether a claim reply stays readable across releases during a host move, are a P3 follow-up, [#3275 "a shared admission policy and claim-reply compatibility before a second host can run the fleet"](https://github.com/Practitionist/familiarise_web/issues/3275), that blocks any second-host rollout. Until it closes, only one host dispatches, and the ticker and the app deploy together.
4. **Gauge alerts on unknown.** The Better Stack gauge alerts keying "unknown" on `pendingAgesUnknown` become a line in the go-live alerting runbook, added in the same docs pass.
