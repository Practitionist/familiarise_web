# Rules for particular jobs

Read the section for the job you are changing. The behaviour is in [worker recovery](../../../../docs/jobs/04-worker-recovery.md) and the pages linked below.

## Expiry and owed refunds

[Expiry arms](../../../../docs/jobs/04-worker-recovery.md#expiry-and-refund-responsibility), [booking jobs](../../../../docs/booking/13-cron-jobs-and-background-tasks.md).

- Stamp the owed marker in the same transaction as the winning `EXPIRED` move, under the arm's existing key. Deliver after commit. Never stamp rows that were already expired, and never widen which unpaid requests can refund.
- Keep existing markers, keys and attempts. A partial marker or a count race holds only its own request, and a held partial marker makes the run unsuccessful while later requests go on. Other staging failures fail the arm; never turn one into a successful skip.
- Paid-unallocated: hold a plan that exceeds the payment envelope whole, never expire part of its liabilities. Running out of this run's allowance is a deferral, not an error.
- Its 16-second budget covers that family only, so never call the whole worker deadline-bounded or drained. `unallocatedHasMore` includes rows that need an operator; do not use it to keep retrying. When splitting phases, pass the same deadline and allowance and keep staged markers for delivery.

## Appointment reminders

Keep the fail-closed lease before staging email. Staged rows stop a later replay, not two unlocked runs at once.

## Organisation data exports

[Export claim and publication](../../../../docs/jobs/04-worker-recovery.md#export-claim-and-publication).

- Claim and finalise by compare-and-swap on the exact `startedAt`. Write the artifact owner row before upload. Never overwrite a path.
- Commit `READY` with its audit and outbox rows. Delivery after commit never writes `FAILED` and never exposes a raw provider error; logs carry only operation and export ids.
- Retire an owner row only after a metadata read answers `NoSuchKey`. A generic 404, or `exists()` false with an error, is not enough.
- Sign downloads from a fresh clock and recheck expiry after signing and after the audit write.

## Invoice capture recovery

[Captures and uncertain checkout state](../../../../docs/jobs/04-worker-recovery.md#invoice-captures-and-uncertain-checkout-state).

- Provider reads stay outside transactions, within the existing slice and time bounds.
- Retire only the exact inspected order reference of a `PAID` invoice, with its audit, after the capture is accounted or an empty, unpaid order is confirmed. Credit-note and bank-receipt paths keep it. An empty payment list does not close an order.
- A healthy run is not recovery per invoice. When changing the schedule, keep the six spare slots a day and run the 400-day cadence test.

## Retention

[Retention and alerting jobs](../../../../docs/jobs/housekeeping-bounds.md). The windows are in the [compliance skill's table](../../compliance/references/retention-windows.md).

- Bound every caller and repeat eligibility in the final write, so a requeued row survives. Keep the timestamps that retention is measured from.
- Carry the caller's start time through the maintenance check, lease admission and every slice.
- If a continuation probe fails, keep the committed counts.
- Check the deadline before each continuation probe, process organisation transactions one after another, and report `hasMore`. A failing oldest page needs repair, not a silent skip. A work bound is not permission to shorten a window.
- Auth tokens: a session is deleted and stamped into the access log in one transaction.
- Never prune a live booking's `BookingStatusHistory`.
- A missing heartbeat does not prove the old process stopped. Keep the six-hour stranded-run threshold.
- The consent sweeper only counts. It deletes only when a manual call sends `?delete=1`.
- Breach alerts: staged mail is not delivered mail. Never complete or abandon an unfinished digest because it is old; repair the staging failure.
- Test delete races on the disposable database tier only.

## Support

- Auto-close: rotate attempts with the compare-and-swap stamp `autoCloseLastAttemptAt`; never move a business timestamp to poll. Keep the refusal, payout-release and chat-ending transactions, keep samples of expected holds bounded, treat unreadable maintenance as a failure, and remember the 16-second budget covers auto-close only ([sweep](../../../../docs/support/07-sla-sweep.md)).
- Attachment cleanup: never delete from an orphan listing alone or revive a tombstone; delete outside the transaction, in bounded sequential batches. Finalisation rechecks eligibility through its `tx` ([ownership](../../../../docs/support/04-evidence-and-attachments.md#finalisation-and-cleanup-ownership)).

## Storage and documents

- Treat a delete as done only as [`removeObjects()` confirms it](../../../../docs/storage/01-storage-map-and-buckets.md): a receipt or `NoSuchKey`. An HTTP status or `exists()` alone is not evidence, and the caller keeps its retry.
- Plan-material commit: check rate limit, session and plan access, then the body and file policy, before answering a replay of the same upload grant. Keep the committed-row lookup outside cleanup catches, and verify first attachments outside the transaction, which repeats the replay lookup before the cap and insert ([documents](../../../../docs/documents/README.md)). Run the document suites with `--maxWorkers=2`.

## Stream organisation wind-down

[channel lifecycle](../../../../docs/stream/10-chat/02-channel-lifecycle.md). Write either completion marker only when the organisation added no error in the pass, compared with the count taken before its wind-down. One organisation's failure does not stop the others. Report row failures once a run. Do not add a ticker target on the strength of these markers.

## Maintenance booking remediation

[Explicit remediation](../../../../docs/maintenance/01-architecture.md#explicit-booking-remediation). Recheck the live overlap inside the cancellation transaction before loading the booking graph. Never truncate refund or notification obligations to fit capacity. A rejected or incomplete command must not record success.
