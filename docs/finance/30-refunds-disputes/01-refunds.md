---
title: Refunds
type: explanation
audience: engineers changing cancellations, refunds, earnings reversal or the refund journal
status: live
last-reviewed: 2026-12-24
---

# Refunds

A refund returns money for a booking. It has to move money at Razorpay or in the ledger, reverse the funding, the expert's and organisation's earnings, the journal and the tax documents, restore referral credit, and survive a crash between any two of those. This page covers how a refund is started, sized, sent and repaired. What is still owed when a seat or a plan ends is in [released seats and owed refunds](04-released-seats-and-owed-refunds.md).

## 1. Front doors and rails

Every booking refund goes through `refundBookingPayment` (`lib/payments/operations/booking-refund.ts`), which picks a rail from the payment's `paymentIntent` before anything moves, so a cancellation quote and the refund itself can never name different rails.

```mermaid
flowchart TB
  accTitle: Which rail a refund takes
  accDescr: A free_ intent restores referral credit, an org_ intent reverses inside the ledger, and anything else is a Razorpay refund.
  Start["refundBookingPayment"]
  Free{"intent starts<br/>with free_?"}
  Org{"starts with<br/>org_?"}
  C["CREDITS<br/>referral credit restored in full,<br/>zero-amount Refund row"]
  I["INTERNAL<br/>one Serializable transaction,<br/>no gateway call"]
  G["GATEWAY<br/>refundPayment calls Razorpay"]
  Start --> Free
  Free -->|"yes"| C
  Free -->|"no"| Org
  Org -->|"yes"| I
  Org -->|"no"| G
```

| Rail       | How value returns                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GATEWAY`  | A Razorpay refund to the original card, bank or UPI                                                                          |
| `INTERNAL` | The wallet is credited, the invoice accrual netted down or the licence engagement restored                                   |
| `CREDITS`  | Referral credit is restored. The rail accepts no amount and cannot keep the seat, and it writes a `Refund` row of zero paise |

The exception is some automatic refunds of a capture that funds no booking (an amount mismatch, a capture after cancellation, a double-booking or legacy overlap loser), which call `refundPayment` directly because the money is a gateway capture by construction. `refundPayment` itself refuses a payment that is not gateway-funded or not `SUCCEEDED`. A booking whose payment has no money and no credit behind it (a `free_` intent, zero amount and zero list price) is refused with `PRICE_FREE_PAYMENT` and writes no refund at all. A booking with a list price that a 100 % discount code paid for can be ended once: the zero refund reverses the journal, the credit note and the earnings, and a second try is `ALREADY_FULLY_REFUNDED`.

**Returning part of a credit-funded plan or class.** An administrator can give back a credit seat's sessions in stages (`restoreSessionCredits`, `POST /api/admin/refunds/credits`); a payment not funded by credit is refused with `NOT_CREDIT_FUNDED`. A live class seat gets only missed, unmade sessions, and a live plan gets nothing until it has ended. Each stage restores that many sessions of credit and reverses the booking's journal, earnings and consumer credit note in proportion to the credit back so far, undelivered weekly shares before paid ones. A stage that leaves no credit used ends the seat and revokes its chat and call access. The unit is the credit divided by the sessions, rounded down; the class seat's last session also carries the rounding remainder, and a plan returns the whole credit only when nothing was delivered. Priya Anderson holds a ₹1,000.00 (100,000 paise) credit seat of three sessions. If session 1 was held and sessions 2 and 3 were cancelled, returning both gives back ₹666.67 and ₹333.33 stays spent.

### The keys

`Refund.dedupeKey` is unique across the table, so one logical refund can only ever exist once.

| Door                                       | Key                                                                                            |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Cancel a booking                           | `cancel:<appointmentId>:<paymentId>`                                                           |
| Host or ban cancels a whole event          | `event-cancel:<eventId>:pay:<paymentId>`; a ban of one learner or booking uses `moderation:…`  |
| Admin refunds a whole class or webinar     | `admin-event-refund:<eventId>:pay:<paymentId>`                                                 |
| Seat left, attendee removed, class exit    | `seat-leave:<participantId>:pay:…` or `seat-exit:…`                                            |
| One class session missed or given up       | `occ:<occurrenceId>:pay:<paymentId>`                                                           |
| Class end, plan end                        | `class-end:…`, `plan-end:<mentorshipId>:pay:<paymentId>`                                       |
| Request rejected, trial cancelled, no-show | `rejection:…`, `trial-cancel:…`, `expert-no-show:<paymentId>`, `expert-absent:…`               |
| Lost dispute on a seat, lapsed removal     | `dispute-lost:…`, `conduct-removal:<caseId>:pay:<paymentId>`                                   |
| Platform incident                          | `incident:<incidentId>:<occurrenceId>:<userId>`                                                |
| Support remedy                             | `case-recommendation:<recommendationId>`                                                       |
| Admin doors                                | `ops:<uuid>`, `ops:credits:<uuid>`, `admin-refund:<adminId>:<paymentId>:<key>`, `seat-share:…` |
| Money captured after the slot was released | `late-capture:<pay_id>`, `capture-unseated:<paymentId>`, `orphan-auto:<paymentId>`             |

A capture no booking could take has no key: it is queued on the payment's `Auto-refund pending:` description marker, or is a `ParkedCapture` refunded to source from the Backlog tab of System health with no `Refund` row ([capture confirmation](../10-money-in/02-capture-confirmation-and-webhooks.md#captures-no-booking-or-invoice-can-take)).

**The admin doors** need `refunds.manage` (administrators only), a session re-confirmed in the last 15 minutes, a typed reason that lands in `OpsActionLog`, and are limited to 10 money actions a minute. A cash refund of ₹10,000.00 or more asks the admin to type `REFUND`. The purpose question on a mentorship amount is in [released seats and owed refunds](04-released-seats-and-owed-refunds.md#a-hand-refund-settles-the-owed-refund).

**A refund made in the Razorpay dashboard is not a door.** The webhook, or the discovery pass (section 5), records it and runs the cascade, but the booking and seat stay. If that leaves a `SCHEDULED` session and nothing to refund, the Backlog tab lists it for an operator, who cancels a one-to-one booking through the platform cancel door, or asks the host to remove one class or webinar attendee. Every app door stamps `Refund.metadata.source`, and a refund without it counts as made outside the app. A ₹500.00 consultation refunded ₹500.00 from the dashboard is listed; ₹200.00 is not.

**Which refunds end the seat.** The seat is decided once, when the refund settles (`settleRefundSeatTx`), from the intent the first request stored. It counts only succeeded refunds and lost chargebacks, so a pending refund or a replay changes nothing. The seat's history names who asked for it. When it leaves nothing paid on a 1:1 booking, [the booking ends too](../../booking/06-booking-lifecycle.md#a-full-refund-ends-a-11-booking). An older row without a stored intent is decided at its replay, ending the seat only if the replay does not keep it and nothing is left.

| Refund                                                                             | The seat                                            |
| ---------------------------------------------------------------------------------- | --------------------------------------------------- |
| Any booking door not listed below (the default)                                    | Ends, even on a partial amount                      |
| Issue refund, the admin single-payment refund, a parked row's share, an incident's | Ends only when nothing is left to refund            |
| The make-up sweep, a skip or give-up, and an `occ:` marker                         | Stays                                               |
| A support remedy                                                                   | Ends when nothing is left, or if it takes the place |
| A dashboard refund, or a capture refund that calls `refundPayment` directly        | Left as it is                                       |

### Why a refund key replays only its own request

**Decided** 21 November 2026 by the owner. **Enforced by** `assertRefundReplayMatches` in `lib/payments/operations/refund.ts`, used by every rail and door.

A lookup by key alone answered any request with the stored refund, so a key spent on one payment, reused on another, returned the first payment's refund and ended the second seat although no money had moved for it. Now a spent key replays only a refund of the same `paymentId` and, when the request names one, the same amount, purpose or session count; a full refund names no amount. Any other reuse answers 422 `IDEMPOTENCY_KEY_REUSED` and changes nothing. A `FAILED` or `CANCELLED` refund frees its key for a retry, and a replay whose stored refund has since failed answers 409 `REFUND_REPLAY_EXPIRED` rather than making a new one.

| Considered                              | Why not                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| Key-only lookup                         | It returns another payment's refund                                                     |
| A fingerprint of every input            | Needs a new column, and a retry that only words the reason differently would be refused |
| Match on the payment alone              | A different amount would silently replay the first refund                               |
| Decide the seat from the replay's flags | A retry with no amount ended a seat the first, partial refund had kept                  |

The checkout door instead makes a new attempt when a reused key's inputs differ, because a changed price is a new checkout; a refund has no such reading. The owed-refund drive and the incident and make-up refunds match on the payment alone, because their amount is a cap, so a drive that loses a race adopts the winner's refund. A replayed ladder override keeps the amount it first sent.

**Example.** An operator refunds Charlotte Brown's ₹2,000.00 (200,000 paise) consultation under key `K`. Sending `K` again with no amount returns that refund and sends nothing. Sending `K` against her other payment of ₹1,500.00, or with an amount of ₹1,000.00, is refused with 422.

## 2. How the amount is decided

`quoteBookingRefund()` (`lib/payments/operations/cancellation-policy.ts`) prices a one-to-one booking or a plan against the terms frozen at purchase, as versioned `CancellationPolicy` rows that are never edited. Without a policy the platform ladder applies. A published ladder has at most six rungs, and the last must start at 0 hours.

```mermaid
flowchart TB
  accTitle: Platform notice ladder
  accDescr: The expert, an operator or the host organisation cancelling refunds in full. A learner gets the full amount with 24 hours' notice, half from 2 to 24 hours, and nothing under 2 hours.
  Who{"Who cancels?"}
  Full["100 %"]
  Notice{"Hours until the<br/>next session"}
  Half["50 %"]
  Zero["0 %"]
  Who -->|"expert, operator,<br/>host organisation"| Full
  Who -->|"learner"| Notice
  Notice -->|"24 or more,<br/>or nothing scheduled"| Full
  Notice -->|"2 to under 24"| Half
  Notice -->|"under 2,<br/>or started"| Zero
```

- **A plan** refunds only the undelivered sessions, each scheduled one at its own notice and every unscheduled one at the full tier. Other bookings refund the whole price at one tier. A session a platform problem ruined comes back in full whatever the tier ([why](04-released-seats-and-owed-refunds.md#why-a-ruined-plan-session-is-refunded-in-full)).
- **The result is capped at the refundable balance**, so a payment with an earlier partial refund is never asked for more than is left.
- **A credit-funded booking** restores all its credit when the tier is above zero, because credit cannot be split. A plan with delivered sessions is queued for a person instead.
- **A class seat** leaves on the platform ladder, never an organisation's ladder ([released seats](04-released-seats-and-owed-refunds.md#2-class-series-money)). **A webinar seat** refunds in full only outside the host's window (24 to 168 hours, default 24) and is refused inside it.
- **The click is bound to the figure shown.** The cancel route commits only if the amount still matches `expectedRefundPaise`; otherwise it answers 409 `REFUND_QUOTE_CHANGED`, or `REFUND_QUOTE_REQUIRED` when no figure was sent.

Charlotte Brown paid ₹1,180.00 (118,000 paise, ₹1,000.00 plus 18 % GST) for Hannah Anderson's consultation on Thursday 14 January 2027 at 10:00 IST. She cancels on Wednesday at 11:00 IST, 23 hours ahead, so the tier is 50 % and the quote ₹590.00 (59,000 paise). The cancel stamps the debt on the payment in the same commit that cancels the appointment, then drives it. The cascade takes ₹400.00 off Hannah's earning, ₹100.00 off the platform fee and ₹90.00 off GST, and mints a ₹590.00 credit note. Had Hannah cancelled, the quote would be ₹1,180.00.

## 3. The two-phase gateway refund

`refundPayment` follows a fixed sequence, so a crash at any point leaves a row a job can finish, and the gateway is asked once for one refund.

```mermaid
sequenceDiagram
  accTitle: Reserve, call, settle
  accDescr: A Serializable transaction reserves a pending refund. Razorpay is called outside any transaction with the reservation id as idempotency key. A refusal fails the row, an unclear answer leaves it pending, and success binds the gateway id and runs the cascade. The webhook may arrive first.
  participant D as Door
  participant R as refundPayment
  participant DB as Postgres
  participant G as Razorpay
  participant W as Refund webhook
  D->>R: payment, amount, reason, key
  R->>DB: phase 1: re-check balance and disputes
  R->>DB: insert Refund PENDING, refundId pending_uuid
  R->>G: phase 2: refund with X-Refund-Idempotency = row id
  alt definite refusal
    R->>DB: FAILED
  else timeout or unknown answer
    R->>DB: stays PENDING
  else accepted
    R->>DB: bind gateway id
    R->>DB: phase 3: SUCCEEDED, cascade
  end
  W->>DB: may arrive first: binds the row, cascades
```

**Reserve.** In a Serializable transaction the balance is re-derived as the amount less pending and succeeded refunds and what the bank took on ended disputes; a larger request is `AMOUNT_EXCEEDS_REFUNDABLE`, and a live dispute is `REFUND_BLOCKED_BY_DISPUTE`. Reading the dispute table inside the transaction makes a racing lost chargeback abort one side, and the trigger `payment_refunds_within_amount` is the last guard.

**Call.** Razorpay is called outside any transaction, so a serialization retry never calls it twice. It names the payment's stored capture; without one, the order must hold exactly one INR capture (`CAPTURE_AMBIGUOUS`). The request is raw HTTP with a 30-second timeout and always `speed: "normal"`, so no refund pays the instant-refund fee. The idempotency key is the row id; a malformed key is refused, never repaired. A 409 for a request still in flight is retried once after a second, and a 409 for a different body is `REFUND_IDEMPOTENCY_KEY_REUSED`. The row id also travels in the refund's notes (`reservationId`) for the webhook.

**Settle.** A definite refusal (no payment, not captured, a bad request, a 404) marks the row `FAILED` and frees its key. Anything else, a timeout included, leaves it `PENDING` for `reconcile-refunds`. On success the gateway id is bound. If the webhook's row for that id committed first, the placeholder is retired and that row adopted, moving any support recommendation that pointed at the placeholder. An adopted row already `FAILED` follows what Razorpay says now, not its stored status. Then one Serializable transaction moves the row to `SUCCEEDED`, runs the cascade, restores referral credit and stages the notice.

The status moves are in the [glossary](../00-overview/02-glossary-and-status-reference.md#22-refundstatus). One is special: `FAILED` returns to `PENDING` only for a reservation still carrying its `pending_` id, and only when the gateway event names it in its notes and matches its payment and amount. A row with a real gateway id never goes back to `PENDING`, though a late success still settles it once.

A refund event is booked only on the payment that was captured (`decideRefundEvent`, `app/api/webhooks/utils.ts`). The row must be `SUCCEEDED` and the event's gateway payment id must match the row's. An event on a `PENDING` row waits for the capture. One that says the payment was never captured, refunds another attempt on the order, or lands on an `EXPIRED` or `FAILED` row books nothing and writes one `refund-unmatched:<gateway refund id>` event (`ERROR` when a different captured payment was refunded, else `WARN`). A never-captured refund books nothing on the top-up and invoice paths either. A `SUCCEEDED` row with no stored capture id cannot be compared and is booked. `refund.speed_changed` stores both speeds on the row.

## 4. The refund cascade

`applyRefundCascade` (`lib/payments/operations/refund.ts`) is the only reversal engine, shared by the app path, the webhook and the repair job. It claims the row first (`cascadedAt`), so it runs once, and if it throws the whole transaction rolls back and the claim reverts.

1. **Clamp** to what the payment has left after other refunds and lost chargebacks, recording `REFUND_CASCADE_CLAMPED` when it had to reduce.
2. **Test completion:** this refund plus those already cascaded reach the amount. A full refund of a digital product sale revokes its download. A capture that was only ever parked returns the parked cash and nothing else.
3. **Reverse the legs** in proportion, the last leg taking the remainder: the wallet is credited, an accrual nets down if unbilled, a licence is restored through utilisation, and card money is Razorpay's ([payment legs](../20-ledger/03-payment-legs.md)).
4. **Reverse booking utilisation** in proportion.
5. **Reverse expert and organisation shares**, capped at the share. Goodwill takes none. A share already paid out, whatever rail funded it, becomes a clawback of the net after tax (a mentorship's newest tranche first), and tax withheld is reversed ([earnings lifecycle](../40-payouts/02-earnings-lifecycle.md), [TDS](../40-payouts/06-tds-withholding.md)).
6. **Mint credit notes** for what was invoiced, to the organisation and the personal buyer; past the GST cutoff they are commercial and carry no tax ([credit notes](../60-tax/02-gst-invoices-and-credit-notes.md)).
   Each expert earning reversed gets one `ExpertEarningsReversal` row with cause `REFUND`; organisation-tagged payments also get an audit row.
7. **Credit back a charged overage** when the refund completes a booking that had one: the organisation's is reversed once its note exists, and the member's side payment is stamped owed.
8. **Post the journal** `refund:<refundId>`: funding back, `DISCOUNT` back pro rata, shares and GST back, `PLATFORM_FEE` as the plug (`PLATFORM_GOODWILL` for goodwill). The completing refund takes the exact remainder of every share, so a payment refunded in pieces ends at zero. Lines that do not balance throw and roll the refund back ([postings](../20-ledger/04-postings.md#7-refunds-refundrefundid)).

The cascade also clears an owed refund that used this refund's key and releases the hold a person's answer was waiting on. Referral credit is restored right after the row reads `SUCCEEDED`, outside the cascade, because it is sized from all succeeded refunds ([credit refunds](../20-ledger/07-referral-credits.md#5-refunds-and-restoring-credits)).

## 5. When a refund does not finish

`retry-auto-refunds` and `reconcile-refunds` run every 15 minutes.

| Failure                                                    | Repair                                                                                                                                                                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A door committed but the refund call failed or never ran   | `retry-auto-refunds` drives the owed marker on `Payment` (`refundOwedKey`, `refundOwedPaise`)                                                                                                             |
| A capture refund that funds no booking                     | The same job, from the `Auto-refund pending:` marker. After 3 failed refunds the marker reads `Auto-refund stuck:` and an operator is paged once                                                          |
| `PENDING` with only a `pending_` id (crash after the call) | `reconcile-refunds` lists the captured payment's refunds (100 a page, 5 pages) and binds the one carrying the reservation id. If there is none, it sends the same request again, or fails the row (below) |
| `PENDING` with a real id                                   | Polled by id until Razorpay says processed or failed. Never aged out, because a normal refund takes days                                                                                                  |
| Razorpay answers "unknown id" or 404                       | Never a failure: keys of the other mode answer the same. The row stays `PENDING` and one standing finding, `reconcile-pending-refunds:unknown-at-gateway`, counts them                                    |
| `SUCCEEDED` with `cascadedAt` empty for 10 minutes         | The cascade is re-driven, and after 3 failures the row is left to an operator                                                                                                                             |
| Razorpay holds a refund the database does not              | The discovery pass (below)                                                                                                                                                                                |

**Sending again.** When the listing ends on a short page with no matching refund, no same-amount refund without a note, and a fetch shows the payment captured, the gateway never took the request. While the row is 1 to 23 hours old it is sent again, and once over 24 hours old it is failed (`resendReservedRefund`). [Razorpay's refund docs](https://razorpay.com/docs/api/refunds/create-normal) state no lifetime for the key, so a resend goes out only within that day, the last an hour early so its answer is listed before the row can fail. The request is rebuilt from the stored row, so Razorpay holds one refund however often it is sent. Each send first claims the row, is refused while a dispute is live or the balance no longer covers it, and is skipped if the order's captured payment is no longer the one that was listed. A refused resend leaves the row `PENDING` and raises `reconcile-pending-refunds:resend-refused`. A same-amount refund with no note is never guessed at: the row waits for a person.

**The owed marker's retries.** The job drives a marker once it is 15 minutes old. A failed drive waits 1 hour, then 4 hours; the third failure empties the next-drive time and pages. A marker whose payment has a pending refund or a live dispute is skipped. A refusal that no retry can fix (a 404 on refund create, `GATEWAY_NOT_FOUND`: these keys hold no such payment) spends all three at once with one page. A marker still unresolved after 6 hours is also listed once a day as a `WARN` system event.

Charlotte cancels at 10:00 IST and Razorpay refuses the refund with a bad-request error. The first failure is counted by the cancel route's own drive, so the next one is due at 11:00 and the job takes it at its 11:10 run. A second failure sets 15:10, and if that run fails too an operator is paged, about five hours after the cancel. Had Razorpay only timed out, no attempt would be counted: the pending row is settled or sent again by `reconcile-refunds`.

While a marker stands, the buyer's booking page and Billing say the refund is on its way, from the marker's amount ([what a screen may say](../00-overview/02-glossary-and-status-reference.md#4-what-a-screen-may-say-about-money)).

### Refunds the database never heard of

A refund made in the dashboard, or one whose webhook was lost, is found by the last pass of `reconcile-refunds` (`lib/payments/discovery/refund-discovery.ts`).

```mermaid
sequenceDiagram
  accTitle: Discovering a dashboard refund
  accDescr: The job lists Razorpay refunds since its checkpoint, hands each unknown one to the webhook handler, and the handler books, defers or refuses it.
  participant J as reconcile-refunds
  participant G as Razorpay
  participant H as handleRefundCreated
  participant DB as Postgres
  J->>G: list refunds created since the checkpoint
  J->>DB: which gateway ids already have a row?
  J->>H: each unknown refund, as its webhook would carry it
  alt booked
    H->>DB: one Refund row, one cascade
  else no payment row holds it, or not captured yet
    H-->>J: deferred, retried later
  else refused
    H->>DB: refund-unmatched event
  end
```

The pass writes no money itself and never calls the refund endpoint, so the list and the webhook end as one row with one cascade. A top-up or invoice refund is booked only once the gateway says processed and never gets a `Refund` row. A refund the gateway lists as failed is skipped unless it reopens a parked capture.

| Limit                                                | Value                                                                                                                                               |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page size and pages a run                            | 100 and 3; two runs cut in a row raise a finding                                                                                                    |
| Each window                                          | Starts 24 hours behind the last; the first looks back 7 days                                                                                        |
| A deferred refund                                    | Held 7 days, at most 100 remembered; one that needs a gateway read waits 6 hours between tries; a full memory keeps one turn a run for a new refund |
| A refund pending at the gateway with no row          | Its own 25 places; read by id after 7 days (5 a run); dropped at 30 days                                                                            |
| Hand-overs that cost a gateway read and end deferred | 5 a run                                                                                                                                             |
| A hand-over that throws                              | 3 tries                                                                                                                                             |
| A rate-limited list (429)                            | Read again after about 1 s, then 3 s; then the run fails with its reason and the next resumes                                                       |

Refunds that leave the pass without being booked are recorded by id under `reconcile-pending-refunds:discovery-unknown-payment`, `…-not-attempted`, `…-not-held` or `…-not-held-failed`; an operator records the last two by hand. Sentry hears of an unexplained refund only with live keys, because all environments share one Razorpay test account. A hand-over that kept failing always reports. The list's filtering and order are read from the SDK and have not been checked against the gateway.

## 6. Invariants

| Rule                                                      | Enforcer                                                         | Test                                                       |
| --------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------- |
| Refunds plus lost chargebacks never exceed the payment    | `payment_refunds_within_amount`; the reserve re-check; the clamp | `__tests__/payments/refund-balance.test.ts`                |
| One logical refund calls the gateway once                 | unique `Refund.dedupeKey`; the row id as idempotency key         | `__tests__/payments/razorpay-refund-idempotency.test.ts`   |
| A cascade runs once and is never half applied             | the `cascadedAt` claim; the transaction rolls back               | `__tests__/payments/refund-operation.test.ts`              |
| A paid-out share is clawed back, not lost                 | `applyPaidExpertClawbacks`; the organisation's clawback counter  | `__tests__/payments/expert-payout-clawback.test.ts`        |
| A full refund reverses every share exactly                | `refundReversalBasis`                                            | `__tests__/payments/refund-discount-reversal.test.ts`      |
| A bind race adopts the webhook's row                      | `retireSupersededPlaceholderTx`                                  | `__tests__/payments/refund-placeholder-retire.test.ts`     |
| A gateway refund becomes one row                          | unique `Refund.refundId`; one handler                            | `__tests__/db/booking/gateway-refund-discovery.db.test.ts` |
| A parked capture's refund is applied once, whatever route | unique `ParkedCaptureRefund.gatewayRefundId`                     | `__tests__/db/booking/parked-capture-refund.db.test.ts`    |

## Where in code

- `lib/payments/operations/`: `booking-refund.ts`, `refund.ts`, `cancellation-policy.ts`, `refund-seat.ts`, `refund-placeholder.ts`, `refund-resend.ts`, `parked-capture-refund.ts`.
- `app/api/appointments/[appointmentId]/cancel/route.ts`, `app/api/admin/refunds/` (`route.ts`, `issue/route.ts`, `credits/route.ts`, `parked-capture/route.ts`).
- `app/api/webhooks/utils.ts` (`handleRefundCreated`), `lib/payments/discovery/refund-discovery.ts`, `checkpoint.ts`.
- `scripts/refunds/reconcile-pending-refunds.ts`, `scripts/payments/retry-auto-refunds.ts`.

## Related

[Postings](../20-ledger/04-postings.md), [chargebacks](02-chargebacks.md), [service complaints](03-service-complaints-and-remedies.md), [money runbooks](../70-operations/05-money-runbooks.md), [scheduled jobs](../70-operations/01-scheduled-jobs.md).

## Deprecated & Superseded Approaches

Delete any trace of a gateway call inside a database transaction, or outside one with no reservation; a `/api/payments/refunds` route or a hand-written `UPDATE` of a `Refund` as repair; a cascade that skips and logs a ledger imbalance; a `cascade-refund-earnings` or `release-pending-trust` cron; a fee plug that absorbs the whole `DISCOUNT`; an owed sweep with no backoff; a key-only dedupe lookup; a seat decided before its money settled (a `seatDecision: "pending"` marker or a post-commit restamp); and a cancel with no `expectedRefundPaise` refunded unchecked.
