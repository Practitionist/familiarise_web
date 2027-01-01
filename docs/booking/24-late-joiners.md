---
title: Late joiners and bought-again seats
type: explanation
audience: engineers changing checkout, capture, class enrolment or seat refunds
status: live
last-reviewed: 2026-12-24
---

# Late joiners and bought-again seats

What happens to a seat or payment on the wrong side of a start time, and can a seat be bought again? A **seat** is a learner's participant row on a webinar or class, which many people share. A 1:1, a plan and a trial are the buyer's own booking.

## 1. The rule: the hold decides

**A learner pays for, and may report on, only the sessions their seat held.** A seat's **join time** is the instant checkout decided its hold, stored as `holdStartedAt`, not the time of the capture. Checkout that starts at 18:55 for a 19:00 session has held it, even if the card is charged at 19:05. Buying a released or lapsed seat again writes the time again.

| Rule                                                                                    | Enforced by                                                                           |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Join time is the hold's start; an older row falls back to the later of seat and payment | `seatJoinedAt` (`lib/booking/seat-session.ts`)                                        |
| A class seat holds the session numbers stored on it, any other seat by its join time    | `seatHeldSession`, `seatHeldSessionWhere`                                             |
| Only a seat that held a session is told of its verdict or may report on it              | the same, read by outcome notices, reports and support                                |
| A missed session is owed only to a seat that held it                                    | `missedSessionClaim`, `settle-cancelled-sessions`                                     |
| A session not sold to a seat is never counted as delivered for it                       | `seatLedgerFrom` (`lib/booking/class-series.ts`)                                      |
| A capture with no seat or session left to honour is refunded in full                    | `confirmExistingAppointment`, `heldSeatRefusal` (`lib/payments/webhooks/handlers.ts`) |

A 1:1, plan or trial has one buyer, so every ended session of it counts for them.

What a missed session costs is [session outcomes](./26-session-outcomes.md), and how a class seat's money is divided is [class series money](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#2-class-series-money).

## 2. Buying after the start

| Product         | After the start                                                                  | Paid after the start                                                            |
| --------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 1:1             | Not possible: checkout needs 15 minutes' notice, an unpaid approval 2 hours      | Request `EXPIRED`, hold released, refunded in full, even inside the hold        |
| Mentorship plan | A plan has no session at checkout, and its weeks count from the start day bought | Nothing to miss. A capture after the hold lapsed is refunded like any late one  |
| Trial           | Not possible: the same notice rules                                              | Trial cancelled (`PAID_AFTER_SESSION_STARTED`), time released, refunded         |
| Webinar         | Not possible: sales close at the start (`WEBINAR_STARTED`)                       | Honoured if paid inside the hold (section 3)                                    |
| Class           | Allowed while the next session is no later than the host's cut-off (section 4)   | Honoured if paid inside the hold, or if enrolment was still open at the capture |

A webinar is sold at its full price until it starts (`webinarSaleClosed`). A 1:1 pay link stops 15 minutes before the first session.

## 3. Paid around the start

A webinar or class seat is held for 15 minutes: 12 to pay and 3 of grace. Look for what a late capture meets.

```mermaid
flowchart TD
  accTitle: A seat capture against the hold and the sale close
  accDescr: A capture inside the hold is honoured. After the hold, the sale is judged at the time the gateway took the money, and a started class session is given back.
  C["Capture for a held seat"] --> H{"Taken inside<br/>the hold?"}
  H -->|"yes"| E{"Event still ahead,<br/>buyer free?"}
  H -->|"no"| S{"Sale still open at<br/>the capture time,<br/>place and buyer free?"}
  E -->|"yes"| OK["seat confirmed"]
  E -->|"no"| R["seat released,<br/>refunded in full"]
  S -->|"no"| R
  S -->|"yes"| P{"A sold class session<br/>had started?"}
  P -->|"no"| OK
  P -->|"some"| G["confirmed, their<br/>share returned"]
  P -->|"all"| R
```

For a class, "sale open" means enrolment is open (`classEnrolmentClosesAt`), where a webinar's means the start has not passed. "Event still ahead" means a `SCHEDULED` webinar not yet ended, or a class with a session ahead or in progress. A hold that had lapsed by the time it is processed also needs a place still free, and an erased buyer is refunded.

Only a **signed capture event** says when the gateway took the money. A door that fetched the payment knows only when it started, so it writes nothing while the answer is unproven, and the reconcile pass calls the capture late after 15 minutes without the event. The full rules for each door are in [capture and webhooks](../finance/10-money-in/02-capture-confirmation-and-webhooks.md#captures-that-arrive-at-the-wrong-moment).

### A class paid for after its hold

A slow bank payment can be taken after the hold, when a sold session has already started. The seat stays, and the learner gets back only the share of each session that had started when the money was taken (`lib/payments/webhooks/late-class-sessions.ts`). A payment inside the hold keeps everything.

| Case                                    | What happens                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| A session starts at the capture instant | It has started                                                                              |
| Voided or cancelled after the capture   | It had started and is given back. One lost earlier keeps its own make-up or refund          |
| How it is owed                          | In the capture's transaction, under `occ:<session>:pay:<payment>`, then sent                |
| Several had started                     | One share each. A payment holds one owed refund at a time, so the rest wait for an operator |
| Every sold session had started          | The seat is released and the whole payment returned                                         |
| A credit or ₹0 seat                     | Nothing: it was confirmed at checkout                                                       |

The refund notice says which session had started and that the seat is kept. The learner keeps the room of a session under way, and a clash with the session given back does not refuse the seat. A redelivered capture changes nothing, and a later leave, void or missed make-up never returns that share again.

**Example.** Arjun pays ₹90 for sessions 2, 3 and 4 with a hold to 18:55 IST. Session 2 starts at 19:00 and his bank takes the money at 19:04. ₹30 comes back and he keeps sessions 3 and 4. Taken at 18:59, after the hold and before the start, nothing would come back.

## 4. Joining a class late

`ClassPlan.lateJoinUntilSession` is the host's cut-off, session 1 by default. One function, `classSessionsSold` (`lib/booking/class-enrolment.ts`), decides what a new seat is sold, so the batch card, the quote, checkout and capture agree.

| A session number                                              | Sold to a new seat?                        |
| ------------------------------------------------------------- | ------------------------------------------ |
| Not begun and will run, a make-up included                    | Yes                                        |
| Cancelled by the host or voided, still owed, at any past time | Yes, with its right to a make-up or refund |
| Held before the join, or a miss already refunded              | No                                         |
| A void still waiting for its verdict                          | No, not until the verdict is confirmed     |

- The price is `floor(price × sessions sold / total)`, before tax.
- The **cut-off counts sessions that ran**. A miss has not run, so it does not close enrolment.
- A number no session was ever placed for refuses the whole batch (409 `CLASS_NOT_SCHEDULED`). A closed batch, or one whose every remaining session is a miss with no make-up, answers `ENROLMENT_CLOSED`.
- The sold numbers are stored on the seat (`sessionsSold`, held to `sessionsPurchased` by the CHECK `participant_sessions_sold_match_count`). Every later refund, notice, report and invoice line reads that list, so a re-time or make-up never changes what a seat holds. A paid class seat with no list is refused by the refund doors (`SEAT_SESSIONS_UNKNOWN`) and listed for an operator, never guessed.
- A sold number is refunded at most once, whether by the original, its make-up or a later one (`sessionNumberRefunded`); a later attempt answers `SESSION_ALREADY_REFUNDED`. A missed session on a credit seat is queued for a person to return in part.

**Example.** An ₹8,000.00 class of eight has held sessions 1 and 2, and the host cancels session 5. A buyer before session 3 pays ₹6,000.00 for sessions 3 to 8, and gets ₹1,000.00 back if no make-up is held. Once session 5 has been refunded to the others, a new buyer pays ₹5,000.00 for five sessions.

Capture also refuses, with a full refund, a seat with no list or one naming a missed session that has since been settled, and the settle sweep never marks a session settled past a payment captured after it read the seats.

**The offer cannot change under the buyer.** Checkout prices the seat, then re-reads inside the booking transaction. A different number of sessions, or different numbers from the ones the page showed (`classSessionsShown`), answers 409 `CLASS_PRICE_CHANGED`, and the page reads the offer again. Capture confirms the stored list and never derives it again.

**The buyer's own calendar.** Checkout refuses a seat that clashes with a booking the buyer holds or hosts. It asks only about the sessions sold (`seatSessionsToClear`), a missed one at its make-up's time, in one read, once under the lock and again in the commit; capture asks the same of the stored numbers.

Checkout and the invoice name the sessions ("Sessions 3–8 of 8"), and progress counts only the seat's own. Room access is per class: a paid seat is admitted to every session. Recordings of earlier sessions are [plans and classes](./16-recurring-events-journey.md#joining).

## 5. Buying a seat again

A buyer has one payment on each event, so a new purchase is judged by the old one (`priorSeatStanding`, `lib/payments/checkout/seats.ts`). Pricing, the payment write and the waitlist share it.

```mermaid
flowchart TD
  accTitle: Whether a buyer can take the seat again
  accDescr: A removed seat is refused. A lapsed or failed order is used again. An open order, a refunded seat and a held seat are refused. A free seat the buyer left may be rejoined.
  P["Earlier payment on<br/>this event"] --> M{"Seat released<br/>by a removal?"}
  M -->|"yes"| X["refused: removed"]
  M -->|"no"| O{"Order state?"}
  O -->|"expired or failed"| N["buy again,<br/>same payment row"]
  O -->|"open"| W["finish or wait"]
  O -->|"refunded"| Y["refused"]
  O -->|"paid"| L{"Seat still held?"}
  L -->|"yes"| A["already registered"]
  L -->|"left a free seat"| J["rejoin"]
  L -->|"left, any other"| Y
```

| Standing                                      | Answer                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------- |
| Removed by an organiser or for conduct        | 409 `SEAT_REBUY_UNSUPPORTED`, "The organiser removed you from this event" |
| Order still open                              | 409 `PAYMENT_ALREADY_EXISTS`                                              |
| Refunded in full, or left a paid seat         | 409 `SEAT_REBUY_UNSUPPORTED`                                              |
| Seat still live                               | 409 `ALREADY_REGISTERED`                                                  |
| Lapsed or failed order                        | Re-minted in place, taking over a seat it still holds                     |
| Free seat its holder left, or lifted by staff | Rejoins                                                                   |

The webinar and class pages show a signed-in learner that same sentence in place of the booking button (`readSeatRefusals`, `viewerSeats`), with a link to support, so nobody reaches checkout only to be refused.

A **rejoin** needs a price-free payment, a latest seat-history reason of `self_leave` or `block_lifted`, and an event that is still price-free. It revives the same participant row on the same payment, writes a `rejoined` history row, re-counts capacity, restores chat and call access, and sends the booked notice again. Every free registration sends that notice, once per join.

Seat changes are kept as a trail that staff, the organiser and the learner can read. The organiser's and learner's line names each step after registration with its day in the reader's zone ("Left 12 Nov · rejoined 13 Nov (IST)"), shows the last three and counts the earlier ones, with every step on hover (`seatTrailText`).

A second conduct removal joins an unclosed case that has no decision (the 72 hours restart and one verdict covers both), but a decided case is closed and a fresh one opens with its own verdict, appeal window and refund (`openOrJoinConductRemovalCaseTx`).

**Lifting a removal.** The organiser's [allow back](./27-leaving-removal-and-freezes.md#3-organiser-removal) covers their own. Staff may lift any through `POST /api/staff/appointments/[appointmentId]/seats/lift` (`appointments.liftSeatRemoval`, step-up and a reason). A lift clears the mark, records `block_lifted` and tells the learner. It never seats anyone and overrides no conduct verdict, and a paid seat lifted this way still needs support. A seat released before seat history existed has no reason on record, so it also waits for a staff lift.

**Example.** Riya registers for Arjun's free webinar, leaves that afternoon and registers again next day. The same row goes back to `CONFIRMED` on the same ₹0 payment. Had Arjun removed her, she would be refused until a lift.

## 6. A re-plan keeps a seat that is mid-checkout

An expert who re-plans a class re-seats its learners on the new sessions, and a buyer mid-payment stays `HELD`, never `CONFIRMED` without paying. A class has one wrapper appointment; a paid checkout writes the seat and its payment on it together; `Payment.appointment` is `Restrict`, and every wrapper delete repeats "no payment" in its own `WHERE`; the new sessions land on the same wrapper; and re-seating never writes over an existing row (`recordParticipants` skips it and revives only a released one). `__tests__/booking-algorithm/reallocation-keeps-held-seat.test.ts` pins this.

## 7. Worked examples

**A class.** Hannah teaches eight Monday sessions for ₹12,000.00 (1,200,000 paise), cut-off at session 4, GST aside. Priya buys before session 1: eight sessions, ₹1,500.00 each. Arjun starts checkout at 18:55 IST on the third Monday, after two sessions have run: six are sold for ₹9,000.00, and session 3 at 19:00 counts for him, although he pays at 19:05. Session 4 is voided and not made up, so each of them gets ₹1,500.00 back. Had Arjun started at 19:02, he would have bought five sessions for ₹7,500.00 and session 3 would owe him nothing.

**A webinar.** One 11:00 to 12:30 IST session for ₹1,500.00. At 11:40 checkout refuses Arjun: it has started. Meera starts at 10:58 and pays at 11:03, inside her hold, so she is seated. Ravi's hold runs 10:50 to 11:05 and his bank takes the money at 11:07: the signed event releases his seat and refunds him. If that event is late, the reconcile job waits until 11:20 before deciding.

## 8. Decisions

### Why the hold's start decides, not the payment's

**Decided** 1 and 2 December 2026 by the owner. **Enforced by** `seatJoinedAt` and `captureClock`. A buyer who started in time must not lose the session to a slow bank, and a buyer who started late must not be owed for it. Dating a seat by its row's creation was rejected: a seat bought twice would be dated from the first try. A payment record's creation time was rejected as capture time: it is when the payment started.

### Why a late class buyer pays pro rata

**Enforced by** `classEnrolmentFrom`. A seat's price and refund unit come from the sessions it bought, so a late buyer and an early one refund the same unit for the same session. Pricing from the whole series was rejected: a late buyer would pay for sessions already held.

### Why only a free left seat can be rejoined

**Decided** 18 November 2026 by the owner. A free seat moves no money, so the same payment can stand behind it again. Re-minting a payment for a paid or credit seat would change money and status and needs its own design.

## Where in code

- `lib/booking/seat-session.ts`, `webinar-sale.ts`, `class-enrolment.ts`, `class-series.ts`, `seat-history.ts`, `seat-removal-lift.ts`, `session-number-refunds.ts`
- `lib/payments/checkout/seats.ts`, `seat-sessions.ts`, `handlers/webinar.ts`, `handlers/class.ts`, `commit/`
- `lib/payments/webhooks/capture-time.ts`, `late-class-sessions.ts`, `handlers.ts`
- `lib/booking/allocation/commit/reconnect-enrolled.ts`, `release-tentative.ts`
- Tests: `__tests__/payments/seat-share-returned-session.test.ts`, `__tests__/db/booking/class-enrolment-cancelled-session.db.test.ts`

## Deprecated & Superseded Approaches

- A class seat holding every session of its appointment, or every session after it joined. It holds the sessions stored on it.
- A seat dated by its row's creation, and a payment record's creation read as its capture time.
- A webinar sold until its session ended.
- A class price or refund unit taken from the whole series, and new seats refused while one session was cancelled.
- Every left seat refused alike, and a removal that could not be told from a leave.
