---
title: Money runbooks
type: how-to
audience: on-call engineers and finance operators with admin access
status: live
last-reviewed: 2026-12-24
---

# Money runbooks

Each runbook starts from a symptom, shows how to confirm it, names the door or job that fixes it, and says what a good result looks like. The Backlog tab of System health lists most of this work already, and its "How to fix" links open these sections.

## Before you start

- **Run a job** from the All jobs tab of System health, or with `POST /api/cleanup/<slug>?limit=10` and `Authorization: Bearer $CRON_SECRET` ([running a job by hand](01-scheduled-jobs.md#running-a-job-by-hand)). Only production runs jobs, so a deploy preview cannot be used as a rehearsal.
- **Queries are read-only.** Never edit a `Payment`, `Refund`, payout or earning row by hand: every status change is a compare-and-set, and a hand `UPDATE` defeats it. Never run `prisma db push` or a `db:*` script to fix data.
- **In maintenance** most doors and money jobs are refused ([what each phase blocks](03-maintenance-gate-and-recovery.md)).
- **Stop and ask** whenever the database and the Razorpay or RazorpayX dashboard disagree about whether money moved, or a fix would need a row edited.

```mermaid
flowchart LR
  accTitle: Money in, to the runbook
  accDescr: A buyer or organisation symptom leads to runbook one, two, three, six, seven or nine.
  Q{"A buyer or<br/>organisation"} --> A["Paid, no booking: 1"]
  Q --> B["Top-up not credited: 2"]
  Q --> C["Refund not arriving: 3"]
  Q --> D["Overage stuck: 6"]
  Q --> E["Invoice wrong: 7"]
  Q --> F["Sessions voided<br/>by an outage: 9"]
```

```mermaid
flowchart LR
  accTitle: Money out and books, to the runbook
  accDescr: A payee, organisation or ledger symptom leads to runbook four, five, eight or ten, or to the ledger drift runbook.
  Q{"A payee or<br/>the books"} --> A["Payout not paid: 4"]
  Q --> B["Earning stuck: 5"]
  Q --> C["Cycle or contract<br/>did not roll: 8"]
  Q --> D["Alert missing: 10"]
  Q --> E["Balances disagree:<br/>ledger drift runbook"]
```

## 1. A buyer paid but has no booking

**Confirm.** Three lists show it.

- A `SystemEvent` with correlation id `orphaned-payment:<paymentId>`, filed by `alert-orphaned-payments` for the last 7 days. That job answers 500 while any exist, so it shows as failed in the tick log.
- Backlog, "Captures parked for manual recovery": the payment's `description` starts `REQUIRES_MANUAL_RECOVERY:` and no sweep will touch it.
- Backlog, "Captures no booking or invoice can take": no payment can accept the money.

```sql
SELECT id, "paymentIntent", "gatewayPaymentId", "amountPaise", "createdAt", description
FROM "Payment"
WHERE "paymentStatus" = 'SUCCEEDED' AND "appointmentId" IS NULL
  AND "deletedAt" IS NULL AND "parentPaymentId" IS NULL
  AND "paymentIntent" NOT LIKE 'overage:%'
  AND (description IS NULL OR (description NOT LIKE 'Auto-refund%'
       AND description NOT LIKE 'Digital product sale:%'))
ORDER BY "createdAt" DESC LIMIT 25;
```

**Fix, in order.**

1. **Wait for the healers**, unless the row is parked. `reconcile-orphaned-confirmations` re-runs slot confirmation after 15 minutes. `reconcile-orphaned-payments` takes payments 60 minutes to 7 days old: it links the booking when the buyer has exactly one tentative, unpaid one, refunds when there is none, and leaves two or more alone.
2. **Capture never recorded** (the row is not `SUCCEEDED`): see [webhook recovery](04-webhook-recovery.md).
3. **Recover the booking** through `POST /api/payments/[paymentId]/recover` (no button; step-up, reason, corrected `metadata`). The booking target must equal the notes on the Razorpay order, so it cannot book another expert.

   | Answer                                                   | Meaning and next step                                                                                            |
   | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
   | `PAYMENT_RETURNED`                                       | A refund, owed-refund or auto-refund marker, or open or lost dispute exists. Finish that; do not force a booking |
   | `RECOVER_TARGET_MISMATCH`, `RECOVER_TARGET_UNVERIFIABLE` | The metadata differs from the order, or the order cannot prove it                                                |
   | `RECOVERY_NOT_CONFIRMED`                                 | The booking was refused (full, overlap, amount). The money is being refunded                                     |
   | `CAPTURE_IN_PROGRESS`                                    | Retry in a few minutes                                                                                           |
   | `ALREADY_RECOVERED`                                      | A booking is already linked                                                                                      |

4. **Or refund.** Open the payment under Money and press **Issue refund**. A parked capture with no payment has **Refund to source** on its Backlog row, and "Send refund again" if the gateway never answered.
5. **Older than 7 days** and unparked, nothing heals it: a `WARN` event `orphan-escrow:<paymentId>` and one Sentry message wait for you. Use step 3 or 4.

**Verify.** The payment shows an appointment, or a `Refund` of the full amount reaches `SUCCEEDED`.

## 2. A wallet top-up was paid but not credited

**Confirm** on the Backlog tab, "Top-ups captured but never credited", or with:

```sql
SELECT "gatewayOrderId", "gatewayPaymentId", "amountPaise", "capturedAt", status
FROM "WalletTopUp"
WHERE status IN ('PENDING', 'FAILED') AND "gatewayPaymentId" IS NOT NULL
  AND "captureRefundedAt" IS NULL
ORDER BY "capturedAt" LIMIT 25;
```

**Fix.** `sweep-orphaned-topup-captures` (every 15 minutes) re-runs the idempotent `confirmTopUp` for captures 5 minutes to 30 days old. It credits only a payment Razorpay recorded on the row's order, at the row's amount. Run it by hand to skip the wait.

- **It answers 200** with the row in `recredited`: done.
- **A 207** means a top-up is still not credited, or does not match: read `errors`. A late capture whose card refund could not be sent is listed there.
- **Mismatched order or amount** (named in the sweep's alert): it is never credited. Check the payment in the Razorpay dashboard, refund the captured amount to the card there, and record the refund in the support case. The next sweep reads the payment as refunded, sets `captureRefundedAt` and the row leaves the Backlog.
- **Older than 30 days** the sweep no longer reads the row, so a refund made later is not seen and it stays listed. Stop and ask.

The abandoned top-up job never deletes a row with `capturedAt` set, so the money is not lost.

**Verify.** `status = 'CONFIRMED'` and the wallet shows the credit; for a closed mismatch, `captureRefundedAt` is set and there is no credit. See [wallet and top-ups](../50-b2b/02-wallet-and-top-ups.md).

## 3. A refund is not landing

**Confirm** which kind it is.

```sql
-- A refund row the gateway has not settled
SELECT id, status, "refundId", "amountPaise", "createdAt", "paymentId"
FROM "Refund"
WHERE status = 'PENDING' AND "createdAt" < now() - interval '1 hour'
ORDER BY "createdAt" LIMIT 25;

-- A refund a booking owes but has not sent
SELECT id, "refundOwedKey", "refundOwedPaise", "refundOwedAttempts", "refundOwedNextAt"
FROM "Payment" WHERE "refundOwedKey" IS NOT NULL;
```

| What you see                                                                         | Who fixes it, and when to step in                                                                                                                                                    |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PENDING` refund row                                                                 | `reconcile-refunds` asks Razorpay, and resends a request Razorpay never got within 23 hours. A normal refund takes days                                                              |
| Owed marker, attempts under 3                                                        | `retry-auto-refunds`: after a failure it waits 1 hour, then 4. Leave it unless the buyer needs the money now                                                                         |
| Owed marker, attempts 3 (Backlog "Refunds the bookings owe")                         | Paged once. Send it with **Issue refund**                                                                                                                                            |
| Capture refund that gave up (`Auto-refund stuck:`, "Automatic refunds that gave up") | Send it with **Issue refund**                                                                                                                                                        |
| Failed with `GATEWAY_NOT_FOUND`                                                      | These keys do not know the payment. Do not press Issue refund, it fails the same way. Check `gatewayPaymentId` and whether test or live keys captured it, and refund in that account |
| `SUCCEEDED` but `cascadedAt` empty                                                   | `reconcile-refunds` re-drives the earnings cascade up to 3 times, then leaves it to you                                                                                              |

A third failure comes about 5 hours after the booking ended. A marker still open after 6 hours is also listed daily as a `WARN` event.

**Sending by hand.** Any operator refund settles the owed one as far as it goes, and the dialog says what is left (`metadata.settledOwed`). If your refund later fails, what it settled goes back on the payment and is retried. While the owed refund is being sent the door answers `OWED_REFUND_IN_FLIGHT`: wait, then check again. If it already went out, the door answers `OWED_REFUND_ALREADY_SENT` and clears the marker; no money moves. A credit restoration cannot be returned in part (`OWED_RESTORATION_WHOLE`). The full table is in [released seats and owed refunds](../30-refunds-disputes/04-released-seats-and-owed-refunds.md#a-hand-refund-settles-the-owed-refund). Failure rules are in [refunds](../30-refunds-disputes/01-refunds.md#5-when-a-refund-does-not-finish).

**Verify.** `Refund.status = 'SUCCEEDED'`, the credit note exists and `refundOwedKey` is empty.

## 4. A payout was not paid

**Confirm** from Money, Payouts, or with:

```sql
SELECT id, status, "providerPayoutId", "failureReason", "failureClass",
       "needsReconciliationAt", "holdGates", "approvedAt"
FROM "ExpertPayout"
WHERE status IN ('PENDING', 'APPROVED', 'PROCESSING', 'FAILED')
ORDER BY "createdAt" DESC LIMIT 25;

SELECT id, "organizationId", status, "gatewayPayoutId", "failureReason",
       "needsReconciliationAt", "platformApprovalRequiredAt", "platformHeldAt"
FROM "OrganizationPayout"
WHERE status IN ('PENDING', 'APPROVED', 'PROCESSING', 'FAILED')
ORDER BY "createdAt" DESC LIMIT 25;
```

```mermaid
flowchart TB
  accTitle: Why a payout has not been paid
  accDescr: A pending payout waits for approval, an approved one waits on a gate, a processing one is with the gateway or parked for a person, and a failed one returned its earnings.
  S{"Status?"}
  S -->|"PENDING"| A["Waits for approval"]
  S -->|"APPROVED"| B["A gate holds it"]
  S -->|"PROCESSING"| C{"needsReconciliationAt<br/>set?"}
  C -->|"yes"| P["A person settles it"]
  C -->|"no"| J["Jobs ask RazorpayX"]
  S -->|"FAILED"| F["Earnings are back<br/>to READY"]
```

- **`PENDING`.** An administrator approves it; `holdGates` says why it was not approved by rule ([gates](../40-payouts/03-expert-payouts.md#risk-gates)).
- **`APPROVED`.** Read the `notice` in the last `process-payouts` run (`result` on its `SystemJobExecution` row). Do not run the job just to read it: a run sends payouts. It names live payouts off (`ENABLE_LIVE_PAYOUTS` not `"true"`: rows stay `APPROVED` by design), an administrator's Stop, or a daily cap. A failed run means a held lock or a short RazorpayX balance. A paused expert is skipped, and an organisation payout can wait for platform co-approval or carry `platformHeldAt`.
- **`PROCESSING`.** Normal for up to a day on a bank rail. `handle-stuck-payouts` asks RazorpayX after 24 hours and `reconcile-payout-status` polls after 48 hours. A `gateway-outcome-unknown` note means the call may have been accepted. Do not retry it by hand.
- **Parked** (`needsReconciliationAt` set). No job touches it. Settle it by API after checking the RazorpayX statement ([settling it](../40-payouts/07-failed-and-lost-payouts.md#settling-it)). **Stop and ask** if the statement does not settle it.
- **`FAILED`.** Never submitted or definitively rejected. The earnings go back to `READY` for a later payout and any clawback recovery on it is released; `failureClass` decides whether there is an automatic retry, and a bad account must be verified again ([failure classes](../40-payouts/07-failed-and-lost-payouts.md#failure-classes-and-what-each-one-does)).

**To stop money while you look**, pause the expert or press Stop ([operator controls](../40-payouts/01-how-payouts-work.md#5-the-operator-controls)).

**Verify.** The row reaches `COMPLETED` on the `payout.processed` webhook, and `reconcile-ledgers` raises no `COMPLETED_PAYOUT_WITHOUT_LEDGER_TXN`.

## 5. An earning will not release

A young earning is not stuck. `release-earnings` moves it to `READY` after its hold: 48 hours for a consultation or webinar, 168 for a mentorship or digital product, 24 for a class, plus 3 days for a new expert. An organisation-sponsored earning can also wait in `PENDING_TRUST` ([earnings lifecycle](../40-payouts/02-earnings-lifecycle.md#pending_trust)).

**Confirm** the holds:

```sql
SELECT e.id, e.status, e."holdUntilAt", h.reason, h."sourceRef", h."placedAt"
FROM "ExpertEarnings" e
JOIN "EarningsHold" h ON h."expertEarningsId" = e.id AND h."releasedAt" IS NULL
ORDER BY h."placedAt" DESC LIMIT 25;
```

**Fix by reason.** The earning stays `HELD` until every hold is released, and only the last release restores its status.

| Reason                   | How it is released                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `DISPUTE`                | When the dispute settles. Never by hand                                               |
| `OVERAGE`                | When the member overage is paid or settled to the organisation (runbook 6)            |
| `SUPPORT_CASE`           | Through the support case that placed it                                               |
| `OPERATOR`, `MODERATION` | Money, Payouts, Earnings tab, **Release** (refused while a refund or dispute is open) |

`EARNING_HELD_FOR_SHARE` and `EARNING_HELD_FOR_TOP_UP` mean the hold waits for an answer in Refunds, "Needs human": answer it there ([owed refunds](../30-refunds-disputes/04-released-seats-and-owed-refunds.md#when-another-refund-is-already-owed)).

**An owed refund holds earnings without a hold row.** A `PENDING` earning past `holdUntilAt` waits while its payment owes a refund:

```sql
SELECT 'expert' AS arm, e.id, p.id AS payment, p."refundOwedKey", p."refundOwedAttempts"
FROM "ExpertEarnings" e JOIN "Payment" p ON p.id = e."paymentId"
WHERE e.status = 'PENDING' AND e."holdUntilAt" <= now() AND p."refundOwedKey" IS NOT NULL
UNION ALL
SELECT 'organisation', o.id, p.id, p."refundOwedKey", p."refundOwedAttempts"
FROM "OrganizationEarnings" o JOIN "Payment" p ON p.id = o."paymentId"
WHERE o.status = 'PENDING' AND o."holdUntilAt" <= now() AND p."refundOwedKey" IS NOT NULL
LIMIT 25;
```

It releases on the next run after the marker clears, so fix the refund (runbook 3). Every confirmed failure counts toward the three attempts, so a refund that never goes out reaches the queue. Never clear `refundOwedKey` by SQL: the buyer is still owed the money.

**A marker whose refund already went out** still holds the earnings. Find it:

```sql
SELECT p.id AS payment, p."refundOwedKey", r."refundId", r."amountPaise", r."createdAt"
FROM "Payment" p
JOIN "Refund" r ON r."dedupeKey" = p."refundOwedKey" AND r.status = 'SUCCEEDED'
WHERE p."deletedAt" IS NULL ORDER BY r."createdAt";
```

Confirm the refund in the Razorpay dashboard by `refundId`, then press **Issue refund** on the payment and submit once. The door answers that the money already went back and clears the marker without moving any. Submit again only if more is owed on top.

**Verify.** The earning is `READY` and appears in the next batch.

## 6. A member overage is stuck pending

A `CHARGE_MEMBER` overage still `PENDING` counts toward the program's per-cycle ceiling, so enough of them block new overage on that assignment.

```sql
SELECT id, "chargeStatus", "chargeFailureReason", "chargeTimedOutAt", "createdAt"
FROM "OverageEvent"
WHERE "overageBehavior" = 'CHARGE_MEMBER' AND "chargeStatus" = 'PENDING'
ORDER BY "createdAt" LIMIT 50;
```

**Fix.** `sweep-abandoned-overage-charges` fails a charge the member never started, after 7 days, silently. `timeout-member-overages` fails one still unpaid after 14 days, stamps `chargeTimedOutAt` and tells the member. Run the matching job only for rows older than its window; younger rows are money the member really owes. If the base could not return to the organisation's accrual, an administrator settles the failed overage to the organisation (`POST /api/admin/organizations/[orgId]/overages/[overageEventId]/settle-to-org`, step-up, reason). Never set `chargeStatus` to `CHARGED` by hand.

**Verify.** The ceiling frees and `OVERAGE_COUNT_DRIFT` does not fire.

## 7. An invoice is overdue, escalating wrongly, or not generated

**Dunning** (`dunning`, 00:10, 01:10 and 02:10 UTC) moves a past-due `ISSUED` invoice to `OVERDUE` and notifies the organisation's finance roster, then reminds every 7 days, three times. It only chases organisations that are `ACTIVE`, `PENDING_VERIFICATION` or `SUSPENDED`. With `ENABLE_DUNNING_SUSPEND` set to `"true"`, 7 days after the last reminder it also stamps `dunningSuspendedAt`, at most 20 a day, and checkout refuses the organisation's new sponsored bookings until the invoice is paid.

- **Backlog "Overdue invoice notices not sent", or no reminder:** check the invoice's `dueDate` and the organisation status, then run `dunning`.
- **Duplicate reminders:** check delivery in Novu first; the claim on `lastDunningReminderAt` makes a double claim very unlikely.
- **Stopped after three:** by design (the count and the interval are code constants). Further collection is manual.

**Not generated.** `generate-subscription-invoices` (daily from 03:05 UTC) bills each due `BillingSubscription`. `settle-invoice-accruals` (the 1st of the month) rolls accrued bookings into one invoice per organisation. Run the job and read its summary; a re-run never bills twice.

**The organisation cannot pay it online.** Read the code `/pay` answers.

| Code                              | What to do                                                                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `PAYMENT_CAPTURE_REQUIRES_REVIEW` | A capture did not match the debt. Refund it from "Captures no booking or invoice can take"                                               |
| `PAYMENT_CAPTURE_UNCONFIRMED`     | With a refund pending, wait. With none, compare the order's payments at Razorpay with the stored webhook events before anyone pays again |
| `PAYMENT_IN_PROGRESS`             | An attempt is still processing. Wait                                                                                                     |

After a refund is processed, the next "Pay" makes a new order; nothing is cleared by hand. `reconcile-org-invoice-payments` marks an invoice paid when the capture's confirmation never arrived. See [invoices](../50-b2b/04-invoices-purchase-orders-and-dunning.md).

## 8. A program assignment or contract did not roll

**Assignment.** `ACTIVE`, `rolledAt` empty and `periodEnd` past means it waits for `advance-program-cycles` (25 a run). It rolls only when the contract is `ACTIVE`, auto-renews and the next period fits the term; otherwise it closes with no successor. It skips programs that are archived or not `ACTIVE`, and organisations that cannot be billed. Never create a successor by hand: the unique `[programId, orgMembershipId, periodStart]` and `rolledToAssignmentId` are the only guards against two.

**Contract.** `autoRenew`, `ACTIVE`, `effectiveTo` past and `autoRenewedAt` empty means it waits for `auto-renew-contracts`, which in one transaction creates the successor, moves the programs and expires the old contract. A unique-key error on `supersededByContractId` means another run renewed it. Never leave two `ACTIVE` contracts on one organisation.

**When unsticking by hand**, renew first and run `expire-contracts` last (it gives an un-renewed auto-renew contract one day). Fix the contract before re-running `advance-program-cycles`: a failed renewal makes it close every assignment instead of rolling it.

## 9. A platform outage voided sessions (incident settlement)

When the call platform or the app fails for everyone, an administrator declares the window on the Incidents tab of System health ([the rules](02-admin-money-doors.md#declaring-a-platform-incident)). `settle-platform-incidents` then voids every eligible overlapping session and writes one remedy per seat.

1. **Declare** an ended window, within the last 7 days and at most 24 hours long, that covers every affected session. The dialog asks for REFUND, because the job then acts on its own. Any overlap counts, so a window too wide voids healthy sessions: an outage from Sunday 18 October 2026 00:30 to 02:30 IST is declared with exactly that window.
2. **Know the remedies.**

   | Product      | Remedy                                                                                                                                                                                                                                                                 |
   | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Consultation | The remaining balance, refunded 48 hours after the void                                                                                                                                                                                                                |
   | Paid trial   | The same, and the trial is cancelled at once, freeing the pair                                                                                                                                                                                                         |
   | Free trial   | Cancelled at once, free to book again                                                                                                                                                                                                                                  |
   | Mentorship   | The session returns to the allowance and the plan ends 7 days later. On an ended or closed plan, its share of the price is refunded at once (to the card or the paying organisation; referral credit comes back when the plan ends or through the credit-return queue) |
   | Webinar      | The whole seat, at once                                                                                                                                                                                                                                                |
   | Class        | Only the void. The 14-day make-up window or a one-session refund applies                                                                                                                                                                                               |

   A session voided before its plan ended, or before the expert or platform cancelled it, gets nothing extra, because that close already refunded it. After a learner's cancel, a session void for another reason, or ended with no verdict, gets what the cancel left of its share (₹1,500, 150,000 paise, on a no-refund plan of four ₹1,500 sessions; nothing where the terms already returned it). A session support took off the plan is not paid again when the case names that session, so name it. Money already refunded by hand counts, so nothing is paid twice.

3. **Settle now** on the incident's row if you cannot wait (reason and the typed REFUND).
4. **Read the tab.** "Remedies in progress" within about an hour, "Settled" after the last refund. Refunds carry the key `incident:<incident>:<occurrence>:<user>`, learners get one digest email and operations one report.
5. **"Need a person".** A remedy that failed three times has `lastError` starting `dead-letter:`, usually because the payment already owes another refund. Let that one finish or fail, then press **Settle now** again: it retries under the same keys, so a paid remedy moves no more money. Use **Issue refund** only if that fails too. A class, webinar or consultation session left unsettled is also refunded by `settle-cancelled-sessions` 14 days later, capped to the remaining balance, so the two cannot pay twice.
6. **If the session was in fact held**, "Set outcome" refuses to give it back once a refund is owed or sent. Ruling a void an outage after the learner cancelled pays the same shortfall once, and is refused while another refund on the payment is being sent.
7. **Never edit remedy rows.** "Settle now" does not bring forward the 48-hour wait.

## 10. A finance alert did not arrive

The MSME digest, dispute-deadline alerts and support SLA alerts go through the single delivery function, so first check configuration and bounces. `msme-payment-alerts` runs once a day at 03:45 UTC. It sends only when an organisation or expert payout is within 5 days of its Section 43B(h) deadline and not `COMPLETED`, so silence can be correct. It notifies every admin user and `COMPLIANCE_ALERT_EMAIL` (`lib/company.ts`). Check the email provider for bounces, then run the job; a hand run sends it again. The dispute and SLA emails are deduplicated on the staged `EmailOutbox` row, so re-running `support-sla-sweep` sends nothing twice.

## Alerts that lead to a runbook

"Act" means look the same day; "read" means it waits on the console. The repository raises the signals named; where it says "query", nothing raises it and you have to look. The thresholds are starting points to tune.

| Signal                          | Where it shows                                                                             | Urgency | Runbook                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------ | ------- | --------------------------------------------------------- |
| Webhook events stuck            | `STANDING_FINDING` event "N webhook event(s) still unprocessed"; Backlog after 1 hour      | read    | [Webhook recovery](04-webhook-recovery.md)                |
| Re-driven webhook failing       | Sentry "N re-driven webhook event(s) failing in a new way"                                 | act     | [Webhook recovery](04-webhook-recovery.md)                |
| Dispute deadline near           | Sentry warning "due within 12 h or past due", admin bell and email                         | act     | [Chargebacks](../30-refunds-disputes/02-chargebacks.md)   |
| Ledger audit failing            | `reconcile-ledgers` 207 and a Sentry error                                                 | act     | [Ledger drift](06-ledger-drift-runbook.md)                |
| Wallet drift                    | `WALLET_BALANCE_DRIFT`, which also freezes the wallet                                      | act     | [Ledger drift](06-ledger-drift-runbook.md)                |
| Webhook signature failing       | `WEBHOOK` `WARN` events and 400 `Invalid signature`, or the previous secret still in use   | act     | [Go-live checklist](07-go-live-checklist.md), section 1.4 |
| Payout or reconcile crash       | `PAYOUT` or `RECONCILE` `SystemEvent` at `ERROR`, or `process-payouts` failing in the tick | act     | Runbook 4                                                 |
| Invoice generation stalled      | Query: subscriptions past `nextInvoiceAt` and no new invoice for 2 days                    | act     | Runbook 7                                                 |
| Cycle engine or renewal stalled | Query: an assignment 24 hours, or a contract 1 hour, past its end                          | act     | Runbook 8                                                 |
| Overage ceiling wedged          | Query: `CHARGE_MEMBER` `PENDING` more than 14 days                                         | read    | Runbook 6                                                 |
| Dunning not moving              | Backlog "Overdue invoice notices not sent"                                                 | read    | Runbook 7                                                 |
| Wallet below its floor          | `wallet-low-balance` notice to the organisation                                            | read    | [Wallet and top-ups](../50-b2b/02-wallet-and-top-ups.md)  |
| MSME or finance alert missing   | No digest while payouts near their deadline                                                | read    | Runbook 10                                                |

## Where in code

| Concern                        | File                                                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Backlog queues and their links | `lib/backoffice/needs-attention.ts`, `lib/backoffice/queue-predicates.ts`                                                          |
| Orphan detection and healing   | `scripts/alerts/alert-orphaned-payments.ts`, `scripts/payments/reconcile-orphaned-confirmations.ts`                                |
| Recover door                   | `app/api/payments/[paymentId]/recover/route.ts`                                                                                    |
| Top-up sweep                   | `scripts/cleanup/sweep-orphaned-topup-captures.ts`                                                                                 |
| Refunds                        | `scripts/refunds/reconcile-pending-refunds.ts`, `scripts/payments/retry-auto-refunds.ts`, `lib/payments/operations/refund-owed.ts` |
| Payouts                        | `scripts/payouts/handle-stuck-payouts.ts`, `scripts/payouts/reconcile-payout-status.ts`, `lib/payments/payouts/scheduled-runs.ts`  |
| Holds                          | `lib/payments/payouts/earnings-holds.ts`, `lib/payments/payouts/earnings-hold-ops.ts`                                              |
| Billing jobs                   | `jobs/billing/dunning.ts`, `jobs/billing/advance-program-cycles.ts`, `jobs/contracts/auto-renew-contracts.ts`                      |
| Incidents                      | `lib/booking/platform-incidents.ts`, `scripts/appointments/settle-platform-incidents.ts`                                           |

## Deprecated & Superseded Approaches

- A `WebhookEvent.status` of `QUEUED`, and replaying a webhook by posting its payload again. Use the sweep or the dashboard resend.
- `npx tsx jobs/...` to force a job. Jobs are reached through `/api/cleanup/<slug>`.
- A `cascade-refund-earnings` job. The cascade runs in the refund transaction.
- "`ENABLE_LIVE_PAYOUTS` off freezes payouts at `PROCESSING`." Rows stay `APPROVED`.
- "Dunning never suspends." A third stage runs behind `ENABLE_DUNNING_SUSPEND`.
- A wallet floor that charges automatically. `wallet-low-balance` only notifies.
