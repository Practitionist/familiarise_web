# ADR: A capture refunded by hand before we confirm it ends refunded

- **Status**: Accepted by the owner on 2026-12-12 for issue #3413 ("Payments: a capture refunded by hand before we confirm it has no defined end, and the client doors book it in full"). Ships in the pull request that adds this record.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: [The payment reconciler re-reads orders we closed](2026-11-21-reconciler-rereads-closed-orders.md), [Redrives page once per failure](2026-12-07-redrives-page-once-per-failure.md), [Capture confirmation and webhooks](../finance/10-money-in/02-capture-confirmation-and-webhooks.md), [Webhook recovery](../finance/70-operations/04-webhook-recovery.md)

## Context

A buyer pays, Razorpay captures the money, and the `payment.captured` webhook is lost, so our `Payment` row stays `PENDING`. Before `reconcile-payment-status` finds the capture, someone refunds part or all of it by hand in the Razorpay dashboard. Confirming that capture would book the full amount and could release the expert's earnings on money already returned, so the reconciler stopped confirming it: it left the row `PENDING`, listed it in `heldForRefund` and paged it once. Nothing then ended it. The refund webhook defers every event on a `PENDING` row (`decideRefundEvent` in `app/api/webhooks/utils.ts`) until the stuck-event sweep gives up after 168 hours, and `abandoned-payments` does not expire the row while the capture is only partly refunded, because a `captured` payment is a live one (`cancelRazorpayOrder`). The success-page poll (`/api/checkout/verify?sync=true`) and the client return (`/api/checkout/verify-signature`) did not read `amount_refunded` at all, so they could confirm the capture on its gross amount.

The owner decided that such a capture ends like this: the payment ends refunded, the booking is not confirmed, and operations are alerted once, never once per row.

## Worked example

Charlotte Brown books a ₹800.00 (80,000 paise) consultation with Hannah Anderson by direct checkout. Her order `order_R7k2…` is captured at 10:00 IST as `pay_R7k5…`, but our webhook endpoint is failing that morning, so the row stays `PENDING` and her tentative slot stays held. At 10:05 a support agent who sees the charge in the dashboard refunds ₹300.00 (30,000 paise) of it by hand as `rfnd_R7m1…`.

1. The refund webhook for `rfnd_R7m1…` arrives at 10:05. The row is `PENDING`, so the handler defers it and writes nothing.
2. The 10:15 `reconcile-payment-status` run reads the order: `paid`, with `pay_R7k5…` captured for 80,000 paise and `amount_refunded: 30000`. It does not route the capture to confirmation.
3. `expireGatewayRefundedOrder` moves the row from `PENDING` to `EXPIRED` by compare-and-set, in one Serializable transaction that gives back her referral credits, discount use and organisation engagement and releases the tentative slot as a failed payment does (`cleanupFailedPaymentAppointment`); her consultation request ends `EXPIRED`.
4. The run then takes the same steps as for a capture on an order we closed (`refundClosedOrderCapture`). `handlePaymentSuccess`'s `EXPIRED` arm records the capture as `SUCCEEDED` with `capturedAt`, parks the 80,000 paise as an unapplied receipt and writes the `Auto-refund pending:` marker. `recordGatewayRefunds` records `rfnd_R7m1…` for 30,000 paise by its Razorpay id through the refund webhook's own handler. `refundLateCapture` refunds the remaining ₹500.00 (50,000 paise) under the key `late-capture:pay_R7k5…`, and the marker is settled.
5. The run lists the payment in `handRefunded`, answers 207 and sends one warning naming every such payment in that run. The row now has `capturedAt`, so no cohort reads it again and no later run alerts on it.
6. The deferred webhook is re-driven later. The row is `SUCCEEDED` with the same gateway payment, so the handler finds `rfnd_R7m1…` already recorded and books nothing more.

Her payment now carries refunds of 30,000 and 50,000 paise against its 80,000 paise, so it reads as refunded in full, and no booking was confirmed. Had the agent refunded all ₹800.00, the order's payment would read `refunded` with `captured: true`; the run would record that one refund and refund nothing.

## Decisions

1. **The payment ends refunded, recorded with the facts we already keep.** There is no `REFUNDED` payment status and no column is added. A refunded capture is the row `SUCCEEDED` with `capturedAt`, no booking, and `SUCCEEDED` `Refund` rows that sum to its amount, the same shape as every late-capture refund. The hand refund is a `Refund` row keyed by its Razorpay id; the rest is the late-capture refund.
2. **The reconciler is the one writer that ends it.** In `scripts/payments/reconcile-payment-status.ts`, a `PENDING` booking order whose captured payment shows any `amount_refunded`, or whose payment is `refunded` with `captured: true`, is expired by `expireGatewayRefundedOrder` (`lib/payments/webhooks/handlers.ts`) and then recorded and refunded by `refundClosedOrderCapture`. A refunded payment with `captured` not `true` is an authorisation Razorpay returned uncaptured and is left alone. An overage side payment, or an order whose notes name another rail, keeps the earlier hold: `PENDING`, listed in `heldForRefund`, paged once, refunded by hand.
3. **Every status change is a compare-and-set.** The expiry's `updateMany` matches the row's id, its order id and `PENDING`; the capture's record matches `EXPIRED`. A door that confirms or expires the row first wins, and the run leaves the row to it.
4. **The hold is released as a failed payment's is.** The expiry runs the failed-payment cleanup in the same transaction: referral credits, discount use and engagement go back, tentative slots are cancelled, and a request with no slot left ends `EXPIRED`.
5. **The triggers see ordinary writes.** The unapplied receipt, the refund cascade and the late-capture refund are the existing writers, so the refund cap, the payment-legs sum and the append-only ledger hold without change. `__tests__/db/booking/reconcile-hand-refunded-capture.db.test.ts` runs them on Postgres with the real triggers.
6. **The webhook and the sweeps converge.** The refund webhook defers while the row is `PENDING` and books by Razorpay refund id afterwards, the same handler `recordGatewayRefunds` uses, so the end state is the same whichever arrives first. A capture refunded in full may be expired first by `abandoned-payments`, because it is not a live payment; the closed-order cohort then reads the `refunded` payment and records it the same way.
7. **The client doors never confirm it.** `/api/checkout/verify-signature` and the `?sync=true` poll of `/api/checkout/verify` route a capture only when nothing of it is refunded; otherwise they answer "still processing" and leave the row to the reconciler. The poll no longer routes a `paid` order with no captured payment.
8. **Operations are alerted once.** The run sends one expected warning per run listing every payment it ended (`handRefunded`), never one per row; a settled row leaves every cohort, so each payment is named in one run. A failure on the way is a row failure, paged once per payment and kind by `reportNewRowFailures`.

## Consequences

- **The money returns without an operator.** The earlier runbook step, "refund the rest in the Razorpay dashboard", now applies only to overage side payments and non-booking orders.
- **A late `payment.captured` webhook can still confirm on the gross amount.** The webhook carries the payment as it was when captured, with nothing refunded, and the dispatcher does not read the gateway again. If Razorpay delivers it after a hand refund and before the reconciler runs, the booking is confirmed and the refund event then books as an ordinary refund on a confirmed payment. That door is outside this decision.
- **An event seat held for the buyer is not released by the expiry.** The failed-payment cleanup releases tentative slots; a webinar or class seat in `HELD` is left as the failed-payment path leaves it.
- **The protection runs only while the job fleet runs.** Until the go-live checklist resumes the paused fleet, such a capture still needs ending by hand.
- `__tests__/payments/reconcile-payment-status-unresolvable.test.ts` pins the routing and the one alert per run, and `__tests__/payments/confirmation-single-writer.test.ts` pins that both client doors leave a refunded capture unconfirmed.
