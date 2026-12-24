# 06-a · Classes: the editor, the start-date series and drafts

**Needs:** F-AV2 (H2), F-AV3 (H3), F-AV4 (H4), F-PL2 classes (a published 2/week × 60 min class about 10 days out, capacity 5, and a DRAFT with no start). Preview OK (no money).
**Personas:** H2 (IST) host; H3 (America/New_York) for the DST series; H4 (Asia/Kathmandu); B2 (Europe/London) and B3 (America/Los_Angeles) to read the public page; OH for the org catalog door.
**Docs under test:** decision 4 and 7 of `docs/decisions/2026-11-09-scheduling-surfaces-and-feasibility.md`; `lib/booking/class-pattern.ts` (`seriesStartsFrom`, `projectPattern`); `app/api/bookings/classes/crud-with-plan/route.ts`; `schemas/plans.ts` (`ClassPlanSchema`); `docs/booking/16-recurring-events-journey.md` §2b and §3b-i.

The class editor is `/dashboard/expert/[cid]/offerings/class/new` (or `…/class/[planId]/edit`), reached from Sell → Group programs → Classes. "Pricing & cadence" holds Price, Duration (months), Sessions per week, Session duration (hours) ("Hours per session, in 30-minute steps, up to 4."), Max participants and the waitlist. "Sessions" ("You set the session times after saving, on the next screen. Learners can enrol once every session has a time.") has no calendar; it holds **Let learners join until session N** and **Share past recordings with members who join late**. An organisation's form (Catalog → New class) is the same, without a draft.

**Series rule (code):** total sessions N = sessions a week × months × 4. The editor asks for no date: a save opens Manage timings, where the weekly pattern sets the times (CL-13 on). The class POST still takes a `startDate` from other callers: from its weekday and time, read in the host's profile zone, `seriesStartsFrom` lays out a weekly pattern: 2 a week → day 0 and day 0 + 3; 3 a week → every other day; then N starts on the host's wall clock. A start that isn't on the UTC half hour is **skipped**, not moved.

Zone line: Mon 18:00 IST = 12:30Z = 12:30 London = 04:30 Los Angeles = 07:30 New York.

After every save: R-02 for the host, R-03 for the class appointment, R-05.

## CL-01 — Create a class in two steps: save, then set its times

**Why it matters:** the editor has no calendar. A host must be able to finish the class first and set its times second, or later.

**Steps:**

1. As H2, new class `qa-CL-01`: ₹1,000, Duration 1 month, Sessions per week 2, Session duration 1, Max participants 5, one curriculum item, a topic. Look for any date or time field. **Publish**.
2. Read the toast and where you land. As B2 (signed in) and as a guest, open the public class page.
3. As H2, on Manage timings press **Do this later**.
4. From the class's Offerings card and from its Appointments row, press **Set times**. Set Monday and Thursday 18:00 with the first possible day next Monday, and schedule 8 sessions.
5. As B2 and B3, reload the public class page.

**Expect:**

- Step 1: no date field anywhere in the editor. `POST /api/bookings/classes/crud-with-plan` carries no `startDate` → 2xx. DB: `Class.status = SCHEDULED`, one wrapper `Appointment` (`appointmentType = CLASS`) with no occurrence.
- Step 2: "Class published. Learners see it with dates to be announced. They can enrol once every session has a time." The page is Manage timings with a "Do this later" bar. The public page says "Dates to be announced", offers **Notify me when dates are set** (the guest: "Sign in to be told the dates") and has no way to pay.
- Step 3: the Classes list.
- Step 4: both lead to the same Manage timings page, without the "Do this later" bar.
- Step 5: 8 occurrences, Mondays and Thursdays 18:00 IST (12:30Z), ordinals 1–8, `isTentative = false`. A batch card "Starts Mon <date> · …", seats 5, **Enrol in this batch**. B2 sees 12:30 London; B3 sees 04:30 Los Angeles.

**Cross-check:** send a checkout request for the class by hand before step 4: 409 `CLASS_NOT_SCHEDULED`, nothing charged.

**Probe further:** edit the title of `qa-CL-01` after step 4 and save: its sessions keep their ids and times, and the save returns to the list.

## CL-02 — Placing the last session tells everyone waiting, once

**Steps:**

1. As H2, publish `qa-CL-02` (2/week, 1 month) and press **Do this later**. As B2 and B3, press **Notify me when dates are set**. Read "My alerts" on B2's appointments page.
2. As H2, schedule only some of the sessions (calendar view, **Schedule <k> now**). Read B2's bell and inbox.
3. Schedule the rest.
4. Plan the whole class again at other times.

**Expect:**

- Step 1: rows in `AppointmentWaitlist` with status `WAITING`. My alerts: "Dates to be announced · We'll tell you when they are set", no booking button. The hourly stale-request sweep leaves these rows alone.
- Step 2: the public page still says the dates are to come and takes new waiters; nobody is told.
- Step 3: one bell "The dates are set" and one email "The dates are set for …" each, linking to checkout; the rows read `NOTIFIED`.
- Step 4: no second notice.

**Also:** with **Take a waitlist when sold out** off, repeat steps 1 and 3: the button is still there, saving the class again keeps everyone waiting, and they are told once.

## CL-03 — A start date in the past or off the half hour

**Why it matters:** the class POST refuses, before any write, a `startDate` that is off the UTC half-hour grid, less than an hour ahead, or unable to place every session (400 `EVENT_TIME_INVALID`).

**Steps (via `evaluate_script`, copying the `qa-CL-01` body):**

1. `startDate` = yesterday 18:00 IST (as ISO).
2. `startDate` = next Monday 18:10 IST.
3. `startDate` = next Monday 18:00 IST, `sessionsPerWeek: 2.5`.
4. `sessionDurationInHours: 0.75`.
5. `sessionsPerWeek: 0`.

**Expect:**

- 3–5 → 400 "Invalid input" with the cadence messages ("Sessions per week must be a whole number", "Session duration must be in 30-minute increments", "At least one session per week is required"). Never 500.
- 1 → 400 `EVENT_TIME_INVALID`, "Pick a start time at least 1 hour from now." Nothing is written. If the route creates a SCHEDULED class with sessions in the past, report **BUG** (P1).
- 2 → 400 `EVENT_TIME_INVALID`, "Pick a start time on the hour or half hour." Nothing is written. A published class with no sessions is **BUG** (P1).
- Also send a start that is valid but cannot place every session (for example a start whose series includes a wall time the clocks skip, so one session falls off the grid): 400 `EVENT_TIME_INVALID`, "That start can't place all N sessions. Pick a different day or time."

**Probe further:** the editor sends no start, so these refusals are reachable only by a hand-made request.

## CL-04 — A daylight-saving change keeps the wall time

**Why it matters:** a New York class at 18:00 must stay at 18:00 after the clocks change.

**Setup:** H3 profile `America/New_York`.

**Steps:**

1. As H3, new class `qa-CL-04`: 2/week, 1 month, 60 min; on Manage timings, Monday and Thursday 18:00 from Monday 1 March 2027.
2. Read all 8 occurrences.

**Expect:** Mondays and Thursdays 18:00 New York: up to Thursday 11 March at 23:00Z; from Monday 15 March (after the 14 March change) at 22:00Z. Never 17:00 or 19:00 local.

**Cross-check:** B2 (London) sees 23:00 GMT before 14 March and 22:00 GMT after (London changes on 28 March, outside this series). H2's view (IST) shifts by an hour too: 04:30 IST → 03:30 IST.

**Probe further:** deep DST matrices (southern hemisphere, Kathmandu) are 10's. Note only whether any surface labels the change.

## CL-05 — Kathmandu host: the class start works on the half hour UTC

**Steps:**

1. As H4 (Asia/Kathmandu; browser in Kathmandu if you can emulate it), new class `qa-CL-05`: 2/week, 1 month, 60 min. On Manage timings, read the times a pattern row lists between 09:00 and 12:00; pick Monday and Thursday 10:15. Schedule.
2. Via `evaluate_script`, send the class POST with a first session at 10:00 local (04:15Z).

**Expect:** step 1 lists only :15 and :45 starts (10:00 is not offered); 8 sessions at 04:30Z (10:15 local), matching the pick. Step 2 answers 400 `EVENT_TIME_INVALID` (see CL-03).

**Probe further:** does anything tell a Kathmandu host why their starts sit at :15 and :45? The pattern scheduler offers only those too (CL-17).

## CL-06 — Totals follow sessions a week × months × 4

**Steps:**

1. As H2, create classes via the editor: 1/week × 1 month; 3/week × 2 months; 2/week × 1.5 months (type 1.5 in Duration if the field allows it).
2. Read `totalSessions` for each and the public "sessions" figure.

**Expect:** 4, 24, and 12 (if 1.5 is accepted). The field says "Whole months, from 1 to 24." while the schema accepts 1.5: report the mismatch (**COPY** or **BUG**, P3) whichever way it goes.

**Probe further:** does the public page say "1 month · 8 sessions" style text? Does it say "per month" anywhere for a whole-class price? (It must not; the price is for the batch.)

## CL-07 — The late-join cutoff is bounded by N

**Steps:**

1. In `qa-CL-01`'s editor, set **Let learners join until session N** to 3. Save.
2. Set it to 9 (N = 8). Save.
3. Set it to 0.

**Expect:** 3 → saved (`ClassPlan.lateJoinUntilSession = 3`). 9 → refused (the route caps at `totalSessions`; record the copy). 0 → "Choose session 1 or later".

**Probe further:** the description "Leave empty to close enrolment when session 1 starts. A late joiner pays only for the sessions left." — does the public page explain late join to buyers (CL-31)?

## CL-08 — A draft class with no times

**Steps:**

1. Open F-PL2's DRAFT class (or create `qa-CL-08` and save it as a draft, then **Do this later**).
2. As B2, look for it on H2's page and open its URL.
3. As H2, open Offerings and Appointments.

**Expect:**

- DB: `Class.status = DRAFT`, no occurrences.
- B2: not listed; the URL is hidden.
- H2: Offerings card "Not scheduled yet · **Set times**" → `/dashboard/expert/[cid]/appointments/unscheduled-class-<id>/timings`; Appointments primary action **Set times**.

**Probe further:** Home shows nothing for an unscheduled class (the ADR lists that item as planned). Report **MISSED-OPPORTUNITY** if a draft sits unnoticed.

**A draft with a date holds its times:**

- Set the draft's times on Manage timings at a free time: every session is stored with `isTentative = false`, and H2's grid reads "Draft class" on each.
- Plan a second draft class over the first one's times, then one over a sold booking: both are refused and name the time, and the draft keeps no session.
- With an accepted co-host, move the draft to a time the co-host is booked, then to one outside their published hours: each is refused and names them, and the draft keeps its old sessions.
- Plan the draft again at a free time: the sessions follow, and `Appointment.id` never changes.
- Let a draft's session time pass: no reminder, no-show, `UNVERIFIED` or `COMPLETED` is written for it.
- Delete the draft: its times read Open again.

## CL-09 — Publishing a draft without times is allowed, selling it is not

**Steps:**

1. As H2, publish `qa-CL-08` with no times.
2. As B2, open its page and send a checkout request for it by hand.
3. Via `evaluate_script`, PATCH a **webinar** draft without a time with `status: "SCHEDULED"`.

**Expect:** step 1 → published, with a wrapper `Appointment` and no occurrence. Step 2 → "Dates to be announced", **Notify me when dates are set**, and 409 `CLASS_NOT_SCHEDULED`. Step 3 → 400 `EVENT_TIME_INVALID`, "Set a time for this webinar before you publish it."; still DRAFT.

## CL-10 — Changing a published class's times before anyone buys

**Steps:**

1. As H2, open `qa-CL-01` → **Set times** and set Wednesday and Saturday 19:00 from the following Wednesday. Schedule.
2. Read the occurrences.

**Expect:** 8 sessions on Wednesdays and Saturdays 19:00 IST (13:30Z), the old rows replaced, the same `Appointment.id`. R-05 zero rows.

## CL-11 — Status changes only through the cancel door

**Steps:** `PUT /api/bookings/classes/[classId]` with `{ "status": "CANCELLED" }`, then `{ "status": "COMPLETED" }`.

**Expect:** 409 `USE_CANCEL_ROUTE`, "Cancel a class through its cancel action, not an update." No change.

## CL-12 — An organisation's class keeps what the form asks for

**Steps:**

1. As OH, Catalog → pick OX → New class: 2 sessions a week, 1 hour, 1 month, two curriculum items with session outcomes, support level Priority. The form asks for no date. Publish. On the next screen set a weekly pattern OX has free and save.
2. In the Catalog, use **Set times** on a class nobody has bought. Try a time outside OX's published hours, on a wide screen and at 390×844.
3. As OH, `POST /api/bookings/classes/crud-with-plan` with `organizationId` = LearnPro, OX as expert, `sessionsPerWeek: 2.5` and `sessionDurationInHours: 0.75`.

**Expect:** 1 → `ClassPlan.totalSessions = 8`; a `Class` row `SCHEDULED` with no session until the pattern is saved, then 8 on OX's calendar and `schedulingTimezone` = OX's zone; the curriculum, outcomes and support level on the public page. 2 → no time outside OX's hours is offered, and a pattern with one can't be saved. A sold class has no **Set times** in the Catalog; its page URL points to **Move**. 3 → 400 (cadence schema).
