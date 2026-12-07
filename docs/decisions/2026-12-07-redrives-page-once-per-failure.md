# ADR: A re-drive pages once per failure, not once per tick

- **Status**: Accepted (owner approval of 2026-12-07 for the change; the mechanism below is the builder's, with no schema change).
- **Date**: 2026-12-07
- **Author**: Platform engineering
- **Related**: [Sentry escalations only](2026-10-31-sentry-escalations-only.md), [Capture confirmation and webhooks](../finance/10-money-in/02-capture-confirmation-and-webhooks.md), [Webhook recovery runbook](../finance/70-operations/04-webhook-recovery.md), [Job machinery catalog](../jobs/03-job-machinery-catalog.md)

## Context

The free Sentry plan stores 5,000 errors a month across every environment. Recovery sweeps re-drive the same row on every tick until it succeeds or is given up, and some of their failure paths sent a Sentry event on every attempt.

- **Webhook re-drives.** `sweep-stuck-webhook-events` re-drives a failed `WebhookEvent` every 15 minutes for up to 168 hours. `processRazorpayWebhookEvent` and the Stream dispatch sent `captureException` on every handler failure, so one stuck event could cost 672 events. The remaining unmatched-capture case is an `order.paid` with no payment entity on an order no row names: it has no gateway payment id to park under, so `handlePaymentSuccess` throws "Payment record not found" on every re-drive. That throw was also reported inside the handler before the dispatch reported it again.
- **Blocked orphaned confirmations.** `reconcile-orphaned-confirmations` re-runs `confirmExistingAppointment` every 15 minutes for a paid booking whose slots are still tentative. A loser of the double-booking guard stays tentative until its refund settles, and each re-run sent a `CONFIRMATION_BLOCKED_DOUBLE_BOOKING` warning, although its `SystemEvent` finding was already written once per appointment.

The evidence, gathered on 2026-12-07:

- Sentry keeps events for 30 days on this plan, and the production job fleet has been paused since 2026-11-05, so no stored event shows a sweep re-drive now. The organisation's `stats_v2` daily series still shows the earlier pattern: from 2026-10-09 to 2026-10-17, between 82 and 178 errors a day were rate limited, about one every 15 minutes, while `reconcile-payment-status` wrote 112 to 125 `FAILED` runs a day. The triage runbook records the same shape for issue `FAMILIARISE_WEB-4P`, which fired every five minutes for weeks on thirteen rows no sweep could claim; that case was fixed with `reportStandingFinding`.
- The finance tracker's read-only trace of 4 December found that an unmatched capture was reported to Sentry on every re-drive, every 15 minutes for 168 hours. Parking a keyed capture once removed most of it; the unkeyed `order.paid` remains.
- Nothing is queued to spam today: the shared database holds one QA payment the orphaned-confirmation sweep would pick up on resume (its session has started, so the first re-drive closes it), and three QA `payment.captured` rows past the 168-hour cap, each re-driven at most once more before it is stamped `gave up:`.

## Decision

A row a recovery sweep keeps re-driving pages its first failure and each change of failure kind, once. Every re-drive is counted on the run row. The memory is state the row already holds; nothing new is stored.

1. **The webhook row's `error` is the memory, and a claim keeps it.** Neither the sweeper's claim (`reclaimStaleProcessingWebhookEvent`, `lib/stream/webhook-receipt.ts`) nor the route's claims (`logWebhookEvent`) clear it; only an attempt that writes an outcome replaces it, and only success clears it. While an attempt runs, the kept failure is marked `in flight after: <failure>` (`inFlightFailure`, read back by `priorWebhookFailure`), so a worker that claims a reported event and dies, or an attempt that defers, leaves the failure for the next worker to compare with. The mark also keeps the claim fence: a finished failure (no mark) is retried by a redelivery at once, as before, while a marked row is an attempt in flight and waits out the five-minute lease like an unfinished row. Every claim stays a compare-and-set on `claimedAt`. The sweep reads whether an attempt wrote an outcome from the claim: an untouched `claimedAt` means it deferred or stopped, so a kept failure is not counted as this attempt's.
2. **The dispatch pages a new failure only.** `processRazorpayWebhookEvent` and `processStreamEvent` take a `WebhookRedrive` argument. The route passes `priorError` from its receipt: absent on the delivery that stored the row, and the row's failure on a redelivery of a failed row. The dispatch sends its `captureException` only when the failure is new. On a sweeper re-drive the refund events' failed payment lookup sends no warning either, and the Stream dispatch logs a handler failure at warning level, because the Stream logger's error level captures to Sentry in production. A terminal stamp (`permanent:`) is paged by the dispatch that writes it, once, as before.
3. **The sweeper pages once per run.** It passes the row's failure with `callerReports: true`, so the dispatch sends nothing. It collects the run's new failures, leaving out terminal stamps, and sends one error, "N re-driven webhook event(s) failing in a new way", with the new ids and their errors in `extra.ids` and `extra.errors` (50 and 20 at most), the sorted kinds in `extra.failureKinds`, and fingerprint `sweep-stuck-webhook-events`/`new-failures`. The per-process throttle in `sentry.shared.config.ts` keys a report that lists `failureKinds` (`BATCH_KINDS_EXTRA`, `lib/observability/batch-kinds.ts`) once per kind: the report is sent when any of its kinds is new to the process within the hour, and dropped only when every kind was sent already. A run whose first failure repeats an earlier run's but which holds a new kind anywhere is therefore sent. The per-process cap of 10 events an hour still applies. The report is sent in a `finally`, so a pass that throws after a failure was stored still pages it. The still-failing standing finding stays a console `SystemEvent` row.
4. **The run row counts every re-drive.** The sweep's summary gains `redriven`, `newFailures` and `repeatFailures`. A quiet Sentry with a rising `repeatFailures` still means a row to fix.
5. **A handler throws what its door pages.** `handlePaymentSuccess` throws "Payment record not found" without reporting it. Every door that can reach it reports or handles the throw: the webhook dispatch as above, both client verify routes capture it, the recover door answers 500 and captures, and the Request again and unverified-expert re-checks pass a gateway payment id, so they park instead of reaching the throw.
6. **A blocked confirmation is one event.** `confirmExistingAppointment` reads the `double-booking-blocked:<appointmentId>` finding first. Only when it is about to write that finding does it add a `CONFIRMATION_BLOCKED_DOUBLE_BOOKING` breadcrumb (category `payments`, with the appointment, the conflicting appointment, the slot and whether the hold had expired) and record the finding, whose `recordSystemErrorSafe` captures the one error. The separate warning event is gone (owner decision, 2026-12-07). A re-drive finds the finding and sends nothing; the sweep's `stillBlocked` counts it.

Example: an `order.paid` with no payment entity names `order_X`, which no row holds. The delivery fails with "Payment record not found for intent: order_X" and pages once. Every 15 minutes the sweep re-drives it; each run records `redriven: 1, newFailures: 0, repeatFailures: 1` and sends nothing. After 168 hours the row is stamped `gave up:`. The cost is one Sentry event instead of 672. If one re-drive fails with "Query read timeout" instead, that run pages once, and the next run counts it as a repeat.

## Consequences

- One stuck webhook costs at most one event per failure kind. A burst of new failures in one sweep run costs one event.
- A stuck row no longer keeps Sentry busy. Its visibility is the run row's `repeatFailures`, the standing finding on Stuck work and the 168-hour give-up; the `/api/health/jobs` probe and the ticker's streak escalation are unchanged.
- The per-process throttle in `sentry.shared.config.ts` stays. It covers a warm process; this rule covers fresh processes, other instances and later ticks.
- A failure, then a deferral, then the same failure pages once: the deferral leaves the stored failure in place. (A first cut cleared the error on every claim, which paged that sequence twice, and paged again after a worker died mid-attempt; review round 2 closed both.)
- A row a dead worker left marked `in flight after:` is retried after the five-minute lease by a redelivery, or by the sweeper after its six-minute wait.
- The first blocked confirmation used to send two events: a warning and the error captured with its finding. The owner chose the error (2026-12-07); the warning's context is now a breadcrumb on it.
- `retry-auto-refunds` and the late-capture refund failures in `reconcile-payment-status` follow the same rule since the follow-up change below.

## Follow-up (2026-12-08): the refund sweeps

`retry-auto-refunds` and the closed-order arm of `reconcile-payment-status` used to send one Sentry error per run while the same row kept failing. A pending auto-refund row whose drive throws (a ledger read timing out, say) is selected again every 15 minutes with no cap, because only a failed gateway refund counts towards its three attempts; a closed order whose capture fails before its commit is read again every run for 72 hours. Each now goes through `reportNewRowFailures` (`lib/observability/row-failures.ts`), the same once-per-failure rule:

1. **The memory is the closest existing per-row fact.**
   - An owed-refund drive has `Payment.refundOwedAttempts`, so a failure with attempts at 0 is new and a later attempt is a repeat; the attempt cap still pages its own stuck alert.
   - A trial-hold stamp failure clears its marker first, so it cannot come round again and is always new.
   - `Payment` has no error column for the other two (a thrown auto-refund drive and a closed order's refund), so their memory is the existing standing-finding ledger: `reportStandingFinding` records `<paymentId>|<failure kind>` under the key `<job>:row-failures` for 30 days (`ROW_FAILURE_MEMORY_MS`). `reportStandingFinding` now hands its callback the ids that were new.
2. **One error per run, new failures only.** It carries fingerprint `<job>`/`new-failures`, the new ids and their errors in `extra`, and their kinds in `extra.failureKinds`, so the `beforeSend` throttle sends it when any kind is new. `retry-auto-refunds` sends one report for both cohorts, from a `finally` so an owed-cohort throw still pages the first cohort's failures.
3. **The run row counts the rest.** `retry-auto-refunds` adds `newFailures` and `repeatFailures` to its summary; `reconcile-payment-status` adds `lateCaptureNewFailures` and `lateCaptureRepeatFailures`.

Example: a ₹500 auto-refund whose ledger read times out on every run pages on the first run; the next two runs record `repeatFailures: 1` each and send nothing. If it then fails with "Query read timeout", that run pages once more. After 30 days of the same failure the ledger forgets it and it pages again, once.

Known limit: an owed refund's second attempt cannot tell a new kind from the first's, because the attempt count holds no text; the cap of three attempts bounds it.

## Alternatives considered

- **A reported-at or last-error column on `Payment` for the refund sweeps.** It would be the exact per-row memory, but it is a schema change for a reporting concern; the standing-finding ledger already holds per-id facts.
- **A reported-at column on `WebhookEvent`.** It would remember a report even after the error text changes. Not adopted: the stored error already says what was reported, and a column needs a schema change for no extra fact.
- **The standing-finding window alone.** `reportStandingFinding` remembers ids for 24 hours through `SystemEvent` rows, so a 168-hour re-drive would still page seven times, and a change of kind on a known id would not page at all.
- **A Redis key per event.** Rejected by the root `AGENTS.md`: Redis holds rate limits and edge state, and it is often the thing that is down.
- **Never paging on a re-drive.** The schema-mismatch branch already pages only on first meeting and on giving up. Doing that for every failure would lose a first failure met by the sweeper (a row whose `after()` was lost) and a change of kind.
- **Parking the unkeyed `order.paid`.** That changes money handling and belongs to the finance work on parked captures; this record changes only what reaches Sentry.

## Deprecated & Superseded Approaches

- The dispatch's unconditional `captureException` on every handler failure, the inner report before the "Payment record not found" throw, and the sweep's still-failing Sentry error sent once per new id set per 24 hours are removed. A test that expects one Sentry event per re-drive is describing the old behaviour.
