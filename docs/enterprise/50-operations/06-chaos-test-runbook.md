---
title: Chaos test runbook
type: how-to
band: 50-operations
audience: engineers proving that concurrent bookings and payments hold before a launch or after a hardening change
status: live
last-reviewed: 2026-12-24
---

# Chaos test runbook

Which drills prove that the platform survives two people acting at once, and what counts as a pass? A drill fires concurrent or out-of-order requests, or breaks a connection, and then checks what was written.

| Drills                    | How they are run                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------- |
| 1 to 5, 7 and 8           | By hand. No script exists                                                              |
| 6, 14c and 17             | The k6 harness, through [the load gate](09-load-gate-runbook.md)                       |
| 9 to 13, 14a, 14b, 15, 16 | Scripts in `tests/typescript/race-conditions/scenarios/`, run over HTTP against an app |

## 1. Before you run anything

**No command on this page refuses a production target.** The scripts create, change and delete rows.

- **The scripts touch two places.** They send requests to `CHAOS_BASE_URL` (default `http://localhost:3000`), and they also read and write the database named by `DATABASE_URL` in your `.env`. Both must be the same database, and it must be a local one or `familiarise-dev`. Check both values before every run.
- **The scripted drills move no money at the gateway.** They restore their fixtures and delete the rows they make, and warn when a teardown fails, so a local run on seeded development data is allowed. The record behind a go decision still comes from the staging copy.
- **The manual drills that move money** (1 to 5, 7 and 8) run on a disposable staging copy with Razorpay test keys. Never run them against production or `familiarise-dev`, which other people use. Nothing in the repository sets up such a copy.
- **Correlated logs.** A failed drill cannot be explained without them. Each webhook row's `eventId` carries the event type, the entity id and Razorpay's `x-razorpay-event-id`.

The scripted drills 9 to 13, 14a, 14b, 15 and 16 run with:

```bash
npm run test:chaos:api
```

| What the run needs  | Setting                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| A seeded password   | `SEED_PASSWORD`                                                                                                           |
| Webhook drills      | `RAZORPAY_WEBHOOK_SECRET`, equal to the target's                                                                          |
| An operator account | `CHAOS_ADMIN_EMAIL`. A deployed target answers 428 `TWO_FACTOR_REQUIRED` unless that account has a second factor enrolled |
| Sign-ins            | Outside local development, 30 per 15 minutes per IP. Cookies are cached in `chaos-session-cache.json` in the temp folder  |

- **A pass can be a skip.** A script exits 0 when no server answers, when the webhook secret is unset or when the seed has no suitable row, and the runner counts that as a pass. Read the output for `SKIP` lines.
- **On a deployed target no mock payment happens.** `isMockPayment` is honoured only by a development server, so elsewhere a winner stays `PENDING` until the script releases it.
- `npm run test:race` also runs the in-memory lock categories. Set `NODE_ENV=test` for those so that they use a mock Redis. The teardown rules are in [the harness README](../../../tests/typescript/race-conditions/README.md).

## 2. Manual drills

| Drill                                                                                                                                                                                        | Passes when                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **1. Two buyers, one slot.** Both start checkout for the same expert time and pay in the sandbox, so both capture webhooks arrive                                                            | Exactly one booking is confirmed, and the other buyer is refused before paying or refunded in full automatically              |
| **2. Webinar over capacity.** With `maxParticipants` N, send N+1 checkouts at once and pay every one that gets an order                                                                      | Exactly N confirmations                                                                                                       |
| **3. Double submit.** One buyer, two tabs, the same body and `clientIdempotencyKey`, the second sent before the first returns                                                                | One payment and one set of held sessions. The second request replays the first (`reused: true`) or gets 409 with `retryAfter` |
| **4. Webhook replay and reorder.** Replay one `payment.captured` twice, send `refund.created` before the capture, and replay a capture while an approved request is being paid               | No second confirmation and no second refund cascade. The early refund completes once the capture lands                        |
| **5. Cleanup against webhook.** Age held sessions past the cleanup thresholds with payments `PENDING`, run `abandoned-payments` and `tentative-occurrences`, and send the captures meanwhile | Every successful payment either has its confirmed booking or is refunded in full. No money is kept with no booking            |
| **7. Connection drop.** Run `pg_terminate_backend()` on the connections during checkouts, on a disposable database only                                                                      | No half-written booking. The buyer sees an error and can try again                                                            |
| **8. Payload and limiter abuse.** Send a 10 MB body to the report and feedback endpoints, and a burst of POSTs to the event routes                                                           | The body is refused with 413 or 422, and the burst gets 429                                                                   |

For drill 7, the worst case is a multi-session class checkout, whose event lock lives for 45 s (`CHECKOUT_LOCK_TTL_MS` in `utils/appointmentlock.ts`).

**Worked example of drill 1.** Charlotte Brown and Priya Anderson both check out Hannah's one-hour consultation on Monday 11 January 2027 at 10:00 IST, for ₹1,180.00 (118,000 paise). If Priya's checkout is refused with a 409, the first guard has done its work. If both hold an order and both pay, Charlotte's capture at 10:02 confirms her booking. Priya's capture at 10:03 finds the time taken: her payment reads `SUCCEEDED` with an automatic refund owed, the console logs `confirmation_blocked_double_booking`, and ₹1,180.00 goes back to her. If the refund call fails, `retry-auto-refunds` tries it again.

The database is the last guard here: the constraint `occurrence_no_confirmed_overlap` refuses two confirmed sessions that overlap for one expert.

## 3. Scripted drills

| Id  | Script (`test-…`)              | What it does                                                            | Passes when                                                                                                                     |
| --- | ------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 9   | `cancel-vs-reschedule-race`    | One appointment is cancelled and rescheduled at once                    | No 5xx, at least one succeeds, a successful cancel is never undone, and the sessions never end part cancelled, part rescheduled |
| 10  | `reschedule-storm`             | Ten reschedules of one appointment at once                              | No 5xx, the request ends `PENDING`, and no session that had ended comes back                                                    |
| 11  | `approve-decline-race`         | A pending request is approved and declined at once                      | Every 2xx is one recorded transition, the chain is legal, and at most one payment exists. Approve then decline in turn is legal |
| 12  | `multi-device-login`           | One user signs in five times at once                                    | Five different sessions, all valid                                                                                              |
| 13  | `onboarding-double-submit-org` | Two organisations with one name are created at once                     | Exactly one `Organization` row                                                                                                  |
| 14a | `cancel-pending-vs-webhook`    | A buyer cancels checkout as the capture lands; then two cancels at once | The webhook gets 2xx, the payment never stays `PENDING`, and of the two cancels one gets 200 and the other 409                  |
| 14b | `last-seat-storm`              | Several buyers race for the last webinar seat                           | One winner, losers get 4xx, no 5xx, and the seat count never exceeds `maxParticipants`                                          |
| 15  | `webhook-bulk-replay`          | One signed `payment.captured` is delivered ten times                    | Every delivery gets 2xx and exactly one `WebhookEvent` row exists                                                               |
| 16  | `webhook-out-of-order`         | `refund.created` arrives before its `payment.captured`                  | Both get 2xx, one row each, and a replay adds none                                                                              |

Drill 14a has three legal endings. The cancel wins: the payment is `EXPIRED`, the held sessions are cancelled and so is the request. The webhook wins: the booking is confirmed and the cancel gets 409. Or the capture lands after a successful cancel: nothing is booked and the money is refunded.

The webhook drills use payment ids that do not exist, so they prove deduplication and ordering, not the money cascade. Drill 4 covers the cascade.

## 4. Load and storm drills

These run on [the load gate](09-load-gate-runbook.md), which **does not run correctly today**. Read its first section before planning a run.

| Id  | What it does                                                                             | Passes when                                                                                              |
| --- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 6   | Ramps mixed browsing, checkout, cancel and reschedule traffic to twice the expected peak | 5xx under 5 %, browse p95 under 2 s and no pool exhaustion                                               |
| 14c | Several organisation admins allocate times for the same event at once                    | No 5xx, no timeout and nothing allocated twice                                                           |
| 17  | 50 buyers go for one expert time and 200 for an event with 20 seats                      | One confirmed time, never more seats sold than exist, no double charge, no 502 or 504 and p95 under 26 s |

Seat and programme over-assignment, invoice generate against void, and a replayed wallet top-up belong to 14c but have no script yet **(planned)**.

For drill 6, watch four gauges: function duration against Netlify's concurrency limit, pooler connections (`pg_stat_activity`), Redis lock retries and, most important, how often `withSerializableRetry` gives up. Conflicts that are retried are expected; a give-up is a booking a buyer did not get.

For drill 17, a loser must get an honest answer. The guards are:

- the capacity pre-check (`readEventCapacity`), which answers sold out before any lock is taken;
- bounded lock waits (`CHECKOUT_WAIT_RETRY_CONFIG`), inside the request's 8 s lock budget;
- 409 answers with `retryAfter` when the event or the buyer is busy, which the checkout page retries once by itself under the same key;
- the cap of three pending requests for one learner (`MAX_ACTIVE_REQUESTS_PER_USER`): a fourth gets 429.

## 5. Go or no-go

| Drills                       | Rule                                                              |
| ---------------------------- | ----------------------------------------------------------------- |
| 1 to 4                       | Must pass with no duplicate charge and no double booking          |
| 6 and 17                     | Must pass at twice the expected launch peak                       |
| 9 to 13, 14a, 14b, 15 and 16 | Must pass. They are cheap enough to run on every hardening change |
| 5, 7, 8 and 14c              | Do not block a launch unless a failure shows money lost           |

## Where in code

- Scripted drills: `tests/typescript/race-conditions/` (the runner is `master-runner.ts`; the shared helpers are in `utilities/`).
- Load drills: `load-tests/booking/scenarios.js`.
- Capture and automatic refund: `lib/payments/webhooks/handlers.ts`, `app/api/webhooks/razorpay/route.ts`.
- Locks and retries: `utils/appointmentlock.ts`, `lib/db/serializable-retry.ts`.

## Deprecated & Superseded Approaches

- Pushing the schema to a shared database before a run. Schema changes now reach it only through migrations.
- A failed automatic refund was once flagged for manual recovery. `retry-auto-refunds` now drives it again.
