# 12-c · Sweeps: trials, completion, no-shows, reminders and class end

**Needs:** read [README.md](README.md) "How a sweep case runs". Fixtures from 03, 05, 06, 07. Joining a meeting room needs the video provider configured in the environment; where a case needs a real join and the room can't be joined, it's BLOCKED.
**Personas:** B1, B2, B3, H1, H2, ST.
**Docs under test:** `scripts/trials/expire-unpaid-trials.ts`, `scripts/appointments/auto-complete-appointments.ts`, `scripts/appointments/detect-expert-no-shows.ts`, `lib/booking/session-outcome-sweep.ts`, `lib/booking/misses.ts`, `docs/booking/09-trials.md`.

From code: `auto-complete-appointments` classifies each past `SCHEDULED` session 1 h after its end from meeting presence: nobody joined → `UNVERIFIED` (`NOBODY_JOINED`); host absent → `VOIDED` (`HOST_ABSENT`); unclear → `UNVERIFIED` (`INCONCLUSIVE`); delivered → `COMPLETED`. A paid `UNVERIFIED` session waits for ops ("needs human") and holds the earning; a free one completes. `detect-expert-no-shows` owns paid consultations the expert never joined, 120 minutes after the end (`NO_SHOW_GRACE_MINUTES`). Needs-human items alert at 72 h and escalate after 7 days, once per new id per day; no money moves until ops decides.

## SW-18 — An unpaid trial hold lapses: cancelled, tombstoned, pair freed `[sweep]`

**Why it matters:** TR-08 asserts the outcome; this case checks the edge, the repair pass and the re-run.

**How to run now:** not provable on a preview. Local run by the owner: `expire-unpaid-trials`. Database tier covers the rule: `__tests__/db/booking/trial-expiry-notice.db.test.ts`.

**Setup:** two paid-trial holds (TR-04 shape; B1 and B3 on H1's months plan). Owner-approved: B1's `Trial.paymentDueAt = now() - interval '1 minute'`; B3's `paymentDueAt = now() + interval '10 minutes'` (control). Read both trials, payments and occurrences in the same call.

**Steps:** NEEDS-OWNER-RUN `expire-unpaid-trials`; run again.

**Expect:** B1: `Trial` `AWAITING_PAYMENT → CANCELLED`; the held appointment tombstoned (`deletedAt` set; seats `CANCELLED`); the occurrence no longer blocks H1 (R-05 and H1's grid); B1 can request a trial with H1 again (pair freed). B3 untouched. Run 2: nothing new, no second notice. Also: a trial already `CANCELLED` whose appointment is not tombstoned is repaired by the bounded repair pass (if any such QA row exists, record that it's tombstoned after the run).

**Aftermath:** B1's trial page says the hold expired and offers to book again; H1's trial list shows it cancelled with the reason.

**Also check** a trial left without a time: a confirmed trial whose only session is `RESCHEDULED` after a declined move that could not restore it (`resolvedAt` 8 days back, owner-approved). The run ends it `CANCELLED`, refunds what was paid in full, tells both people once, and B1 can book a trial with H1 again. With `resolvedAt` 6 days back nothing changes. Database tier: `__tests__/db/booking/parked-trial.db.test.ts`.

**Probe further:** which deadline did the job use, `paymentDueAt` or `Payment.expiresAt` (MO-07)? If they differ, does the checkout page show the one the job uses?

## SW-19 — Retired: no paid trial waits on the expert

**Why it matters:** this case tested a 48-hour refund for a paid trial the expert never answered. A trial is now created directly as `SCHEDULED` or `AWAITING_PAYMENT`, so that state cannot exist.

**How to run now:** nothing to run anywhere. `expire-unpaid-trials` has no paid-trial refund arm, and `TrialStatus` has no `PENDING` (`docs/booking/09-trials.md`, Deprecated). Report the case as NOT RUN with that reason.

**Setup, steps and expected result:** none while the arm does not exist. The case keeps its number; write its steps again only if a paid trial can wait on the expert. The unpaid lapse is SW-18.

## SW-20 — Completion once Stream's record is read (room end + 6 hours), by what actually happened in the room `[sweep]`

**Why it matters:** completion drives feedback, earnings release and plan maths.

**How to run now:** not provable on a preview. Local run by the owner: `auto-complete-appointments`. Database tier covers the rule: `__tests__/db/stream/settle-attendance.db.test.ts`. Mocked suite covers the logic: `__tests__/booking-algorithm/session-outcome-sweep.test.ts`.

**Setup (owner-approved shifts for A and B only):** A and B ended 6 hours 10 minutes ago (move `startsAt`/`endsAt`, keep the half hour). The sweep reads Stream's record only six hours after the latest of the room end, the recorded end (`Meeting.endedAt`) and the last join (`Meeting.lastJoinedAt`), and it judges attendance against the booked window, so never shift a session whose call really ran:

- A: free consultation (S-09), nobody joined;
- B: paid consultation (S-08), nobody joined;
- C: paid consultation where both parties really joined the call during its own booked window (only if you ran the meeting for real; otherwise skip C). Do not move C's times: its Stream stays must fall inside its booked window. Run C once its real call ended more than six hours ago.

Control D: a paid session whose call ran and ended 3 hours ago.

**Steps:** NEEDS-OWNER-RUN `auto-complete-appointments`; run again.

**Expect:** A → `COMPLETED` (free, nothing to hold). B → `UNVERIFIED` with outcome `NOBODY_JOINED`, in the needs-human queue, earning held. C → `COMPLETED`, consultation `COMPLETED`, feedback prompts sent, once its call ended more than six hours ago and Stream's record is final. Six hours makes C eligible for a read, not certain to settle: if Stream's record is not final yet (a session missing from its stats, or counts that disagree), the sweep leaves C `SCHEDULED` and retries every 30 minutes, which is a deferral, not a failure. Before six hours C stays `SCHEDULED` too, which is correct. D untouched (its record is not read before six hours). Run 2: no change. History rows with reason `auto-complete`.

**Aftermath:** B1's view of B: does it say anything ("we're checking what happened")? H1's view? The Needs decision tab of Appointments (`/dashboard/staff/appointments?tab=needs-decision`) shows B with **Set outcome**.

## SW-20b — The expert misses a free trial, a paid trial and a webinar

**Docs under test:** `docs/booking/26-session-outcomes.md`.

**Setup (owner-approved clock shifts):** a free trial and a paid trial of B1 with H2, and a webinar of H2 with B1 and B2 seated. Only the learners join each room, and each stays past the end.

**Steps:** run the outcome sweep. Then shift each verdict 49 hours back and run it again. Run it a third time. As B1, open H2's page and ask for a trial.

**Expect:**

- After the first run each session is voided as expert absent. H2's notices say the miss goes on their reliability record.
- After the second run H2 has three `EXPERT_NO_SHOW` strikes, one for the webinar although it had two buyers. Both trials are `CANCELLED`. The paid trial has one full `Refund` keyed `expert-absent:<session>:pay:<payment>`, and its session is no longer on "Sessions that need a decision".
- B1 gets one bell and one email for each trial; the paid one says what was paid is refunded in full. The button opens H2's page, and the text links to the other experts. B1 can book another free trial with H2.
- The third run changes nothing.

**Probe further:** the same inside a declared platform incident: no strike.

## SW-21 — An expert no-show is proposed, then cancelled, refunded in full and struck once confirmed `[sweep]`

**Why it matters:** the buyer showed up; the expert didn't.

**How to run now:** not provable on a preview. Local run by the owner: `auto-complete-appointments`. Also `detect-expert-no-shows`. Database tier covers the rule: `__tests__/db/stream/no-show-confirmation.db.test.ts`.

**Setup:** a paid B2 consultation running now (owner-approved shift so it starts within minutes). B2 joins the room during its booked window and stays; H1 never joins. Do not move it afterwards: B2's Stream stays must fall inside the booked window. Wait until the call ended more than six hours ago, since Stream's record is read only then. If the room can't be joined, BLOCKED.

**Steps:** NEEDS-OWNER-RUN `auto-complete-appointments` (it must leave this one alone) and `detect-expert-no-shows`; then B2 files "The expert never showed up" on the session (or, owner-approved, move the proposal's `outcomeAt` back 49 hours); run `auto-complete-appointments` again, then both jobs once more.

**Expect:** auto-complete doesn't complete it; the no-show job only proposes it (the session `UNVERIFIED`, outcome `HOST_ABSENT`, `outcomeConfirmedAt` empty, the booking still `APPROVED`, no refund, no strike, the row on the needs-human list). The next window-close pass after B2's agreement (or the window's close) cancels it, refunds 100 % under `expert-no-show:<paymentId>`, records one `EXPERT_NO_SHOW` strike for H1 and stamps the session confirmed. A session ended 100 minutes ago (inside the 120-minute grace) is not touched, and neither is one whose call ended less than six hours ago (its record is not read yet). Run 2: no second refund or strike. Multi-session bookings (partial refunds) are excluded from this job: record what happens to a mentorship session with the same shape (expected: needs-human, not auto-refunded).

**Dispute first (its own fixture):** a second paid B2 consultation set up the same way, proposed by the same detector run. Before any confirmation trigger (no report from B2, `outcomeAt` not moved), H1 files "I was there" (`provider_attended`) on that session. Owner-approved: move this proposal's `outcomeAt` back 49 hours, and move H1's report's `flowReasonAt` into the shifted window, to one hour after the booked end (a report counts only between the booked end and the shifted `outcomeAt` plus 48 hours), then NEEDS-OWNER-RUN `auto-complete-appointments` twice. **Expect:** this booking stays `APPROVED`, the session `UNVERIFIED` with `outcomeConfirmedAt` empty, no `Refund` and no owed marker on its payment, no strike for H1, and the session on the needs-human list with a "Disputed by the expert" badge.

**Aftermath:** B2 is told the expert didn't attend and the refund amount; H1's dashboard shows the strike count and the reason (CO-85 for the public profile threshold).

## SW-22 — Sessions waiting on ops: a 72-hour alert, a 7-day escalation, money held `[sweep]`

**Why it matters:** a needs-human item nobody decides holds the expert's pay and, at plan end, the buyer's settlement.

**How to run now:** not provable on a preview. Local run by the owner: `auto-complete-appointments`. Mocked suite covers the logic: `__tests__/booking/needs-human-escalation.test.ts`.

**Setup:** SW-20's session B. Owner-approved: move its end to 73 h ago (alert), then to 7 days + 1 h ago (escalation).

**Steps:** NEEDS-OWNER-RUN `auto-complete-appointments` after each shift; run again after the second.

**Expect:** after 73 h: one Sentry warning / system event that a session newly passed 72 hours in the needs-human queue (not repeated inside the window). After 7 days: one standing finding per id per day, with the message "N session(s) waited over 7 days for an ops decision; M hold an ended plan's settlement". No money moves; the earning stays held (MO-49). Re-run the same day: no second finding.

**Aftermath:** The Needs decision tab of Appointments shows the item with its age; **Set outcome** offers the decisions (record them); after ST decides "delivered", the earning becomes releasable (SW-29).

## SW-23 — Reminders at 24 h, 1 h and 15 minutes, once each, in each party's zone `[sweep]`

**Why it matters:** wrong-zone or duplicate reminders are the most visible notification bug.

**How to run now:** not provable on a preview. Local run by the owner: `appointment-reminders`. Database tier covers the rule: `__tests__/db/booking/reminder-moved-race.db.test.ts`. Mocked suite covers the logic: `__tests__/collaborators/reminder-fan-out.test.ts`. Each party's zone is checked only by the run.

**Setup:** a QA booking between H3 (New York) and B2 (London). Owner-approved: move it to start 24 h + 5 min from now.

**Steps:** NEEDS-OWNER-RUN `appointment-reminders`; shift to 1 h + 5 min, run; shift to 15 min + 2 min, run; run once more.

**Expect:** one 24-h, one 1-h and one 15-min reminder per party (`NotificationOutbox` rows with distinct kinds), each stating the time in the recipient's zone (H3: EDT/EST; B2: GMT/BST) and naming the other party; no duplicates on the extra run. A cancelled booking gets none.

**Probe further:** a booking made 30 minutes before start: does it get a 24-h reminder late, or correctly skip it?

## SW-24 — Class end stamps refunds for sessions never placed; the retry job pays them `[sweep]`

**Why it matters:** a class that ends with sessions never scheduled owes each seat those sessions.

**How to run now:** not provable on a preview. Local run by the owner: `auto-complete-appointments`. Then `retry-auto-refunds`. Database tier covers the rule: `__tests__/db/booking/class-end-settlement.db.test.ts`.

**Setup:** an H2 class sold to B3 (and B2), with fewer live sessions than `sessionsPurchased` (CL-22's partial schedule, sold, or owner-approved deletion of one future session on a QA class). Owner-approved: move every remaining session into the past (ended > 1 h ago) and complete them.

**Steps:** NEEDS-OWNER-RUN `auto-complete-appointments` (completes the class and stamps refunds), then `retry-auto-refunds` (drives them). Run both again.

**Expect:** class `COMPLETED`; each paid seat's payment gets a marker and then a `Refund` keyed `class-end:<classId>:pay:<paymentId>` for the never-placed sessions, net of any unit already refunded (MO-41); a seat funded by credits is queued for a human instead (record). Only the retry job (a financial job) moves money; auto-complete only stamps. Run 2: nothing new.

**Aftermath:** B3's Payments shows the refund labelled by its reason; H2's earnings reverse by the same units; the class page shows "completed" with the right session count.
