# ADR: A mismatched top-up capture is never credited

- **Status**: Accepted by the owner on 2026-12-12; closing a refunded mismatch is [a later record](2026-12-12-refunded-mismatched-topup-closes.md) for PR #3284 (fix(payments): the orphan top-up sweep credits only the amount Razorpay captured), item (1) of issue #3174.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: [Wallet and top-ups](../finance/50-b2b/02-wallet-and-top-ups.md), [Money runbooks](../finance/70-operations/05-money-runbooks.md), [A capture refunded by hand before we confirm it ends refunded](2026-12-12-hand-refunded-capture-ends-refunded.md)

## Context

`confirmTopUp` stamps `capturedAt` and `gatewayPaymentId` before its transaction, so a capture whose confirmation rolls back stays findable. One rollback is its own amount check: when the captured amount differs from the top-up's `amountPaise`, the check throws and the row stays `PENDING`. `sweep-orphaned-topup-captures` then re-ran `confirmTopUp` with the row's own `amountPaise`, so the check compared the row with itself and the wallet was credited the authorised amount, not the captured one.

## Decision

The sweep credits a top-up only as Razorpay recorded it, and never credits a mismatch.

1. Each run reads the recorded payment from Razorpay by `gatewayPaymentId` (`readRazorpayPaymentCapture` in `lib/payments/core/razorpay.ts`). A status of `captured` or `refunded` proves the money was taken; `refunded` is how a late capture already returned to the card reads, and `confirmTopUp` then books that capture and its refund.
2. The payment must have been made on the row's `gatewayOrderId` and must have taken exactly the row's `amountPaise`. It is then credited at the gateway's amount.
3. A payment on another order, a different amount, or a row with no order id is never credited. Each run lists every such top-up in one Sentry alert, and the run answers 207 with `mismatched`.
4. After 30 days the sweep stops reading the row. Every captured top-up that is still not credited and not closed, at any age, is listed under Stuck work as "Top-ups captured but never credited", where ops refunds the capture at Razorpay by hand. When Razorpay reports that capture refunded in full while the row is inside the 30-day window, the sweep closes the row and it leaves Stuck work; a refund seen only after the window leaves the row listed ([a refunded mismatched top-up closes](2026-12-12-refunded-mismatched-topup-closes.md)).
5. Each run reads rows least recently read first (`lastReconciledAt`, stamped on every row it starts), so mismatches never fill the batch ahead of a newer capture.
6. There is no schema change and no marker in `WalletTopUp.notes`, which stays a human note.

## Worked example

Orbit Learning tops up ₹5,000.00 (500,000 paise) on order `order_T1…`, and a gateway fault captures only ₹500.00 (50,000 paise) as `pay_T1…`. `confirmTopUp` stamps the capture and then refuses the amount, so the row stays `PENDING`. At the next run the sweep reads `pay_T1…`: captured, on `order_T1…`, for 50,000 paise. The amounts differ, so nothing is credited and the alert names the top-up with both amounts. The row is named again on every run for 30 days. An operator refunds the ₹500.00 to the card in the Razorpay dashboard within those 30 days, and the next run closes the row.

## Options considered

- **A nullable parked-at column, added by a migration.** It would stop the repeated alerts, but it is a schema change for a case that should not happen, since Razorpay captures the authorised amount.
- **A marker in `WalletTopUp.notes`.** Rejected: the note is free text that people edit, so a marker could be lost.
- **A new top-up status.** Rejected for the same reason as the column, and because it adds a status transition.
- **Never credit and retry for 30 days (chosen).** No schema change; the alert repeats, which keeps an unrefunded capture visible.

## Deprecated & Superseded Approaches

The sweep used to pass the row's own `amountPaise` to `confirmTopUp`, which credited the authorised amount whatever was captured.
