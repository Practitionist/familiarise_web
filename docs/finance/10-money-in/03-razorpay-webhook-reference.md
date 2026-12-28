---
title: Razorpay and RazorpayX webhook reference
type: reference
audience: engineers reading or extending webhook handlers
status: live
last-reviewed: 2026-12-24
---

# Razorpay and RazorpayX webhook reference

Which events we act on and which fields we read. The inbox, secrets, deduplication and the handler for each event are in [capture confirmation and webhooks](02-capture-confirmation-and-webhooks.md#2-the-webhook-inbox).

## 1. Events and fields

Any other event is stored, logged and ignored (`processRazorpayWebhookEvent`), so compare the dashboard's subscribed events with this table when either changes.

| Events                                                                                                                 | Fields read from the entity                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `payment.captured`, `payment.failed`                                                                                   | `id`, `order_id`, `amount`, `currency`, `notes`, `method`, `error_description`, `fee` (GST included), `tax`, `created_at`, payer VPA and contact |
| `order.paid`                                                                                                           | Order `id`, `currency`, `notes`; the nested payment, when sent, as above                                                                         |
| `refund.created`, `.processed`, `.failed`, `.speed_changed`                                                            | `id`, `payment_id`, `amount`, `currency`, `status`, `notes.reservationId`, `speed_requested`, `speed_processed`                                  |
| `payment.dispute.created`, `.under_review`, `.action_required`, `.won`, `.lost`, `.closed`                             | `id`, `payment_id`, `amount`, `currency`, `status`, `phase`, `respond_by`, `reason_code`, `reason_description`, `amount_deducted`                |
| `payout.initiated`, `.updated`, `.queued`, `.pending`, `.processed`, `.reversed`, `.rejected`, `.failed`, `.cancelled` | `id`, `status`, `currency`, `utr`, `reference_id`, `failure_reason`, `status_details`, `error`                                                   |
| `fund_account.validation.completed`, `.failed`                                                                         | `id`, `reference_id`, `fund_account`, `status`, `results` or `validation_results`, `status_details`                                              |
| `settlement.processed`                                                                                                 | Logged only                                                                                                                                      |

`payment.authorized` and `settlement.failed` are not handled. Nothing captures by hand: an order with a deadline is set to capture automatically, and Razorpay refunds a payment still authorised when that window closes.

## 2. Wire quirks

- **Empty notes arrive as `[]`.** `razorpayNotesSchema` turns an array or nothing into `{}` and unquoted numbers or booleans into strings.
- **Notes are limited** to 15 entries of 256 characters (`sanitizeRazorpayNotes`), so the key that must survive is written first.
- **Times are Unix seconds.** For a capture, the envelope's `created_at` is when Razorpay signed it, and it is the evidence of capture time. The payment's `created_at` is only when the payment started.
- **An order total is not a captured amount.** Without a payment entity, `order.paid` settles no amount.
- **Disputes carry no comment field.** Their text is `reason_code` and `reason_description`. Refund `speed_requested` is `normal` or `optimum`, and `speed_processed` may also be `instant`.
- **Payout failure text** moves around, so the dispatcher reads `failure_reason`, then `status_details.description` and `.reason`, then `error.description` and `.reason`.
- **A shape we cannot read** does not fail the delivery: it is stored and answered 200. A money event (`payment.`, `order.`, `refund.`, `payout.`, `fund_account.validation.`) is retried for 24 hours, so a fix deployed in that time picks it up, and is then marked `permanent:`.
- **A non-INR code** on a dispute or payout event is permanent at once, and so is a refund's, except that a refund of a gateway payment the order's row did not settle is deferred (`foreign_refund_before_capture`), so a capture parked later can claim it ([currency guards](04-razorpay-gateway-and-currency.md#2-the-currency-guards)).

## 3. Events out of order

Razorpay does not guarantee order. A handler whose subject is missing returns `DeferSignal`, and the sweep drives the event again.

| Arrives early or late                           | What happens                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Refund while the payment is `PENDING`           | Deferred                                                                                                                 |
| Refund that matches no booking payment          | Tried as a wallet top-up, then an invoice                                                                                |
| Refund of money that was never captured         | Recorded as a finding; nothing is booked. A refund of a different `pay_` id is treated likewise                          |
| Refund before our reservation row is bound      | `notes.reservationId` binds it to the placeholder, so no duplicate row appears                                           |
| `refund.failed` for a refund we never recorded  | Ignored: no money moved                                                                                                  |
| An older refund status                          | Ignored once the row left `PENDING`; only a late success revives a `FAILED` row, and settles once                        |
| Dispute before its payment, or update before it | Deferred                                                                                                                 |
| Dispute status that goes backwards              | Refused by `isLegalDisputeTransition`                                                                                    |
| `payment.failed` after `SUCCEEDED` or `EXPIRED` | Ignored                                                                                                                  |
| `payment.failed` while the hold is open         | Nothing changes: the buyer may retry on the same order                                                                   |
| `payment.failed` after the hold ended           | `FAILED`; the payer's own held seat or tentative times are freed and anyone waiting for them is told, in one transaction |

A dispute verdict releases only that dispute's `DISPUTE` hold. Holds for other disputes, moderation, an operator, an overage or a support case stay. What a verdict does to money is in [chargebacks](../30-refunds-disputes/02-chargebacks.md), payouts are in [RazorpayX](../40-payouts/04-razorpayx.md), and replaying an event is in [webhook recovery](../70-operations/04-webhook-recovery.md).

## Where in code

`schemas/webhooks/razorpay.ts`, `app/api/webhooks/razorpay-dispatch.ts`, `app/api/webhooks/utils.ts`, `lib/payments/dispute-status.ts`.

## Deprecated & Superseded Approaches

Delete a strict string-map schema for notes, an event-type enum that lists `payment.authorized`, or any rule that releases earnings by counting a payment's open disputes.
