# 06-c · Classes: enrolling, late join, capacity and leaving before the class starts

**Needs:** `qa-CL-01` (H2, 2/week × 1 month × 60 min, 8 sessions, ₹1,000, capacity 5, `lateJoinUntilSession = 3` from CL-07) with sessions starting more than 24 h away; F-PL2's class. **[local]** for paid seats; owner-approved clock shifts for the late-join cases.
**Personas:** H2 (IST) host; B1 (IST), B2 (Europe/London), B3 (America/Los_Angeles), B4 (IST), DR (Australia/Sydney) buyers.
**Docs under test:** `docs/booking/16-recurring-events-journey.md` §3b-i (batches and late join); `lib/payments/checkout/handlers/class.ts`; `lib/booking/class-enrolment.ts` (`classEnrolmentFrom`, `sessionsBoughtLabel`); `lib/booking/seat-leave.ts`; `components/booking/CancellationPolicyNote.tsx`.

A seat is one `AppointmentParticipant` (`role = LEARNER`) on the class's single wrapper appointment, covering every session. `sessionsPurchased` records how many sessions the seat paid for (N for an on-time buyer, fewer for a late joiner). Seat-leave before any session is delivered follows the window rule: full refund outside the plan's free-cancellation window (default 24 h before the **next** session), refused inside it (409 `REFUND_WINDOW_CLOSED`). Once the class is under way a leave refunds by the class quote (06-f, CL-63).

**Run order inside this file:** CL-27 → CL-30, then CL-34 → CL-37, then CL-31 → CL-33 last (they shift `qa-CL-01`'s first sessions into the past, after which the class is under way and the leave rule changes).

## CL-27 — Enrol on time [local]

**Steps:**

1. As B2 (London), open H2's page → Classes → `qa-CL-01`'s batch card. Read it (start label, weekday pattern, seats left, free-cancellation line).
2. **Enrol in this batch** → checkout. Read the price, the sessions, the dates in London time, the cancellation note.
3. Pay (mock).
4. As H2, open the class's Participants.

**Expect:**

- Card: "Starts Mon <date> · Mondays…" or "Varies" (two weekdays; record), "5 seats left" style count, the free-cancellation line.
- The registration card is the first thing under the title, on a laptop and at 390×844: date in B2's zone, price, "8 sessions · 5 seats left", "See all dates" (jumps to the schedule), one button for the same batch. Record whether the button is visible without scrolling at 1366×768.
- Checkout: price ₹1,000 for all 8 sessions; note "Cancel at least 24 hours before it starts and the seat is refunded in full. Inside that window the seat cannot be refunded."
- DB: B2 `LEARNER` participant `CONFIRMED` (after capture), `sessionsPurchased = 8`; R-04 `Payment` `SUCCEEDED` ₹1,000 (+ tax), earnings for H2 with the class hold (24 h after each session or per the money rules; 08 checks).
- B2's Appointments lists the class with 8 sessions in London time (Mon 12:30, Thu 12:30… per CL-01's times).

**Cross-check:** H2's Participants and Offerings seats (1/5); B2's Payments; bells and outbox.

**Probe further:** does B2 see all 8 dates before paying? Which date does "Starts" use: the first session in B2's zone or H2's?

## CL-28 — Cross-zone buyers see their own calendar dates

**Steps:** as B3 (LA) and DR (Sydney), buy seats on `qa-CL-01` [local]. Compare their session lists with H2's.

**Expect:** Mon 18:00 IST = Mon 04:30 LA = Mon 23:30 Sydney; Thu 18:00 IST = Thu 04:30 LA. Each list shows the viewer's zone; no list shows IST to a non-IST buyer.

**Probe further:** the batch card says "Mondays" (host weekday). For a buyer in a zone where the session falls on another calendar day, is "Mondays" still right? (Try a Tue 07:00 IST session: Monday 17:30 in LA.)

## CL-29 — Enrolling twice; an expert or co-host can't enrol

**Steps:**

1. As B2, enrol in `qa-CL-01` again.
2. As H2, open checkout for `qa-CL-01` and submit.

**Expect:** 1 → 409 `ALREADY_REGISTERED`, "You are already enrolled in this class". 2 → 409 `SELF_BOOKING`, "You cannot book your own plan."

## CL-30 — Capacity and the waitlist (basics)

**Setup:** set `qa-CL-01`'s Max participants to the current seat count (e.g. 3 after CL-27/28).

**Steps:**

1. As B4, open the batch card and checkout.
2. Join the waitlist (if offered).
3. Set Max participants to 2 (below 3 seated).

**Expect:**

- 1 → "Sold out" state; checkout → 409 `EVENT_FULL` ("Class is full").
- 2 → an `AppointmentWaitlist` row (rules as WE-22).
- 3 → 400 "Cannot set capacity to 2 — 3 people are already registered. Remove participants first."

**Probe further:** races on the last seat are 09's; waitlist notices as WE-23.

## CL-31 — Late join pays only for the sessions left [local]

**Why it matters:** decision #1819: a late joiner pays floor(price × remaining ÷ N) and their seat records that count.

**Setup:** `qa-CL-01` with `lateJoinUntilSession = 3`. Owner-approved: shift sessions 1 and 2 into the past (keep them on the half hour; mark them `COMPLETED`), so session 3 is next and in the future.

**Steps:**

1. As B4, open the batch card and checkout. Read the price and the sessions line.
2. Pay.

**Expect:**

- Price: ⌊100000 × 6 ÷ 8⌋ = 75000 paise = ₹750 (+ tax). A sessions line "Sessions 3–8 of 8".
- DB: B4's seat `sessionsPurchased = 6`; `Payment.amount` matches.
- B4's session list shows sessions 3–8 only (record whether 1–2 appear as "before you joined").

**Probe further:**

- Does the public page explain late join before checkout (the editor's "A late joiner pays only for the sessions left.")?
- Set `lateJoinUntilSession = 4` so the batch stays open, then shift session 3 into the past while B4's checkout page is open (it shows "Sessions 3–8 of 8") and pay: 409 `CLASS_PRICE_CHANGED`, "The sessions on offer for this batch changed while you were checking out. Please check the sessions and the price, then confirm again. You have not been charged." No seat, no `Payment` row and no gateway order exist for B4. The page reads the plan again without a reload: the details show "Sessions 4–8 of 8", the price drops to ₹625 (+ tax), and a notice says "The sessions on offer changed. Check the sessions and the price, then confirm again. You have not been charged." Pay again: the seat stores `sessionsSold = [4,5,6,7,8]`. With the cutoff left at 3 the same shift closes enrolment instead (CL-32).
- Same count, different sessions (hand-set, cutoff 4): swap one sold session number for another while the page is open, for example a voided session's verdict confirmed against the host, so its miss becomes owed and is sold again, while the next session starts. The count and the total are unchanged, and checkout still answers 409 `CLASS_PRICE_CHANGED`; the seat is sold only after the page shows the new numbers.
- A make-up alone does not refuse: place the make-up of a missed session the page already showed as sold, then pay. The seat is sold with the same numbers.
- A clash with a session already held does not refuse: give another learner a live booking over session 1's past time and nothing else, then buy. The seat is sold (sessions 3–8). Give a third learner a live booking over session 5's time: the page names session 5 and the learner's own booking before they confirm, and says nothing about session 1. Confirming anyway refuses with "You already have a session booked during this time." and no seat, `Payment` row or charge exists.
- Shift session 3 so it is under way (started, not ended) with the cutoff at 4, and give a learner a live booking over it only: the seat is sold (sessions 4–8), because session 3 is not one of them. Being charged and then refunded is a **BUG** (P1).
- With session 5 missed and settled, so the sold numbers have a gap, checkout names them: "Sessions 4 and 6–8 of 8", and Includes reads "4 of the class's 8 sessions". A count with only a first number is a **BUG**.
- After buying, B4's bookings list and booking page count only the sessions bought ("0 of 6"), and a make-up placed later adds none.
- Set one batch's own limit to 1 on a 30-seat plan: checkout for it shows 1, and the class page reads "1 to 30 by batch" while another batch keeps 30.
- Repeat an unclashing purchase on a 32-session batch: it completes without a 503 `DATABASE_BUSY`.

## CL-32 — Enrolment closes after the cutoff

**Setup:** continue CL-31: shift session 3 into the past too (next is session 4; cutoff is 3).

**Steps:** as DR (or any buyer without a seat), open the batch and try to enrol; then try the waitlist.

**Expect:** checkout → 409 `ENROLMENT_CLOSED`, "Enrolment for this batch has closed. Please choose a batch that has not started yet." Waitlist join → the same code. The card shows the batch as running/closed (record), and "Past batches" collapse finished ones.

**Probe further:** "choose a batch that has not started yet" — is there one? If the plan has a single batch, the advice leads nowhere. **MISSED-OPPORTUNITY**.

## CL-33 — Late joiners and past recordings

**Setup:** `qa-CL-01` with recording on, session 1 recorded (if you can produce a recording; else mark BLOCKED). B4 late-joined (CL-31).

**Steps:**

1. With **Share past recordings with members who join late** off, as B4 open the class recordings.
2. Turn it on (H2's editor). Reload as B4.

**Expect:** off → B4 sees no recording from sessions 1–2; on → B4 sees them. On-time buyers always see them.

**Probe further:** does B4 see recordings of **other batches** of the same plan? (They must not.)

## CL-34 — A class that isn't fully scheduled can't be bought

**Setup:** `qa-CL-22` (partially scheduled, CL-22).

**Steps:** as B1, open its batch and checkout.

**Expect:** refused: "This class is not fully scheduled yet (<k> of 12 sessions). Enrollment opens once all sessions are scheduled." Record the HTTP status and code; a 500 is **ERROR-HANDLING** (P2).

**Probe further:** does the public page show the class as bookable while checkout refuses? **INCONSISTENCY** if so.

## CL-35 — Leave before the class starts, outside the window [local]

**Steps:**

1. As B3, open `qa-CL-01` (first session more than 24 h away, nothing delivered). Open the leave dialog; read it.
2. Leave.

**Expect:**

- Dialog: title "Leave class?" (record), a line quoting the full refund, "Stay enrolled".
- DB: seat released/`REFUNDED`; `Refund` = full seat amount under `seat-leave:<participantId>`; seats left +1; waitlisted users notified.

**Cross-check:** B3's Payments; H2's Participants and Earnings.

## CL-36 — Inside the window before the first session: can't leave

**Setup:** owner-approved: shift `qa-CL-01`'s first upcoming session to 10 h from now (no session delivered yet for this test: use a fresh class `qa-CL-36` with B1 seated if CL-31 already completed sessions).

**Steps:** as the buyer, try to leave.

**Expect:** 409 `REFUND_WINDOW_CLOSED`, "Free cancellation ended 24 h before the start — this seat can no longer be refunded." The seat stays. The note says "The free-cancellation window for this class closed; a cancellation now refunds nothing on this seat."

**Probe further:** the note implies a ₹0 cancel; the server refuses the cancel. **INCONSISTENCY** (P2), same as WE-47.

## CL-37 — A longer host window and its snapshot on the seat

**Steps:**

1. As H2, create `qa-CL-37` via `evaluate_script` with `refundWindowHours: 72` (the editor has no field). Buy a seat as B4 [local].
2. Owner-approved: set the plan's `refundWindowHours` to 24 afterwards (simulating a later edit), and shift the first session to 48 h away.
3. As B4, try to leave.

**Expect:** the seat keeps the window it was sold under (72 h), so the leave is refused ("Free cancellation ended 72 h before the start…"). Record whether the checkout note showed "3 days".

**Probe further:** the editor offers no window control for classes or webinars. Note it once (see WE-48).
