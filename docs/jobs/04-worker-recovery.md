---
title: What happens to work a run did not finish
type: reference
band: maintenance
audience: engineers who change a job, or look for why an obligation is still open
status: live
last-reviewed: 2026-12-24
---

# What happens to work a run did not finish

A run can stop early: its slice is full, its start budget is spent, a vendor is down, its lease is taken over or the platform kills it. Nothing is lost, because the work is a row in Postgres and a later run reads it again. This page says how each job finds that row and when it stops trying. What one run does is in [the run and lease page](03-job-machinery-catalog.md), and each job's cadence and limits are in the [job inventory](01-cron-jobs-reference.md).

## What a success proves

A successful HTTP answer, a held lease and a completed obligation are three different observations.

| Part                                | It does                                                            | It cannot show on its own                                       |
| ----------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------- |
| Ticker                              | Starts due jobs with their slice, offset and window                | That the business work finished, or that capacity is enough     |
| Cleanup route and admin Run door    | Authenticates, bounds the request and calls the one implementation | That an earlier invocation was cancelled                        |
| Job lease                           | Refuses a second concurrent run of the same job                    | Row ownership after a takeover, or order between different jobs |
| Domain transaction                  | Commits a transition together with the obligations it creates      | That a vendor accepted or delivered anything                    |
| Outbox drains and the refund marker | Retry the stored work with a stable identity                       | An exactly-once effect beyond the vendor's idempotency rule     |
| Health probe                        | Checks for recent finished runs in this environment                | That no row is overdue, or that a person got the alert          |

## How unfinished work is found again

Jobs keep no separate retry queue: the table that holds the work is the queue ([outboxes and owed work](05-outboxes-and-owed-work.md)). Each pattern below is a column on that table.

| Pattern        | How it works                                                                                                                                                                                                                               | Examples                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| Rotation       | Each pass stamps or touches the row, so a failing row moves behind fresh ones                                                                                                                                                              | `reconcile-refunds`, `handle-stuck-payouts`, `vest-referral-credits`  |
| Owed marker    | The obligation and its attempt count sit on the entity; at the cap a person is told                                                                                                                                                        | The owed refund on a payment, a platform incident's remedy            |
| Backoff ladder | `nextRetryAt` moves further out after each failure, then `DEAD_LETTER`. The outboxes do not share one ladder, and some access revocations never stop ([how long a row is retried](05-outboxes-and-owed-work.md#how-long-a-row-is-retried)) | The email, bell, webhook and vendor outboxes                          |
| Claim then act | A conditional stamp claims the row; a partial failure leaves the rest to the next run                                                                                                                                                      | `settle-cancelled-sessions`, `dunning`, `wallet-low-balance`          |
| Checkpoint     | The job returns `checkpoint`, and the next run resumes there; one saved mid-run with `lease.saveCheckpoint()` survives a run that fails or is taken over                                                                                   | `stream-sync`, `reconcile-sessions`, `reconcile-org-invoice-payments` |
| Durable report | The job keeps its own progress record                                                                                                                                                                                                      | `reconcile-ledgers` (`LedgerReconciliationReport`)                    |
| Age out        | A row older than a limit is marked terminal instead of retried forever                                                                                                                                                                     | `sweep-stuck-webhook-events` (7 days), `irp-uploader` (12 tries)      |

`readJobCheckpoint()` takes the newest `COMPLETED` or `FAILED` run row of that job that has a `checkpoint` key. Rows without the key are skipped however many there are, so configuration skips or a run that threw early do not reset the position. A JSON `null` means the walk reached the end and starts again. Held and skipped rows are `CANCELLED` and ignored. The walk restarts only when no row with the key is left, for example after old rows are pruned.

No refund, payout or invoice row records which run touched it. To trace one, use the run rows' `result.failures`, `SystemEvent` rows and [the trace queries](08-monitoring-and-tracing-failures.md#3-read-the-evidence). The stored summary keeps ids and counts, not what a gateway answered on each try.

### Polling rotation and bounds

The jobs that ask Razorpay or RazorpayX about a pending row read the least recently tried first (`lastReconciledAt`, never-tried first, then id). Every attempted lookup stamps the row: an unchanged answer, a temporary error and a timeout all count, or one slow row would take every run and starve the rest. The stamp records an attempt, not progress, and does not change `updatedAt`, so polling does not delay business ageing. A row the run never reached stays ahead. A payment lookup also needs 3 seconds of start budget, and a row skipped for that stays unstamped. One payment goes the other way: a capture the reconcile pass holds back only for its 15-minute evidence wait has its stamp cleared, so it waits with the never-tried rows, ahead of every order created after it, and the first run after the wait decides it however long the queue is. The wait is bounded, so this never holds a row at the head for long; any other deferred row is stamped and rotates. A timeout is still counted as a run failure.

Without a `?limit=`, one run takes 50 pending payments, 10 pending refunds or 25 abandoned top-ups; the ticker sends its own numbers. Payment and refund cohorts share their limit across their candidate queries. Refund polling keeps time back for the stranded cascades and the failure notices. A failure notice (up to 10 by default) stages its bell and email in the transaction that claims `failedNotifiedAt`, so a lost send stays in the outboxes. If that staging fails, the run is reported as unsuccessful and keeps its polling counts.

The invoice accrual rollup counts every organisation it looks at against its limit, including skipped ones, and stamps `lastAccrualRollupAt` even after a skip or failure, without changing `updatedAt`. Its `remaining` is a lower bound from one extra row, not a backlog count, and the bound is on organisations: one organisation's invoice can still carry many lines. A cursor failure is counted and does not undo invoices already committed, and rollup and cursor errors are reported once per run with the organisation and phase.

## A refund that is owed

When a booking ends and money must go back, the transaction that ends it also stamps the obligation on the payment: `refundOwedKey`, `refundOwedPaise`, `refundOwedReason`, `refundOwedAt` and `refundOwedAttempts`. A crash after the commit cannot lose it. Look for the two drivers: the door that created the debt tries at once, and `retry-auto-refunds` keeps trying.

```mermaid
sequenceDiagram
  accTitle: Owed refund from the ending transaction to retry
  accDescr: An expiry or cancel commits the ended booking with an owed marker. The door drives the refund once. If the gateway refuses it, the attempt is counted and the sweep drives again after a backoff. A success clears the marker. The third failure retires it and tells an operator.
  participant D as Expiry or cancel door
  participant P as Postgres
  participant G as Razorpay
  participant S as retry-auto-refunds
  participant O as Operator
  D->>P: one transaction, end booking and stamp the owed marker
  D->>G: driveRefundOwed, same key each time
  alt refunded
    G-->>D: refund
    D->>P: clear the marker
  else refused or unreachable
    D->>P: count the attempt, set refundOwedNextAt
  end
  S->>P: markers older than 15 min and due
  S->>G: driveRefundOwed
  G-->>S: refused a third time
  S->>P: keep the marker, stop driving it
  S->>O: SystemEvent, refund by hand
```

- A failed drive waits 1 hour, then 4 hours. The third failed drive (`MAX_REFUND_OWED_ATTEMPTS`) leaves the marker out of the sweep and tells an operator to refund by hand. A payment the gateway does not know spends the budget at once.
- A drive that leaves a `PENDING` refund, for example after an ambiguous gateway answer, spends no attempt; `reconcile-refunds` settles it by lookup.
- The sweep waits while a refund is `PENDING` or a dispute is live, and rests 6 hours while a settled dispute has no amount recorded.
- Markers older than 6 hours are reported once per set of ids per day.
- A refund already made with the same key is replayed, not repeated, and an operator's hand refund clears or reduces the marker first.

**Example.** Hannah Anderson cancels Charlotte Brown's consultation on Monday 11 January 2027 at 10:00 IST, and Charlotte is owed ₹1,180.00 (118,000 paise). The first drive fails at once and counts attempt 1. The sweep tries again about an hour later and fails (attempt 2), then about four hours after that. If the third try fails, the marker stays on the payment with `refundOwedAttempts = 3` and a `SystemEvent` asks for a refund by hand. A later tick can start a few seconds before the next-drive time, so each step can slip by one 15-minute slot.

### Expiry and refund responsibility

`expire-stale-requests` expires a pending consultation after 48 hours, a pending mentorship after 30 days, an approved request nobody paid after 7 days and a paid plan whose expert has not allocated 48 hours after capture.

- The pending-consultation, paid-unallocated and approved-unallocated arms stamp the owed marker in the same transaction as the `EXPIRED` transition and its history, under an arm-specific key, then drive it after the commit. If the whole set of markers cannot be written, the transition rolls back. A count mismatch from a concurrent writer skips only that request, keeping the other writer's key and retry state, and any other staging failure fails the arm. A request with no appointment can still expire.
- A request with an earlier partial marker is held, even with spent attempts: its amount, key, reason and attempts are kept, it is excluded before the page limit, and the arm reports one error so the run is not a success. Other requests go on.
- The unpaid pending-mentorship arm excludes paid rows, both in the read and in the write.
- Rows that were already expired without a marker are not stamped later. Neither the sweep nor the single-plan admin door rebuilds a debt from history.
- A request with a live reschedule proposal or an unplaced rescheduled slot is left to people.

## Export claim and publication

`process-data-exports` builds an organisation's export. Its lease fails closed, and it takes one job a run. A `PENDING` job, or a `PROCESSING` one whose attempt started more than 35 minutes ago, can be claimed. That is longer than the 90-second lease on purpose, because losing the lease does not cancel a running build. The claim writes a new `startedAt`, which is the attempt's identity: every terminal update needs `PROCESSING` and that exact value.

```mermaid
flowchart TB
  accTitle: Export claim, publication and expiry
  accDescr: A pending or stale job is claimed and its artifact owner row written before the upload. The bundle is built and uploaded to a new path. Publication commits READY with the audit and delivery rows. Seven days later the object is deleted and its absence confirmed before the owner row is removed.
  A["PENDING or stale PROCESSING job"] --> B["Claim, and write<br/>the artifact owner row"]
  B --> C["Check the requester,<br/>build the bundle"]
  C --> D["Upload to a path<br/>for this attempt"]
  D --> E["READY, audit, email and bell<br/>in one transaction"]
  E --> F["Outboxes deliver"]
  B --> G["After 7 days,<br/>delete the object"]
  G --> H["Confirm it is gone"]
  H --> I["Remove the owner row,<br/>mark the job EXPIRED"]
```

- A call that loses the claim does nothing. A superseded attempt can publish neither `READY` nor `FAILED`, and uploads never overwrite, because each attempt has its own path.
- A crash after the commit leaves the email and bell rows to their drains. A failed notice never turns `READY` back, and its log keeps only the export id, never the provider's error.
- A failed build marks the job `FAILED` with a fixed, safe message and writes a `SystemEvent` with the export id. No public result or outbox row carries a storage link or a raw database error. A requester who has lost the export grant gets `FAILED` too.
- The whole bundle is built in memory. One job a run bounds rows, not the size or time of a large organisation.

### Who owns the stored object

`OrgDataExportArtifact` records the bucket, path, attempt and expiry before the upload. It has no foreign key to the job or organisation on purpose, so deleting either cannot erase the duty to delete the file. Each attempt keeps its owner row for 7 days, even a failed one, because an immediate "not found" does not prove a live upload will never land. That grace assumes every invocation and vendor transfer ends far inside 7 days; check it again before changing runtimes.

The same run expires up to 10 owners, least recently tried first, so one stuck object cannot block the rest, and skips an attempt still `PROCESSING`. A successful remove call is not enough: the job then reads the exact path with `info()` and requires a `NoSuchKey` error. A missing bucket, a generic 404, a failed read or a present object keeps the owner row and fails the run. `exists()` can return false together with an error, so it is no evidence.

Mail and bell links open the signed-in export panel. A download checks access, export kind, `READY` and expiry, then signs the owner's path for at most 60 seconds, computed from a fresh clock, and refuses if the file expires during signing or the audit write. A role change stops new links; an issued link works until it expires ([Supabase downloads](https://supabase.com/docs/guides/storage/serving/downloads)). The user-facing rules are in [organisation data exports](../enterprise/40-compliance-and-data/03-data-export.md).

## Invoice captures and uncertain checkout state

`reconcile-org-invoice-payments` finds captured organisation invoice payments whose webhook was lost. It reads the stored gateway order of `ISSUED`, `OVERDUE` and `PAID`-with-a-reference invoices, and applies a captured INR payment through `applyOrgInvoiceCapture`. That Serializable transaction writes the receipt, journal, `PAID` move, audit and notification rows together. A capture that cannot settle the invoice is parked for an operator, never charged again and never refunded automatically ([parked captures](../finance/10-money-in/02-capture-confirmation-and-webhooks.md#captures-no-booking-or-invoice-can-take)).

**Bounds.** One fail-closed lease. Up to five invoices a run, in id order from a checkpoint that moves past failures and open orders too, then wraps. It admits no row after 10 seconds and waits at most 5 seconds for a gateway read. These bound admission and waiting; a timeout cancels no request and no write. If rows exist but the budget is spent before any is read, the run fails, so repeated cold starts cannot look healthy. The ticker gives six runs a day, so at most 30 inspections; N open invoices take at least `ceil(N / 5) * 4` hours for one rotation, which is not a recovery target per invoice. Measure how many invoices are open and how old they are before raising the volume.

**What the run reports.** A read or transaction failure fails the run. A parked capture raises an operator finding and answers 207, which the ticker still files as `ok`; because the message is also in `errors`, the run row reads `PARTIAL`.

**The retained order reference.**

- A settled invoice's order is retired only after the capture is accounted, or after an empty payment read is confirmed by a second order read that matches identity and currency and shows `created` or `attempted`, or `paid` with every parked capture refunded. A paid order with no visible capture, a live payment or unreadable evidence keeps the reference. An empty payment list alone does not close an order ([Razorpay order payments](https://razorpay.com/docs/api/orders/fetch-payments/?preferred-country=IN)).
- Settlement by bank transfer and booking-refund credit notes keep the old reference, so a later capture on it is still found and goes to unapplied receipts. A failed-attempt callback keeps it too.
- A captured amount must be a positive whole number of paise in INR. A capture in another currency is parked, as the webhook parks it, and counts as `unapplied`; an amount that cannot be read throws and the reference stays.
- A capture already parked stays parked, even if a later read matches the balance, so the same cash cannot settle twice.

**Checkout** (`.../invoices/[invoiceId]/pay`) inspects the stored order before making another. A gateway error or an inconclusive read of a paid order refuses the request. An unpaid order with a different amount is replaced only after a bounded payment read shows no live payment or capture. The new order is attached by compare-and-set to a still-payable invoice, recomputing the debt and auditing the replaced id; a concurrent winner is read back and checked. Gateway calls wait at most 5 seconds each within 20 seconds, a failed attachment never hands out an unowned order, and no gateway call runs inside a transaction.

**Dunning** reads the retained order before a suspension (only when `ENABLE_DUNNING_SUSPEND` is on), with a 5-second wait inside a 10-second stage budget. A capture settles the invoice; a live, unreadable or parked payment holds the suspension and counts a failed check. The suspension then rechecks a positive debt and matches the inspected reference.

**Limits.** These reads catch only what is visible when they run. A still-open order stays payable at Razorpay even after the local reference changes ([order states](https://razorpay.com/docs/api/orders/fetch-with-id/?preferred-country=IN)), so an old checkout tab can capture later and need a webhook or an operator. The audit keeps the old order id for people; no job reads it. Voiding an invoice and the overage credit path still clear the reference, and a reference lost earlier is not recovered. A healthy run does not show those gaps are closed.

## Job by job

One line per job. "Finds it by" is what a later run reads; "ends or asks a person" is where automatic retrying stops. Every job can also answer 409 when its lease is held and 503 under maintenance.

### Money in and refunds

The behaviour of each is described with the money rules: [refunds](../finance/30-refunds-disputes/01-refunds.md), [capture confirmation](../finance/10-money-in/02-capture-confirmation-and-webhooks.md) and [webhook recovery](../finance/70-operations/04-webhook-recovery.md).

| Job                                | Finds it by                                                                                                  | Ends or asks a person                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `sweep-stuck-webhook-events`       | Events unprocessed for 6 minutes, oldest first, claimed on `claimedAt`, 15 s each                            | Given up after 7 days; one Sentry error per run for a new failure kind; events still failing answer 207, which never escalates |
| `abandoned-payments`               | Old `PENDING` payments, lapsed pay links and reminders; skipped rows go to the back                          | A live gateway payment is skipped and reported                                                                                 |
| `reconcile-payment-status`         | `PENDING` 5 minutes to 7 days old, older orphans, orders closed (`EXPIRED` or `FAILED`) in the last 72 hours | An orphan is retired only if the gateway does not know it; unresolvable ids reported                                           |
| `reconcile-standalone-purchases`   | Pending purchases over 15 minutes old, failed ones under 7 days                                              | An order still empty after 24 hours is marked failed                                                                           |
| `reconcile-orphaned-confirmations` | Paid bookings still tentative after 15 minutes                                                               | A booking it cannot confirm is released and marked for refund                                                                  |
| `reconcile-orphaned-payments`      | Paid rows with no appointment after 60 minutes: refund                                                       | After 7 days, escrowed with an event for an operator                                                                           |
| `alert-orphaned-payments`          | Read-only, the same kind of row from the last 7 days                                                         | Any orphan fails the run; one `SystemEvent` per payment                                                                        |
| `reconcile-refunds`                | Pending refunds, placeholder resends for up to 23 hours, missing cascades, discovery                         | Placeholder failed after 24 hours; cascade dead-lettered after 3 re-drives                                                     |
| `retry-auto-refunds`               | Auto-refund markers and owed markers, after 15 minutes                                                       | 3 attempts, then an operator refunds by hand                                                                                   |
| `sweep-orphaned-topup-captures`    | Captured wallet top-ups not credited, 5 minutes to 30 days old                                               | A mismatch is never credited and is named until Razorpay shows it refunded; no retry count                                     |

### Earnings, payouts, disputes and ledger

See [earnings](../finance/40-payouts/02-earnings-lifecycle.md), [expert payouts](../finance/40-payouts/03-expert-payouts.md), [chargebacks](../finance/30-refunds-disputes/02-chargebacks.md) and [ledger integrity](../finance/20-ledger/06-integrity-and-reconciliation.md).

| Job                             | Finds it by                                                                     | Ends or asks a person                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sync-payment-earnings`         | Paid payments with no earnings, up to 500 a run                                 | A payment with no expert is paged once, then left out                                                                                            |
| `release-earnings`              | Pending earnings past `holdUntilAt`                                             | It catches its own error and returns `success: false`, so `errorLog` says only `Job returned FAILED`, and Sentry hears only of repeated failures |
| `create-payout-batch`           | Monday window; keys tied to the window, so a later slice skips what was batched | Failures answer 207; the rest is counted in `remaining`                                                                                          |
| `process-payouts`               | Approved payouts, five per rail, claimed before the call                        | Parked by design while live payouts are off; fails behind a lock or balance hold                                                                 |
| `handle-stuck-payouts`          | Payouts processing for over 24 hours, rotated                                   | Parked for an operator after 3 sends or 6 days; an unknown id is held                                                                            |
| `reconcile-payout-status`       | Pending or processing payouts 48 hours to 30 days old                           | A mismatch is listed as a discrepancy and never edited; the text and payout id are only in the log and the response, and the row stores a count  |
| `reconcile-disputes`            | Open disputes, near deadline first, and a discovery pass from its checkpoint    | A clawback writes a `SystemEvent`                                                                                                                |
| `reconcile-ledgers`             | Resumes the report's cursor; a same-day finished verdict is reused              | Drift freezes the account's wallet spend and answers 207                                                                                         |
| `reconcile-gateway-settlements` | One continuation record in its checkpoint, day by day                           | Mismatched and held settlements are reported                                                                                                     |
| `large-action-digest`           | The previous IST day only; an admin with that day's row is skipped              | A failed day must be rerun the same day                                                                                                          |

### Organisation billing and tax

See [invoices and dunning](../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md), [GST invoices](../finance/60-tax/02-gst-invoices-and-credit-notes.md) and [TDS returns](../finance/60-tax/03-tds-rules-and-returns.md).

| Job                               | Finds it by                                                                                                   | Ends or asks a person                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `reconcile-org-invoice-payments`  | Keyset checkpoint over invoices with a stored order ([above](#invoice-captures-and-uncertain-checkout-state)) | Parked captures wait for an operator                                                 |
| `abandoned-org-top-ups`           | Pending top-ups older than 48 hours, rotated                                                                  | Failed only if the order holds no payment; a late payment is still credited          |
| `generate-subscription-invoices`  | Subscriptions whose next invoice is due                                                                       | A failure, such as a duplicate invoice number, leaves no marker and no attempt count |
| `settle-invoice-accruals`         | Organisations with accruals before the window, rotated                                                        | One `INVOICE` event per run lists the failures                                       |
| `advance-program-cycles`          | Ended program assignments; a unique successor blocks a double roll                                            | Failures counted and retried                                                         |
| `auto-renew-contracts`            | Expiring auto-renew contracts; a unique successor blocks a double renewal                                     | Failures counted and retried                                                         |
| `expire-contracts`                | Active contracts past `effectiveTo`                                                                           | No failure counter                                                                   |
| `sweep-abandoned-overage-charges` | Never-started member charges after 7 days                                                                     | A failed row stays `PENDING`, yet the run answers success                            |
| `timeout-member-overages`         | Member overages unpaid after 14 days                                                                          | Rows that threw are only in `errored`; the run row reads `COMPLETED`                 |
| `dunning`                         | A stamp per stage is the claim; up to 3 reminders, 7 days apart                                               | Suspension only with `ENABLE_DUNNING_SUSPEND`                                        |
| `wallet-low-balance`              | Wallets under their floor, 24-hour cooldown per account                                                       | Notice only                                                                          |
| `msme-payment-alerts`             | Organisation payouts within 5 days of the deadline                                                            | One email to finance                                                                 |
| `irp-uploader`                    | Pending e-invoices issued in the last 30 days, oldest first                                                   | `FAILED` after 12 tries; past 30 days it stays `PENDING` and is never selected       |
| `heal-consumer-invoices`          | Paid payments of the last 90 days with no invoice, 15 minutes after their last update                         | Payments with a credit-note refund are left to people                                |
| `gst-outward-register-export`     | The monthly window mints missing invoices first; a stamp keeps the first report                               | A rerun or `?period=` rebuilds a month                                               |
| `tds-return-draft`                | The quarterly window; read-only apart from the uploads                                                        | The filing stamp is set when an admin records it                                     |

### Bookings, sessions and support

See the [booking lifecycle](../booking/06-booking-lifecycle.md) and [booking jobs](../booking/13-cron-jobs-and-background-tasks.md).

| Job                                 | Finds it by                                                                        | Ends or asks a person                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `expire-stale-requests`             | Requests past their deadline ([above](#expiry-and-refund-responsibility))          | Partial markers are held and reported                                      |
| `expire-unpaid-trials`              | Lapsed unpaid trials, and cancelled ones whose call is still live; failures rotate | No money moves                                                             |
| `reschedule-proposals`              | Open proposals past their lifetime; restores the released slots                    | A slot taken meanwhile is counted as unrestored                            |
| `tentative-occurrences`             | Unpaid tentative slots older than 24 hours                                         | Skips live trials and open reschedules                                     |
| `appointment-reminders`             | Sessions in the 24 h, 1 h and 15 min windows                                       | A stable bell key stops a repeat                                           |
| `auto-complete-appointments`        | Sessions past their end; evidence from Stream                                      | An inconclusive paid session is left `UNVERIFIED` for a person             |
| `detect-expert-no-shows`            | Consultations 120 minutes past their end, oldest first                             | Only proposes; the confirmation claims the refund                          |
| `settle-cancelled-sessions`         | Cancelled class sessions not made up in 14 days, until `seatsSettledAt`            | A held paid seat writes one event and waits                                |
| `settle-platform-incidents`         | Each step is keyed, so a killed run converges                                      | A remedy is dead-lettered after 3 tries; "Settle now" gives the tries back |
| `maintenance-booking-remediation`   | The unfinished item with the fewest attempts, one a run                            | No cap; the error stays on the item                                        |
| `reconcile-occurrence-availability` | A scan of occurrences that still hold time                                         | Double bookings are reported, never edited                                 |
| `reconcile-sessions`                | Meetings past their booked end, five a run, from a checkpoint                      | Failures reported once per run                                             |
| `support-sla-sweep`                 | Cases by SLA due time, auto-close after 28 days                                    | Errors collected and reported once                                         |
| `vest-referral-credits`             | Qualifying referrals; waiting and failing ones are touched to rotate               | Voided or deferred by the referral rules                                   |
| `expire-referral-credits`           | Credits past expiry, in the monthly window                                         | Failures counted, run is partial                                           |

### Delivery and vendor steps

The outbox rows, attempts and dead letters are in [outboxes and owed work](05-outboxes-and-owed-work.md), and email in [the email page](../email/README.md).

| Job                         | Finds it by                                                              | Ends or asks a person                                                             |
| --------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `drain-email-outbox`        | Due rows; a quota or rate refusal stops the whole drain until a deadline | `DEAD_LETTER` after 5 tries or a terminal error; ops chat                         |
| `drain-notification-outbox` | Due rows, re-sent under the same transaction id                          | `DEAD_LETTER` after 5 tries or a terminal error                                   |
| `drain-webhook-outbox`      | Due rows; an in-flight row is stale after 10 minutes                     | `DEAD_LETTER` on the fifth failure; a terminal 4xx or a disabled endpoint at once |
| `drain-vendor-revocations`  | Failed Stream and storage steps, oldest first                            | Gives up after 6 tries, except access removals, which retry daily                 |
| `novu-step-failure-probe`   | The last 4 hours of Novu's activity feed                                 | A failed in-app step becomes a dead-letter row for a person                       |

### Stream, recordings and files

See [Stream webhooks and jobs](../stream/40-platform/03-webhooks-and-jobs.md), [the recording transfer runbook](../stream/30-recordings/06-transfer-worker-runbook.md) and [the storage map](../storage/01-storage-map-and-buckets.md).

| Job                                 | Finds it by                                                                                          | Ends or asks a person                                                                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `reconcile-chat-channels`           | Due channel rows; a failure waits 5 minutes, doubling to a day, without limit                        | Leaves a channel alone if an audit would remove over half its people; 100 freezes a run                                                    |
| `stream-sync`                       | Pages of Stream users from a checkpoint                                                              | An erased person is hard-deleted only when nothing is still owed                                                                           |
| `wind-down-deactivated-orgs`        | Deactivated organisations from a checkpoint                                                          | The first error of a run is reported                                                                                                       |
| `expire-recordings`                 | Retention rule, resumed from a checkpoint                                                            | Vendor failures reported once per run                                                                                                      |
| `reconcile-orphaned-recordings`     | Recent meetings that claim a recording with no row                                                   | A cap sets `hasMore`                                                                                                                       |
| `transfer-recordings`               | One retry-eligible recording a run, soonest to expire                                                | 12 attempts; reported at 3 attempts or 72 hours before the source expires                                                                  |
| `purge-deleted-documents`           | Documents 90 days after the last session, then 7 days of grace                                       | Failures retried next run                                                                                                                  |
| `reconcile-document-storage`        | Objects without rows and rows without objects; `upload-staging` uploads over 24 hours old, 500 a run | Refuses a bucket that looks wrong; missing files answer 207; the staging sweep also removes an upload that lands after its owner's erasure |
| `reconcile-digital-product-storage` | Superseded and abandoned objects, one bucket page a run from a checkpoint                            | Refuses a suspicious page and fails                                                                                                        |

### Exports, retention and watching

Retention windows are in [retention and alerting jobs](housekeeping-bounds.md), and alerts in [monitoring](08-monitoring-and-tracing-failures.md).

| Job                                 | Finds it by                                                | Ends or asks a person                                                                        |
| ----------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `process-data-exports`              | [Above](#export-claim-and-publication)                     | A failed build is not retried                                                                |
| `drain-admin-run-requests`          | Lost or stale admin run requests                           | Three attempts ([why](03-job-machinery-catalog.md#why-a-long-admin-run-is-a-stored-request)) |
| `remind-product-reviews`            | Purchases opened 5 to 30 days ago with no reminder         | Older ones are marked skipped                                                                |
| `expire-stale-collaborator-invites` | Invitations unanswered for 14 days, reminder 3 days before | Unreached rows wait a day                                                                    |
| `catch-up-review-scores`            | Experts whose score is due, by id from a checkpoint        | A failed expert is retried next pass                                                         |
| `sweep-verification`                | Stale verification requests and unused files               | Reminds at 7 days, closes at 14                                                              |
| `purge-unverified-users`            | Accounts unverified for 7 days, or not onboarded for 30    | A failed purge is retried the next day                                                       |
| `auth-tokens`                       | Expired tokens, sessions and access-log rows               | Stops at its budget; the next run continues                                                  |
| `expire-onboarding-drafts`          | Drafts idle for 90 days                                    | A draft saved after selection survives                                                       |
| `archive-webhook-events`            | Old webhook events and deliveries, in batches              | An unfinished run reports `hasMore`                                                          |
| `consent-retention-sweeper`         | Expired consent records, counted                           | The ticker never deletes; only a manual call with `?delete=1`                                |
| `prune-audit-logs`                  | Audit rows past their window, one slice a day              | A backlog drains a slice a day                                                               |
| `prune-system-events`               | `SystemEvent` rows past 400 days                           | `hasMore` when rows remain                                                                   |
| `prune-system-job-executions`       | Old run history and secondary tables, in pages             | Closes a `RUNNING` row with no heartbeat for 6 hours                                         |
| `databreach-deadline-alerts`        | The oldest unfinished alert digest, in recipient slices    | Complete only once every slice is staged                                                     |
| `sentry-ingest-canary`              | Reads Sentry's outcomes for the last day                   | Emails when ingest is unhealthy; 207                                                         |
| `stream-control-plane-drift`        | Compares Stream's settings with the expected ones          | Drift is reported once                                                                       |
| `ops-digest`                        | Reads the queues and vendors                               | A failed send fails the run; a repeat is one extra email                                     |

## Failure boundaries

| Interruption or race                          | What survives, and how it recovers                                                                                                             |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Death after an export claim                   | `PROCESSING` stays; a later reclaim takes a new attempt value                                                                                  |
| Death after upload, before `READY`            | The owner row survives and later deletes the unpublished file                                                                                  |
| An old attempt finishes after a reclaim       | Its final write loses; its separate path cannot replace the new file                                                                           |
| The publication transaction fails             | `READY`, the audit and the outbox rows do not partly commit                                                                                    |
| Notification provider fails after publication | `READY` stays; the drains retry their rows                                                                                                     |
| A delete times out or the presence read fails | The owner row stays; no claim that the file is gone                                                                                            |
| The organisation or job is deleted            | The owner row remains until deletion is confirmed                                                                                              |
| Process dies between expiry and refund        | The owed marker survives and the sweep refunds under the same key                                                                              |
| Another flow wins a booking transition        | The conditional expiry loses and creates no debt                                                                                               |
| A lease is taken over mid-run                 | The signal stops new rows and gateway calls; rows done stay done ([takeover](03-job-machinery-catalog.md#31-a-takeover-and-the-run-that-lost)) |

A lost lease stops work from starting, not from finishing. The row in flight completes, and its own conditional write keeps the new run from repeating it.

Mocked tests can cover these interruptions through the real job functions. They do not show deployed throughput, storage permissions, backlog drain or gateway behaviour.

## Where in code

- `lib/cron/cleanup-registry.ts`: every job's slice and `summarize`
- `scripts/cleanup/process-data-exports.ts`, `app/api/organizations/[orgId]/data-exports/[exportId]/download/route.ts`
- `lib/payments/billing/reconcile-invoice-payments.ts`, `app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pay/route.ts`, `jobs/billing/dunning.ts`
- `lib/payments/operations/refund-owed.ts`, `lib/payments/operations/owed-refund-failure.ts`, `scripts/payments/retry-auto-refunds.ts`, `scripts/appointments/expire-stale-requests.ts`
- `scripts/refunds/reconcile-pending-refunds.ts`, `scripts/payments/reconcile-payment-status.ts`, `lib/payments/payouts/reconcile-cursor.ts`
- `lib/retry/backoff.ts`, `lib/cron/with-cron-lock.ts`

## Deprecated & Superseded Approaches

- **An export worker that read only `PENDING`** left a killed `PROCESSING` job invisible forever, uploaded over one shared path and stored a 7-day bearer link on the job and in notices. Attempt owners, new paths and confirmed expiry replace it.
- **Export notices inside the build's error handler** could turn a finished export into `FAILED` with raw error text. They are staged atomically with `READY`.
- **Expiry arms that kept paid ids in memory** and refunded after the commit lost the debt if the process died. The marker is written in the winning transaction.
