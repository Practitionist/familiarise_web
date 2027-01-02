---
title: Holds, retries and deadlines
type: explanation
audience: engineers changing checkout locks, retries or unpaid-order cleanup
status: live
last-reviewed: 2026-12-29
---

# Holds, retries and deadlines

What stops a double click, a slow gateway or a reload charging twice, and how an unpaid order ends. The price is in [checkout and pricing](01-checkout-and-pricing.md).

## 1. One card checkout

Look for the two ways it ends without a charge.

```mermaid
sequenceDiagram
  accTitle: Card checkout with its deadline
  accDescr: The route replays or prices, takes locks, creates a Razorpay order and commits. A silent gateway returns a not-charged answer that the browser retries with the same key, and a failed commit leaves an expired tombstone.
  participant B as Browser
  participant S as Checkout
  participant K as Redis
  participant G as Razorpay
  participant D as Postgres
  B->>S: request with key
  S->>D: replay lookup, price
  S->>K: take locks
  S->>D: recheck, find open order
  Note over S: checks end by 12 s
  S->>G: create order, wait up to 6 s
  alt no answer in time
    S-->>B: 503, not charged
    B->>S: retry, same key
  else order created
    S->>D: commit, by 22 s
    alt commit failed
      S->>D: EXPIRED tombstone
      S-->>B: refusal
    else committed
      S-->>B: order id
    end
  end
  S->>K: release locks
```

The route allows five requests per buyer per minute (`checkoutLimiter`).

## 2. Locks

| Redis key                    | Taken by                                        | Time to live  |
| ---------------------------- | ----------------------------------------------- | ------------- |
| `event-checkout:<type>:<id>` | webinar, class, subscription with no start time | 45 s          |
| `request-cap:<expert>`       | subscription checkout                           | 45 s          |
| `learner-booking:<buyer>`    | every checkout                                  | 60 s          |
| the expert's time slots      | consultation, subscription with a start time    | 60 s and 45 s |
| the buyer's own time slots   | a buyer who is also an expert                   | as the sale's |

The order is fixed, so two checkouts cannot deadlock. A slot sale takes the plan-sales key, then the buyer, then the slots. An event sale takes the event, the plan-sales key, the buyer, then the buyer's own slots (`handleCheckout`).

All tiers share one 8 s wait, cut short by the request deadline, in which case the answer is the deadline's. A key still held answers 409 with `retryAfter`, and a Redis that cannot be reached answers 503, because checkout never runs unlocked. Each commit attempt first renews every grant to at least 32 s (`renewOrAbort`), and a lost grant aborts the attempt. The locks only refuse early: the Serializable commit and `occurrence_no_confirmed_overlap` are what hold.

## 3. One deadline per request

The deployed host answers 504 after about 26 s of silence, so every stage is cut from one 22 s deadline (`lib/payments/checkout/request-deadline.ts`).

| Stage                                          | Limit                                                         |
| ---------------------------------------------- | ------------------------------------------------------------- |
| Pricing, locks, checks, releasing an old order | End by 12 s. A stage with under 2 s left is not started.      |
| Saved-card customer                            | Optional: dropped rather than delaying the locks              |
| Gateway order                                  | At most 6 s, and it must leave 4 s for the commit             |
| Booking commit                                 | Ends by 22 s; a write-conflict retry needs 3 s                |
| Seat commit, then its order                    | The commit ends by 16 s; the order and its write use the rest |

After 12 s no gateway order is created. Inside the transaction, before the first write, the clock is read again (`assertTimeForCommit`), so a connection that arrives late writes nothing. Past the deadline the buyer gets 503 `DATABASE_BUSY`, "your card was not charged". The page retries up to three times with the same key.

**Example.** A ₹1,500.00 (150,000 paise) consultation finishes its checks 11.9 s after arriving. The order is given 6 s and Razorpay says nothing, so at 17.9 s the route answers "not charged". No payment row or hold exists, because the card rail writes both only after the order. If Razorpay did create the order, nobody was given its id, so it cannot be paid.

A seat whose gateway order fails after its commit is released at once. If that release also fails, the seat stays held until its 15-minute hold lapses and the sweep runs, up to about 30 minutes.

**Known limit.** The 22 s bounds when a stage may start, not when the answer leaves. A rollback waits behind a statement still running, so the answer can arrive after the host's 504. Nothing is charged: the commit is rolled back.

### Orders created outside checkout

A pay link, a digital product, an organisation's wallet top-up and a member's overage charge each create one Razorpay order, and each waits at most 6 s for it (`GATEWAY_ORDER_MAX_MS`, the default of `createRazorpayOrder`). An invoice payment sets its own 5 s. Our timeout does not cancel the order at Razorpay, so each door is safe when one is created late: its id reached nobody, so nobody can pay it, and the failure is logged with the order's receipt, which finds it in Razorpay with our ids in its notes.

| Door            | On a timeout                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------ |
| Pay link        | Its placeholder payment becomes `EXPIRED`, and the next attempt creates an order on the same row |
| Digital product | 503 `GATEWAY_TIMEOUT`; no purchase row exists yet                                                |
| Wallet top-up   | 503 `GATEWAY_TIMEOUT`; a new row is removed, and a retried one gives its claim back              |
| Member overage  | 503 `GATEWAY_TIMEOUT`; the charge keeps its stored order                                         |

### When the browser gets no answer

A dropped connection, an unreadable body or a gateway error page may still follow a successful commit, which on the wallet, invoice, licence and credit rails includes the debit. The page treats all three as unknown (`isOutcomeUnknown`), shows "Still confirming your payment", and never says it failed. The next press sends the same key, which finds the booking if there is one.

## 4. Retries, reloads and second tabs

Look for the branch that keeps the old order alive.

```mermaid
flowchart TB
  accTitle: Replay, resume or replace
  accDescr: The same key replays its payment. Otherwise an open order for the same item is resumed if price, code and sessions match, or replaced only after the new sale passes its checks.
  A["Checkout request"] --> K{"same key and<br/>fingerprint?"}
  K -->|"yes"| R["replay that<br/>payment's answer"]
  K -->|"no"| O{"open order for<br/>the same item?"}
  O -->|"none"| N["new order"]
  O -->|"all matches"| S["resume it"]
  O -->|"lapsed or differs"| J{"new sale<br/>refused?"}
  J -->|"yes"| Keep["refuse, old order<br/>stays payable"]
  J -->|"no"| X["expire old,<br/>then new order"]
```

**The key.** `Payment.clientIdempotencyKey` is unique, and a request without one is refused (400 `IDEMPOTENCY_KEY_REQUIRED`). It belongs to one set of priced inputs (`requestFingerprint`), so a changed input is a new attempt. The tombstone of an aborted order carries no key, so a retry with the same key can still book once (`tombstoneAbortedGatewayOrder`). Two concurrent requests with one key produce one row, and the loser is given the winner's answer.

| Stored payment                | Answer                                                          |
| ----------------------------- | --------------------------------------------------------------- |
| `PENDING`                     | The same order, marked `reused`; a mentorship is judged again   |
| `PENDING`, above the total    | A new attempt: the page now shows less than that order charges  |
| Seat still awaiting its order | 409 `CHECKOUT_IN_PROGRESS`, retried after 2 s                   |
| The same, 22 s into its hold  | A new attempt: that request is over, so no order is coming      |
| Past the gateway's deadline   | 409 `CHECKOUT_HOLD_EXPIRED`; the next press uses a new key      |
| `SUCCEEDED`, booking live     | Success                                                         |
| `SUCCEEDED`, no live booking  | 409 saying refunded, being refunded, ended, or contact support  |
| Any other state               | 409 `IDEMPOTENT_REPLAY_TERMINAL`; the next press uses a new key |

A server that dies between the seat's commit and its order leaves such a row. `seatOrderAbandoned` dates it from the hold, because a re-bought seat keeps its first row and `createdAt`. The next press releases the seat first, because on a full event it would count against its own buyer, and sells it to them again on the same payment row and key. That release names the dead attempt (its payment intent), so of two presses that both saw it, the slower one releases nothing and is answered with the faster one's order. If the first server was only slow, its write finds the row no longer `PENDING`, voids its order and hands nobody its id.

A `SUCCEEDED` row is read, not assumed: an auto-refund marker speaks first, then refunds, then whether the buyer's seat is still live (`replayByIdempotencyKey`).

**The same item** is the same buyer, organisation and gateway, plus:

- a consultation: the same plan and exactly the same window;
- a subscription: the same plan and first cycle, or both starting "now". A renewal always needs exactly the same first cycle, and only a non-renewal stored as starting at most 60 s after `createdAt` counts as "now" (`startedNow`);
- a webinar or class: the same event, with the buyer's seat still held.

A trial is never matched. A live order for another 1:1 time is another booking and is left alone. A mentorship is held once per buyer, so a live order of the same plan at another start, payer or terms is replaced like one at another price, and money that still arrives on it is refunded. A resumed order must also match the amount, the discount code and, for a class, the session numbers (`findReusablePendingOrderPayment`).

**Why the old order is judged last.** Releasing it commits on its own. A second tab that released first and was then refused, for a full plan or a started webinar, would have cost the buyer the order they could still pay (`assertNewSaleStands`). A failure after the release, such as a silent gateway, still leaves the old order `EXPIRED`.

### Why a key sent again with other inputs is a new attempt

**Decided** 28 December 2026 by the owner, on the model of a taxi fare that changed before the ride was confirmed. **Enforced by** `replayByIdempotencyKey` and `assertShownTotalStillHolds`.

The request is priced afresh under a new key instead of being refused. If the new total is higher than the one the buyer last saw, checkout answers 409 `DISCOUNT_PRICE_CHANGED` with both totals, the page shows "The price changed from ₹1,800.00 to ₹2,000.00." and nothing is charged until they confirm. If it is the same or lower, the order goes through and the payment window shows the amount. "Last saw" is `shownTotalPaise`, or, when the body names none, what the key's own payment charged.

Every checkout answered 409 or 503 writes one `checkout_refused` log line with its code, the plan, the event and the time asked for, and never the buyer.

Our page never needs this branch: `useCheckoutAttemptKey` makes a new key when a priced input or the shown total changes. So each time it runs the route logs one `checkout_key_reused_for_new_attempt` line, which counts faulty clients, and sends nothing to Sentry. Refusing the reused key was considered, but it would only stop an honest buyer whose client was wrong.

### What a reload or second tab counts

An open order already holds the buyer's referral credit and one use of their code. Pricing therefore prices as if that order were released: it adds back the held credit that is still vested, unreversed and unexpired (`releasableHeldCreditsPaise`) and ignores the buyer's own use of the code (`ownOpenOrderHolds`). The page asks `POST /api/checkout/own-open-order` so that it shows the same figure, and a buyer whose chosen time is taken by their own open order is sent to its pay page. The time check likewise ignores the buyer's own live hold on exactly that window.

**Example.** Charlotte opens a plan priced ₹2,990.47 (299,047 paise) with ₹200.00 of credit, so the order is ₹2,790.47. She reloads. Without this rule the credit would look spent and she would be asked ₹2,990.47. With it, the price is ₹2,790.47 again and the same order resumes. If she pays the first order in another tab meanwhile, the commit's credit check refuses the new one (`CREDIT_SHORTFALL`).

## 5. How an unpaid order ends

| Order                          | Payable for                                                 |
| ------------------------------ | ----------------------------------------------------------- |
| 1:1 consultation, subscription | 30 minutes (`DIRECT_CHECKOUT_HOLD_MS`)                      |
| Webinar or class seat          | 15 minutes; the payment sheet closes after 12, for late UPI |
| Approval or trial              | See [approval payments](05-approval-payments.md)            |

The deadline also sets Razorpay's capture window, in whole minutes clamped to between 12 and 7,200 (`holdCaptureSettings`), so the two can differ. A 1:1 time or a seat stops counting as taken once its payment is dead, even before a job releases the row (`buildDeadHoldFilter`, `seatHoldingParticipant`).

```mermaid
flowchart TB
  accTitle: Every exit from PENDING
  accDescr: A pending payment is expired by the buyer, a newer checkout, a sweep, a decline, a lapse or Request again, or failed by a failed payment. Each returns what checkout consumed.
  P["PENDING"]
  U["buyer cancels, or a<br/>newer checkout replaces"]
  J["sweeps: window lapsed<br/>or order unknown"]
  H["decline, lapse or<br/>Request again"]
  F["payment.failed after<br/>the window"]
  E["EXPIRED"]
  X["FAILED"]
  G["credit, code use and<br/>engagement returned"]
  P --> U --> E
  P --> J --> E
  J --> X
  P --> H --> E
  P --> F --> X
  E --> G
  X --> G
```

| Exit                             | Function                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Buyer cancels                    | `cancelPendingCheckout` (`DELETE /api/checkout/pending/[paymentId]`, ten a minute), `abandonBooking` |
| Newer checkout                   | `releaseSupersededHolds`                                                                             |
| Window lapsed                    | `abandoned-payments`, every 15 minutes                                                               |
| Gateway has no record, or failed | `reconcile-payment-status`                                                                           |
| Decline or lapse                 | `expirePendingPaymentsInTx`                                                                          |
| Failed attempt after the window  | `handlePaymentFailure`; inside the window a failure changes nothing                                  |

`abandoned-payments` first asks Razorpay. An order with an authorised or captured payment stays `PENDING` for reconciliation, and one that cannot be read is retried next run; approval lapses [differ](05-approval-payments.md#3-time-and-expiry). A row with no `expiresAt` lapses 35 minutes after creation, and `cleanup-tentative-occurrences` releases stale tentative times after 24 hours. Every exit is a compare-and-set from `PENDING`, so a capture that committed first wins. A capture that arrives later finds the dead row and is [refunded](02-capture-confirmation-and-webhooks.md#4-what-handlepaymentsuccess-does).

If the webhook of that late capture is lost, `reconcile-payment-status` still finds it: it reads each closed order again for 72 hours. What it does then depends on whose order it is:

| Closed order                       | A capture found on it                                                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A booking's                        | Is recorded and refunded in full                                                                                                                                                                                           |
| A member's charge past their limit | Goes to the overage rail, as its webhook would: kept, or returned in full; one Razorpay already refunded in part waits for a person ([which](../50-b2b/06-unpaid-member-charges.md#a-late-payment-whose-webhook-was-lost)) |

An order can hold more than one capture. The one in INR is used, even when one in another currency came first, and every other currency is parked for a person ([currency](04-razorpay-gateway-and-currency.md)). For example, an order with a USD 9.00 capture and then a ₹800.00 one: the ₹800.00 is applied or refunded, and the USD 9.00 waits in System health, Backlog.

### Why every unpaid exit gives back what checkout consumed

Checkout spends referral credit, a code use and sometimes an organisation's programme engagement before any money moves. So each exit returns all three in the same transaction as the status change (`reverseCreditsForPayment`, `returnDiscountUse`, `reverseBookingUtilization`). Otherwise abandoned carts would drain a member's programme cap and a buyer's credit.

## 6. Why Request again closes the old order first

**Decided** 20 November 2026 by the owner. **Enforced by** `closeOrderForRequestAgain` (`lib/booking/request-again.ts`).

A booking whose window has closed while its order is still `PENDING` can still be confirmed by a late capture, yet it is listed as cancelled and offers "Book again". Following it could leave two confirmed bookings. So the button warns, closes the old order, and only then opens the new request. While any order is `PENDING` it has no `href`, so opening it in a new tab cannot skip the close.

| Considered                                        | Why not                                                       |
| ------------------------------------------------- | ------------------------------------------------------------- |
| A plain link while the order is open              | The old booking could still confirm                           |
| Cancel the new request when the old payment lands | It needed a column linking the two, and the schema was frozen |

The rules:

- Only the buyer's own booking; anyone else gets 404.
- Razorpay is asked first. A live payment answers `PAYMENT_IN_PROGRESS` and an unproven answer `GATEWAY_UNCHECKED`, and both close nothing.
- A window still open is refused (`PAY_WINDOW_OPEN`), as is a booking that has moved on (`NOT_CLOSABLE`).
- The booking takes the same end state its sweep would give it: a request or hold `EXPIRED`, a trial `CANCELLED`, a seat released.
- If a capture committed first, everything rolls back and the answer is `ALREADY_PAID`.
- With no `PENDING` order, a kept capture that is not fully refunded also answers `ALREADY_PAID`, even after a partial goodwill refund. A refunded late capture does not count (`keptCaptureWhere`).
- Each closed order is read once more after the commit, and a capture found there is refunded. `reconcile-payment-status` also re-reads orders closed in the last 72 hours. A re-read that fails is reported once with the order ids (`REQUEST_AGAIN_RECHECK_FAILED`), which a hand refund needs while the jobs are paused.
- A busy booking lock changes nothing and asks the buyer to retry. The learner gets no notice, and the Home lapsed-link list stops nudging that request.

**Example.** Charlotte's approved consultation with Hannah, ₹1,180.00 (118,000 paise), had to be paid by Tuesday 12 January 2027, 10:00 IST. At 10:20, before the sweep, she presses "Book again" and confirms. The order is expired and the time released. Her bank's capture arrives at 10:25, lands on the `EXPIRED` row and is refunded in full.

## Where in code

- `utils/appointmentlock.ts`, `lib/payments/checkout/locks.ts`, `request-deadline.ts`, `lib/api/request-budget.ts`.
- `lib/payments/checkout/order-reuse.ts`, `new-sale.ts`, `gateway-intent.ts`, `seat-pre-mint.ts`, `lib/payments/operations/checkout-replay.ts`, `cancel-pending.ts`.
- `app/checkout/plans/utils.ts` (`useCheckoutAttemptKey`, `fetchCheckoutWithBusyRetry`), `components/booking/RequestAgainButton.tsx`.
- `scripts/payments/cleanup-abandoned-payments.ts`, `reconcile-payment-status.ts`, `lib/booking/pending-payment-expiry.ts`.
- Tests: `__tests__/payments/checkout-open-order-reuse.test.ts`, `__tests__/db/booking/checkout-deadline-after-order.db.test.ts`, `refused-checkout-keeps-open-order.db.test.ts`, `request-again-closes-old-order.db.test.ts`.

## Deprecated & Superseded Approaches

Delete any trace of separate per-stage timeouts in place of the one request deadline, a second-tab release before the new sale is judged, an exit that returns only some of what checkout consumed, or a GitHub Actions or `vercel.json` schedule for the sweep.
