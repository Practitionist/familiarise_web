---
title: Requests and approval
type: explanation
audience: engineers changing how a time is requested, answered, paid after approval or expired
status: live
last-reviewed: 2026-12-24
---

# Requests and approval

How is a request made, answered, paid and expired? Most bookings are paid at [checkout](./10-checkout-payment-integration.md). One product can be requested first: a 1:1 consultation with an expert who reviews requests. The expert answers, and only then is money asked for. A paid plan is different: it is bought first and waits for the expert to place its sessions. The pay link itself is [approval payments](../finance/10-money-in/05-approval-payments.md), and the statuses are in [state machines](./18-state-machines.md).

## 1. Instant or request

`ExpertProfile.bookingMode` is `INSTANT` by default. It sits on the profile and not on a plan, because it describes how the expert works and the expert page picks its button from the one profile it already loads. Look for which hold each path gets.

```mermaid
flowchart TD
  accTitle: Instant or request, and the hold window
  accDescr: An instant expert sells through checkout with a short hold. A review-first expert takes a 1:1 request that holds for 48 hours, then a pay link. A paid plan is placed within 48 hours of capture.
  S{"What is bought?"}
  S -->|"1:1, instant expert"| C["checkout,<br/>30 minute hold"]
  S -->|"1:1, review first"| R["request,<br/>held 48 h"]
  S -->|"plan"| P["checkout, then expert<br/>places cycle 1 in 48 h"]
  S -->|"webinar, class seat"| E["checkout,<br/>15 minute hold"]
  R -->|"approved, unpaid"| L["pay link, up to 24 h,<br/>ends 15 min before start"]
  R -->|"approved, free"| A["confirmed"]
```

| Product           | Can be a request  | The expert's first move                                   | Time kept while waiting              |
| ----------------- | ----------------- | --------------------------------------------------------- | ------------------------------------ |
| 1:1 consultation  | Yes, review-first | Approve or decline within 48 hours                        | 48 hours, then the pay link's window |
| Mentorship (plan) | No                | Place cycle 1 within 48 hours of the capture, or refunded | None: no session exists yet          |
| Webinar, class    | No                | Publish                                                   | A seat hold of 15 minutes            |
| Trial             | No                | Nothing: the learner picks ([trials](./09-trials.md))     | The pay window of a paid trial       |

A held time under an instant expert shows as taken with "Notify me", never as a request: the request route refuses it with 409 `REQUEST_NOT_OFFERED`, and checkout refuses a direct 1:1 for a review-first expert with 409 `REQUEST_APPROVAL_REQUIRED`, before any order.

## 2. Sending a request

`POST /api/scheduling/request-for-approval` takes the plan, the window and, optionally, an `Idempotency-Key`. The same key with the same body returns the original 201, and with another body 422 `IDEMPOTENCY_KEY_REUSED`. The comparison is with what was sent (`requestFingerprint`), so a retry still replays after the expert has placed the time again. A user may send 10 requests an hour.

| Refused because                                         | Answer                                                 |
| ------------------------------------------------------- | ------------------------------------------------------ |
| Plan missing or draft, self-booking, expert unverified  | 404, 409 `PLAN_NOT_PUBLISHED`, `EXPERT_NOT_VERIFIED`   |
| Expert paused                                           | 409 `EXPERT_PAUSED`, before any lock                   |
| Expert takes instant bookings                           | 409 `REQUEST_NOT_OFFERED`                              |
| Window not the plan's length, or too close to the start | 400 `WINDOW_DURATION_MISMATCH`, 409 `REQUEST_TOO_SOON` |
| Organisation cannot sponsor this member                 | 403, or 409 `SPONSOR_SEAT_ROLE` for a non-learner      |
| The learner already has 3 requests waiting              | 429 `REQUEST_CAP_REACHED`                              |
| The learner has a class or webinar seat then            | 409 `SEAT_CLASH_UNCONFIRMED`, until they say yes       |
| The expert's open cap is full                           | 409 `EXPERT_AT_CAPACITY`                               |
| Outside the published hours                             | 400 `OUTSIDE_AVAILABILITY`                             |
| The time or the learner's own calendar is taken         | 409 `SLOT_TAKEN`                                       |
| Another request or booking is running on the same keys  | 409 with a retry                                       |

The lead is 15 minutes for a free request and 2 hours for a priced one, so there is time to answer and to pay. The route takes three locks in one order (the expert's request cap, the learner, then the half-hour atoms) and repeats every check inside one transaction, after the database's own time locks. The notices commit with the request.

What a request writes: a `Consultation` in `PENDING` with the price asked at (`agreedPricePaise`), an `Appointment` with one tentative occurrence, the expert and learner as `HELD` participants, and the opening history row. The published hours are checked here only; once held, the request keeps its time for every approver. The expert is told to answer by the earlier of 48 hours and the session start.

**Example.** On Monday 11 January 2027 at 10:00 IST, Grace requests Hannah's one-hour consultation for Friday 15 January at 16:00 IST, ₹1,000.00 (100,000 paise). The time is held at once. Hannah has until Wednesday 13 January at 10:00 IST.

## 3. The request's states

Look for the two ways out of `APPROVED_PENDING_PAYMENT` that do not take money.

```mermaid
stateDiagram-v2
  accTitle: Consultation request states
  accDescr: A request is pending until approved, declined, expired or cancelled. An unpaid approval waits for payment, then is approved, lapses, is withdrawn or declined.
  [*] --> PENDING: request sent
  PENDING --> APPROVED: paid or free
  PENDING --> APPROVED_PENDING_PAYMENT: unpaid approval
  PENDING --> REJECTED: declined
  PENDING --> EXPIRED: 48 h unanswered
  PENDING --> CANCELLED: learner withdraws
  APPROVED_PENDING_PAYMENT --> APPROVED: capture
  APPROVED_PENDING_PAYMENT --> EXPIRED: window lapsed
  APPROVED_PENDING_PAYMENT --> CANCELLED: withdrawn
  APPROVED_PENDING_PAYMENT --> REJECTED: declined
  APPROVED_PENDING_PAYMENT --> PENDING: moved
```

A direct 1:1 checkout also creates a `PENDING` consultation, which its capture moves to `APPROVED`. It is not answerable until a payment has succeeded (`ANSWERABLE_CONSULTATION`), so an expert cannot approve or decline a buyer who is still paying (409 `CHECKOUT_IN_PROGRESS`). A booking being moved is answered through its proposal, never approved or declined here: 409 `USE_RESCHEDULE_RESPOND`, or with released sessions waiting `USE_CANCEL_ENDPOINT` on a decline and `PLACE_RELEASED_SESSIONS` on an approve. The write's `WHERE` excludes it too.

## 4. Answering

Only the plan's expert approves or declines, through `PATCH /api/bookings/consultations/[id]` with `APPROVED` or `REJECTED`; a learner cannot approve their own request (403 `SELF_APPROVAL`). `CANCELLED` is not accepted there (409 `USE_CANCEL_ENDPOINT`), and staff answer only through the audited platform door. Approving a request with times is also what allocation does: "Use requested times", or placing other times, approves in the same transaction ([detailed design](./01-architecture.md)). A sponsoring organisation allocates only what the expert already approved.

Which arm an approval takes is decided inside the approving write's `WHERE`, so it cannot confirm a booking nobody paid for (`SETTLED_CONSULTATION` and `UNPAID_CONSULTATION` in `lib/booking/approve-request.ts`).

```mermaid
sequenceDiagram
  accTitle: Approval, with a pay link when unpaid
  accDescr: The expert approves under a lock in one transaction. A paid or free request is confirmed. An unpaid one waits for payment, its order is made after the commit and the link sent.
  participant X as Expert
  participant A as Approve or allocate
  participant D as Postgres
  participant G as Razorpay
  X->>A: approve or use the requested times
  A->>D: check times still free, move status
  alt paid or free
    D-->>A: APPROVED, times confirmed
  else unpaid
    D-->>A: APPROVED_PENDING_PAYMENT, tentative
    A->>G: create order after commit
    alt order made
      A->>D: store the link by CAS, send it
    else mint failed
      A-->>X: 502, approve again
    end
  end
```

| Refusal at approval                    | Meaning                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| 409 `TOO_CLOSE_TO_START`               | An unpaid approval needs the session at least 2 hours away                         |
| 409 `SCHEDULE_CONFLICT`                | Someone took the time while the request waited                                     |
| 409 `EXPERT_NOT_VERIFIED`              | An unverified expert approves no unpaid request                                    |
| 409, payment not yet on an appointment | The capture is still being processed; approve again after the reconciliation sweep |
| 502 `PAYMENT_LINK_FAILED`              | The approval stands. Approving again reuses the same order                         |

A free approval confirms the booking and sends the booked notice in the same commit, and every decline tells the buyer. If less than 30 minutes of pay window would be left, the approval is lapsed `EXPIRED` and the learner told. An expert can "remind" (re-send the live link once in 24 hours) or "withdraw approval", which ends it `CANCELLED` and not `EXPIRED`, because the expert ended a link that was still payable.

**Declining** releases the held times in the same transaction and tells the waiting list. A declined request that was already paid (a plan, or a direct checkout) is refunded in full: a refusal is the expert's act and nothing was delivered. The refund is stamped owed in the decline's commit (`rejection:<requestId>:<paymentId>`).

## 5. Expiry

A dead request stops holding its time by the clock, before any job runs. The sweep then tidies the row and tells the learner ([booking sweeps](./13-cron-jobs-and-background-tasks.md)). Until it runs, an unanswered request still reads "Requested".

| State waiting                              | Ends after                      | Ends as                                   |
| ------------------------------------------ | ------------------------------- | ----------------------------------------- |
| `PENDING` consultation                     | 48 hours from the request       | `EXPIRED`, refunded if any money was held |
| Approved, unpaid                           | The pay window; 7 days backstop | `EXPIRED`, orders expired                 |
| Paid `PENDING` plan with no session placed | 48 hours from capture           | `EXPIRED`, refunded in full               |
| Unpaid `PENDING` plan                      | 30 days                         | `EXPIRED`                                 |
| `APPROVED` plan that never had a session   | 30 days unchanged               | `EXPIRED`, refunded in full               |
| Unpaid sale, expert rejected by moderation | At once                         | See below                                 |

**Answering in the gap.** A 1:1 request stops holding its time 48 hours after it was made, but its row stays `PENDING` until `expire-stale-requests` ends it, every 15 minutes. In that gap the expert can still approve it if the time is still free: every approving door re-checks it (`assertHeldTimesStillFree` in `lib/booking/approve-recheck.ts`, on the paid and the unpaid branch of the consultation route; "Use requested times" re-validates its conflicts). If another booking has taken the time, the approval is refused. The consultation route says "Another booking now holds this time. Decline this request or propose a new time."; "Use requested times" gives the allocator's own refusal. The owner chose this on 20 November 2026 over refusing every approval once the 48 hours are up.

**Example.** Priya asks on Monday at 10:00 for Thursday at 18:00. On Wednesday at 10:05 her request no longer holds Thursday 18:00, and the job has not run yet. Hannah presses Approve. If the time is still free, the approval goes through and the pay window starts. If Meera booked it at 10:02, Hannah is refused.

A moderation reject ends only unpaid sales: an approved link goes `EXPIRED`, a pending request `REJECTED`, a trial hold `CANCELLED` and a held seat is released. Paid sales are kept (`endUnpaidSalesInTx()`). A request with a live reschedule proposal, or with a released session not yet placed, is left to the move's own rules. A lapse expires the open order and releases the tentative times; a capture that still lands is refunded.

A paid plan's expert is nudged 12, 24 and 36 hours after the capture while no session is placed, so the refund at 48 hours is not a surprise.

**When too few open hours were sold.** The one "New mentorship" notice (bell and email) then adds a line: "4 of the first 6 sessions fit your open hours. Open time for 2 more. If no session is set by Sun, Jan 4, 6:00 PM, the payment is refunded in full. If some are set, the rest is refunded when the plan ends." A free plan is cancelled instead. The count is made when the sale is confirmed, not when the order opened. A checkout that confirms itself uses its own commit's count, and a card payment is counted again from the sold plan as it lands (`readSoldPlanRoom`, `lib/booking/plan-start.ts`). "The payment" covers every payer: the learner, or the sponsor or hybrid that paid for them. **Decided** 1 January 2027 by the owner.

**Example.** Grace pays for Hannah's plan on Monday 11 January 2027 at 09:00 IST. Hannah is nudged at 21:00, then on Tuesday at 09:00 and 21:00. If nothing is placed by Wednesday 09:00, the plan expires on the next run and Grace is refunded.

A learner can also leave: cancel a pending request, or abandon it before payment ([what releases a hold](./10-checkout-payment-integration.md#4-what-releases-a-hold)).

## 6. Caps, pause and demand

| Control         | Rule                                                                                                                                                        | Enforced by                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Learner cap     | At most 3 requests waiting for an answer                                                                                                                    | `countActiveConsultationRequests()` under the learner lock               |
| Expert open cap | Optional (`maxOpenRequests`, off by default): open 1:1 and plan requests, never a booking being moved                                                       | `capacityRefusal()` under the request-cap lock, again in the transaction |
| Pause           | `isAcceptingRequests` false refuses new 1:1s, mentorship purchases (409 `NOT_ACCEPTING_BOOKINGS`), trials and requests; pay links already sent stay payable | route check and re-check in the transaction                              |

The expert sees their response rate on Home: the share of the last 30 days' answers that landed within 24 hours, from the status history. It changes no ranking. A "You're in demand" banner appears on Home and Requests when open requests reach three quarters of the cap (or 5 with no cap), a request lapses within 12 hours, a paid plan is unplaced for over 24 hours, the next two weeks are at least 80 % booked or a learner is waiting. It offers Pause, Review-first, "Limit plan clients" for unplaced or full weeks and more hours for a waiting learner. A 7-day dismiss ends early when a new kind of signal fires, or when more paid sessions have no time than when it was dismissed (3 short at the dismiss, 9 short now).

## 7. Decisions

### Why pay comes after approval, and the link lasts 24 hours

**Decided** 18 September 2026 by the owner. **Enforced by** `APPROVAL_PAYMENT_EXPIRATION_HOURS` and `payWindowEnd()`.

In India a hold at request time is a slow refund in disguise: UPI debits at authorisation and an uncaptured amount takes days to come back. So money moves only after the expert says yes, and the learner is exposed to a link and not a debit. The link lasts 24 hours, with one reminder at 12, because an expert should not have their calendar held longer by a link nobody opens.

| Considered                     | Why not                                         |
| ------------------------------ | ----------------------------------------------- |
| Authorise the money at request | Debits the learner before anyone has agreed     |
| A 48-hour link                 | Holds the expert's time twice as long for a yes |

**Example.** Hannah approves Grace's request on Tuesday 12 January 2027 at 11:00 IST. The link is payable until Wednesday 11:00, and a reminder goes near 23:00 on Tuesday.

### Why review-first applies to 1:1s only, and checkout enforces it

**Decided** 13 November 2026 by the owner. **Enforced by** `assertExpertTakesDirectCheckout()`, asked at pricing, again under the checkout lock and again at the commit.

A request gate answers "do I want this client", not "have I too many". Plans and trials have their own answer: the 48-hour placement window, the plan-client limit and the trial itself. The switch once changed only the buttons, so a direct checkout bought a 1:1 from a review-first expert. A switch flipped while an order is being made refuses at the commit and the order is retired.

| Considered                             | Why not                                          |
| -------------------------------------- | ------------------------------------------------ |
| No requests at all                     | Experts want to vet 1:1 clients                  |
| One switch over 1:1s, plans and trials | It would rebuild a plan request that was deleted |

**Example.** Hannah turns on review-first while Charlotte's checkout is open. Charlotte's commit refuses with `REQUEST_APPROVAL_REQUIRED`, no booking is written and she is not charged.

### Why only the job ends an unanswered request

**Decided** 15 November 2026. **Enforced by** `expireStaleRequests()`.

| Considered                                        | Why not                                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Work out the ending when a page reads the request | It would repeat the 48-hour rule in a second place. A lapsed move differs, because its deadline is the whole rule |
| End it when someone opens the page                | A read would write, and could start a refund                                                                      |

A request sent again with the same key replays the first answer even after the expert placed another time. Answering 422 was rejected, because the learner did nothing wrong; one stored fingerprint was chosen over two timestamps.

### Why a paused expert and a cap, and no platform default

**Decided** 18 September 2026. **Enforced by** `pausedRefusal()` and `capacityRefusal()`.

A pause is the snooze button and needs no count. A numeric queue cap is off by default because no comparable marketplace documents one; it is a tool a flooded expert turns on. An expert's own decline or cancel refunds 100 %: letting the party who broke the booking set its price was rejected.

**Example.** With a cap of 2, a third learner's request to Hannah answers `EXPERT_AT_CAPACITY` until one is answered or lapses.

## Where in code

- `app/api/scheduling/request-for-approval/route.ts`, `app/api/bookings/consultations/`
- `lib/booking/approve-request.ts`, `lapse-approved-request.ts`, `request-caps.ts`, `request-cohort.ts`, `booking-mode.ts`, `rejection-refund.ts`, `remind-payment.ts`, `demand-signals.ts`, `response-rate.ts`
- `scripts/appointments/expire-stale-requests.ts`, `lib/booking/allocation/event-data.ts`
- Tests: `__tests__/booking/request-mode-blocks-direct-checkout.test.ts`, `__tests__/payments/approval-path-correctness.test.ts`

## Deprecated & Superseded Approaches

- A request for a contended time under an instant expert, and a booking mode that changed only the buttons.
- Plan pay links and their remind and withdraw doors. A plan is paid at checkout.
- A 48-hour pay link, and a 30-day nudge ladder of 3, 7 and 14 days for unplaced plans.
- `SCHEDULED` as a request status, and `IN_PROGRESS` on webinars and classes.
