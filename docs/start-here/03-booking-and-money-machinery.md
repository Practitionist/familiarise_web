---
title: The Booking & Money Machinery — Worked Examples
type: tutorial
band: index
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# The Booking & Money Machinery — Worked Examples

This page follows real bookings from the first click to the last journal line, using people from the seed data. The rules behind them are in [the booking design](./01-booking-system-hld.md) and [the money design](./02-money-system-hld.md). There is one checkout (`handleCheckout`), one writer that confirms a captured booking (`handlePaymentSuccess`) and one journal (`postLedgerTxn`). Consumer and organisation sales differ only in which `PaymentLeg` rows fund the payment and whether a host organisation takes a share.

## 1. The cast and the assumptions

The names are the default small seed's (`prisma/seedFiles/`).

| Person                                     | Who they are in the seed                                             |
| ------------------------------------------ | -------------------------------------------------------------------- |
| Charlotte Brown, Daniel Brown, David Brown | Learners with no organisation                                        |
| Grace Anderson, Hannah Anderson            | Independent experts                                                  |
| Aarav Anderson                             | An expert at LearnPro Academy, a hosting organisation, paid directly |
| Andrew Anderson                            | A salaried expert at IIT Madras                                      |
| Priya Brown                                | The admin (seeded only with `SEED_WITH_STAFF=true`)                  |

The examples assume the following. The platform is GST-registered, so 18 % is added. There is no approved fee schedule, so the platform fee is the 20 % fallback. Grace and Hannah are established experts, so no extra hold applies. Live payouts are on. Plan prices are illustrative, because the seed draws them at random. All times are IST in 2026.

## 2. Worked examples

### Example 1 — An instant consultation, from checkout to payout

Charlotte books a one-hour consultation with Grace at ₹2,000.00 (200,000 paise). With GST the card is charged ₹2,360.00 (236,000 paise).

| When                      | What happens                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mon 19 Oct 10:00          | Charlotte picks Tue 20 Oct 16:00 to 17:00. Checkout takes its Redis locks, creates the Razorpay order and commits the `Appointment`, a tentative `AppointmentOccurrence`, the two participants (hers `HELD`), a `PENDING` `Payment` that expires at 10:30 and one `CARD` leg.                                                                                |
| Mon 19 Oct 10:02          | The capture arrives. `handlePaymentSuccess` moves the payment to `SUCCEEDED`, confirms the occurrence (the overlap constraint is checked at commit) and the participant, approves the consultation, writes Grace's earning `PENDING` and posts `booking:<paymentId>`. The hold runs to the later of capture and session end plus 48 hours: Thu 22 Oct 17:00. |
| Tue 20 Oct 16:00 to 17:00 | The session runs. Stream webhooks record who was in the room.                                                                                                                                                                                                                                                                                                |
| Tue 20 Oct 23:15          | `auto-complete-appointments` judges the session as held and completes it. Stream's attendance record is read only six hours after the room's last activity, which is why this is not 18:00.                                                                                                                                                                  |
| Thu 22 Oct 17:05          | `release-earnings` moves the earning to `READY`.                                                                                                                                                                                                                                                                                                             |
| Tue 27 Oct 01:35          | The weekly batch (Monday 20:00 UTC window) claims the earning, now `BATCHED`, and mints a payout `PENDING`, because the automatic approval limit starts at ₹0.00.                                                                                                                                                                                            |
| Tue 27 Oct 10:00          | Priya approves it.                                                                                                                                                                                                                                                                                                                                           |
| Tue 27 Oct 10:30          | `process-payouts` sends it. When RazorpayX reports `payout.processed`, the payout is `COMPLETED` and the earning `PAID`.                                                                                                                                                                                                                                     |

| Journal               | Debit                                  | Credit                                                                                                |
| --------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `booking:<paymentId>` | `GATEWAY_CLEARING` ₹2,360.00 (236,000) | `PLATFORM_FEE` ₹400.00 (40,000), `EXPERT_PAYABLE` ₹1,600.00 (160,000), `GST_PAYABLE` ₹360.00 (36,000) |
| `payout:<payoutId>`   | `EXPERT_PAYABLE` ₹1,600.00 (160,000)   | `CASH` ₹1,600.00 (160,000)                                                                            |

Razorpay's settlement later moves the money from `GATEWAY_CLEARING` to `CASH`. Grace's financial-year gross is far below ₹5,00,000.00, so no TDS is withheld; past that line, 0.1 % of the gross sale is ([TDS withholding](../finance/40-payouts/06-tds-withholding.md)).

### Example 2 — Request, approval, pay link

Daniel asks Hannah for a one-hour consultation at ₹3,000.00 (300,000 paise) on Thu 22 Oct at 16:00. Look for the point where money first moves, and for the lapse branch.

```mermaid
sequenceDiagram
  accTitle: Request, approval and pay link
  accDescr: The learner requests a time and no money moves. The expert approves, a pay link is made, and either a capture confirms the booking or the request lapses and a late capture is refunded.
  participant L as Learner
  participant A as App
  participant E as Expert
  participant R as Razorpay
  L->>A: request a time (no money)
  A->>E: request is PENDING
  E->>A: approve
  A->>R: create order (row written first)
  A-->>L: pay link
  alt paid in time
    L->>R: pay
    R->>A: capture
    A->>A: confirm the booking
  else window passes
    A->>A: lapse, free the time
    R-->>A: late capture, if any
    A->>R: refund in full
  end
```

1. **Wed 21 Oct 09:00.** `POST /api/scheduling/request-for-approval` creates a `PENDING` consultation with a tentative occurrence that already blocks the hour, and records the agreed price. The window must match the plan's length (400 `WINDOW_DURATION_MISMATCH`), and a repeated `Idempotency-Key` returns the first answer. An unanswered request expires after 48 hours.
2. **Wed 21 Oct 15:00.** Hannah approves. Only the host side may (the expert, their host organisation or platform staff; a learner gets 403 `ALLOCATE_FORBIDDEN`). Nobody has paid, so the request moves to `APPROVED_PENDING_PAYMENT` and the occurrence stays tentative.
3. **Right after the commit.** A `PENDING` payment with a `premint_<uuid>` intent and a `CARD` leg is written, then the Razorpay order is created and its id filled in by compare-and-set. The link costs ₹3,540.00 (354,000 paise), the agreed price plus GST, and is open until Thu 22 Oct 15:00, 24 hours later.
4. **Thu 22 Oct 10:12.** Daniel pays. The same writer confirms it, and the request is `APPROVED`. The journal is Dr `GATEWAY_CLEARING` ₹3,540.00 (354,000); Cr `PLATFORM_FEE` ₹600.00 (60,000), `EXPERT_PAYABLE` ₹2,400.00 (240,000), `GST_PAYABLE` ₹540.00 (54,000).
5. **If he had not paid**, the first `abandoned-payments` run after the deadline (Thu 22 Oct 15:05) would expire the request, free the time and expire the payment. A capture arriving later is refunded in full. See [approval payments](../finance/10-money-in/05-approval-payments.md).

### Example 3 — A mentorship: sessions, a return and a cancel

Daniel buys a two-week plan of two sessions a week from Hannah for ₹6,000.00 (600,000 paise), so the card is charged ₹7,080.00 (708,000 paise). One session is worth ₹1,770.00 (177,000 paise).

- **Mon 19 Oct 11:00.** A mentorship is always paid at checkout. The journal is Dr `GATEWAY_CLEARING` 708,000; Cr `PLATFORM_FEE` 120,000, `EXPERT_PAYABLE` 480,000, `GST_PAYABLE` 108,000. Hannah's earning is two tranches of ₹2,400.00 (240,000 paise), one per week, neither with a hold date yet. The first week must be placed within 48 hours, or the plan expires and is refunded in full.
- **Mon 19 Oct 14:00.** Hannah places sessions on Tue 20 and Thu 22 Oct at 18:00. An expert may place this week, or next week once this one is full, and never further ahead, so on Fri 23 Oct she places Tue 27 and Fri 30 Oct at 18:00.
- **Thu 29 Oct 19:00.** The first tranche's hold runs 168 hours from the end of session 2, and it is released on the next run although week two's sessions are still scheduled. A tranche is dated only once its own week is delivered.

**Returning a session.** On Mon 26 Oct 09:00 Daniel returns the Tue 27 Oct session, 33 hours away. At least 24 hours' notice is needed. The session is released, no money moves, the plan's return count goes to 1 of 2 and its end moves seven days, from Mon 2 Nov to Mon 9 Nov. Hannah places a replacement on Thu 29 Oct. With less than 24 hours' notice the return is refused (`RETURN_WINDOW_CLOSED`), and a missed session counts as delivered.

**Cancelling the plan instead.** On Tue 27 Oct 10:00, with two sessions delivered, the Tue 27 session is 8 hours away (50 % tier) and the Fri 30 one 80 hours away (100 %). `quoteBookingRefund` prices each session on its own tier: ₹885.00 (88,500 paise) plus ₹1,770.00 (177,000 paise), a refund of ₹2,655.00 (265,500 paise). Delivered sessions come back at nothing. The journal is Dr `PLATFORM_FEE` 45,000, `EXPERT_PAYABLE` 180,000, `GST_PAYABLE` 40,500; Cr `GATEWAY_CLEARING` 265,500. The ₹1,800.00 (180,000 paise) reversed from Hannah comes off the undated second tranche, which keeps ₹600.00 (60,000 paise).

### Example 4 — A webinar: a race, a lapsed seat and a re-buy

Grace hosts a five-seat webinar on Tue 20 Oct at ₹1,000.00, so a seat costs ₹1,180.00 (118,000 paise). Three seats are confirmed. A seat holds for 15 minutes.

1. **Mon 19 Oct 10:00.** Charlotte takes seat 4. Under the event's lock the seat is committed `HELD` with a `PENDING` payment that expires at 10:15, and the order is made after.
2. **10:10.** Daniel and David race for seat 5. Daniel commits first and holds it until 10:25. David's count finds five of five and he gets 409 `EVENT_FULL`. The lock makes the collision rare, and the Serializable recount is what holds the cap.
3. **10:15.** Charlotte has not paid. Her seat stops counting at once.
4. **10:20.** `abandoned-payments` expires only the payments whose own window has passed. Charlotte's row becomes `EXPIRED` and her seat `CANCELLED`; Daniel's is untouched.
5. **10:21.** Daniel pays and is confirmed.
6. **11:05.** Charlotte comes back. One buyer has one payment per booking, so her dead row is re-used with a new order, and the old order moves to an `EXPIRED` tombstone. If a capture of the old order lands late, it falls on the tombstone and is refunded in full.

### Example 5 — A class: leaving mid-series and a host-cancelled session

Hannah hosts an eight-session weekly class, and David's seat cost ₹9,440.00 (944,000 paise), so one session is worth ₹1,180.00 (118,000 paise).

**Leaving.** After three sessions are delivered, David leaves on Mon 2 Nov 08:00, ten hours before the fourth. Each of the five remaining sessions is priced at its own notice on the platform ladder: ₹590.00 (59,000 paise) for the next one and ₹1,180.00 each for the other four, a refund of ₹5,310.00 (531,000 paise), under the key `seat-leave:<participantId>:pay:<paymentId>`. After the host re-times the class (until the stated deadline), or once the exit right below applies, every undelivered session comes back in full. A webinar seat is different: it refunds in full outside the host's window (24 to 168 hours) and not at all inside it.

**A session the host cancels.** Suppose David stays. On Mon 2 Nov 10:00 Hannah cancels session 6. It is marked host-cancelled, which frees her time, and she has 14 days, until Mon 16 Nov 10:00, to place a make-up, with no money moving. If she does not, `settle-cancelled-sessions` refunds every seat one session (₹1,180.00) under `occ:<occurrence>:pay:<payment>`. David also gets the right to leave with every undelivered session refunded after three host misses inside any 30 days, or once misses reach the larger of three and 15 % of the sessions (three, for eight).

## 3. Refund tiers

Look for the refusal, which comes before any tier. Organisation-funded consultations and mentorships use the organisation's published ladder, frozen on the booking at checkout, when it has one; everything else, events included, uses the platform ladder drawn here. An organisation admin who cancels for the payer gets the notice tiers, as the learner would.

```mermaid
flowchart TD
  accTitle: Refund tier on a cancel
  accDescr: A cancel by the expert, an admin or a host operator refunds everything. A learner cancel is refused near or after the session, and otherwise refunds by notice.
  S["Cancel request"] --> E{"Cancelled by<br/>expert, admin or<br/>host operator?"}
  E -->|"yes"| F["100 %"]
  E -->|"no"| W{"Within 15 min<br/>of the start, running<br/>or delivered?"}
  W -->|"yes"| X["Refused"]
  W -->|"no"| N{"Notice"}
  N -->|"24 h or more"| F
  N -->|"2 to 24 h"| H["50 %"]
  N -->|"under 2 h"| Z["0 %"]
```

A multi-session plan is priced session by session, so one cancel can mix tiers, as in example 3. Referral-credit-funded bookings restore the credit whole or not at all.

### Example 6 — Cancelling at 23 hours after seeing a full refund

Daniel holds another ₹3,540.00 (354,000 paise) consultation with Hannah, on Fri 23 Oct at 16:00.

1. **Thu 22 Oct 15:50.** He opens the cancel dialog. The session is 24 hours 10 minutes away, so it shows ₹3,540.00.
2. **Thu 22 Oct 17:00.** He clicks Cancel. It is now 23 hours away. The route quotes again inside the cancel transaction, gets 50 % (₹1,770.00, 177,000 paise), and because the click carried `expectedRefundPaise` = 354,000 it answers 409 `REFUND_QUOTE_CHANGED` with nothing changed.
3. The dialog redraws at ₹1,770.00 and he confirms. The same transaction cancels the booking and stamps the refund as owed. The refund is sent after the commit, and if the process dies first, `retry-auto-refunds` sends it.
4. The payment stays `SUCCEEDED`, and the refund is its own row. The credit note covers only the refunded part: ₹1,500.00 (150,000 paise) plus ₹270.00 (27,000 paise) GST. The journal is Dr `PLATFORM_FEE` 30,000, `EXPERT_PAYABLE` 120,000, `GST_PAYABLE` 27,000; Cr `GATEWAY_CLEARING` 177,000, so Hannah keeps ₹1,200.00 and the platform absorbs the gateway fee.

### Example 7 — A reschedule proposal accepted

Hannah wants to move the Thu 22 Oct 16:00 session of example 2 to Fri 23 Oct 16:00.

1. **Tue 20 Oct 10:00.** She proposes the move, 54 hours ahead. The old session is marked as being moved and still blocks her calendar, and the earnings hold is pushed out while the proposal is open. An expert's proposal never confirms itself, because a learner being free is not consent to be moved. It lapses at the earlier of 24 hours before the session and 72 hours from now: Wed 21 Oct 16:00.
2. **Tue 20 Oct 18:30.** Daniel accepts. The times are re-validated by the allocator, and the move, the `ACCEPTED` proposal and the hold (Sun 25 Oct 17:00, 48 hours after the new end) commit together or not at all.
3. **The race.** An accept that reaches its commit after Wed 16:00 matches nothing, because the deadline is part of the write. It answers `PROPOSAL_EXPIRED` and the booking stays on Thursday. Under 24 hours' notice either side may propose, but the other must accept at least 15 minutes before the start.

### Example 8 — A hosted expert: one sale split three ways, then half refunded

Daniel buys Aarav's consultation at ₹8,000.00 (800,000 paise); with GST it is ₹9,440.00 (944,000 paise). This needs host organisations switched on (`ENABLE_HOST_ORGS`, off by default). LearnPro's rate card is 1,000 / 1,000 / 8,000 basis points for platform, organisation and expert.

| Journal                                    | Debit                                                                                                                                 | Credit                                                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `booking:<paymentId>`                      | `GATEWAY_CLEARING` ₹9,440.00 (944,000)                                                                                                | `PLATFORM_FEE` ₹800.00 (80,000), `ORG_PAYABLE` ₹800.00 (80,000), `EXPERT_PAYABLE` ₹6,400.00 (640,000), `GST_PAYABLE` ₹1,440.00 (144,000) |
| `refund:<refundId>`, cancelled 10 h before | `PLATFORM_FEE` ₹400.00 (40,000), `ORG_PAYABLE` ₹400.00 (40,000), `EXPERT_PAYABLE` ₹3,200.00 (320,000), `GST_PAYABLE` ₹720.00 (72,000) | `GATEWAY_CLEARING` ₹4,720.00 (472,000)                                                                                                   |

If the expert were salaried, as Andrew is at IIT Madras, the organisation would take the expert's share too: on a ₹10,000.00 sale (₹11,800.00 with GST) `PLATFORM_FEE` ₹1,000.00, `ORG_PAYABLE` ₹9,000.00 and no expert payable. With host organisations off there is no split, and the sale is settled like example 1.

## 4. Where the other cases are

| Case                                                     | Page                                                                                                                                                                                                              |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wallet, invoice and overage bookings, with journals      | [B2B worked examples](../finance/50-b2b/05-worked-examples.md)                                                                                                                                                    |
| A sponsor placing a mentorship after the expert approves | [org-funded checkout](../booking/17-org-funded-checkout.md)                                                                                                                                                       |
| Who may do what, by role and organisation type           | [authorization matrices](../authorization/01-authorization-matrices.md), [roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md)                                                        |
| Valid funding, programme and overage combinations        | [funding and programs](../enterprise/00-foundations/03-funding-and-programs.md)                                                                                                                                   |
| A sale split among collaborators                         | [revenue sharing](../collaborators/03-revenue-sharing.md)                                                                                                                                                         |
| Payout taxes, returned payouts and chargebacks           | [TDS withholding](../finance/40-payouts/06-tds-withholding.md), [chargebacks](../finance/30-refunds-disputes/02-chargebacks.md)                                                                                   |
| Offerings, trials, state machines and daylight saving    | [event types](../booking/02-event-types-and-validation.md), [trials](../booking/09-trials.md), [state machines](../booking/18-state-machines.md), [DST and time zones](../booking/19-dst-and-timezone-posture.md) |
| The tables behind all of it                              | [schema map](../prisma/00-schema-map.md)                                                                                                                                                                          |

## Where in code

- `lib/payments/checkout/`, `lib/payments/webhooks/handlers.ts`, `lib/payments/operations/approval-payment.ts`
- `lib/booking/entitlement.ts`, `session-return.ts`, `class-series.ts`, `reschedule-proposals.ts`
- `lib/payments/operations/cancellation-policy.ts`, `app/api/appointments/[appointmentId]/cancel/route.ts`
- `lib/payments/payouts/earnings-service.ts`, `scripts/earnings/release-earnings.ts`, `scripts/appointments/settle-cancelled-sessions.ts`

## Deprecated & Superseded Approaches

Delete anything that shows single-entry ledger tables with float percentages, a `SlotOfAppointment` table or `appointment.payments[0]` read as "the" payment, a mentorship requested before it is paid, a 30-minute webinar or class seat hold, a cleanup that expires every pending payment on a shared event, a cancel that quotes after the commit, a move committed before its proposal is closed, or a payout approved automatically because it is small.
