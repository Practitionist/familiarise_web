# Ticker, runs and background workers

How these work: [ticker dispatch](../../../../docs/jobs/02-cron-and-reconciliation-reference.md) and [runs and leases](../../../../docs/jobs/03-job-machinery-catalog.md). Below are the orders.

## Ticker

- Keep the tick answering 200 when a target fails. A 5xx makes Netlify run every due target again. Do not assume background-function retry rules apply to the scheduled function.
- The fleet switch is read once a tick and runs the fleet when unreadable or absent. Never treat it as exactly-once: every job stays safe behind its lease and conditional writes.
- A fetch abort does not stop the worker. Give each job its own start deadline inside the request.
- Jobs may run in any order and at the same time. Correctness comes from the database: conditional status writes, `withSerializableRetry`, constraints, triggers and gateway keys. A new writer of a status column goes in the state ownership matrix of issue #2466; the run counter `casMiss` shows contention.
- A job is a slice with a saved cursor. Work that cannot fit goes to a background function, not a longer HTTP timeout.

- Import schedule helpers from `lib/cron/schedule.ts`, not from the ticker.
- The shared heartbeat and a 200 do not prove health. Verify that Sentry accepts the check-ins and that each job's absence alert works.

## Idle probes and freshness

- Fail open: a doubt dispatches the job. Never report a probe failure to Sentry.
- A skipped job writes no run row. Any new reader of job freshness also reads `readIdleCompletions()` (`lib/cron/idle-skips.ts`).
- Never add a ticker target for a queue-age gauge. Add it to `readPendingAges` (`lib/cron/pending-ages.ts`).
- State the reason on an `alwaysRun` job ([which jobs qualify](../../../../docs/jobs/02-cron-and-reconciliation-reference.md#why-an-idle-job-is-not-dispatched)).

## Run rows and admin runs

- Query run rows by lease name, which differs from the slug for some jobs (`jobNameFor()`). A `tds-return-draft` URL writes `tds-26q-draft-export` rows.
- A job's own `success` or `overallSuccess` outranks its counters. An explicit `status()` mapping decides both the code and the `X-Job-Outcome` header.
- A preview or branch deploy refuses with 409 `JOB_RUN_PRODUCTION_ONLY` on every door (`BACKGROUND_DISPATCH_PRODUCTION_ONLY` for a dispatch). Local `next dev` and tests still run jobs.
- A new money or recovery job that runs after a 202 goes through `AdminRunRequest`: every move is a compare-and-swap on status and attempts ([stored requests](../../../../docs/jobs/03-job-machinery-catalog.md#why-a-long-admin-run-is-a-stored-request)).

## Background workers

Five targets run as Netlify background functions: `transfer-recordings` and the four Stream lifecycle jobs (`STREAM_LIFECYCLE_JOBS`). Session recovery (`reconcile-sessions`) runs over HTTP. All six fail closed.

- A 202 is admission only, even for a call the worker then refuses. Judge the work by its run row.
- Keep `runBackgroundWorker()` catching every error: Netlify retries a function that throws.
- Keep both the `-background` file suffix and `config.background`.
- They run automatically only while Netlify is the active scheduler. Another host needs an equivalent target first.
- Entries are `.mts`. Everything they import uses `next/server.js` with the extension, never `server-only` and never request authentication ([the recording transfer runbook](../../../../docs/stream/30-recordings/06-transfer-worker-runbook.md)). Check the built artifact, including CLI guards, before scheduling.
- The recording copy does not read its lease signal, so losing the lease does not stop it. Keep its claim and publication fencing, one copy a run, and a stale-claim threshold longer than the copy deadline.
- Logs for an unpublished alias need the deploy's branch and ID when the function metadata omits the branch.

## Merging worker changes

Port the roster, limit, timeout and ledger-yield changes into `lib/cron/schedule.ts` and the registry; never restore an inline schedule in an adapter. `reconcile-ledgers` is the one target that yields when a tick is over the cap. Compare the generated inventory before and after a generator change.

## By hand, secrets and monitors

Reasons: [detector rollout decision](../../../../docs/decisions/2026-11-05-detector-rollout-and-redundancy.md). These touch production, so use them for what the owner asked.

- Run a job: `POST https://familiarisenow.com/api/cleanup/<registry-key>` with `Authorization: Bearer $CRON_SECRET`, or "Run now" on the All jobs tab of System health. The console asks for a fresh sign-in and a typed word on jobs that refund, pay or cancel.
- A weekly or quarterly job that never ran in production holds `/api/health/jobs` at 503. Run it once, then poll the probe.
- `CRON_SECRET` cannot be read back from Netlify or GitHub. Never try; rotate it by [the runbook](../../../../docs/maintenance/09-secret-rotation-runbook.md#7-cron_secret). Never paste it into a file, ticket, chat or saved command line. Monitor vendors store the header value, so a leak there means rotate.
- Create vendor monitors with the vendor's API or CLI, secrets on stdin. No Terraform, and the app never creates monitors.
- A monitor is done when it reads `paused: false` and status `up`, not when it exists. Better Stack takes `paused` on create and by PATCH.
- macOS has no `timeout`, so a `timeout 40 cmd` loop fails silently. `netlify env:get` prints secrets as `***`.
