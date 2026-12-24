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

- **Run a job** through the console: **Run now** on its row in the All jobs tab of System health. It asks for the typed word where the job can move money, and writes an ops-log row. A `curl` with `CRON_SECRET` skips both ([running a job by hand](01-scheduled-jobs.md#running-a-job-by-hand)). Only production runs jobs, so a deploy preview cannot be used as a rehearsal.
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

**Confirm.** Four lists show it.

- A `SystemEvent` with correlation id `orphaned-payment:<paymentId>`, filed by `alert-orphaned-payments` for payments of the last 7 days. That job answers 500 while any exist, so it shows as failed in the tick log.
- Backlog, "Captures parked for manual recovery": the payment's `description` starts `REQUIRES_MANUAL_RECOVERY:` and no sweep will touch it. The log names `CRITICAL_PAYMENT_WITHOUT_APPOINTMENT`, or `CRITICAL_PAYMENT_BOOKING_UNCONFIRMED` when a booking exists.
- Backlog, "Captures no booking or invoice can take": no payment can accept the money.
- A `SystemEvent` `double-booking-blocked:<appointmentId>`: the booking exists but was never confirmed (step 2).

```sql
SELECT id, "userId", "paymentIntent", "gatewayPaymentId", "amountPaise", "createdAt", description
FROM "Payment"
WHERE "paymentStatus" = 'SUCCEEDED' AND "appointmentId" IS NULL
  AND "deletedAt" IS NULL AND "parentPaymentId" IS NULL
  AND "paymentIntent" NOT LIKE 'overage:%'
  AND (description IS NULL OR (description NOT LIKE 'Auto-refund%'
       AND description NOT LIKE 'Digital product sale:%'))
ORDER BY "createdAt" DESC LIMIT 25;
```

**Fix, in order.**

1. **Wait for the healers**, unless the row is parked. `reconcile-orphaned-confirmations` re-runs slot confirmation after 15 minutes. `reconcile-orphaned-payments` takes payments 60 minutes to 7 days old: it links the booking when the buyer has exactly one tentative, unpaid one, refunds when there is none, and leaves two or more alone (step 6). It links a payment to a trial only when the trial's own learner paid the trial's agreed price; any other payment beside a waiting trial stays unlinked and is listed for an operator after 7 days (step 7).
2. **A double booking.** Confirmation keeps the first confirmed booking and refuses the second for good, at capture and when `reconcile-orphaned-confirmations` re-runs it: the refused hold is released and the payment is marked `Auto-refund pending:` until the money is back (`retry-auto-refunds` sends what is still pending). The re-run refunds the same way a booking whose session had started or whose request, trial, event or seat had ended. It leaves a booking with a session already confirmed or a sale already journalled as it is, counted in the job's `stillBlocked`, and never takes up a payment with a refund or an open or lost dispute. Find them, then the payment:

   ```sql
   SELECT e."createdAt", e."correlationId", p.id AS payment, p.description
   FROM "SystemEvent" e
   JOIN "Payment" p ON 'double-booking-blocked:' || p."appointmentId" = e."correlationId"
   WHERE e.category = 'PAYMENT' AND p."paymentStatus" = 'SUCCEEDED'
   ORDER BY e."createdAt" DESC LIMIT 25;
   ```

   A `description` starting `Auto-refund pending:` or `Auto-refunded:` is being or has been refunded. With neither, and no `Refund` on the payment, check the booking and any dispute; if the buyer is still owed, use **Issue refund**.

3. **Capture never recorded** (the row is not `SUCCEEDED`): see [webhook recovery](04-webhook-recovery.md).
4. **Recover the booking** with the recover door (no button). Use it when the payment is `SUCCEEDED` with no appointment, the healers cannot book it (a parked row whose metadata failed validation is the usual case), and the buyer still wants that booking. A refused recovery refunds the money, so ask the buyer first.
   - `GET /api/payments/[paymentId]/recover` returns the amount, status, buyer `userId`, order id and `description`. Read what was bought in the order's notes in the Razorpay dashboard.
   - `POST` to the same path (step-up) with a body like this, every value a string:

     ```json
     {
       "reason": "Capture parked; buyer confirmed the slot",
       "metadata": {
         "appointmentType": "CONSULTATION",
         "userId": "<buyer user id>",
         "planId": "<plan id>",
         "startsAt": "2027-01-14T04:30:00.000Z",
         "endsAt": "2027-01-14T05:30:00.000Z"
       }
     }
     ```

   - A webinar or class takes `eventId` instead of `planId` and times. A mentorship takes `planId` with either the times or `schedulingPeriodStartsAt` and `schedulingPeriodEndsAt`. A trial cannot be rebuilt here: refund it.
   - The door checks only `appointmentType`, `planId`, `eventId` and `trialId` against the order. **Copy the times and `userId` from the order notes exactly**, because nothing else checks them.

   | Answer                                                   | Meaning and next step                                                                                            |
   | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
   | `PAYMENT_RETURNED`                                       | A refund, owed-refund or auto-refund marker, or open or lost dispute exists. Finish that; do not force a booking |
   | `RECOVER_TARGET_MISMATCH`, `RECOVER_TARGET_UNVERIFIABLE` | The metadata differs from the order, or the order cannot prove it                                                |
   | `RECOVERY_NOT_CONFIRMED`                                 | The booking was refused (full, overlap, amount). The money is being refunded                                     |
   | `CAPTURE_IN_PROGRESS`                                    | Retry in a few minutes                                                                                           |
   | `ALREADY_RECOVERED`                                      | A booking is already linked                                                                                      |

5. **Or refund.** Open the payment under Money and press **Issue refund**. A parked capture with no payment has **Refund to source** on its Backlog row, and "Send refund again" if the gateway never answered.
6. **Two or more tentative bookings.** Deal with it before day 7. List them for the buyer:

   ```sql
   SELECT a.id, a."appointmentType", o."startsAt", o."endsAt"
   FROM "AppointmentParticipant" s
   JOIN "Appointment" a ON a.id = s."appointmentId"
   JOIN "AppointmentOccurrence" o ON o."appointmentId" = a.id
   WHERE s."userId" = '<buyer user id>' AND a."deletedAt" IS NULL
     AND o."isTentative" AND o."deletedAt" IS NULL
     AND o."completionStatus" NOT IN ('CANCELLED', 'RESCHEDULED')
     AND NOT EXISTS (SELECT 1 FROM "Payment" p
                     WHERE p."appointmentId" = a.id AND p."paymentStatus" = 'SUCCEEDED')
   ORDER BY o."startsAt";
   ```

   Compare them with the order notes and ask the buyer. Recover the one they paid for with step 4, which builds a new booking and attaches neither hold, or refund with step 5. If you cannot tell which it was, refund.

7. **Older than 7 days** and unparked, nothing heals it: a `WARN` event `orphan-escrow:<paymentId>` and one Sentry message wait for you. Use step 4 or 5.

**Verify.** The payment shows an appointment, or a `Refund` of the full amount reaches `SUCCEEDED`, and the next `alert-orphaned-payments` run no longer lists it. Its `SystemEvent` is written once and stays.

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

- **It answers 200**: `recredited` is a count and may be another top-up. Read your row again; it is done when the row is `CONFIRMED` and the wallet balance rose by the amount.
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

-- A refund a booking owes but has not sent, oldest first
SELECT id, "gatewayPaymentId", "refundOwedKey", "refundOwedPaise", "refundOwedReason",
       "refundOwedAttempts", "refundOwedNextAt", "refundOwedAt"
FROM "Payment" WHERE "refundOwedKey" IS NOT NULL
ORDER BY "refundOwedAt" LIMIT 25;

-- A refund that went out but never cascaded to earnings
SELECT id, "paymentId", "amountPaise", "updatedAt",
       metadata->>'cascadeRedriveAttempts' AS redrive_attempts
FROM "Refund"
WHERE status = 'SUCCEEDED' AND "cascadedAt" IS NULL AND "deletedAt" IS NULL
  AND "amountPaise" > 0 AND "updatedAt" < now() - interval '10 minutes'
ORDER BY "updatedAt" LIMIT 25;
```

**Before you send any owed refund by hand, rule out `GATEWAY_NOT_FOUND`.** Razorpay answered 404: these keys hold no such payment. It spends all three attempts at once, so it looks like any other spent marker. `refundOwedReason` is why the booking owes the money, not the gateway's answer. Read the answer here:

```sql
SELECT "createdAt", message, context->>'gatewayCode' AS gateway_code
FROM "SystemEvent"
WHERE category = 'PAYMENT' AND context->>'paymentId' = '<paymentId>'
  AND message LIKE 'Refund owed on payment %'
ORDER BY "createdAt" DESC LIMIT 5;

SELECT status, "failureReason", "failedAt"
FROM "Refund" WHERE "paymentId" = '<paymentId>' AND status = 'FAILED'
ORDER BY "failedAt" DESC LIMIT 5;
```

A message saying "names a payment the gateway does not know" is this case. **Do not press Issue refund**, it fails the same way. Check `gatewayPaymentId`, and whether test or live keys captured it, in the Razorpay dashboard, and refund in that account. **Stop and ask** if you cannot find the payment.

| What you see                                                                         | Who fixes it, and when to step in                                                                                                      |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `PENDING` refund row                                                                 | `reconcile-refunds` asks Razorpay, and resends a request Razorpay never got within 23 hours. A normal refund takes days                |
| Owed marker, attempts under 3                                                        | `retry-auto-refunds`: after a failure it waits 1 hour, then 4. Leave it unless the buyer needs the money now                           |
| Owed marker, attempts 3 (Backlog "Refunds the bookings owe")                         | Paged once. Rule out `GATEWAY_NOT_FOUND` above, then send it with **Issue refund**                                                     |
| Capture refund that gave up (`Auto-refund stuck:`, "Automatic refunds that gave up") | Send it with **Issue refund**                                                                                                          |
| `SUCCEEDED`, `cascadedAt` empty                                                      | `reconcile-refunds` re-drives the earnings cascade. At 3 `redrive_attempts` it stops: **stop and ask**, the refund itself has gone out |

A third failure comes about 5 hours after the booking ended. A marker still open after 6 hours is also listed daily as a `WARN` event.

**Sending by hand.** Any operator refund settles the owed one as far as it goes (`metadata.settledOwed`). Read what the dialog answers.

| The answer                                                                       | What it means and what to do                                         |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| "The owed ₹Y is fully settled."                                                  | Done. The marker is cleared                                          |
| "Settled ₹X of the owed ₹Y; ₹Z still owed and retrying."                         | Leave the rest to the sweep                                          |
| "… ₹Z still owed, and its automatic retries are spent: refund it by hand."       | Send ₹Z with **Issue refund**                                        |
| "₹X already went back to the buyer on … (refund …), so nothing is owed …"        | No money moved and the marker is cleared. Submit again only for more |
| "This payment's owed refund is being sent right now …" (`OWED_REFUND_IN_FLIGHT`) | Wait for it, then check what is still owed                           |
| "This payment still owes its whole credit restoration …"                         | Return every remaining session, or let the owed restoration run      |
| "₹X the bank refused is still owed on this payment. Refund exactly that first …" | Send exactly ₹X, then the rest                                       |

If your refund later fails, what it settled goes back on the payment and is retried. The full rules are in [released seats and owed refunds](../30-refunds-disputes/04-released-seats-and-owed-refunds.md#a-hand-refund-settles-the-owed-refund) and [refunds](../30-refunds-disputes/01-refunds.md#5-when-a-refund-does-not-finish).

**Verify.** `Refund.status = 'SUCCEEDED'`, the credit note exists, and `refundOwedKey` is empty.

## 4. A payout was not paid

**Confirm** from Money, Payouts, or with:

```sql
SELECT id, status, "providerPayoutId", "retryCount", "failureReason", "failureClass",
       "needsReconciliationAt", "holdGates", "approvedAt", "processedAt"
FROM "ExpertPayout"
WHERE status IN ('PENDING', 'APPROVED', 'PROCESSING', 'FAILED')
ORDER BY "createdAt" DESC LIMIT 25;

SELECT id, "organizationId", status, "gatewayPayoutId", "retryCount", "failureReason",
       "needsReconciliationAt", "approvedAt", "orgApprovedBy",
       "platformApprovalRequiredAt", "platformHeldAt", "processedAt"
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
- **`APPROVED`.** Read the `notice` in the last `process-payouts` run (`result` on its `SystemJobExecution` row). Do not run the job just to read it: a run sends payouts. It names live payouts off (`ENABLE_LIVE_PAYOUTS` not `"true"`: rows stay `APPROVED` by design, and an organisation payout's claim answers `submittedToGateway: false`), an administrator's Stop, or a daily cap. A failed run means a held lock or a short RazorpayX balance. A paused expert is skipped, and an organisation payout can wait for platform co-approval or carry `platformHeldAt`.
- **`PROCESSING`.** Normal for up to a day on a bank rail. After that, run the matching job (**Run now**):
  - `handle-stuck-payouts` for any row, either rail, not updated for 24 hours. It asks for the word PAY, because it can send again a staged payout RazorpayX never received.
  - `reconcile-payout-status` for an expert row with a `providerPayoutId` not updated for 48 hours. It never sends money.

  A good result is the row moving to `COMPLETED` or `FAILED`, or staying `PROCESSING` because RazorpayX still has it in progress. A row the job lists under `held`, `parked`, `discrepancies` or `errors` needs you: **stop and ask**. A `gateway-outcome-unknown` note means the call may have been accepted.

- **Never send a payout again yourself**, in the RazorpayX dashboard or by a new payout row. The first request may have been accepted, and a second send under a new key or reference pays the same money twice, which cannot be undone. The jobs resend only under the first send's key, and only when RazorpayX confirms it holds nothing.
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

**Fix by reason.** The earning stays `HELD` until every hold is released, and only the last release restores its status. A new operator hold is accepted only on a `PENDING`, `PENDING_TRUST` or `READY` earning.

| Reason                   | How it is released                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `DISPUTE`                | When the dispute settles. Never by hand                                               |
| `OVERAGE`                | When the member overage is paid or settled to the organisation (runbook 6)            |
| `SUPPORT_CASE`           | Through the support case that placed it                                               |
| `OPERATOR`, `MODERATION` | Money, Payouts, Earnings tab, **Release** (refused while a refund or dispute is open) |

`EARNING_HELD_FOR_SHARE` and `EARNING_HELD_FOR_TOP_UP` mean the hold waits for an answer in Refunds, "Needs human": answer it there ([owed refunds](../30-refunds-disputes/04-released-seats-and-owed-refunds.md#when-another-refund-is-already-owed)).

**An owed refund holds earnings without a hold row.** A `PENDING` earning past `holdUntilAt` waits while its payment owes a refund:

```sql
SELECT 'expert' AS arm, e.id, e."expertSharePaise" AS "sharePaise", e."holdUntilAt",
       p.id AS payment, p."refundOwedKey", p."refundOwedAttempts", p."refundOwedAt"
FROM "ExpertEarnings" e JOIN "Payment" p ON p.id = e."paymentId"
WHERE e.status = 'PENDING' AND e."holdUntilAt" <= now() AND p."refundOwedKey" IS NOT NULL
UNION ALL
SELECT 'organisation', o.id, o."orgSharePaise", o."holdUntilAt",
       p.id, p."refundOwedKey", p."refundOwedAttempts", p."refundOwedAt"
FROM "OrganizationEarnings" o JOIN "Payment" p ON p.id = o."paymentId"
WHERE o.status = 'PENDING' AND o."holdUntilAt" <= now() AND p."refundOwedKey" IS NOT NULL
ORDER BY "refundOwedAt" LIMIT 25;
```

It releases on the next run after the marker clears, so fix the refund (runbook 3). Every confirmed failure counts toward the three attempts, so a refund that never goes out reaches the queue. Never clear `refundOwedKey` by SQL: the buyer is still owed the money.

**A marker whose refund already went out** still holds the earnings. Find it:

```sql
SELECT p.id AS payment, p."refundOwedKey", r."refundId", r."amountPaise", r."createdAt"
FROM "Payment" p
JOIN "Refund" r ON r."dedupeKey" = p."refundOwedKey" AND r.status = 'SUCCEEDED'
WHERE p."deletedAt" IS NULL ORDER BY r."createdAt";
```

Confirm the refund in the Razorpay dashboard by `refundId`, then press **Issue refund** on the payment and submit once. The door answers that the money already went back and clears the marker without moving any. Submit again only if more is owed on top. After this, the query above no longer lists the payment, and its earnings are `READY` after the next `release-earnings` run.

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
| Invoice generation stalled      | Query A below                                                                              | act     | Runbook 7                                                 |
| Cycle engine or renewal stalled | Queries B and C below                                                                      | act     | Runbook 8                                                 |
| Overage ceiling wedged          | Query D below                                                                              | read    | Runbook 6                                                 |
| Dunning not moving              | Backlog "Overdue invoice notices not sent"                                                 | read    | Runbook 7                                                 |
| Wallet below its floor          | `wallet-low-balance` notice to the organisation                                            | read    | [Wallet and top-ups](../50-b2b/02-wallet-and-top-ups.md)  |
| MSME or finance alert missing   | No digest while payouts near their deadline                                                | read    | Runbook 10                                                |

The queries, read-only. Each should return no rows.

```sql
-- A. Subscriptions two days past billing, on a live contract (a suspended organisation is expected)
SELECT s.id, s."contractId", c."organizationId", s."nextInvoiceAt"
FROM "BillingSubscription" s JOIN "Contract" c ON c.id = s."contractId"
WHERE c.status = 'ACTIVE' AND s."nextInvoiceAt" < now() - interval '2 days'
ORDER BY s."nextInvoiceAt" LIMIT 25;

-- B. Assignments a day past their period
SELECT id, "programId", "orgMembershipId", "periodEnd"
FROM "ProgramAssignment"
WHERE status = 'ACTIVE' AND "rolledAt" IS NULL AND "periodEnd" < now() - interval '24 hours'
ORDER BY "periodEnd" LIMIT 25;

-- C. Auto-renew contracts past their end (the job runs 03:20 to 19:20 UTC, so overnight rows wait)
SELECT id, "organizationId", "effectiveTo"
FROM "Contract"
WHERE status = 'ACTIVE' AND "autoRenew" AND "autoRenewedAt" IS NULL
  AND "effectiveTo" < now() - interval '1 hour'
ORDER BY "effectiveTo" LIMIT 25;

-- D. Member overages unpaid after 14 days
SELECT id, "programAssignmentId", "createdAt"
FROM "OverageEvent"
WHERE "overageBehavior" = 'CHARGE_MEMBER' AND "chargeStatus" = 'PENDING'
  AND "createdAt" < now() - interval '14 days'
ORDER BY "createdAt" LIMIT 25;
```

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
