---
title: Trial sessions
type: explanation
audience: engineers changing how a trial is booked, paid, moved, ended or converted
status: live
last-reviewed: 2026-12-24
---

# Trial sessions

How is a trial booked, paid, moved, ended and converted? A trial is one short session that lets a learner try an expert's mentorship plan before buying it. It is offered when the plan has `trialEnabled`, and its price is the plan's `trialPricePaise`, which is zero by default. Rules shared with other products are in [the overview](./00-architecture-decisions.md).

## 1. What a trial is

| Property     | Rule                                                                                                                                                                                                                                | Enforced by                                                                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Time         | The learner picks one window from the expert's open hours. The expert accepts and declines nothing                                                                                                                                  | `POST /api/trials`, `bookTrialInTx()` (`lib/trials/book-trial.ts`)                                                                                                                                                       |
| Length       | 30 or 60 minutes, set on the plan. An older plan with another length books at it until its next save                                                                                                                                | `TRIAL_DURATION_MINUTES`, `assertWindowMatchesPlanDuration()` (400 `WINDOW_DURATION_MISMATCH`)                                                                                                                           |
| Free or paid | A free trial is confirmed at once. A paid one holds its time until the payment is captured                                                                                                                                          | `bookTrialInTx()`                                                                                                                                                                                                        |
| Price floor  | An admin sets a platform minimum for every plan's trial price                                                                                                                                                                       | `PlatformPricingConfig.minTrialPricePaise`, `PATCH /api/admin/trial-pricing` (ADMIN only)                                                                                                                                |
| One per pair | A learner and an expert hold at most one live or delivered trial. Cancelled trials stay as history                                                                                                                                  | partial unique index `trial_one_blocking_per_pair_key`, `blockingTrialWhere()`                                                                                                                                           |
| Daily limit  | 3 trial requests in any 24 hours per learner, across all experts. A refusal costs nothing                                                                                                                                           | `MAX_TRIALS_PER_DAY` in `bookTrialInTx()`, counted under the learner lock (429 `RATE_LIMITED`, `retryAt`, `Retry-After`)                                                                                                 |
| Free trials  | 3 in any 30 days per learner, across all experts, counted from zero after they pay for a booking (a paid trial too; not one refunded in full or paid by an organisation). A cancelled trial counts only if the learner cancelled it | `freeTrialAgainAt()` in `lib/trials/free-trial-limit.ts`, read in `bookTrialInTx()` under the learner lock (409 `FREE_TRIAL_LIMIT`, `retryAt`) and by the eligibility check, so the page says so before a time is picked |
| Price kept   | The row stores the price it was asked at (`Trial.agreedPricePaise`). The length is read from its session (`bookedSessionMinutes`)                                                                                                   | `freezeTrialPrice()`, CHECK `trial_agreed_price_valid`                                                                                                                                                                   |

A trial row has no price column for tax: a paid trial's link adds GST like checkout does ([approval payments](../finance/10-money-in/05-approval-payments.md#why-a-pay-link-charges-the-same-gst-as-checkout)). If the expert later changes the trial price, the plan edit route calls `freezeTrialPrice` first, so an older row with no stored price is stamped before the change.

**Example.** Priya Anderson requests Hannah Anderson's trial when it costs ₹200.00 (20,000 paise) for 30 minutes. Hannah then edits the plan to ₹500.00 and 60 minutes. Priya's link is still priced on ₹200.00, and if she moves the call the new window must be exactly 30 minutes.

## 2. The states

Look for the only two ways in. A trial is born in the state its price decides, and no request can set `AWAITING_PAYMENT`.

```mermaid
stateDiagram-v2
  accTitle: Trial status
  accDescr: A free trial is born scheduled and a paid trial awaits payment. Payment schedules it, a lapse or cancel ends it, a held session completes it, and a paid plan converts it.
  [*] --> SCHEDULED: free, bookTrialInTx
  [*] --> AWAITING_PAYMENT: paid, bookTrialInTx
  AWAITING_PAYMENT --> SCHEDULED: capture
  AWAITING_PAYMENT --> CANCELLED: cancel or pay window lapses
  SCHEDULED --> COMPLETED: auto or manual
  SCHEDULED --> CANCELLED: DELETE
  COMPLETED --> CONVERTED: plan paid within 30 days
  COMPLETED --> SCHEDULED: incident rebook
  COMPLETED --> CANCELLED: outage or expert absent
```

`transitionTrial` (`lib/booking/transitions.ts`) holds the map, and every move appends one history row. Two edges are special and are taken only by their own door:

| Edge                      | Door                                                                                                           | Why                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `COMPLETED` → `SCHEDULED` | `reopenBooking` in `lib/booking/incident-rebook.ts`                                                            | A declared platform incident voided the only session             |
| `COMPLETED` → `CANCELLED` | `freeTrialPair` (`lib/trials/free-trial-pair.ts`), for an outage or a confirmed expert absence on a free trial | The learner never got a trial, so the pair may request a new one |

## 3. Booking

The learner taps "Book Trial" on the expert's page, which opens the trial step of the mentorship dialog (`MentorshipTrialStep`) with the single-time picker. The picker uses a 15-minute lead for a free trial and 2 hours for a paid one, because the latter still has to be paid ([lead-time contract](./00-architecture-decisions.md#why-one-lead-time-contract)). Look for where each lock is taken and where a lost race leaves.

```mermaid
sequenceDiagram
  accTitle: Booking a trial, free or paid
  accDescr: The route checks the plan and the window, takes the request cap, learner and time locks, rechecks inside one transaction and writes the trial. A free trial is confirmed, a paid one is held and its order created after the commit.
  participant L as Learner
  participant A as POST /api/trials
  participant K as Redis
  participant D as Postgres
  participant G as Razorpay
  L->>A: plan and picked window
  A->>D: plan, expert, pair checks
  A->>K: request cap, learner, half hours
  alt a key is held or Redis is down
    A-->>L: 409, 423 or 503
  else taken
    A->>D: one transaction, recheck and write
    alt free
      D-->>A: SCHEDULED, seats CONFIRMED
    else paid
      D-->>A: AWAITING_PAYMENT, seats HELD
      A->>K: release
      A->>G: create order
    end
    A-->>L: 201, checkoutUrl if paid
  end
```

| Refused because                                           | Answer                                                         | What is written |
| --------------------------------------------------------- | -------------------------------------------------------------- | --------------- |
| A staff or admin account asks, for anyone                 | 403 `PERSONAL_ACCOUNT_REQUIRED`                                | Nothing         |
| Plan missing, draft, not on sale to this buyer, no trials | 404, 409 `PLAN_NOT_PUBLISHED` or a coded refusal, 400          | Nothing         |
| Expert not verified, or paused                            | `EXPERT_NOT_VERIFIED`, `NOT_ACCEPTING_BOOKINGS`                | Nothing         |
| Window not the plan's length                              | 400 `WINDOW_DURATION_MISMATCH`                                 | Nothing         |
| Inside the lead, off the half hour, past 90 days          | 409 `REQUEST_TOO_SOON`, 400 `SLOT_NOT_ON_GRID`, `SLOT_TOO_FAR` | Nothing         |
| The pair already holds a trial                            | 409 `TRIAL_ALREADY_REQUESTED`                                  | Nothing         |
| Expert's open-request cap reached                         | 409 `EXPERT_AT_CAPACITY`                                       | Nothing         |
| Outside the expert's hours, or just taken                 | 400 `OUTSIDE_AVAILABILITY`, 409 `SLOT_TAKEN`                   | Nothing         |
| A class or webinar seat of theirs then, unconfirmed       | 409 `SEAT_CLASH_UNCONFIRMED`                                   | Nothing         |
| Someone else is booking that time right now               | 423 `SLOT_BUSY`                                                | Nothing         |
| The learner's account is erased or its erasure is open    | 409 `ACCOUNT_CLOSING`                                          | Nothing         |
| Redis unreachable                                         | 503, never an unlocked write                                   | Nothing         |

The transaction re-checks everything that can change: the database try-locks over the half hours, the expert's request cap, the organisation's host and membership, the expert's standing and pause, the lead at one decision time, then the daily count, the pair's blocking trial, the open hours and both calendars (`trialWindowRefusal`). An organisation tag needs an `ACTIVE` learner membership (403 `ORG_LEARNER_REQUIRED`). A learner who is also an expert has their own calendar locked too.

A free trial's session is confirmed, so it falls inside `occurrence_no_confirmed_overlap`. A paid hold is tentative and outside it, so the half-hour locks and the occupancy read serialise it.

**Example.** Charlotte Brown and Grace Anderson both pick Hannah's free trial on Tuesday 12 January 2027 at 18:00 IST. Each takes her own learner lock, then both ask for the same half hour. Charlotte writes a confirmed session and commits. Grace's recheck sees it and she is told "That time was just taken. Pick another time."

## 4. Paying a trial

A paid trial's order is created after the commit, on the trial's own appointment, and the buyer lands on `/checkout/plans/trial/[trialId]`, which names the amount, shows the held session in their zone and hands off to `/checkout/pay/[paymentId]`. A surface that offers to pay a booking calls `bookingPayHref` and never links a stored link directly. A lost link is re-created from the learner's own read while the window is open (`remintTrialPayLink`), and a mint that lands after the trial moved on retires its own order (`reconcileOrphanedPayLink`).

The window is `payWindowEnd`: 24 hours, but never later than 15 minutes before the session. It is stored on `Trial.paymentDueAt` and `Payment.expiresAt`. An unpaid hold frees its time the moment the window passes (`buildDeadHoldFilter`), before any job runs. Look at what a capture does when it arrives late.

| At capture                                                     | Result                                                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| In time, and both calendars free                               | Session and seats confirmed, trial `SCHEDULED`, `Trial.paymentId` stamped |
| Learner or expert already has a confirmed session at that time | Trial `CANCELLED`, hold released, payment refunded in full                |
| The held session has already started                           | Trial `CANCELLED`, hold released, payment refunded                        |
| After the window and another live hold has the time            | Refunded in full                                                          |
| Amount differs from the order                                  | Booking not confirmed, hold released, money returned                      |

When there is nothing to pay, the trial checkout says why and offers one next step (`endedTrialCheckout`): "Your trial is booked", "This trial has taken place", "The payment window closed", "This trial was cancelled" or "The payment link isn't ready". The offer to try again appears only when `trialOfferFor` answers "open": the plan is on public sale with trials on, the expert takes bookings and the learner has no live or delivered trial with them. `POST /api/trials` stays the authority.

An unpaid learner can also leave through the abandon door, `POST /api/bookings/[bookingId]/abandon`, or "Request again", which asks Razorpay first and closes nothing while a payment is live ([why](../finance/10-money-in/06-holds-retries-and-deadlines.md#6-why-request-again-closes-the-old-order-first)).

## 5. Cancelling

### Cancellation behaviour

`DELETE /api/trials/[trialId]` is the door that ends a trial that is `AWAITING_PAYMENT` or `SCHEDULED`. Who may use it:

| Caller                                                                | May cancel | Refund side                         |
| --------------------------------------------------------------------- | ---------- | ----------------------------------- |
| The learner                                                           | Yes        | Booking-time notice tiers           |
| The trial's expert                                                    | Yes        | 100 % of what is still refundable   |
| A member with `catalog.manage` in the organisation that owns the plan | Yes        | 100 %, no strike                    |
| Staff or admin who are not a party                                    | No         | 403 `PLATFORM_CANCEL_DOOR_REQUIRED` |

The organisation that owns the plan also sees the trial on its Appointments ([what organisations see](../enterprise/20-iam-and-security/05-what-organisations-see.md)). An organisation that only pays has no say, and no staff door for a trial exists yet: the back-office booking page shows a switched-off **End trial** that says to ask an admin ([staff doors](../authorization/02-acting-on-someone-elses-record.md)). Someone who is on the trial acts as that side first, so a manager who booked it cancels as its learner. An expert who has left the organisation that owns the plan changes nothing on it. The tiers themselves are in [cancellation](./08-cancellation-flow.md).

- **Window.** From 15 minutes before the start until the end the answer is 409 `SESSION_IN_PROGRESS`, and a delivered trial answers 409 `SESSION_ALREADY_DELIVERED`.
- **One transaction.** Under the appointment lock: the status move from the status the caller read, the expert's strike, any open reschedule declined, the session and seats moved to `CANCELLED` and tombstoned (nothing is deleted), and the refund-owed marker. The unpaid order of a held trial dies first, in the capture's own lock order, and is cancelled at Razorpay after the commit.
- **Quote first.** A paid trial shows its refund quote (`GET /api/trials/[trialId]/cancel/preview`) and `DELETE` refunds exactly the confirmed figure. A missing figure answers 409 `REFUND_QUOTE_REQUIRED` and a stale one 409 `REFUND_QUOTE_CHANGED`, both with the current quote. A click made on an unpaid screen is refused even at ₹0 once the trial is paid ("Your payment just went through"). A client that does not say whether it saw a paid trial is checked on the amount alone.
- **Refund.** The marker (`trial-cancel:<trialId>:<paymentId>`) is driven after the commit, and `retry-auto-refunds` drives it again if the gateway leg fails. The learner's earnings hold starts only once the refund settles.
- **Answer.** Only the trial's id and status, plus what moved. The learner's notes are never returned by the cancel or its preview. A free booking says there is nothing to refund rather than quoting ₹0.
- **Strike.** Only the trial's own expert cancelling a `SCHEDULED` trial records `EXPERT_CANCEL`, free or paid.
- **Notices.** The other party is told. An organisation's cancel reaches the learner and the expert whatever their switches say, and the history names the member with `CANCELLED_FOR_ORGANISATION`. On a host, organisation or staff cancel of a paid trial the learner also gets one refund bell: "processed", or "started" while the gateway is still settling. Users can turn other trial notices off (`NotificationPreference.trialNotifications`).

`PATCH` cancels only an unpaid trial: a `SCHEDULED` one answers 409 `USE_CANCEL_ENDPOINT` and a paid one 409 `REFUND_QUOTE_REQUIRED`. Its write requires no payment on the row, so a capture that commits first turns it into a 409.

**Example.** Daniel Brown's paid trial is Thursday 14 January 2027 at 10:00 IST and he paid ₹590.00 (59,000 paise: ₹500.00 plus 18 % GST). Hannah cancels at 09:30 IST. The preview quotes ₹590.00, because an expert-side cancel ignores the 30 minutes of notice that would give Daniel nothing on his own cancel. She confirms, and one commit cancels the trial, records her strike and marks ₹590.00 owed. At 09:50 the same click would answer 409 `SESSION_IN_PROGRESS` and nothing would move.

## 6. Moving a trial

Each side may move a trial **once** (`MAX_TRIAL_RESCHEDULES_PER_SIDE`), through the same `RescheduleRequest` machinery as consultations ([rescheduling](./07-rescheduling-flow.md)).

- **Who and when.** Only the learner or the expert (403 `TRIAL_PARTY_ONLY`, even for an organisation operator, who may cancel but not move). The trial must be `SCHEDULED`, and the old and new times both at least 24 hours away. A booking with a live pay link cannot be moved (409 `PAY_LINK_LIVE`).
- **Always a named time.** A trial has no allocator, so the request must carry the new window (400 `PROPOSAL_REQUIRED`), and no surface offers "Set times" on a trial.
- **Confirming.** `confirmTrialProposal` (`lib/booking/trial-reschedule.ts`) moves the session in one transaction after checking length, lead, open hours and both calendars. A learner's proposal confirms at once if it passes, and otherwise is withdrawn with 409 `TIMES_TAKEN` or `TIME_NOT_BOOKABLE`. An expert's proposal waits for the learner to accept or decline.
- **While a move is open** the session keeps its time, confirmed and joinable, and the trial stays `SCHEDULED`.
- **Any other ending.** Decline, withdraw and expiry change nothing and stamp `restoredAt`, so the request costs no move. A cancel declines an open request in its own commit.
- **Left without a time.** Only a move opened [before sessions kept their time](./07-rescheduling-flow.md#moves-opened-by-an-older-build) can lose the old one. Unless someone places it, the trial ends `CANCELLED` 7 days after that (`endParkedTrials`, `lib/trials/parked-trial.ts`, run by `expire-unpaid-trials`). Whatever was paid is owed back in full in the same commit, both people are told, and the learner may book that expert again. The expert gets a strike only if they started the move.
- **Caps.** A second move by the learner answers 422 `MAX_RESCHEDULES_EXCEEDED`, by the expert 409 `EXPERT_RESCHEDULE_CAP`.

**Example.** Priya's free trial is Friday 10:00 IST. On Monday she moves it to Saturday 11:00, which is free, so it confirms at once. On Wednesday Hannah proposes Saturday 15:00 and Priya declines, so the trial stays at 11:00 and Hannah has not used her move.

## 7. Completion and conversion

`auto-complete-appointments` completes a `SCHEDULED` trial on a run after its sessions have been judged and ended at least one hour earlier (`completableTrialWhere`, `COMPLETION_BUFFER_HOURS`). A trial whose outcome is waiting for a person is not completed, and neither is a paid trial voided by an incident until the void is settled. An expert or staff can also complete it through `PATCH`. Either way the learner gets a bell and an email headed "Continue with {expert}" that open the plan's checkout, the expert gets a bell only, and a paid trial's earnings hold starts. A trial the expert missed sends neither notice.

The learner's trial page also shows a "Continue with {expert}" card, quiet before the session and prominent once completed, when the expert's profile is public.

A completed trial becomes `CONVERTED` in two ways:

| Door                                | Rule                                                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automatic (`convertCompletedTrial`) | A mentorship with any plan of the same expert is paid within 30 days of completion: at capture, or at a checkout with no gateway, never at checkout start |
| `PATCH` with `status: "CONVERTED"`  | Expert or staff only. Needs `mentorshipId` for the same plan and learner, and that mentorship approved or completed                                       |

`Trial.convertedToMentorshipId` is unique. A lost race leaves the capture untouched.

Readers that ask whether a pair may book read its blocking trial; readers that show history read every row. The list, book, read, update and cancel routes are under `app/api/trials`, and `/api/trials/stats` answers only the expert it is about, or staff.

## 8. Decisions

### Why a learner keeps every trial and only one holds the pair

**Decided** 15 November 2026 by the owner. **Enforced by** the partial unique index `trial_one_blocking_per_pair_key` over `AWAITING_PAYMENT`, `SCHEDULED`, `COMPLETED` and `CONVERTED` (the same list as `TRIAL_REQUEST_BLOCKING_STATUSES`).

A learner may ask again after a cancelled or lapsed trial. A new request never edits or deletes the earlier row, so its appointment, price and payment stay traceable. A delivered trial still blocks, or a learner could take a second one. `CANCELLED` is terminal, so a row enters the blocking set only when it is created.

| Considered                                        | Why not                                                                        |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| Reset the earlier row in place                    | Overwrites the earlier status, payment and price                               |
| Delete the earlier row, after copying it to a log | Leaves the earlier booking with no trial, and the log is a weaker copy         |
| Refuse any second trial for ever                  | A learner whose expert cancelled, or whose hold lapsed, never received a trial |

**Example.** Priya asks for Hannah's ₹499.00 trial, does not pay, and the sweep cancels it (T1, still linked to its booking). She asks again for Thursday: T2 is `AWAITING_PAYMENT` on a new booking and T1 is untouched. A third request while T2 is open answers 409 `TRIAL_ALREADY_REQUESTED`.

### Why a trial is 30 or 60 minutes

**Decided** 13 November 2026 by the owner. **Enforced by** `TRIAL_DURATION_MINUTES` (`schemas/trial-length.ts`), checked when a plan is saved.

A 45-minute trial on the 30-minute grid left a quarter hour the expert could not sell. Any multiple of 30 up to 120 was also considered; the owner chose the two lengths trials are sold at.

**Example.** An expert who saves a plan with a 45-minute trial is asked to choose 30 or 60.

## Where in code

- `app/api/trials/`, `lib/trials/`, `schemas/trials.ts`, `schemas/trial-length.ts`
- `lib/booking/trial-reschedule.ts`, `lib/booking/trial-completed-notice.ts`, `lib/payments/webhooks/handlers.ts`
- `scripts/trials/expire-unpaid-trials.ts`, `scripts/appointments/auto-complete-appointments.ts` (the sweeps are described in [booking sweeps](./13-cron-jobs-and-background-tasks.md))
- Tests: `__tests__/db/booking/trial-history.db.test.ts`, `trial-buyer-pick.test.ts`, `trial-request-charge.test.ts`

## Deprecated & Superseded Approaches

- One trial row per pair (`@@unique` on learner and expert), deleted on re-request.
- A trial requested with no time, accepted or declined by the expert (`PENDING`, `REJECTED`), with a 48-hour refund when unanswered.
- Charging a paid trial before a time was held, or `PATCH` moving `AWAITING_PAYMENT` to `SCHEDULED`.
- A trial priced and sized from the live plan, and lengths from 15 to 120 minutes.
- A Redis limiter for the daily limit, and a second pay-window rule (`computeTrialPaymentDueAt`).
- `TrialBookingModal`, `TrialSlotPicker` and `TrialScheduleCalendar`.
