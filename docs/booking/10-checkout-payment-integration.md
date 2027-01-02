---
title: What a checkout writes on a booking
type: explanation
audience: engineers changing checkout handlers, holds or what a dead order releases
status: live
last-reviewed: 2026-12-24
---

# What a checkout writes on a booking

What does a checkout write on the booking, and what releases it? A card checkout writes a tentative booking and a `PENDING` payment in one transaction, and the payment's capture turns the hold into a booking. The price, the rails and the deadlines of a request are money rules: see [checkout and pricing](../finance/10-money-in/01-checkout-and-pricing.md), [holds, retries and deadlines](../finance/10-money-in/06-holds-retries-and-deadlines.md) and [capture confirmation](../finance/10-money-in/02-capture-confirmation-and-webhooks.md).

## 1. What each product writes

`commitCheckout` (`lib/payments/checkout/commit/index.ts`) is one Serializable transaction. It takes the database's time locks, re-reads the expert's standing, and then calls the handler for the product. A write conflict that outlasts its retries answers 409 `SERIALIZATION_CONFLICT`, saying the buyer was not charged.

| Product      | Request row                                                                                        | Appointment and time                                   | Seats                                                  |
| ------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------ |
| Consultation | `Consultation` `PENDING`, with the agreed price                                                    | New wrapper with one tentative occurrence              | Expert and learner, `HELD`                             |
| Mentorship   | `Mentorship` `PENDING`, with its period, zone and [frozen terms](./16-recurring-events-journey.md) | New wrapper with no occurrence                         | Learner, `HELD`                                        |
| Webinar      | none                                                                                               | The event's shared wrapper (created on the first sale) | A learner seat, `HELD`, with its refund window stamped |
| Class        | none                                                                                               | The class wrapper, which holds every session           | A learner seat, `HELD`, with the session numbers sold  |

The wrapper also records the organisation and, for a 1:1 or plan, the cancellation policy version the sale is governed by. A webinar or class wrapper is shared, so it carries the host's organisation and no buyer's policy. The opening `BookingStatusHistory` row is written with a consultation or mentorship. No handler adds an occurrence to a webinar or class. A webinar sells only while published, with a session not yet started (409 `WEBINAR_STARTED`) and a free place (409 `EVENT_FULL`); a class while published, not ended and with a free place. Before the event lock, checkout reads the capacity once and answers a full event 409 `EVENT_SOLD_OUT`, card not charged (`readEventCapacity`). The recount inside the transaction decides.

A checkout with no gateway (organisation wallet, invoice or licence, a ₹0 order, or the development mock) skips the hold: the consultation is born `APPROVED`, seats `CONFIRMED`, the occurrence not tentative and the payment `SUCCEEDED`. A mentorship stays `PENDING` until the expert places its sessions, and a completed trial with the same expert converts now instead of at capture ([trials](./09-trials.md#7-completion-and-conversion)).

## 2. Holds

| Sale                        | The hold lasts                                                | What it blocks                        |
| --------------------------- | ------------------------------------------------------------- | ------------------------------------- |
| Consultation or mentorship  | 30 minutes (`DIRECT_CHECKOUT_HOLD_MS`)                        | The expert's time, for a consultation |
| Webinar or class seat       | 15 minutes, the last 3 for a late capture                     | One place in the event                |
| Request paid by link, trial | Up to 24 hours, see [requests](./11-requests-and-approval.md) | The expert's time                     |

There is no per-slot attempt cap. A live hold blocks everyone else, and a seat takes one place. A dead hold stops blocking at once, before any sweep tidies it: `buildDeadHoldFilter()` for a 1:1 or plan and `buildDeadSeatFilter()` for a seat drop a hold whose payments are all `EXPIRED`, `FAILED` or `PENDING` past their window.

## 3. From hold to booking

Look for the capture arriving after the hold lapsed.

```mermaid
sequenceDiagram
  accTitle: Tentative hold, capture inside and after it
  accDescr: Checkout writes a tentative booking and a pending payment. A capture inside the window confirms it. After the window the time is free, and a late capture either confirms an untaken time or is refunded.
  participant B as Buyer
  participant C as Checkout
  participant D as Postgres
  participant G as Razorpay
  participant S as Sweeps
  B->>C: pay for Monday 10:00
  C->>D: tentative time, seat HELD, payment PENDING
  C->>G: order with the same deadline
  alt capture inside the window
    G->>D: capture confirms in place
  else window passed
    Note over D: the hold no longer blocks
    alt capture before the sweep runs
      G->>D: recheck, confirm only if still free
    else sweep first
      S->>D: payment EXPIRED, time and seat released
      G->>D: late capture is refunded in full
    end
  end
```

| What the capture meets                                 | The buyer gets                                             |
| ------------------------------------------------------ | ---------------------------------------------------------- |
| Hold alive                                             | The booking, in place: no second occurrence is made        |
| Hold lapsed, time or place still free, sale still open | The booking                                                |
| Another confirmed booking or live hold has the time    | A full refund, the hold released and the request `EXPIRED` |
| The session has started                                | A full refund, the request `EXPIRED`                       |
| Seat released, or event cancelled or completed         | A full refund                                              |
| Payment already `EXPIRED`                              | A full refund. A dead row never revives                    |

Confirmation is `confirmExistingAppointment` (`lib/payments/webhooks/handlers.ts`): a consultation moves to `APPROVED` and its occurrence stops being tentative, a mentorship keeps `PENDING`, and a seat moves `HELD` to `CONFIRMED` by compare-and-set. If a crash leaves a paid booking tentative, `reconcile-orphaned-confirmations` runs the same function again, and a booking it refuses is released and refunded. The capture time that judges a lapsed seat is the gateway's signed event time (`lib/payments/webhooks/capture-time.ts`); see [late joiners](./24-late-joiners.md).

**Example.** Priya books Hannah's consultation on Monday 11 January 2027 at 10:00 IST at 09:00 on Sunday 10 January, for ₹1,180.00 (118,000 paise). Her hold runs to 09:30 IST. A UPI capture at 09:12 confirms it. Had she not paid, the time would be free at 09:30, and a card capture at 09:50 after the sweep would be refunded in full.

### Why two checkouts racing for a lock are a warning

When two buyers check out the same time at once, one may wait too long for a lock or find that its hold went to the other. Nothing is charged and nothing is broken, so `handleCheckout` files one Sentry warning, grouped as `checkout-lock-race`, and not an error. The buyer still reads the payment sentence with its event reference. A conflict that exhausts its retries is answered as 409 `SERIALIZATION_CONFLICT` instead.

## 4. What releases a hold

Every exit is a compare-and-set from `PENDING`, so a capture that committed first wins. Each also returns the referral credit, discount use and organisation engagement the checkout consumed ([every exit](../finance/10-money-in/06-holds-retries-and-deadlines.md#5-how-an-unpaid-order-ends)). The booking side of each:

| Exit                                                             | What happens to the booking rows                                                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Buyer cancels the order or walks away                            | Request `CANCELLED`, tentative occurrence `CANCELLED` with `deletedAt`, `HELD` seats released                                                                      |
| Newer checkout replaces it, after the new sale passes its checks | The same: request `CANCELLED`, occurrence cancelled and tombstoned, seat released                                                                                  |
| `abandoned-payments` sweep                                       | Request `EXPIRED`, occurrence cancelled and tombstoned, a held seat `CANCELLED` and the waitlist told                                                              |
| `payment.failed` after the window                                | Tentative occurrences `CANCELLED` and tombstoned, and with none left the request `EXPIRED`. A mentorship holds no time, so it ends `EXPIRED` with its only payment |
| `payment.failed` inside the window                               | Nothing: the buyer may pay again                                                                                                                                   |
| Time tentative 24 hours after its last write                     | `tentative-occurrences` cancels it ([sweeps](./13-cron-jobs-and-background-tasks.md#b-cleanup-tentative-slots))                                                    |

What the buyer reads when Checkout reports `payment.failed` comes from `gatewayFailureMessage` (`lib/payments/gateway-failure-message.ts`), keyed on Razorpay's error `reason` and then its `code`, never on the wording of `description`. The booking checkout, the page that pays an approved request, the overage page, invoice payment, wallet top-up and digital products all use it. A reason it does not word gets a neutral sentence with the gateway payment id for support, and one Sentry warning grouped by reason (`reportUnmappedGatewayFailure`); an expected decline is not reported, because the `payment.failed` webhook keeps its whole payload, reason and code included, on `WebhookEvent` for a year.

Nothing is deleted. A payment points at the appointment and the database refuses to delete it, so a released time is a `CANCELLED` row with `deletedAt`, and a late capture always finds the row it belongs to.

A webinar or class buyer has one payment per shared appointment, so a second purchase finds the first: an `EXPIRED` or `FAILED` one is reused, an open one answers `PAYMENT_ALREADY_EXISTS`, a free seat the buyer left may be rejoined, and any other released seat answers `SEAT_REBUY_UNSUPPORTED` ([seats](../finance/10-money-in/01-checkout-and-pricing.md#6-seats-and-late-joiners)).

The buyer's own held seat counts as taken, so an event can read full to the person holding its last seat. Opening that checkout again asks `POST /api/checkout/own-open-order` and goes to their open payment (`useOwnSeatOrder` in `app/checkout/plans/useOwnSeatOrder.ts`). A page where they already pressed Pay stays, so the payment window is not lost, and Pay resumes the same order. Everyone else reads "Sold out", with no word of who holds the seat.

A mentorship order is made, and handed back to a new tab or a second press of Pay, only at a start and a count that stand now: a start whose first week is full answers 409 `PLAN_START_MOVED`, or `EXPERT_NO_FREE_TIME` when no start has any time, and sessions with no time yet must be accepted (409 `ROOM_UNCONFIRMED`, [plans](./16-recurring-events-journey.md#what-is-frozen-at-purchase)). The accepted number is part of the attempt's fingerprint (`lib/payments/operations/checkout-replay.ts`), so a request with a new number is a new attempt, never a replay of the old one. A refusal leaves the open order as it is, and a retry with the same key never makes a second one. Another start or payer, or new terms of the plan, replaces the buyer's open order of it, as a newer checkout does above.

The page also sends the terms it shows (`planTermsShown`: sessions a week, their length, the plan's length). When the expert changed the plan meanwhile, every payer is refused with 409 `PLAN_TERMS_CHANGED` before an order exists. The page then loads the plan again, keeps the picked start, clears the tick and says so. A client that sends no terms is sold the plan as it is today.

## 5. Notices for a booking no capture will announce

A card booking is announced at capture. A booking checkout confirms itself (the no-gateway rails) stages its booked bell and email on the same transaction (`lib/payments/checkout/booked-notice.ts`), so a committed booking always has them owed. A mentorship has no session yet, so only its expert hears that sessions need scheduling, and how many of the first ones fit their open hours when not all do ([requests](./11-requests-and-approval.md#5-expiry)), keyed `mentorship-bought:<paymentId>` on either rail. On an organisation rail the learner's notice names the organisation that paid, unless the booking is over the programme's limit and an extra charge is due.

## 6. The free-order page

### Why a free order shows one button, and stops if the server prices it

**Decided** 13 November 2026 by the owner. **Enforced by** `PlanCheckoutShell` and `onPaidWhenFree` in `RazorpayCheckout`.

The page calls an order free when its total is zero and no referral credit applies, and then shows one "Confirm booking" button: no payer, billing state, credit switch or refund copy, and no organisation or credits in the request. The server stays the authority. If it prices the order, that click opens no payment sheet: the page says "The price changed to ₹X.", reloads the plan and waits for a second press, which pays the same order and hold. The billing state is required only for an order that gets a consumer tax invoice (an amount charged or credit spent).

| Considered                                         | Why not                                                        |
| -------------------------------------------------- | -------------------------------------------------------------- |
| Open the payment sheet on that first click         | The buyer would pay under a button that said "Confirm booking" |
| Ask the server whether it is free before the click | A second pricing read of numbers the page already shows        |
| Require a billing state on a free order            | No invoice is ever issued for it                               |

The pay button is busy from the first click, so a slow pre-check never looks ignored and cannot run twice. Checkout prints the plan level as a label and every time in the buyer's profile zone.

A priced booking cannot reach ₹0 without credit: the discounts and credit are capped below the price ([the cap](../finance/10-money-in/01-checkout-and-pricing.md#2-how-the-amount-is-derived)), and a total of 1 to 99 paise is refused. If pricing ever makes it reachable, keep the ₹0 refund record, whose cascade reverses the expert's earnings, and send no refund notice.

**Example.** Charlotte opens Hannah's free 30-minute consultation. The total reads ₹0, one button confirms it and she lands on her dashboard with no gateway step.

## 7. What the checkout pages show

Every checkout page is one split (`CheckoutSplit`): what is bought on the left, the price on the right. On the four plan pages the price, the cancel rules and the pay button are one card (`PayCard`) that stays in view while the left side scrolls; it is never taller than the screen, so its summary scrolls inside it on a short laptop. On a phone the total and the button are a bar at the bottom.

| Rule                                   | How                                                                                                                                                                                                         |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The button waits for the tax           | It reads "Pay" and is off until the checkout context loads; a failed load offers "Try again"                                                                                                                |
| It says what the press does            | "Pay ₹X" when a payment window opens, "Book with &lt;organisation>" on a `WALLET`, `INVOICE` or `LICENSE` payer, "Confirm booking" when nothing is due                                                      |
| Why nothing was paid stays on the page | A box above the button, until the next press (`useCheckoutProblem`)                                                                                                                                         |
| Cancel rules are rows from the terms   | `purchaseCancellationCopy`: `PLATFORM_DEFAULT_TERMS` for a 1:1 or a class, the plan's own window for a webinar. The pay-link and unfinished-payment pages show none, because their order can be of any kind |

A refused discount code is shown in its field, a changed price waits for its own confirmation, and a time that can no longer be bought still returns the buyer to the expert's page.

## Where in code

- `app/checkout/` (the pages), `components/booking/CancellationPolicyNote.tsx`
- `lib/payments/checkout/mentorship-demand.ts`, `lib/booking/plan-start.ts`
- `lib/payments/checkout/handlers/`, `commit/`, `orchestrate.ts`, `booked-notice.ts`, `seats.ts`
- `lib/payments/webhooks/handlers.ts`, `capture-time.ts`, `lib/booking/pending-payment-expiry.ts`, `abandon.ts`
- `utils/scheduling-engine/occupancyPolicy.ts`, `lib/payments/constants.ts`

## Deprecated & Superseded Approaches

- The webhook creating the appointment (`createAppointmentFromWebhook`). It remains only for old payments with no `appointmentId`; do not send new ones that way.
- Deleting tentative times, or the appointment, when a payment fails.
- A `max 3 pending attempts per slot` rule, a Redis seat counter and one start-time lock key per slot.
- A ₹0 checkout offering "Pay with Razorpay", and checkout times in the device zone with raw plan levels.
