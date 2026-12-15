# ADR: A refunded mismatched top-up closes itself

- **Status**: Accepted by the owner on 2026-12-12 for issue #3455 ("fix(payments): a mismatched top-up capture refunded by hand stays on Stuck work with no way to close it"), option 2.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: [A mismatched top-up capture is never credited](2026-12-12-mismatched-topup-capture-never-credited.md), [Wallet and top-ups](../finance/50-b2b/02-wallet-and-top-ups.md), [Money runbooks](../finance/70-operations/05-money-runbooks.md)

## Context

`sweep-orphaned-topup-captures` never credits a top-up whose captured payment differs from it in order or amount, and Stuck work lists every captured top-up that was never credited. Ops refunds such a capture by hand in the Razorpay dashboard. The refund webhook books refunds only on confirmed or abandoned top-ups, so the row stayed `PENDING`, stayed on Stuck work forever, and the sweep kept naming it in every run's alert for 30 days.

## Decision

The sweep closes the row itself once Razorpay reports the payment refunded in full.

1. When the sweep reads a mismatched payment whose status is `refunded` (Razorpay's status for a payment refunded in full; a partial refund still reads `captured`), it sets `WalletTopUp.captureRefundedAt` by compare-and-set: the row must still be `PENDING` or `FAILED`, carry the same `gatewayPaymentId` and have no `captureRefundedAt`.
2. The closure is named in that run's single alert, beside the mismatches still open, and counted as `closed` in the run's result.
3. The sweep's selection and the Stuck work list (`uncreditedTopUpWhere`) both skip a row with `captureRefundedAt`, so it leaves Stuck work and is never read again.
4. The closure credits nothing and writes no ledger entry: the refunded capture never reached the wallet and the refund returned it outside our books, so both sides stay out of the ledger. The refunded capture itself can never be credited, because `confirmTopUp`'s amount check refuses it. A later payment on the same order that matches the top-up is a new capture and is credited like any other: the claim in `settleTopUp` does not read `captureRefundedAt`, so the row ends `CONFIRMED` with the earlier refund still recorded.
5. The sweep reads a row only within its 30-day window, so a refund made after that is not seen and the row stays listed.

The fact is a new nullable column, added by `prisma/migrations/20261212110000_wallet_top_up_capture_refunded_at`, because no existing field could say it. `WalletTopUpStatus` has only `PENDING`, `CONFIRMED` and `FAILED`: `PENDING` and `FAILED` with a capture are exactly what the sweep and Stuck work select, `CONFIRMED` means credited, and a new status value would also change the wallet API's wire statuses. Clearing `capturedAt` would erase a real fact, and `notes` is free text that no code reads.

## Worked example

Orbit Learning's ₹5,000.00 (500,000 paise) top-up on `order_T1…` captured only ₹500.00 (50,000 paise) as `pay_T1…`, so the 10:00 run names it as a mismatch. At 10:20 an operator refunds the ₹500.00 in the Razorpay dashboard. The 10:30 run reads `pay_T1…` as `refunded`, sets `captureRefundedAt`, and its alert lists the top-up under `closed`. The row leaves Stuck work, the 10:45 run does not read it, and Orbit's wallet and ledger never changed.

## Options considered

- **An ops button "Close as refunded"** (option 1). Not chosen: the sweep already reads the payment, so a person would only repeat what it can see.
- **An owner-run SQL step** (option 3) and **leaving the row listed** (option 4). Not chosen: both leave the alert repeating for 30 days.
- **A new `WalletTopUpStatus` value.** Not chosen: it changes the wallet API's statuses and the wallet tab, for a fact one timestamp holds.

## Deprecated & Superseded Approaches

Until this record, a mismatched top-up refunded by hand stayed `PENDING` and on Stuck work with no supported way to close it.
