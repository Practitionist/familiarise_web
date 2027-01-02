---
title: Ledger drift runbook
type: how-to
audience: on-call engineers and finance operators who own the books
status: live
last-reviewed: 2026-12-24
---

# Ledger drift runbook

Use this page when `reconcile-ledgers` answers 207, Sentry or a `SystemEvent` reports a ledger finding, a manual audit returns `ok: false`, or an organisation's wallet spend is frozen. The auditor never corrects a balance. It compares cached figures with the journal, records a report, and freezes spend on a drifted wallet. What each check asserts is in [integrity and reconciliation](../20-ledger/06-integrity-and-reconciliation.md).

**A finding is an incident to explain, never a number to patch.** The journal is append-only (`ledger_entry_immutable` and `ledger_transaction_immutable` refuse an `UPDATE` or `DELETE`), and `ledger_txn_balanced` already guarantees balance. Drift means a writer moved a cache without its journal line, or the reverse. Find that writer, then post one balanced correcting journal for the side that is wrong. Overwriting a cache to match is not a repair.

## Step 1: confirm what fired

Read the newest report. `RUNNING` means unfinished and is not a verdict. `FAILED` keeps its checkpoint for the next scheduled run; an admin run starts it afresh. Only `COMPLETED` is a clean or discrepant answer. Take the newest report of all, not the newest unbalanced one: a later clean run may have replaced it. Read its `scope` too, because a clean run for one organisation says nothing about the others. Open the ledger check on the All jobs tab of System health, call `GET /api/admin/reconcile-ledgers?limit=5` (leave out `onlyDirty=true`, which hides clean runs), or:

```sql
SELECT id, "runAt", scope, "isBalanced",
       summary->>'status' AS status,
       summary->>'nextStep' AS next_step,
       summary->>'unbaselinedCount' AS unbaselined,
       summary->>'baselinedCount' AS baselined,
       summary->'baselineProblems' AS baseline_problems,
       jsonb_array_length(findings::jsonb) AS findings
FROM "LedgerReconciliationReport"
ORDER BY "runAt" DESC LIMIT 5;
```

A good answer is `COMPLETED` with `isBalanced` true. Read `unbaselinedCount` first: it counts the findings the checked-in baseline does not excuse, and those failed the run. A non-empty `baselineProblems` means the baseline file is malformed, which also fails it.

## Step 2: triage

```mermaid
flowchart TB
  accTitle: Triage an unexcused ledger finding
  accDescr: A wallet finding follows the wallet procedure. Other findings are split into missing journals, cache drift, usage counters, and tax or standing items.
  F["Unexcused finding"] --> W{"Wallet drift?"}
  W -->|"yes"| WD["Wallet procedure;<br/>spend already frozen"]
  W -->|"no"| G{"Which group?"}
  G -->|"journal missing"| J["Find the writer that<br/>skipped postLedgerTxn"]
  G -->|"cache differs"| C["Find who changed<br/>the figure last"]
  G -->|"counter differs"| U["Fix the counter's writer"]
  G -->|"tax or age"| T["Act on the source row"]
```

| Group                 | Kinds                                                                                                                                                                                                                                                     | First thing to look at                                                                                                                                                                                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Journal missing       | `EARNINGS_WITHOUT_BOOKING_TXN`, `REVERSED_EARNING_WITHOUT_REFUND_TXN`, `COMPLETED_PAYOUT_WITHOUT_LEDGER_TXN`, `LEDGER_DUAL_WRITE_GAP`, `SPLIT_SUM_MISMATCH`, `REFUND_BOOKING_COHERENCE`                                                                   | The row exists but its journal does not. Search by the key: `booking:<paymentId>`, `refund:<refundId>`, `clawback:<refundId>:<payoutId>`. Rare and serious                                                                                                                                                        |
| Cache against journal | `EARNINGS_LEDGER_DRIFT`, `ORG_PAYOUT_TOTAL_MISMATCH`, `REFERRAL_CREDIT_LIABILITY_DRIFT`, `UNAPPLIED_RECEIPTS_RESIDUE`                                                                                                                                     | Usually a half-applied transaction. Find the writer that last changed the figure                                                                                                                                                                                                                                  |
| Usage counters        | `PROGRAM_ASSIGNMENT_ENGAGEMENTS_DRIFT`, `PROGRAM_PERIOD_RETURNED_TOO_MUCH`, `CREDIT_POOL_CONSUMED_DRIFT`, `OVERAGE_COUNT_DRIFT`, `OVERAGE_CHARGESTATUS_INTEGRITY`, `OVERAGE_SETTLEMENT_MISMATCH`, `MEMBER_CHARGE_AFTER_CANCEL`, `ACTIVE_SEAT_COUNT_DRIFT` | The journal is sound; a counter or a status moved without its companion write. An organisation's charged then refunded overage waiting for its credit note explains `OVERAGE_COUNT_DRIFT`. `MEMBER_CHARGE_AFTER_CANCEL` depends on whether the member paid: see below                                             |
| Tax and age           | `ORG_INVOICE_GST_MISMATCH`, `PENDING_TRUST_PARK_STALE`, `CLAWBACK_RECEIVABLE_STALE`                                                                                                                                                                       | Detect only. A stale park needs the sponsor verified or the invoice paid. A stale clawback is recovered from later payouts, or recorded or written off through the debt doors ([organisation payouts and clawbacks](../40-payouts/05-org-payouts-and-clawbacks.md#repayment-and-write-off)). Age releases nothing |

`MEMBER_CHARGE_AFTER_CANCEL` is a cancelled booking its member pays whole, with nothing refunded or owed. What to do follows the member's charge:

- **`CHARGED`:** use **Issue refund** on the booking's payment for all that is left. The member gets their ₹1,319.24 back and the expert's pay comes back.
- **`PENDING`:** the member has not paid, so Issue refund refuses (`MEMBER_NOT_PAID`), and no door cancels the charge by itself. Tell the member not to pay it, and do not waive it from a case: that lets the expert keep the pay. After 14 days `timeout-member-overages` fails it and the ₹1,180.00 is back on the booking's payment; refund that payment then, so the sponsor does not bear it. If the member pays first, treat it as `CHARGED`.

`PROGRAM_PERIOD_RETURNED_TOO_MUCH` is a count, not money: one booking gave a programme period back more uses than that period counted for it, so another period of the same booking gave back too few. The counters can agree with the rows, so no money journal fixes it: leave out step 3.3. List the payment's `UsageLedgerEntry` rows by `programAssignmentId`, work out from its counted sessions (`BookingUtilization.appointmentIds`) what each period should have given back, and ask the owner to review the rows and both counters together and correct them in one change. Two uses returned to June and none to July, with one counted in each: one moves from June to July.

Read `details.unit` before the `*Paise` fields. `paise` is money. Any other value (`engagements`, `events`, `seats`, `transactions`) means those fields hold counts.

## Step 3: correct

1. Stop the writer diverging first. If a code path caused it, the correction waits for the fix, or the next run finds it again.
2. Run the job that finishes the writer's work before you post anything by hand, then audit again:
   - `reconcile-refunds` when a `SUCCEEDED` refund has no `cascadedAt`: it applies the earnings reversal and posts the refund journal.
   - `sync-payment-earnings` when a paid booking has no earnings at all: it writes the earnings and the booking journal together.

   Neither adds a journal to a row whose business side is already complete, and no job does that for a payout, a wallet or a counter. Post by hand only for those.

3. Post a new balanced `LedgerTransaction` under one fixed idempotency key tied to the finding. After a timeout, look the key up before posting again.
4. A correction is an owner-applied SQL change, reviewed and run once, not application code. Never close a finding automatically: it closes when a new audit no longer raises it.

**Stop and ask** before posting anything if you cannot say which side is wrong, or the amount involves money that may have left.

### Wallet balance drift

`WALLET_BALANCE_DRIFT` means `BillingAccount.walletBalancePaise` differs from the organisation's `WALLET` ledger account. The auditor freezes that wallet's discretionary spend (`freezeDriftedWallets`) even if the finding is baselined, and Sentry gets a fatal report for a newly drifting wallet. A completed audit with unexcused findings reports again. The freeze is a `WALLET_FREEZE` event keyed `wallet-freeze:<billingAccountId>`, and an unreadable log blocks spend. It blocks checkout only, never a top-up credit or the recovery of a lost chargeback.

1. Find the writer that moved one side without the other. Replaying a webhook does not help.
2. Post the correcting journal for the wrong side. The wallet adjustment door cannot close this gap, because it moves the cache and the journal together.
3. Unfreeze. The next audit that finds the two equal lifts a freeze the auditor wrote. A freeze an operator set, or an older one with no `source` tag, is never lifted automatically. To lift it sooner, call `POST /api/admin/billing-accounts/[billingAccountId]/unfreeze` (surface `payments.manage`, step-up, reason). It re-reads the drift and answers 409 `WALLET_STILL_DRIFTED` while they differ, or `NOT_FROZEN`.

**Example.** Wipro Limited's wallet cache was credited ₹2,850.18 (285,018 paise) twice by two member-overage carves, with no ledger line. The cache is right and the journal is short 570,036 paise (₹5,700.36). Both bookings have since been fully refunded, so the matching amount sits on `PLATFORM_FEE`, not `DISCOUNT`. The one correction is `Dr PLATFORM_FEE / Cr WALLET` for 570,036 paise under its own key, then the unfreeze door. Today's writer cannot drift this way: it posts `Dr DISCOUNT / Cr WALLET` itself, under `overage-carve-credit:<overageEventId>`, or, before the booking journal posts, that journal carries a smaller `WALLET` leg.

## Step 4: verify

Audit again. From the console use **Continue check** or **Run check now**, or call `POST /api/admin/reconcile-ledgers` with `{ organizationId, reason }` (step-up, production only). An organisation-scoped run skips the platform-wide checks, so confirm those with a full run. Each call does one bounded slice: repeat until the report is `COMPLETED` with `ok = true`. `POST /api/cleanup/reconcile-ledgers` also resumes an unfinished audit. A 409 means a run holds the lease. The scheduled job reuses a report completed the same UTC day, so only an admin run re-checks today. If the finding is still there, you corrected the wrong side or the writer still diverges. These doors are refused while maintenance is `DEGRADED` or `OFFLINE`.

## Updating the baseline

`scripts/reconcile/ledger-findings-baseline.ts` keeps a knowingly carried finding from failing every run. An entry names the kind, the delta, every identifier the finding carries, an owner, a reason and an expiry date, and it excuses exactly that until it expires. It is a reviewed code change. Never loosen one to silence a new finding.

## Where in code

| Concern           | File                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| Auditor, baseline | `scripts/reconcile/reconcile-ledgers.ts`, `scripts/reconcile/ledger-findings-baseline.ts`                         |
| Drift response    | `scripts/reconcile/ledger-drift-response.ts`                                                                      |
| Freeze            | `lib/payments/wallet-freeze.ts`                                                                                   |
| Admin doors       | `app/api/admin/reconcile-ledgers/route.ts`, `app/api/admin/billing-accounts/[billingAccountId]/unfreeze/route.ts` |

Related: [gateway clearing](../20-ledger/05-gateway-clearing-and-settlement.md) is checked by `reconcile-gateway-settlements`, not by this audit; [wallet and top-ups](../50-b2b/02-wallet-and-top-ups.md) has the debit guard; [admin money doors](02-admin-money-doors.md) has the unfreeze and adjustment doors.

## Deprecated & Superseded Approaches

- Hand-patching a cache or a journal row with `UPDATE`.
- Replaying a webhook to clear a wallet finding.
- One unbounded audit run in a background loop. Scheduled and admin calls now advance the same paged run.
- A baseline keyed to one entity id. It now pins kind, delta and every identifier, and expires.
