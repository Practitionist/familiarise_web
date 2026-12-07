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

1. **The webhook row's `error` is the memory, and a claim keeps it.** Neither the sweeper's claim (`reclaimStaleProcessingWebhookEvent`, `lib/stream/webhook-receipt.ts`) nor the route's retry claim (`logWebhookEvent`) clears it; only a successful attempt does (`markWebhookEventProcessed` with no error). So a worker that claims a reported event and dies before writing an outcome, or an attempt that defers, leaves the failure for the next worker to compare with. Both claims stay compare-and-sets on `claimedAt`. Because a claimed row now keeps its error, the route reclaims a failed row only when its claim or failure is more than five minutes old, the same lease as an unfinished row, so a redelivery cannot take over an attempt still in flight; the sweeper re-drives a fresh failure after its six-minute wait. The sweep reads whether an attempt wrote an outcome from the claim: an untouched `claimedAt` means it deferred or stopped, so a kept error is not counted as this attempt's failure. `isNewWebhookFailure(prior, next)` in `lib/webhooks/event-log.ts` answers true when the row held no failure, or a failure of a different kind. The kind is the text with uuids, long hex ids and numbers removed, so a timeout of 5,453 ms and one of 5,611 ms are the same kind.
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
- A gateway redelivery of a failed event within five minutes of its failure is acknowledged as a duplicate; the sweeper retries it.
- The first blocked confirmation used to send two events: a warning and the error captured with its finding. The owner chose the error (2026-12-07); the warning's context is now a breadcrumb on it.
- `retry-auto-refunds` and the late-capture refund failures in `reconcile-payment-status` still page once per run while the same row keeps failing. They get the same once-per-failure rule in a separate change.

## Alternatives considered

- **A reported-at column on `WebhookEvent`.** It would remember a report even after the error text changes. Not adopted: the stored error already says what was reported, and a column needs a schema change for no extra fact.
- **The standing-finding window alone.** `reportStandingFinding` remembers ids for 24 hours through `SystemEvent` rows, so a 168-hour re-drive would still page seven times, and a change of kind on a known id would not page at all.
- **A Redis key per event.** Rejected by the root `AGENTS.md`: Redis holds rate limits and edge state, and it is often the thing that is down.
- **Never paging on a re-drive.** The schema-mismatch branch already pages only on first meeting and on giving up. Doing that for every failure would lose a first failure met by the sweeper (a row whose `after()` was lost) and a change of kind.
- **Parking the unkeyed `order.paid`.** That changes money handling and belongs to the finance work on parked captures; this record changes only what reaches Sentry.

## Deprecated & Superseded Approaches

- The dispatch's unconditional `captureException` on every handler failure, the inner report before the "Payment record not found" throw, and the sweep's still-failing Sentry error sent once per new id set per 24 hours are removed. A test that expects one Sentry event per re-drive is describing the old behaviour.
