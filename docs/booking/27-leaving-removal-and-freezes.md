---
title: Leaving, removal and freezes
type: explanation
audience: engineers changing how a seat or a booking ends because someone leaves, is removed or banned, or a bank disputes a payment
status: live
last-reviewed: 2026-12-24
---

# Leaving, removal and freezes

What happens when someone leaves, is removed, is banned or disputes a payment? Cancelling a whole 1:1 or plan is [cancellation](./08-cancellation-flow.md), and giving back one plan session is [plans and classes](./16-recurring-events-journey.md#changing-and-ending-sessions). This page covers seats, people and frozen bookings. There is no pause.

## 1. The ways out

| Way out              | Who                                            | What goes back                                        | Coming back                    |
| -------------------- | ---------------------------------------------- | ----------------------------------------------------- | ------------------------------ |
| Leave a seat         | The learner                                    | Webinar: full outside the window. Class: by notice    | A free seat only, else support |
| Organiser removal    | Plan owner, organisation operator, staff       | Webinar: the balance. Class: what is undelivered      | "Allow back", then as above    |
| Conduct removal      | Plan owner, presenter co-host, operator, staff | Nothing until support decides, or the deadline passes | Support's decision             |
| Moderation ban       | Staff                                          | What was not delivered                                | Not while banned               |
| Payment dispute lost | The bank                                       | What is undelivered, less what the bank took          | Support                        |

Who may buy a released seat again is [late joiners](./24-late-joiners.md). How a seat's money is sized, parked and sent is [released seats and owed refunds](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md).

## 2. Leaving a webinar or class

A learner calls `DELETE /api/participants/{webinar|class}/[id]`. A webinar may be left until its first session starts, a class until its last one starts (409 `EVENT_STARTED`). A webinar its host missed stays leavable until everyone is refunded. A paid leave must echo the refund the learner was shown, or it is refused (409 `REFUND_QUOTE_CHANGED`, `REFUND_QUOTE_REQUIRED`).

```mermaid
flowchart TD
  accTitle: What a class leave refunds
  accDescr: A pending void makes a paid leave wait. The exit right or a free leave after a move refunds every undelivered session in full. Otherwise each remaining session refunds at its own notice.
  L["Learner leaves a class"] --> V{"Void awaiting<br/>a verdict?"}
  V -->|"yes, seat paid"| W["wait:<br/>EXIT_WAITS_FOR_VERDICT"]
  V -->|"no"| E{"Leaving by the<br/>exit right?"}
  E -->|"yes"| F["every undelivered<br/>session, in full"]
  E -->|"no"| M{"Inside a move's<br/>free leave?"}
  M -->|"yes"| F
  M -->|"no"| D["each remaining session<br/>by its own notice"]
```

| By notice        | Refund of that session |
| ---------------- | ---------------------- |
| 24 hours or more | 100 %                  |
| 2 to 24 hours    | 50 %                   |
| Under 2 hours    | 0 %                    |

A session under way when the learner leaves is theirs to forfeit, and a session the learner simply misses is not refunded: the recording is the remedy. A session the host moved after the purchase, when the class was not re-timed, and the make-up of a platform outage refund in full until they start. A class seat uses the platform ladder it was sold under, kept on the seat (`cancellationPolicyId`), never the expert's or an organisation's own policy.

**Example.** An ₹8,000.00 seat of eight sessions. Five hours before session 1 the learner leaves: half of ₹1,000.00 for session 1 and all of the other seven, ₹7,500.00.

A **webinar** is refused inside the host's window (409 `REFUND_WINDOW_CLOSED`, default 24 hours) and refunded in full outside it. While the event has not been re-timed (`retimeDeadlineAt` is null), a next session moved after the purchase waives the window; after a re-time the waiver is the free leave below, which ends at that deadline.

### The exit right

A class host who misses too often loses the ladder. A **miss** is a session the host cancelled, or a voided session once its verdict is confirmed. `exitRightFor` (`lib/booking/class-series.ts`) opens when either is true:

- **3 host misses in any rolling 30 days.** A host cancellation, or a `CUT_SHORT` or `HOST_ABSENT` void. Any 30 days in the class's life, not the last 30.
- **Total misses reach max(3, ceil(15 % of N)).** N is the class as it was sold (`soldClassSize`), so an edited plan moves nothing: 3 for 12 sessions and 15 for 100. An outage void counts here but never towards the 30-day window.

The learner then leaves with `?mode=exit` and every undelivered session is refunded in full (`EXIT_NOT_AVAILABLE` without the right). The right stays until it is used; only an operator correcting a miss can withdraw an unused one. Seat holders are told once, when the right first trips. The same rule over host misses alone raises the host's reliability flag (`class-reliability:<classId>`), which an operator may clear and a later host miss raises again; it is withdrawn when a miss it needed turns out to be an outage (`withdrawReliabilityFlag`), and any host miss that brings the count back raises it again, unless an operator cleared it after that miss.

Apart from classes, every strike on an expert's record is counted over 90 days, and 3 mark the expert for operations review. The expert sees their own record in Settings, Booking; no public page shows it. Softer public wording was rejected, because reviews are the public signal.

### A move's free leave

A webinar re-time, a class series move or a class make-up opens a free leave for every seat bought before it: every undelivered session refunded in full until `retimeDeadlineAt`, the earlier of 7 days and the new start. A missed webinar's new date, and any later one, gives until the new start. The deadline is only extended, never shortened. A host moving **one** class session does not open it: an earlier buyer may instead take back that session's share and keep the seat, until it starts (`.../occurrences/[occurrenceId]/give-up`). Moves are in [rescheduling](./07-rescheduling-flow.md).

### A share taken back is never charged again

A learner can also skip a make-up and take that session's unit back. **A session number whose share went back is neither delivered to the seat nor still owed**, so it is never subtracted from another session, at any door (leave, exit, removal, ban, dispute, class cancel). A leave that prices a session by notice takes no difference from the others. At most one session's price goes per number.

**Example.** On the ₹8,000.00 seat, session 3 was already refunded ₹1,000.00 and sessions 1 and 2 were held. Any door returns ₹5,000.00 more, ₹6,000.00 in all.

## 3. Organiser removal

The same `DELETE` with another user's id. It refunds at once: a webinar's balance, a class's balance when nothing was delivered, else every session not yet ended, in full. A co-host may not do it. The seat is marked `removedByUserId`, which blocks a rejoin. The attendee's bell and email are always written in the removal's own transaction (`stageSeatRemoved`). When a refund is owed, the email also says where it goes, or that it waits for a dispute, and the receipt follows; a free seat has neither. The notices and the bookings list name the host's side, or our team when it was ours, also after the block is lifted (`readSeatReleases`).

**Allow back** (`POST .../allow-back`) clears the mark and writes a `block_lifted` history row. It never re-seats anyone and records no support decision. The plan's own expert lifts only a removal they made themself (403 `LIFT_NOT_ALLOWED`); a conduct removal, and a seat released before seat history was kept, are support's. A price-free seat on a still-free event can register again; any other needs support.

**A manager of the host organisation** uses the same door, and must say why: no body answers 400 `REASON_REQUIRED`, and one without a reason 400 `VALIDATION_FAILED`. The learner is not shown that reason: it goes into the organisation's activity log as `EVENT_LEARNER_REMOVED`, in the release's transaction when a refund is owed and straight after it when none is. If that later write fails, the removal stands and only an error is reported to us. A manager never allows anyone back; support does. A manager who is also the plan's expert acts as the expert: no reason is asked, and they may lift their own removal. The page is [who joined, for the host organisation](../enterprise/20-iam-and-security/05-what-organisations-see.md#who-joined-for-the-host-organisation).

## 4. Removal for conduct

A host removes a disruptive attendee from the roster, the event chat or the live room's People tab (`.../remove`, `/api/meetings/[meetingId]/remove`). One transaction ends the seat, **with no refund**, and support reviews it within 72 hours.

```mermaid
sequenceDiagram
  accTitle: Conduct removal and its review
  accDescr: The host removes an attendee in one transaction that ends the seat, opens a support case, holds the earning and records a call block. Support upholds or overturns within 72 hours, or the deadline refunds the undelivered sessions.
  participant H as Host
  participant A as App
  participant D as Postgres
  participant V as Stream
  participant S as Support
  participant T as SLA sweep
  H->>A: remove, with a reason
  A->>D: seat CANCELLED, case, hold, intents
  A->>V: after commit, kick and block
  alt decided in 72 hours
    S->>D: UPHELD or OVERTURNED
  else no decision
    T->>D: mark lapsed, refund undelivered
  end
```

| Part                    | Rule                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who                     | The plan owner, an accepted presenter co-host, an organisation operator with `catalog.manage` or `appointments.actForOrg.cancel`, or staff. Re-checked inside the transaction (403 `REMOVAL_NOT_ALLOWED`). From the roster, anyone else is answered as for a missing event (404). An operator's removal writes `EVENT_LEARNER_REMOVED` in the same transaction |
| One transaction         | Seat released and marked, a `CONDUCT_REMOVAL` case opened, the seat's unpaid earnings held for the case, and the chat and call intents written. A failed Stream call is retried from the intent                                                                                                                                                                |
| Call block              | Stream kicks and blocks in every room of the booking that has not ended. An overturn or a lift unblocks ([rooms and calls](../stream/20-video/01-rooms-and-calls.md))                                                                                                                                                                                          |
| The attendee            | A required notice with the reason, the case number and the deadline. They reply on the case; hosts and organisations never read their side                                                                                                                                                                                                                     |
| Upheld                  | Nothing is refunded automatically. The attendee may appeal within 7 days                                                                                                                                                                                                                                                                                       |
| Overturned              | The seat is not given back. Everything still unrefunded on it must be refunded **first** (409 `REFUND_FIRST`), through the bounded review ([limits](../finance/30-refunds-disputes/03-service-complaints-and-remedies.md))                                                                                                                                     |
| No decision in 72 hours | The sweep refunds the sessions **not delivered at the removal** (one under way counts as not delivered) and messages the attendee. The block stays ([SLA sweep](../support/07-sla-sweep.md#9-conduct-removal-review-deadline))                                                                                                                                 |

**Examples.** An ₹8,000.00 seat of eight sessions, removed after session 3 or during session 4, lapses at ₹5,000.00. A ₹1,000.00 webinar seat removed mid-webinar gets ₹1,000.00, after it ended nothing. An overturned ₹1,000.00 seat with ₹250.00 already refunded and a failed ₹100.00 refund is owed ₹750.00.

- **An admin correcting an upheld removal** refunds from the payment page first, then records the overturn. A lapse is a backstop when approval is slow: whichever refund lands first caps the other.
- **A second removal** of the same learner joins an undecided case (the 72 hours restart, one verdict covers both) or closes a decided one and opens a fresh case. A concurrent write answers 409 `REMOVAL_CONFLICT`.
- **A case refunds only the order its removal ended.** If the learner's order was re-minted after the removal, the old case cannot touch the new order (409 `PAYMENT_AFTER_REMOVAL`).

## 5. Moderation ban and account erasure

A ban cancels what the person booked and hosts, and refunds by what was delivered, **whoever was banned**:

| Booked                         | Refund                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------ |
| 1:1 not yet held               | The full amount                                                                      |
| Every live plan, placed or not | Every undelivered session; an ended one waits for its verdict                        |
| Class seat                     | Undelivered sessions. A host's cancelled class refunds each seat from its own ledger |
| Webinar seat                   | Only if the webinar has not ended                                                    |

An operator may add a goodwill refund by hand. Each engagement is written under its appointment lock, so a ban cannot interleave with a cancel; a run that runs out of budget reports what is left and can be run again.

An admin's erasure runs the same live-booking check as self-serve deletion (`liveBookingsForUser`), counting a paid seat until the event's last session ends, so a learner with a live plan is not scrubbed while it runs.

## 6. A payment dispute

A booking is **frozen** while one of its payments has a live dispute, or one lost with no deducted figure yet (`bookingIsFrozen`). Nothing stores the flag.

```mermaid
flowchart TD
  accTitle: A dispute freezes a booking until the verdict
  accDescr: A plan returns its future sessions, a one to one is locked, and a disputed group seat is refused at the door. A won verdict resumes, a lost one ends the plan or the seat.
  Q["Dispute opened"] --> K{"What was bought?"}
  K -->|"plan"| P["future sessions back to<br/>the plan, plan paused"]
  K -->|"1:1"| O["cancel, move and<br/>return refused"]
  K -->|"webinar or<br/>class seat"| S["seat refused at the<br/>room door"]
  P --> R{"Verdict, with<br/>its figure"}
  S --> R
  R -->|"for platform"| U["plan end moves out,<br/>seat admitted again"]
  R -->|"against"| X["plan ends now,<br/>seat released"]
```

| Booking    | While frozen                                                                                                                                                                                                                                            | Lost                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan       | An open move proposal closes at no cost to either cap; future and released sessions return to the plan with no strike; no door places one (409 `DISPUTE_ACTIVE`). A history row marks the pause (`PAYMENT_DISPUTE_PAUSED`) and both sides are told once | The end is set to the verdict time, free extra sessions ahead end, and the plan-end pass refunds only what is undelivered                                            |
| 1:1        | Cancel, move and session return refused; the session is judged normally                                                                                                                                                                                 | What a loss reverses is on [chargebacks](../finance/30-refunds-disputes/02-chargebacks.md#what-a-loss-reverses)                                                      |
| Group seat | Only the disputing seat is refused at the door. The host can still cancel or re-time the event                                                                                                                                                          | The seat is `CANCELLED` (`payment_dispute_lost`), its learner is told, its place opens to the waiting list and what is undelivered, less what the bank took, is owed |

A verdict for the platform moves the plan end by the time it was paused, only if it was paused, and only when no other live dispute holds it. A late freeze (a redelivery or the poll) pauses from then, so the extension counts from then. A partly lost dispute follows the lost rule, netting what the bank took. A verdict with no figure books nothing and leaves the booking frozen. What the dispute does to money, evidence and deadlines is [chargebacks](../finance/30-refunds-disputes/02-chargebacks.md#the-booking-follows-the-money).

### When a class pays its expert

**A class pays for each session held, 7 days after it** (plus 3 days for a new expert). A session that was not held pays nothing until its make-up is held.

At capture each payee, a paid co-host included, gets one earning row per session the seat was sold, with no date (`resolveClassSeatTranches`). Each session confirmed held dates one more row of every seat that bought it (`dateClassSeatPay`, in the transaction of the verdict, the staff ruling or the incident). A ruling that it was not held takes the date away, and [released pay back](../finance/40-payouts/02-earnings-lifecycle.md#pending-and-the-hold-window) until the bank has it. Rows count held sessions, so row 3 is the seat's third held session, not session number 3. A seat that left keeps its rows for the sessions it had, and one of those ruled not held later takes its pay back the same way. The learner is refunded that session once the verdict is [final](./30-pay-for-a-session-not-held.md#a-learner-who-left).

| Then                                            | The expert's rows                                                                              |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| A session's share is refunded                   | The last undated rows are reversed first; each payee bears only their own share                |
| The seat ends (leave, removal, ban, class over) | What the refund leaves is dated 7 days from the release job's next run (`dateEndedClassSeats`) |
| A session waits for a person                    | Nothing on the class is released until it is decided                                           |
| The host organisation's share                   | One row, released after the whole class; for a learner who left, on its own date               |
| Extra sessions                                  | Pay nothing                                                                                    |

**Example.** Priya pays for 12 sessions and Hannah's share is ₹10,000.00. After 4 sessions, 4 rows of about ₹833.33 are dated. Priya leaves and the other 8 are refunded: Hannah keeps the 4.

A seat sold before this rule is split at the next verdict on its class (`convertWholeSeats`). It stays one row, paid 24 hours after the last session, when its earning is on hold, released, partly refunded or owed back, or when all its sessions were already held. The class's `class-pay-per-session:` system event counts both.

**Decided** 28 December 2026 by the owner: one rule for every class, so a class sold with only its first weeks dated can never pay for sessions not held.

## 7. Decisions

### Why one ladder for a class, before and after it starts

**Decided** 25 November 2026 by the owner. **Enforced by** `planSelfLeave()`. A learner inside the old window got nothing before session 1 and a ladder after it, so leaving an hour after the start paid ₹7,000.00 where five hours before paid ₹0. The window stays for webinars, which are one call. A host's own refund policy on classes was rejected: a buyer could not know it at purchase.

### Why a removal is not paid for until support decides

**Decided** 15 November 2026 by the owner. A host removes; the host must not also set the money, and a disruptive attendee should not be refunded in full by the person they disrupted.

| Considered                      | Why not                                                                   |
| ------------------------------- | ------------------------------------------------------------------------- |
| Refund on removal               | The host could not be disrupted without paying                            |
| Call Stream before the commit   | A Stream failure would roll back a valid removal                          |
| Kick without a block            | The attendee could rejoin a room that still lists them                    |
| A removal table                 | A second copy of what the case already records                            |
| On lapse, refund the whole seat | The host would lose pay for sessions taught because support missed a date |

### Why a ban refunds what was not delivered

**Decided** 25 November 2026. Refunding a banned learner in full gave away delivered sessions, so a learner who behaved badly enough to be banned got them free.

### Why one seat's dispute never blocks a class

**Decided** 25 November 2026. A class is one booking carrying every seat's payment, so refusing its cancel over one dispute blocked the host and staff for every other seat. The refusal applies to 1:1 bookings only.

### Why the expert bears a lost dispute, delivered sessions included

**Decided** 25 November 2026 by the owner. **Enforced by** `settleLostDispute()`. If the platform absorbed the loss for delivered sessions, a learner and an expert acting together could charge back and keep the payout, and the platform would pay twice. Absorbing it for sessions with confirmed attendance was rejected for the same reason.

## Where in code

- `lib/booking/seat-leave.ts`, `seat-leave-quote.ts`, `seat-leave-cutoff.ts`, `retime-leave.ts`, `moved-session-share.ts`
- `lib/booking/conduct-removal.ts`, `org-seat-removal.ts`, `seat-removal-lift.ts`, `lib/support/conduct-removal-case.ts`
- `lib/booking/class-series.ts`, `class-sessions.ts`, `dispute-freeze.ts`, `lib/payments/dispute-guard.ts`
- `lib/moderation/cancel-user-engagements.ts`, `lib/compliance/erasure/scrub-user.ts`
- `lib/api/participants/group-participants-route.ts`, `app/api/participants/`
- Tests: `__tests__/db/booking/class-leave-ladder.db.test.ts`, `conduct-removal.db.test.ts`, `__tests__/payments/seat-share-returned-session.test.ts`

## Deprecated & Superseded Approaches

- A class leave refused inside a host's window before the first session, and a ladder after it.
- A kick or block from the video SDK, which left no record and no refund rule.
- A lapse that refunded the whole seat, and a ban that refunded delivered sessions.
- One seat's dispute blocking a class cancel.
