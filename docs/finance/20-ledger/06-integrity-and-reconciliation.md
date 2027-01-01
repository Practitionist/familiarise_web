---
title: Ledger integrity and reconciliation
type: reference
audience: engineers and on-call operators who own the books
status: live
last-reviewed: 2026-12-24
---

# Ledger integrity and reconciliation

The journal is the truth. A few figures are cached beside it, and the auditor, `runReconcileLedgers`, re-derives them. It never edits an audited table. Its one protective action is to freeze spend on a drifted wallet. The fix steps are in [the ledger drift runbook](../70-operations/06-ledger-drift-runbook.md).

## What Postgres already guarantees

The database refuses these, so no sweep checks them again.

| It cannot happen                                                                                                | Enforcer (a `0_baseline` migration)                                        |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| An unbalanced, edited or zero-amount journal line                                                               | `06_ledger_guards`                                                         |
| Funding legs that do not add up to the payment                                                                  | `payment_legs_sum_to_amount`, `05_payment_guards`                          |
| A new refund beyond what refunds and lost disputes leave                                                        | `payment_refunds_within_amount`, which still records a refund already paid |
| A payment lowered below what refunds and lost disputes returned                                                 | `payment_amount_vs_refunds`                                                |
| A negative cached wallet balance                                                                                | `billing_account_wallet_nonnegative`, `08_organisation_guards`             |
| A batched earning with no payout                                                                                | `expert_earnings_batched_has_payout`, `org_earnings_batched_has_payout`    |
| Two confirmed sessions of one expert overlapping                                                                | `occurrence_no_confirmed_overlap`, `04_booking_guards`                     |
| A duplicate active hold on one earning, a second TDS catch-up payout in a year, a TDS record with two deductees | `07_earnings_tax_guards`                                                   |

## Journal balance and replay equality

Balance is proved at `COMMIT`. It says nothing about a second request under a key that is already posted, so `postLedgerTxn` compares it: same kind, same payment, invoice and payout, and the same total per account and direction. A match is a no-op. Anything else throws `LedgerReplayConflictError`, the caller's transaction rolls back, and Sentry gets one event per key per process.

A balanced replay can still be wrong. `refund:abc` posted Dr `EXPERT_PAYABLE` 80,000, `PLATFORM_FEE` 20,000 / Cr `GATEWAY_CLEARING` 100,000. A retry that computes 70,000 and 30,000 balances and has the same total, yet would leave the expert ₹100.00 away from what the caller believes. It is refused.

The capture fee is the one deliberate exception: two sources can report different figures, so [the first booking stands](05-gateway-clearing-and-settlement.md#the-fee-journal).

**When a conflict fires** the posted journal stands and nothing under that key will ever change.

1. Find where it surfaced. A webhook keeps the error on its `WebhookEvent` row and is retried until stamped `gave up:` after 168 hours. Refunds, earnings and clawbacks also write a `LEDGER` system error. The wallet adjustment door answers 409 `IDEMPOTENCY_KEY_REUSED`.
2. Compare both sides with the source rows: the refund, the earnings, the gateway report.
3. If the posted journal is wrong, post a separately authorised compensating journal under its own key, naming the original, for the difference only: here Dr `PLATFORM_FEE` 10,000 / Cr `EXPERT_PAYABLE` 10,000. Link it to the same payment, invoice or payout, because later refunds read a payment's journals by `paymentId` and kind (`refundReversalBasis`).
4. Then finish the stuck step. A caller that only recomputes will conflict again.

## The audit run

Look for where a wallet is frozen: before the other checks, not after the report.

```mermaid
flowchart TB
  accTitle: One ledger audit
  accDescr: The ticker or an admin starts or resumes a paged audit. Wallet pages freeze drifted wallets first, other checks follow, and the findings are split against a baseline.
  T["Ticker, hourly :55"]
  A["Admin door:<br/>step-up, reason"]
  R["Create or resume<br/>the report"]
  W["Wallet pages"]
  F["Freeze each<br/>drifted wallet"]
  C["Other checks,<br/>page by page"]
  B["Split findings by<br/>the baseline"]
  OK["200 ok"]
  BAD["207, system event<br/>and Sentry"]
  T --> R
  A --> R
  R --> W --> C --> B
  W -->|"drift"| F --> C
  B -->|"nothing new"| OK
  B -->|"new finding or<br/>bad baseline"| BAD
```

- A run does a bounded slice and saves `nextStep` and `cursor`. Unfinished answers 200 `RUNNING` and is not a verdict. A failed comparison or wallet freeze answers 500 and keeps its page for a retry; nothing is skipped.
- Pages hold at most 100 records, each compared in one read-only Repeatable Read snapshot. The whole audit is not one snapshot.
- A scheduled run reuses a report completed the same UTC day. An admin run audits afresh, so a correction can be verified.
- One fail-closed Postgres lease covers both callers; a held lease answers 409.
- A completed run with unexcused findings reports them to Sentry once, then weekly. Wallet drift is reported as fatal on the same rhythm.
- The admin door is `POST /api/admin/reconcile-ledgers`, on the production deploy only. With an `organizationId` it skips the checks marked **full only**.

## What the auditor checks

| Finding kind                           | It fires when                                                                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WALLET_BALANCE_DRIFT`                 | cached balance differs from the `WALLET` account                                                                                                 |
| `EARNINGS_LEDGER_DRIFT`                | cached earnings differ from a `BOOKING` journal's fee and payable credits                                                                        |
| `EARNINGS_WITHOUT_BOOKING_TXN`         | earnings for a paid or priced booking have no `BOOKING` journal                                                                                  |
| `SPLIT_SUM_MISMATCH`                   | fee and shares do not add up to `originalAmountPaise`                                                                                            |
| `REVERSED_EARNING_WITHOUT_REFUND_TXN`  | a reversed share has no `REFUND` journal                                                                                                         |
| `COMPLETED_PAYOUT_WITHOUT_LEDGER_TXN`  | a completed payout has no journal (expert half: **full only**)                                                                                   |
| `LEDGER_DUAL_WRITE_GAP`                | a host payout's clawback figure exceeds its `clawback:` journals                                                                                 |
| `ORG_PAYOUT_TOTAL_MISMATCH`            | a live payout differs from its shares less refunds; [a completed one](#what-a-completed-payout-may-differ-by) may differ by what is booked since |
| `REFUND_BOOKING_COHERENCE`             | full refund without reversed usage, or the reverse (**full only**)                                                                               |
| `REFERRAL_CREDIT_LIABILITY_DRIFT`      | the liability differs from vested unused credit (**full only**)                                                                                  |
| `UNAPPLIED_RECEIPTS_RESIDUE`           | a parked capture's balance ignores a settled refund (**full only**)                                                                              |
| `ORG_INVOICE_GST_MISMATCH`             | invoice or wallet-overage GST differs from `GST_PAYABLE`                                                                                         |
| `PROGRAM_ASSIGNMENT_ENGAGEMENTS_DRIFT` | engagements used differ from the usage log                                                                                                       |
| `PROGRAM_PERIOD_RETURNED_TOO_MUCH`     | a booking gave a programme period back more than that period had counted for it                                                                  |
| `CREDIT_POOL_CONSUMED_DRIFT`           | pool money consumed differs from the usage log                                                                                                   |
| `OVERAGE_COUNT_DRIFT`                  | the overage counter differs from the sessions past the limit that still count                                                                    |
| `OVERAGE_CHARGESTATUS_INTEGRITY`       | an overage's status lacks its payment, invoice line or time                                                                                      |
| `MEMBER_CHARGE_AFTER_CANCEL`           | a booking its member pays whole was cancelled, and nothing of their charge went back                                                             |
| `OVERAGE_SETTLEMENT_MISMATCH`          | a member overage and its journals disagree                                                                                                       |
| `ACTIVE_SEAT_COUNT_DRIFT`              | the seat counter differs from active assignments                                                                                                 |
| `PENDING_TRUST_PARK_STALE`             | earnings parked over 24 hours; age never releases them                                                                                           |
| `CLAWBACK_RECEIVABLE_STALE`            | a clawback unrecovered over 90 days; one finding per run                                                                                         |

Each finding carries `expectedPaise`, `actualPaise` and `deltaPaise`. For a counter these hold counts, named in `details.unit`.

### What a completed payout may differ by

A refund after the bank paid a host payout lowers its shares, not the payout. The audit adds back what is booked on the payout, to the paisa, and reports any other difference, more or less:

- the clawback recorded on it (`clawbackAmountPaise`);
- the tax given back with the shares (`TdsAdjustment`), without what a corrected ruling moved later, because that moves no share;
- the pay the platform bore when the bank confirmed the payout after a failure (`kept-pay-again:` journals).

Example: ₹1,00,000 was owed, ₹20,000 of it withheld as tax. A ₹10,000 share comes back: ₹8,000 of clawback and ₹2,000 of tax explain it. A recorded clawback of ₹1,000 leaves ₹7,000 unexplained, so the payout is reported.

## The baseline

`scripts/reconcile/ledger-findings-baseline.ts` lists known findings so the run is not red for ever. An entry matches only when kind, delta and every id agree, and it carries an owner, a reason and an expiry. An expired entry excuses nothing, a malformed one fails the run, and excused findings stay in the report.

## Wallet freeze and release

A freeze blocks checkout spend from that wallet. It does not block the recovery of a lost chargeback or a top-up paid in time; a top-up captured late is refunded to the card instead.

```mermaid
%%{init: {"sequence": {"actorMargin": 8, "width": 96}}}%%
sequenceDiagram
  accTitle: Wallet freeze and release
  accDescr: Drift writes a freeze event that blocks checkout. After a correcting journal the next audit, or an operator, writes the unfreeze.
  participant A as Auditor
  participant E as SystemEvent
  participant C as Checkout
  participant O as Operator
  A->>E: WALLET_FREEZE (drift)
  C->>E: frozen?
  E--xC: yes: 409
  Note over O: posts a<br/>correction
  alt next audit agrees
    A->>E: WALLET_UNFREEZE
  else sooner
    O->>E: unfreeze door
    E--xO: 409 if drifted
  end
```

- The freeze is the latest `WALLET_FREEZE` or `WALLET_UNFREEZE` event under `wallet-freeze:<billingAccountId>`. A baselined drift still freezes, and an unreadable log blocks the spend.
- Only newly checked wallet pages freeze, so resuming an audit does not undo an operator's unfreeze.
- The auditor lifts only a freeze it wrote, and only if it is still the latest event. A freeze an operator set stays until an operator lifts it.
- The door is `POST /api/admin/billing-accounts/[billingAccountId]/unfreeze`. An adjustment cannot repair drift, because it moves cache and journal together.

## Tests

In `__tests__/`: `payments/ledger-post-replay.test.ts`, `payments/ledger-findings-baseline.test.ts`, `maintenance/reconcile-ledgers-resume.test.ts`, `maintenance/ledger-drift-response.test.ts`, `payments/wallet-freeze-auto-release.test.ts`, `enterprise/wallet-doors.test.ts`.

## Where in code

`scripts/reconcile/reconcile-ledgers.ts`, `scripts/reconcile/tax-and-clawback-steps.ts`, `scripts/reconcile/ledger-drift-response.ts`, `lib/payments/wallet-freeze.ts`, `lib/backoffice/ledger-run.ts`

## Deprecated & Superseded Approaches

Removed: application sweeps over database rules (`LEDGER_TXN_IMBALANCE`, `PAYMENT_LEG_SUM_MISMATCH`); a row-by-row cursor engine (`advanceReconcileRun`) and a background loop driving the route; a baseline keyed on one id; a replay check that compared only the debit total and account ids and did not refuse. The balance trigger is `ledger_txn_balanced`, not `ledger_balance_check`.
