# Three layers of operational visibility

Sentry tells you that something failed. It cannot tell you what happened to one customer's refund when nothing threw, and it cannot tell you that a job never ran at all. This platform answers those three questions with three separate layers, and each one is the wrong tool for the other two questions. This page describes the layers, says when to reach for each one, and walks through tracing a missing refund from start to finish.

## The three layers

| Question                                    | Layer                                     | Where to look                                                                                           |
| ------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| "Something failed. Which code, which user?" | Sentry                                    | The Sentry project, and the Recent errors section on User 360                                           |
| "Did the scheduled work run at all?"        | Better Stack and the Sentry cron check-in | The `/api/health/jobs` monitor and the ticker's `cron-tick` check-in                                    |
| "What happened to this payment or booking?" | Entity trace and job run metrics          | `/dashboard/<tree>/trace` and each job's run figures on System health (`/dashboard/<tree>/system-jobs`) |

### Sentry: failures

Sentry receives exceptions and modelled warnings from routes, server actions and jobs. It is the right place to start when a page errored or a job threw. It is the wrong place to ask about a payment that is stuck in a valid state, because a refund that sits in `PENDING` for a day raises no exception. The free plan also caps error ingestion at 5,000 events a month, so the code reports a failed sweep once per run and not once per row. That means Sentry holds evidence of a failure, but not a complete list of the rows it touched. The conventions are in [sentry/02-conventions.md](sentry/02-conventions.md).

### Better Stack and the cron check-in: "it did not run"

A job that never starts produces no error, so Sentry stays silent. Three checks cover that gap. The five-minute Netlify ticker sends a Sentry cron check-in after each dispatch, and Sentry raises a missed-check-in issue when check-ins stop arriving. Better Stack polls `GET /api/health/jobs`, which answers 503 when any `paging` job has no evidence of a run (a `COMPLETED` row, a `FAILED` row with outcome `PARTIAL`, an idle skip or a config skip) within its freshness budget. Every ticker target has a budget (every target writes a run row, so `jobNameFor` never returns `null`), derived from its schedule in `lib/cron/operational-health.ts`; housekeeping targets are a `watched` tier that turns the console red without making the probe answer 503. The third check is the daily `ops-digest` email (`lib/observability/ops-digest.ts`): it is always sent, and a Better Stack heartbeat pinged after a successful send makes a missing email an incident. The digest also computes release lag (merged work that is not live), which turns `/api/health/jobs` 503 (`RELEASE_LAG_OVERDUE`), and lists standing config skips with their age; once Razorpay keys are live the probe itself answers 503 on a paging job's first unexpected config skip (`STANDING_CONFIG_SKIP`). Sentry's free uptime monitor (7689936, repointed from the homepage to this route on 2026-11-05) is the second watcher; the tick heartbeat (Better Stack 521597) and the `cron-tick` cron monitor are the two watchers of the ticker. The live inventory is in [the system design](00-system-design.md#live-monitor-inventory-2026-11-05) and the detector matrix, with what each detector does not cover, is in [How we know a job did not run](../start-here/08-how-we-know-a-job-did-not-run.md#4-the-detector-matrix). These checks answer "is the scheduler alive and are the critical workers completing". None can say which payment a job skipped; the digest names the problem and the operator then opens System health in the console. The four-system split is in [the system design](00-system-design.md#1-three-questions-three-layers). The setup and the alert drill are in [the Better Stack guide](../maintenance/00-betterstack-setup.md).

### Entity trace and job run metrics: "what happened to this payment"

The data that answers this question already exists in Postgres, but it is spread across fifteen tables. The entity trace reads those tables for one payment or booking and merges every timestamped write into a single list, ordered from oldest to newest. The job run figures do the same for the job execution trail. They show how each job behaved over the last seven days, so an operator can see which sweep should have moved a row and whether that sweep is healthy.

Both features are read-only. They add no table, no column and no write path.

## The entity trace

### Opening a trace

The trace page sits at `/dashboard/<tree>/trace`. It requires the `payments.read` surface, which is the same gate as the Payments money tab, so both admins and staff can open it. There are four ways in:

- Use the **Trace** action on a payment or booking row in User 360.
- Use the **Trace** action on a row in the Payments or Refunds money tab.
- Use the **Trace** button on the payment detail page.
- Paste an id into the lookup form at the top of the trace page. The form takes an email, a phone number, a `pay_…`, `order_…` or `rfnd_…` id, a case reference, a name or an internal id. A person does not open a trace directly. They open a picker that lists their twenty most recent payments and bookings, and from there you choose which one to trace.

Every trace is a plain URL of the form `?kind=payment&id=<id>`, so you can paste the link into a support case. For a payment the id can also be the gateway order id (`order_…`) that a buyer reads as "Payment ID" on the confirming page; the trace then names the payment by its own id. A `pay_…` id in the link opens a parked capture; find an ordinary payment by its `pay_…` id with the lookup form.

### What a trace reads

When the root is a payment, the trace covers that payment and any overage side charges raised against it. When the root is a booking, it covers every payment on that booking, up to twenty. Each source below is read with one bounded query, and the queries run one after another, because the Netlify pool has a single connection.

| Source         | Table and link                                                                                                                     | Rows shown                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Payment        | `Payment`, read as the root                                                                                                        | Created, captured, refund owed, reconciled with the gateway, deleted, and the current status |
| Payment leg    | `PaymentLeg` by `paymentId`                                                                                                        | Each funding leg and its amount                                                              |
| Refund         | `Refund` by `paymentId`                                                                                                            | Created, failed, cascade applied, and the current status                                     |
| Dispute        | `Dispute` by `paymentId`                                                                                                           | Opened, evidence submitted, and the current status                                           |
| Ledger         | `LedgerTransaction` by `paymentId`, with its entries joined                                                                        | One row per transaction: the debit total and the debited and credited account kinds          |
| Earnings       | `ExpertEarnings` by `paymentId`, and `OrganizationEarnings` when the payment is org-tagged                                         | Recorded, paid, and the current status                                                       |
| Earnings hold  | `EarningsHold`, joined onto the earnings rows                                                                                      | Placed, with its reason, and released                                                        |
| Payout         | `ExpertPayout` and `OrganizationPayout`, reached through the earnings rows                                                         | Created, approved, processed with its UTR, clawback, and the current status                  |
| Invoice        | `ConsumerInvoice` by `paymentId`, and the `OrganizationInvoice` that the payment was billed on                                     | Issued, and paid for organisation invoices                                                   |
| Credit note    | `ConsumerCreditNote`, joined onto the invoice, and the organisation `CreditNote` by refund or dispute                              | Issued                                                                                       |
| Booking        | `BookingStatusHistory` and reschedule proposals, read through `getBookingTimeline`                                                 | Every booking and session transition                                                         |
| Support        | `SupportCase` linked by booking, by a payment subject or by a refund recommendation, with its events and recommendations joined    | Opened, each case event, and each recommendation proposed or decided                         |
| Console action | `OpsActionLog` by `(targetKind, targetId)` for the payments, booking, sessions, disputes, payouts, cases and recommendations above | Each console action, with the operator and the reason                                        |
| System event   | `SystemEvent` by `correlationId`                                                                                                   | Each event recorded against the payment, its gateway order, the booking or a linked case     |

Each row shows the time, the source, what happened, the amount in rupees, the actor and a short detail. A row whose actor reads "System" was written by a webhook, a sweep or a job. Each row also carries a Sentry search link for its own id. The link is built from the Sentry organisation settings in `lib/observability/sentry-issues.ts` (`sentrySearchHref`), and it is a URL only, so opening a trace never calls the Sentry API. Console action rows also link to the Audit log filtered to their target.

### Caps, failures and visibility

Each source reads at most 50 rows. The reader fetches one extra row so that it knows when it has hit the cap rather than guessing. Support cases are capped at 10, with 30 events each. The Sources table at the bottom of the trace marks a capped source as "Capped; older rows hidden". When a source cannot be read, that source shows "Read failed" and the rest of the trace still renders.

Two rules decide what an operator can see, and both follow the rules of the surfaces that already show this data. Staff see only the console actions that they took themselves, which is the same scoping as the Audit log. System events appear only in an admin's trace, because the system events API is admin-only.

### Sources the trace does not read

The trace leaves out two sources, because reading either one would need a slow, unindexed query.

- **Gateway webhooks (`WebhookEvent`).** A row is keyed `<event type>:<gateway entity id>:<event id>`, and it holds the payment only inside its JSON payload. Matching on the gateway payment id would mean scanning the payload or running a leading-wildcard `LIKE`, and neither can use an index. The webhook's effects still appear in the trace: the capture time, the refund status and the dispute status are all written by the webhook handler.
- **Links to job runs (`SystemJobExecution`).** Only a `SystemEvent` raised during a run names its run (`context.jobRunId`, set from the active run context); the trace does not yet join on it. Refund, payout and invoice rows carry no run id, and up to eleven jobs share each five-minute tick, so matching a row to a run by time would usually name the wrong job. To check whether the sweep that should have moved a row is healthy, read the job run metrics described below. Every run row also stores the `tickId` of the tick that dispatched it and, for a manual run, the operator (`triggeredBy = admin:<userId>`) and the ops-log id.

Session rows (`AppointmentOccurrence`) are not read separately. Every session transition is already recorded in `BookingStatusHistory` under the `OCCURRENCE` entity.

### Query budget

A trace issues one statement per source, and it skips any source that has nothing to link to. A consumer payment with no booking costs 10 statements: the root, the legs, refunds, disputes, ledger, earnings, the invoice, support, console actions and system events. A booked consultation with a paid-out earning costs 13. The ceiling is 17, reached by an org-tagged booking that has organisation earnings, both kinds of payout, an organisation invoice and organisation credit notes. The user picker costs one statement. At roughly 95 ms per round trip on production, a typical trace loads in about one second.

## Job run metrics

The run figures are on System health (`/dashboard/<tree>/system-jobs`), which requires `systemJobs.manage` and is therefore admin-only. The page reads the last seven days of `SystemJobExecution` once and shows it in three places:

- **The All jobs tab** lists every job with its schedule, its last run and a status: "Failing" (a run failed and none has finished since), "Overdue" (the job has not finished inside its freshness budget), "Paused" (past its budget while the schedule is paused or held), "Needs attention" (the newest run finished with outcome `ATTENTION`), "Healthy", "Not scheduled" or "No runs here". The rule is `jobHealth` in `lib/backoffice/job-health.ts`.
- **The Problems tab** lists only the failing and overdue jobs, with the last success, the failures in a row and the newest failed run's error text.
- **A job's runs drawer** opens from its row on All jobs, or from **View runs** on Problems. It shows the job's last 20 runs (time, duration, result and error) and a collapsed block titled "Run figures, last 7 days".

The run figures in the drawer are:

- Runs, split by the stored outcome (the `outcome` column, enum `RunOutcome`): Succeeded (`COMPLETED`, with `ATTENTION` runs counted inside it and also shown as Needs attention), Partial (a `FAILED` row with outcome `PARTIAL`: the run finished with some items failing), Failed (every other `FAILED` row), and Held / skipped (a `CANCELLED` row that found another run's lease, and a `CANCELLED` row that stood down for a configuration skip, a maintenance refusal or a pause). Only a row still `RUNNING` has no outcome.
- Skipped with no work: due ticks the idle probe skipped, which write no run row.
- Typical run time (p50) and Slow run time (95th percentile) of finished runs.
- Items processed, the sum of `itemsProcessed`.
- On schedule, which reads "On time", "Overdue", "Not scheduled" or "No runs here" (a non-production deployment with no successful run of its own, so the window cannot be judged there).

"Overdue" reuses the existing policy and does not duplicate any cadence data. A job is matched to its ticker target in `lib/cron/schedule.ts`: its name either equals the target's name, equals the execution name that `jobNameFor` maps the target to (`cleanup-abandoned-payments` for the target `abandoned-payments`, `tds-26q-draft-export` for `tds-return-draft`), or ends with `-<target>`. It is overdue when its freshness budget (`freshnessBudgetMinutes` in `lib/cron/operational-health.ts`, the same budget `/api/health/jobs` uses) has passed with no success. A calendar job is also overdue when its most recent window has been open for its first two slots and has no finished run since it opened. A window that opened more than 90 days ago is not judged by the window rule, because the prune may already have removed the run that satisfied it (no-op runs go after 14 days, although a job's newest completed run is always kept). A job with no ticker target is shown as "Not scheduled".

Every figure (the counts, the percentiles, the last success, the failure streak and the schedule check) counts only runs whose `environment` column matches the environment on view. The page opens on this deployment's own environment, the same filter the health probe applies, and `?env=production|preview|development` switches it. Rows with no recorded environment drop out of the filtered view. The list is the union of every job that ran in the last seven days, every job with a success in the last 90 days, and every ticker target, so a stopped ticker job stays listed as "Overdue". A job that is off the ticker drops off the list once it has no run in seven days and no success in 90.

The reader, `readJobRunMetrics`, costs six statements, run in turn. Four are parameterised, read-only `$queryRaw` queries: the counts by job, status and outcome, the percentiles with `percentile_cont`, the runs bucketed by IST day, and each job's newest run with its failure streak. None has a Prisma `groupBy` equivalent, and reading the raw rows would mean loading about 20,000 rows a week. The fifth is a Prisma `groupBy`: the last finished run by job. The sixth reads the idle skips the ticker's slot-claim rows list (`readIdleCompletions`). The reader still returns runs and failures per IST day; no screen draws them. The drawer's list of runs is a separate read, `GET /api/staff/system-jobs/executions`. The pure functions behind the schedule check are `assessMissedWindow`, `scheduleForJob`, `latestDueWindowStart` and `buildJobRunMetrics`, all in `lib/backoffice/job-run-metrics.ts`.

## Worked example: a missing refund

Suppose a learner writes in on 26 October: "My consultation was cancelled on the 20th and I still have not got my ₹1,500 back."

1. **Find the payment.** Open the learner in User 360, find the ₹1,500 payment in the Payments section, and click **Trace**.
2. **Read the timeline from the top.** The first rows show the payment being created and captured on the 18th. They are followed by a `BOOKING` ledger transaction, an earnings record for the expert, an invoice, and the booking moving to `CONFIRMED`. On the 20th there is a booking row `CONSULTATION CONFIRMED → CANCELLED` with the expert's name as the actor.
3. **Find the refund rows.** There are three possible shapes, and each points somewhere different.
   - The trace shows **no refund row, but the payment has a "Refund owed" row** on the 20th. In that case, the cancellation recorded a debt, but the automatic refund never reached the gateway. The sweep responsible is `retry-auto-refunds`. On the All jobs tab of System health, find that job and open its row for its runs and its run figures. If its status is "Failing" or "Overdue", read the error on its newest runs in the drawer. If it is "Healthy", then the sweep is running but refusing this payment, and the refund-owed reason in the row detail says why. A run in which a refund attempt failed, including the one that spends the attempt cap, is stored as outcome `PARTIAL` (a `FAILED` row), and the "refund by hand" system event names that run's id. A later run whose only finding is the retired marker is `COMPLETED` with outcome `ATTENTION`.
   - The trace shows a **"Refund created" row on the 20th and "Refund now PENDING"**. The gateway accepted the refund but never confirmed it. The sweep responsible is `reconcile-pending-refunds`, which has a 60-minute freshness budget. If System health shows it as "Overdue", the problem is the scheduler, and Better Stack should already have alerted. If it shows as "Healthy", click the **Sentry** link on the refund row. That link searches for the refund's own id and finds any reconcile error that named it.
   - The trace shows **"Refund failed"** with a gateway reason. In that case nothing is stuck. An admin can issue the refund again from the Refunds tab, and the console action will appear in the trace with the operator's name and reason.
4. **Check what the money did afterwards.** When the refund has succeeded, a "Refund cascade applied" row and a credit note row should follow it. If the expert had already been paid, a payout clawback row should follow as well. If these rows are missing after a successful refund, the earnings and documents were not adjusted, and you should raise this through the money runbooks.
5. **Write down the answer.** Paste the trace URL into the support case, so that the next person who opens the case sees the same timeline.

## Fixing the system and fixing the customer

The three layers answer questions about the platform. A fourth need sits on top of them, and the owner stated it on 2026-10-28: Sentry and Better Stack fix the **system**, and the operations console fixes the **customer**.

- Sentry gives one grouped issue per failure class. A failing sweep appears once, grouped by the failing step, with at most ten sample ids in `extra.sample`. It carries no user identity, because identity is stamped only on request-scoped events. Better Stack gets one aggregate line per tick. That is the right shape for finding a broken code path, and the wrong shape for finding one learner's stuck refund.
- The console shows the specific item. For a learner whose ₹1,500 (150,000 paise) refund has failed three times, an operator sees the item, why it failed, what was tried and when, and then remediates through the audited refund door and the linked support case. The facts come from Postgres: domain columns now (`refundOwedReason`, `refundOwedAttempts`, `failureReason`, statuses and ages). The attempt history is the run row's `result.failures` until traction, then batched per-item Better Stack events (see the [2026-11-01 gaps decision](../decisions/2026-11-01-observability-gaps-and-launch-posture.md)), never a Postgres per-item table. The Backlog tab of System health lists such items across the watched queues.
- The run id links all three: it is the `job_run_id` Sentry tag, `SystemEvent.context.jobRunId` and the `SystemJobExecution` row id.

The console is partly built (issue #2424, ADR-13 and its 2026-10-28 amendment). The Backlog tab of System health exists: a registry of sources (`lib/backoffice/needs-attention.ts`), each with a stuck-item query, an age limit shared with the Better Stack gauges, and links to the pages that hold the actions. The sub-tabs, Pause, Retry and the Run detail page are still planned; the specification is section 5 of the [job machinery catalog](../jobs/03-job-machinery-catalog.md). For one customer's question, the Entity trace and the worked example above remain the way in.

## Where in code

| Concern                          | File                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trace reader and `mergeTimeline` | `lib/backoffice/entity-trace.ts`                                                                                                                        |
| Trace types and `traceHref`      | `lib/backoffice/entity-trace-types.ts`                                                                                                                  |
| Trace page and view              | `app/dashboard/(backoffice)/[tree]/trace/page.tsx`, `components/dashboard/backoffice/EntityTraceView.tsx`                                               |
| Sentry search link               | `sentrySearchHref` in `lib/observability/sentry-issues.ts`                                                                                              |
| Job metrics reader               | `lib/backoffice/job-run-metrics.ts`                                                                                                                     |
| Run record and outcomes          | `lib/cron/run-record.ts`, `lib/cron/run-outcome.ts`, `lib/cron/run-context.ts`                                                                          |
| Job tables and runs drawer       | `components/dashboard/SystemJobsPanel.tsx`, `components/dashboard/backoffice/system-health/JobRunsDrawer.tsx`, `lib/backoffice/job-health.ts`           |
| Tests                            | `__tests__/backoffice/entity-trace.test.ts`, `__tests__/db/backoffice/entity-trace-order-id.db.test.ts`, `__tests__/backoffice/job-run-metrics.test.ts` |

## Deprecated & Superseded Approaches

Before the trace existed, an operator answered "what happened to this payment" by opening the payment detail page, the Audit log, the booking's timeline modal and the Supabase table editor one after another, and lining up the timestamps by hand. All of those views still exist and still apply. The trace reads the same tables as those views, and it reuses the booking timeline reader (`getBookingTimeline`) rather than querying booking history a second way.
