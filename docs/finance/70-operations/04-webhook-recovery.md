---
title: Recover stuck webhook events
type: how-to
audience: on-call engineers and operators with admin access
status: live
last-reviewed: 2026-12-24
---

# Recover stuck webhook events

Use this page when a Razorpay, RazorpayX or Stream event reached us but its effect never landed: a buyer paid but has no booking, a refund or dispute status is not moving, or the Backlog tab of System health lists "Gateway webhooks not processed". Every event is written to `WebhookEvent` before it is processed, so a lost effect leaves a row you can find. How events are received is in [capture confirmation and webhooks](../10-money-in/02-capture-confirmation-and-webhooks.md). Resend events use another table and are not covered here.

## What the row tells you

A row is described by `isProcessed`, `error`, `claimedAt` and `deferCount`. Find your shape, then go to the step it names.

```mermaid
flowchart TB
  accTitle: From a stuck webhook row to its fix
  accDescr: A processed row needs nothing. A terminal error is requeued after a fix. A transient error or a deferral is retried by the sweep, which you can run now.
  R["WebhookEvent row"] --> P{"isProcessed?"}
  P -->|"yes"| N["Check the business row instead"]
  P -->|"no"| T{"error starts permanent:<br/>or gave up:?"}
  T -->|"yes"| Q["Fix the cause,<br/>then requeue"]
  T -->|"no"| E{"error empty?"}
  E -->|"yes"| D["Deferred or crashed:<br/>step 2"]
  E -->|"no"| S["Transient failure:<br/>run the sweep"]
```

| Shape                        | Meaning                                                                                | What `sweep-stuck-webhook-events` does                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Not processed, `error` empty | The handler crashed, or it deferred because a row it needs has not arrived             | Claims it and runs the handler again. At 168 hours old one more failure to process stamps it `gave up:` |
| `error` set, not terminal    | A failed try; `sweep-failed:` marks a re-drive that itself threw                       | Retries until 168 hours old, then stamps `gave up: still failing after 168h`                            |
| `error` starts `permanent:`  | The payload cannot be read or processed, or the capture was not in an allowed currency | Never retried                                                                                           |
| `error` starts `gave up:`    | The retries ran out                                                                    | Never retried                                                                                           |

A money event (`payment.`, `order.`, `refund.`, `payout.`, `fund_account.validation.`) whose shape the code cannot read is retried for 24 hours, so a fix deployed in that time picks it up, then turns `permanent:`.

The sweep runs every 15 minutes at `:00`. It takes rows older than 6 minutes with no live claim, 50 at a time on the ticker, one event at a time with a 15-second deadline each, and starts no new batch after 15 seconds, so one slow call can leave the rest of a batch to the next run. The claim is a compare-and-set on `claimedAt` (`reclaimStaleProcessingWebhookEvent`), so a frozen run that wakes late writes nothing.

It reports once per run, never per row. Rows deferred 5 times or older than an hour, and rows still failing, are recorded as `STANDING_FINDING` system events. Sentry hears only of failures "failing in a new way", so a quiet Sentry with a rising `repeatFailures` count still means a stuck row.

## Step 1: confirm what is stuck

The Backlog tab lists unprocessed rows older than an hour, with a **Requeue** button on the terminal ones. For exact rows, run these read-only queries on the production database.

```sql
-- Still being retried
SELECT id, provider, "eventType", "deferCount", "claimedAt", "receivedAt", error
FROM "WebhookEvent"
WHERE "isProcessed" = false AND "receivedAt" < now() - interval '6 minutes'
  AND ("claimedAt" IS NULL OR "claimedAt" < now() - interval '6 minutes')
  AND provider IN ('RAZORPAY', 'STREAM')
  AND (error IS NULL
       OR (error NOT LIKE 'permanent:%' AND error NOT LIKE 'gave up:%'))
ORDER BY "receivedAt" LIMIT 25;

-- Every event for one order or payment (use the order_ or pay_ id)
SELECT id, provider, "eventType", "isProcessed", "deferCount", error, "receivedAt"
FROM "WebhookEvent"
WHERE payload::text LIKE '%pay_XXXXXXXX%'
ORDER BY "receivedAt" DESC LIMIT 20;
```

What is at stake follows from the event type: a stuck `payment.captured` is a paid buyer without a booking ([runbook 1](05-money-runbooks.md#1-a-buyer-paid-but-has-no-booking)), a `refund.*` a refund status that has not moved, a `payout.*` a payout row that has not moved.

## Step 2: read a deferred event

A handler defers, instead of failing, when the row it needs is not there yet. A refund or dispute often arrives before its capture, and `deferCount` then grows on each pass. A capture also defers while Razorpay cannot say what it has already refunded.

1. Take the `pay_` id from the payload (`payload.refund.entity.payment_id` or `payload.dispute.entity.payment_id`).
2. Look for the payment.

   ```sql
   SELECT id, "paymentIntent", "gatewayPaymentId", "paymentStatus", "createdAt"
   FROM "Payment"
   WHERE "gatewayPaymentId" = 'pay_XXXXXXXX' OR "paymentIntent" = 'order_XXXXXXXX';
   ```

3. No row, or a `PENDING` one: the capture is unconfirmed. Run `reconcile-payment-status` (step 3); the deferred event processes on a later sweep.
4. A row with no `gatewayPaymentId`: the capture was confirmed without it. Check that `RAZORPAY_KEY_ID` and `RAZORPAY_SECRET` are valid, because the fallback that fills it fetches the payment from Razorpay.

## Step 3: fix

**Run the sweep now** with **Run now** on the All jobs tab. It is safe to repeat. It asks for a fresh sign-in and the word REFUND, because it can find a capture that has to go back. The request with the secret skips both and writes no ops-log row:

```bash
curl -sS -X POST -H "Authorization: Bearer $CRON_SECRET" \
  "$APP_URL/api/cleanup/sweep-stuck-webhook-events?limit=50"
```

A 200 means only that nothing in the run is still failing. `recovered` is a count without ids, and rows it deferred or gave up on also answer 200, so confirm your own row and its effect in step 4. A 207 means rows in `stillFailing`: read `errors`. A 409 means a run holds the lease, so wait. A 503 with a `phase` is maintenance.

**Confirm a lost capture.** Run `reconcile-payment-status` the same way. It asks Razorpay about `PENDING` payments and confirms real captures through `handlePaymentSuccess`; a late capture is honoured only if the 1:1 slot is still free and not started, the seat still fits, and the sale or enrolment is still open, and is refunded otherwise ([the cases](../10-money-in/02-capture-confirmation-and-webhooks.md#captures-that-arrive-at-the-wrong-moment)). A 207 from this job is not a failure: it means rows were confirmed or need a look. A 500 means `errors`. Read three lists in its answer:

| List                    | Meaning                                                                                    | Your action                               |
| ----------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------- |
| `capturedOutsideWindow` | A payment older than 7 days was confirmed if it could still be honoured, else refunded     | Check the outcome                         |
| `handRefunded`          | Someone had refunded part or all from the Razorpay dashboard; the rest was refunded once   | Nothing to refund                         |
| `heldForRefund`         | An overage side payment or non-booking order in that state; it stays `PENDING`, paged once | Refund the rest in the Razorpay dashboard |

A 500 with `Razorpay credentials not configured` means the keys are missing there and no row was read.

**Requeue a terminal row.** Deploy a handler that can process it first. Then press **Try again** on its row under "Messages from Razorpay we couldn’t use", or call `POST /api/admin/webhook-events/[webhookEventId]/requeue` with a `reason` (surface `systemJobs.manage`). It clears the terminal error by compare-and-set and leaves the replay to the next sweep. It answers 409 `NOT_TERMINAL` for a processed or still-retried row. A requeued row past its age cap gets one try. If you cannot fix the handler, drive the money effect through its own job or door instead: `reconcile-refunds`, `reconcile-disputes`, `reconcile-payout-status` or the refund door.

**A paid row with no appointment** is refunded in full, by the capture itself or by `reconcile-orphaned-payments` ([runbook 1](05-money-runbooks.md#1-a-buyer-paid-but-has-no-booking)).

**Signature failures.** A repeated 400 `Invalid signature` after a secret rotation is a configuration fault. Fix the secret, never the check ([Razorpay gateway](../10-money-in/04-razorpay-gateway-and-currency.md)).

**Never** edit a row by hand. A manual `UPDATE` of `isProcessed` or `claimedAt` breaks the claim fencing. **Stop and ask** if a row is still failing after a sweep and you do not know why, or if a recovery would book or refund by hand something you cannot match to a Razorpay payment.

## Step 4: verify

The row reads `isProcessed = true` with an empty `error`. Then check the effect: the payment is `SUCCEEDED` with an appointment, the refund row is `SUCCEEDED`, or the wallet shows the credit. A completed `reconcile-ledgers` report with no new finding is the last check.

## During an outage, and how long rows last

The Razorpay route answers 503 while the database is unreachable, so Razorpay retries with backoff for 24 hours. The sweep reads only stored events, and an event refused with 503 every time was never stored. For that one, wait for the reconciler that owns the money (it asks Razorpay), or resend the event from the Razorpay dashboard once the database is back.

Resending from the Razorpay dashboard is safe while our row exists: the receiver dedupes on `eventId`, which Razorpay keeps across resends. A processed or terminal row ignores the resend, so requeue a terminal one instead. `archive-webhook-events` deletes processed and failed rows one calendar year after receipt (processing logs are kept a year under the DPDP Rules 2025), and finished `WebhookOutbox` rows after 30 days. After that the event can only be rebuilt from the gateway, and a resend is processed afresh, protected only by the handlers' own idempotency.

## Where in code

| Concern                          | File                                                             |
| -------------------------------- | ---------------------------------------------------------------- |
| Row writes, claim, terminal text | `lib/webhooks/event-log.ts`                                      |
| Recovery sweep                   | `scripts/cleanup/sweep-stuck-webhook-events.ts`                  |
| Stale-claim takeover             | `lib/stream/webhook-receipt.ts`                                  |
| Dispatch and deferral            | `app/api/webhooks/razorpay-dispatch.ts`                          |
| Requeue door                     | `app/api/admin/webhook-events/[webhookEventId]/requeue/route.ts` |
| Retention                        | `scripts/cleanup/archive-webhook-events.ts`                      |

## Deprecated & Superseded Approaches

- A 72-hour floor that skipped older rows. The 168-hour cap is now the only age limit.
- A loop with no per-event deadline, where one hung replay used up the run.
- `status`, `attempts` or `last_error` columns. `WebhookEvent` has none.
- Re-posting a payload with a hand-built signature. Use the sweep, the requeue door or the dashboard resend.
- Stripe webhooks. Stripe was removed.
