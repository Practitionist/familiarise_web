# 06-d · Classes: a sold class moves as a series

**Needs:** a sold class: `qa-CL-38` = H2, 2/week × 1 month × 60 min (8 sessions), ₹800, capacity 5, first session 3+ days out, with B2 and B3 seated [local]. Owner-approved clock shifts to put some sessions inside 24 h. H3 accepted as Co-Instructor for CL-48.
**Personas:** H2 (IST) host; B2 (Europe/London), B3 (America/Los_Angeles), B1 (IST) buyers; H3 (America/New_York) co-host; ST.
**Docs under test:** decisions 1 and 5 of the scheduling ADR; `lib/booking/allocation/guards.ts` (`assertGroupEventUnsoldInTx`); `lib/booking/class-retime.ts` (`retimeClassSeries`, `movableClassSessions`); `app/api/appointments/[appointmentId]/retime-series/route.ts`; `components/appointments/detail/ClassSeriesRetimeButton.tsx`; `lib/booking/retime-leave.ts`.

**Rule:** once a class has a live buyer seat, the allocator refuses a re-plan with 409 `USE_RETIME` (a top-up that only appends sessions is allowed). The host moves future sessions with **Move** on the class detail page: every session at least 24 h away moves **in place** (same ids and ordinals) to a new pattern; nearer sessions keep their time; `movedAt` set, `isTentative = false`; **no** `hostCancelledAt` (a move is not a miss); `Class.retimeBy` = min(now + 7 days, the first new start); every seat bought before the move may leave with a full refund until `retimeBy`.

Dialog text: title "Move", "Pick a new weekly pattern. Every session at least 24 hours away moves to it; anything sooner keeps its time. Learners are told, keep their seats, and anyone who can't make the new times can leave with a full refund." The pattern scheduler inside runs in re-time mode (Too soon = inside 24 h) and its button reads **Move <k> sessions**. With nothing movable: "No session is at least 24 hours away. Cancel a session and schedule a make-up instead."

After every move: R-03, R-05; record `movedAt`, `hostCancelledAt`, `retimeBy`.

## CL-38 — A sold class: no Timings, and the allocator says USE_RETIME

**Steps:**

1. As H2, open Appointments; open `qa-CL-38`'s row menu. Then open its detail page and read the Sessions card header.
2. `PATCH /api/bookings/classes/[classId]/allocate` with a manual body of 16 new atoms, then with `{ isAuto: true }`.

**Expect:**

- Menu: no **Set times** (record what is there). While a session is at least 24 hours away it has **Move**, above **Cancel booking**, and it opens the class's detail page.
- Detail page: no **Set times** either; **Move** in the Sessions card header. On an unsold class (`qa-CL-01`) the header has **Set times** and no **Move**; either page showing both is a **BUG** (P2).
- API: 409 `errorCode: "USE_RETIME"`, "This class already has 2 booked seats, so its times can't be re-planned. Use \"Move upcoming sessions\" to move it: attendees are told and may leave with a full refund." No change (R-03).

**Probe further:** the refusal now names the button, "Move". A refusal that still says "Use Re-time" is **COPY** (P2), as CL-26; the toast title is the known remaining one.

## CL-39 — A top-up is still allowed on a sold class

**Why it matters:** appending missing sessions isn't a re-plan.

**Setup:** owner-approved: tombstone `qa-CL-38`'s last occurrence (`deletedAt = now()`) so the class holds 7 of 8.

**Steps:** as H2, `PATCH …/allocate` with `{ isAuto: false, topUp: true, slots: <2 atoms for one new session after the last> }`.

**Expect:** 200; 8 live sessions; the 7 existing ids unchanged. Without `topUp: true` → 409 `USE_RETIME`.

**Probe further:** is there any UI path to a top-up for a sold class, or is it API-only? A host whose class lost a session (ops void) needs one.

## CL-39A — Dates added to a sold class

**Setup:** owner-approved: tombstone the last two occurrences of a class with B1 and B3 seated, so it holds 6 of 8, and make sure it ends after the dates below. Book B1 on something else at the second date first.

**Steps:**

1. As H2, `POST /api/appointments/[aid]/add-sessions` with `{ starts }`: one start 6 days ahead, then three starts, then one after the class's end, then two good ones 8 or more days ahead. Send the last list again.
2. As B1, read the bell and the email, then `GET …/move-sessions` and `POST …/occurrences/[id]/give-up` with the share it shows for the second date, twice. Try the first date too.
3. As B3, book something at the first date now, then try to give it back.

**Expect:**

- Step 1: 400 `EVENT_TIME_INVALID`, 409 `CLASS_DATES_FULL`, 400 naming the class's end, then 200 with sessions 7 and 8. The repeat gives the same answer and sends nothing.
- Step 2: one bell and one email name both dates; only B1's say "you already have a booking" and the 48-hour deadline. The second date's share is refunded once, B1 keeps the place, and the first date answers 409 `MOVED_SHARE_UNAVAILABLE`.
- Step 3: 409: a booking made after the notice doesn't count. A refund here is a **BUG** (P1).

**The screens (computer and 390 px):** on a class with a weekly pattern, sold and short of two dates, H2 opens its page → **Add dates**. It opens on the promised day and time, 7 days ahead, with as many dates as fit before the class ends. Change the day: "Not one of the class's usual days" and a line that learners may give it back. Save. B3, free then, sees "New date · not one of the class's usual days · you can give it back until <48 hours later>" and gets the shown amount back once. A member whose sponsor paid reads that the money goes back to the organisation, and the sponsor's wallet or invoice shows it. The host organisation's page has the same button, inside the expert's hours only. Set times on that class still points at the event page.

## CL-40 — Open the series move and read what it will touch

**Steps:**

1. As H2, open `qa-CL-38`'s detail page → **Move**. Read the dialog.
2. Check `GET /api/appointments/[aid]/retime-series` in the network panel.

**Expect:** GET → 200 `{ count: 8, sessionMinutes: 60, firstStartsAt }` with `Cache-Control: private, no-store`. The scheduler asks for 8 times (header "<k> of 8 sessions"), First possible day = today + 24 h in IST, rows defaulting to the plan cadence.

**Probe further:** does the dialog list which sessions are staying (the ones inside 24 h)?

## CL-41 — Move the series

**Steps:**

1. In the dialog, pick **Tue 07:00** and **Fri 19:00** starting 3 days out. Read the preview labels.
2. Click **Move 8 sessions**.
3. Read the toast. Run R-03.
4. As B2 and B3, open the bell, the class and R-07.

**Expect:**

- Toast "8 sessions moved — learners have been told".
- API: `POST /api/appointments/[aid]/retime-series` `{ starts: [8 ISO] }` → 200 `{ moved: 8, retimeBy, attendeesWithClash }`.
- DB: the **same 8 occurrence ids and ordinals**, new `startsAt` (Tue 01:30Z, Fri 13:30Z), same lengths, `movedAt` set, `isTentative = false`, `hostCancelledAt` null. `Class.retimeBy` = min(now + 7 d, first new start). R-05 zero rows. No `Refund` rows (nobody left yet).
- Buyers: one notice each ("rescheduled", with a leave-by date); B2 sees Tue 01:30 / Fri 13:30 London; B3 sees **Mon** 17:30 / Fri 05:30 LA.

**Cross-check:** H2's Appointments and calendar; the public batch card (weekday label now "Tuesdays…"/"Varies"); staff view.

**Probe further:**

- The retime POST carries no `Idempotency-Key` (the allocate path does). Double-click **Move**: does the second POST fail cleanly ("This class changed while you were moving it. Refresh and try again." or a count mismatch), or move twice? Record.
- B3's Tuesday 07:00 IST sessions fall on Monday evening in LA. Does B3's notice make the weekday change clear?

## CL-42 — Sessions inside 24 hours keep their time

**Setup:** a fresh sold copy (`qa-CL-42`, B2 seated) whose first session is shifted (owner-approved) to 10 h from now.

**Steps:** open Move upcoming sessions; read the count; move the rest.

**Expect:** GET `count: 7`; the scheduler asks for 7; after the move the first session is unchanged (no `movedAt`), sessions 2–8 moved in place.

**Probe further:** the first session may now be **after** a moved session (e.g. a moved session lands earlier in the same week). Check ordinals vs time order and the per-day cap (2) on that day.

## CL-43 — Series move refusals

**Steps (as H2 unless stated; `evaluate_script` on the retime-series POST):**

1. Send 7 starts when 8 are movable.
2. Send 8 starts where two overlap (same time, or 60-minute sessions 30 minutes apart).
3. Send one start 10 h from now.
4. Send one start at :15 UTC.
5. Move a DRAFT class.
6. Move a class whose sessions are all inside 24 h (its detail page shows no **Move**, so send the POST).
7. Send a start where H2 is busy (an H2 1:1 or webinar).
8. As ST, as B2.
9. Send `{ "starts": ["monday"] }`.

**Expect:**

- 1 → 409 `RETIME_NOT_ALLOWED`, "Pick 8 new times, one for each session at least 24 hours away."
- 2 → 400 `EVENT_TIME_INVALID`, "Two of the new times overlap. Space the sessions apart."
- 3 → 400 `EVENT_TIME_INVALID`, "Pick a start time at least 24 hours from now."
- 4 → 400 `EVENT_TIME_INVALID`, "Pick a start time on the hour or half hour."
- 5 → 409 `RETIME_NOT_ALLOWED`, "Only a published class with upcoming sessions can be moved."
- 6 → 409 `RETIME_NOT_ALLOWED`, "No session is at least 24 hours away, so there is nothing to move. Cancel a session and schedule a make-up instead." (the dialog shows its own variant).
- 7 → 409 `SCHEDULE_CONFLICT`, "One of the new times conflicts with another confirmed session on your calendar."
- 8 → 403 "Only the class host can change its sessions".
- 9 → 400 "Send the new start times as ISO 8601 strings."
- No DB change in any case.

**Probe further:** the server re-checks the class per-day cap here (`assertClassDailyCap`, shared with the make-up). Send 8 starts with 3 on one day: expect 400 `EVENT_TIME_INVALID`, "A class can meet at most 2 times a day. Spread the sessions across more days." Report **BUG** (P2) if 3 land on one day.

## CL-43b — A sold series moves twice

**Docs under test:** `docs/booking/07-rescheduling-flow.md`.

**Setup:** a sold copy with B2 seated and never moved. For the webinar half, `qa-WE-05`'s copy with B1 seated.

**Steps:**

1. As H2, move the series. Open the dialog again and read it. Move a second time. Open it a third time.
2. POST a third move by hand. Then POST the second move's starts again with a new `Idempotency-Key`.
3. Use **Move this session** on one session.
4. Do steps 1 and 2 on the webinar with **Move to a new date**.

**Expect:**

- After the first move the dialog says this is the last time. After the second it says to cancel and shows no pattern or picker.
- Step 2: 409 `MOVE_LIMIT_REACHED`, then 409 `RETIME_NOT_ALLOWED` ("already at these times"). No history row, notice or new leave window.
- Step 3 still works.
- A class nobody has bought moves as often as the host likes.

## CL-44 — The editor can't move a sold class's dates

**Steps:** as H2, open `qa-CL-38` in the editor and look for a date. Then PATCH `crud-with-plan` with another `startDate` via `evaluate_script`. Then change only the title in the editor.

**Expect:** the editor has no date. The hand-made date change → 400 "People have booked this class, so its dates can't change here. Use Move on the booking page: everyone is told and may leave with a full refund."; title → 200.

**Probe further:** `POST …/reschedule` on the class answers 400 `USE_SESSION_CANCEL`, "A class session is moved, not rescheduled. Use Move this session beside it, or cancel it and schedule a make-up." With every session left inside 24 hours, **Move** stays in the row menu, greyed, with "Every session left starts in less than 24 hours. Cancel one and schedule a make-up instead."

## CL-45 — Swap-style move: session 2 takes session 3's old time

**Why it matters:** an in-place move must not trip the overlap constraint against the series' own old rows.

**Setup:** move `qa-CL-38` (or a sold copy) to **Tue 07:00 and Fri 07:00** (three days apart, every session at least 24 h away).

**Steps:** move again to **Fri 07:00 and Mon 07:00**, starting with the first Friday of the old series, so session 1 takes session 2's old time, session 2 takes session 3's, and so on. (07:00 on Fri/Mon is outside H2's hours: labelled, allowed.)

**Expect:** 200; same ids; R-05 zero rows. A 409 here is **BUG** (P1: the move lifts rows out of the constraint inside one transaction).

## CL-46 — The free leave after a move [local]

**Setup:** after CL-41, B3 (bought before the move). Shift the next session (owner-approved) to 10 h away, keeping `retimeBy` ahead.

**Steps:** as B3, open the leave dialog; leave.

**Expect:** a full refund of what is undelivered (the dialog quotes it), even inside 24 h. `Refund` under `seat-leave:<participantId>`.

**Probe further:** compare with a seat bought after the move (B1): the same leave inside 24 h → refused or class quote, not full.

## CL-47 — A move records no miss and doesn't count toward the exit right

**Steps:** after CL-41 and CL-45, read the class's miss ledger: `SELECT "hostCancelledAt","voidedAt","movedAt" FROM "AppointmentOccurrence" WHERE "appointmentId" = :aid;` and the learners' exit option.

**Expect:** `hostCancelledAt` null everywhere; no exit option offered to learners; no `class-reliability:<classId>` `SystemEvent`.

**Probe further:** move the series 3 times in 30 days: still no exit right (decision 5). Is there any cap on series moves? Note it for the owner.

## CL-48 — A busy co-host blocks a series move

**Setup:** H3 accepted as Co-Instructor on `qa-CL-38`; H3 holds a confirmed session at time T (H3's free webinar).

**Steps:** move the series so one new start overlaps T.

**Expect:** 409 `SCHEDULE_CONFLICT` with the co-host's clash (record the copy). No change.

**Probe further:** the move's scheduler folds H3's busy time into its preview, so the clash should be labelled before saving; a clean preview that the server then refuses is a **BUG** (P2). If the refusal copy says "your calendar", it misleads H2 (see WE-51). Also sign in as H3 and open the class's detail page: H3 must not see "Move", "Set times", per-session Cancel or the make-up scheduler (the routes refuse a co-instructor); H2 and anyone acting on H2's dashboard do.

## CL-48b — A co-host's published hours block a series move

**Setup:** H3 accepted as Co-Instructor on `qa-CL-38` and free of bookings. H3's hours cover every new start but one; run once with H3 on weekly hours and once on custom dates.

**Steps:**

1. As H2, open **Move** and pick the pattern. Read the row for the date H3 has not published.
2. Pick a pattern whose sessions end exactly when H3's window ends. Move.
3. Pick a pattern that fits, leave the form open, remove one of those hours as H3, then move.
4. Send the POST by hand with a start at the instant H3's window ends.

**Expect:**

- Step 1: the row reads "Outside a co-host's hours", the header counts it, and the move button is disabled. This holds when the date is outside H2's own hours too. A row reading "Open", or "Outside your hours" with the button enabled, is a **BUG** (P1).
- Step 2: 200.
- Steps 3 and 4: 409 `COHOST_OUTSIDE_HOURS`, "James Anderson's published hours don't cover …" with the date and time. The form reads the calendar again and marks the row. No start, `movedAt` or `retimeDeadlineAt` changes and nobody is notified.

## CL-49 — An attendee clash is flagged, not blocking

**Setup:** B2 holds an H1 consultation at a time T2 one of the new starts will hit.

**Steps:** move the series to include T2.

**Expect:** 200 with `attendeesWithClash: 1`; B2's notice is the clash variant; others plain.

## CL-50 — Seats sold during a move see the new times

**Steps:** `[two-browser]` as H2 start a series move while B1 checks out a seat; let both finish.

**Expect:** both succeed; B1's seat lists the new times; B1 has no free leave if their seat was created after `movedAt`. Depth in 09 (`CC-`).

## CL-50b — The host moves one session of a sold class

**Docs under test:** `docs/booking/07-rescheduling-flow.md`; `lib/booking/class-session-move.ts`.

**Setup:** `qa-CL-38` with B1 and B2 seated and one free seat (B3, 100 % code); H3 an accepted co-host. Note session 3's id, room and time.

**Steps:**

1. As H2, open the class. On session 3's row choose **Move this session**. Pick a time and read the box before saving. Save.
2. Open session 3's menu again. Then the menu of a session under 24 hours away, and of a make-up.
3. Open the picker for session 4 and turn on **Show times outside my hours** and pick a time outside H2's hours, then look for a time H3 has not published, the time of session 5, and a day that already holds two sessions.
4. Send the first POST again by hand, once with the same `Idempotency-Key` and once without. Then POST two sessions of which one is outside H3's hours.
5. As ST and as H3, POST the same body.
6. As H2, choose **Move this session** on session 5, pick a time, then **Move another session too** and add session 6. Save.

**Expect:**

- Step 1: the picker offers only times at least 24 hours away. The box shows old → new, that the other sessions stay, and that learners may take this session's share back. After saving, only session 3 changed: same id, number and room, `movedAt` still null, `hostCancelledAt` null, no change to `retimeDeadlineAt`. One history row reads "Host moved this session from …".
- B1, B2 and B3 each get one bell and one email with the old and new time and a link. B1 and B2 read that the share may be taken back until the session starts; B3 does not. A buyer whose payment is already refunded in full, or under an open bank dispute, gets the notice without that sentence. Nobody reads "Leave with a full refund".
- Block `GET …/move-sessions` in the browser and reload, as H2 and as B1: a message with **Try again** shows, H2's **Move this session** is greyed, and both come back after the retry.
- Step 2: the action is greyed with its reason: already moved once, starts in less than 24 hours, a make-up can't be moved. **Cancel this session** still works.
- Step 3: the first can be picked and reads "This time is outside your published hours. You can still use it." The second reads "Outside a co-host's hours", the third "Booked", and the full day lists nothing. None can be picked.
- Step 4: both repeats answer 200 with the first answer and send nothing. The pair answers 409 `COHOST_OUTSIDE_HOURS` and moves neither.
- Step 5: 403.
- Step 6: the list offers only sessions that may move. The box shows both old and new times, and the button reads **Move 2 sessions**. Both move together, and each learner gets one bell and one email naming both.

**Probe further:** on a class nobody has bought there is no such action, and the POST answers 409 `USE_TIMINGS`.

## CL-50c — A learner gives a moved session up

**Setup:** after CL-50b. B1 paid ₹8,000 for eight sessions.

**Steps:**

1. As B1, open the class and read session 3's row. Choose **Can't make it? Get ₹1,000 back**, read the dialog, confirm.
2. Reload. POST the same body to `…/occurrences/[session 3]/give-up` again, then with `amountPaise: 90000` as B2.
3. As H2, cancel session 3. Owner-approved: set its `hostCancelledAt` 15 days back and run `settle-cancelled-sessions`.
4. On a copy of the class, skip step 3: let session 3 be held without B1, then cancel the series as H2.
5. As a learner who bought after the move, and as B3 (free seat), open the class.

**Expect:**

- Step 1: the row shows "Moved from" with the old time. One `Refund` of ₹1,000 keyed `occ:<session 3>:pay:<B1 payment>`; B1 keeps the seat. **Leave class** still quotes the normal ladder.
- Step 2: the row reads that ₹1,000 was returned and offers nothing. The repeat answers the same refund. B2's answers 409 `MOVED_SHARE_CHANGED`.
- Step 3: B1 gets nothing more for session 3; B2 gets one unit.
- Step 4: B1's total is the ₹1,000 plus ₹1,000 for each session not held. A second ₹1,000 for session 3, or the first taken off the others, is a **BUG** (P1).
- Step 5: the late buyer sees no old time and no offer. B3 sees the old time and no offer.

**A credit seat:** the button names the session's credit. One `partial-credit:<payment>` item for a person, still one after a repeat and after step 3.

## CL-50d — The host adds and cancels a free extra session

**Docs under test:** `docs/booking/28-extra-sessions.md`; `lib/booking/extra-session-doors.ts`.

**Setup:** a published class of eight one-hour sessions with B1 (paid) and B3 (free) seated; H3 an accepted co-host.

**Steps:**

1. As H2, open the class and find **Extra sessions**. Choose **Add an extra session**, look for a time outside H2's hours, a time H3 has not published and the time of session 5. Pick a free time, read the box, add it.
2. As B1 and B3, open the class. Then as someone with no seat, open `GET …/extra-sessions` by hand.
3. POST the same time and length again, with and without the `Idempotency-Key`. Then POST `minutes: 90`.
4. As H2, add a second extra, then try a third. Cancel **Extra 1** and add another.
5. Fifteen minutes before an extra, join as H2 and B1. After its start, look for its **Cancel**.
6. As B1, leave the class, then open the extra's room link again. As B2, buy a seat, then look at the section.
7. As H2, turn on recording for the class, run an extra and press Record. Say no as someone on stage, then yes. When the file is ready, open the class as H2, B3 and B2 (who joined after it ran), and the Library as B3. Switch "late joiners get past recordings" off and on for B2.
8. As H2, cancel the whole class while an extra is ahead.
9. Before step 8, choose **Move** on an extra more than a day away. Look for a time past 14 days and one H3 has not published, then pick a free one. POST the same time again. Look at an extra that starts within 24 hours.

**Expect:**

- Step 1: the section reads "0 of 2 used", then "1 of 2 used". The first time is not listed, the second reads "Outside a co-host's hours", the third "Booked". The box says it is free and that every learner is told.
- B1 and B3 each get one bell with the time, linked to the class. No email, no payment, no refund and no change to the class's sessions or price.
- Step 2: both see **Extra 1** with its time and no host control. The outsider gets 404.
- Step 3: both repeats answer the first extra and send nothing. 90 minutes answers 400 `EVENT_TIME_INVALID`.
- Step 4: the third is greyed ("You've used all 2"). The cancel sends B1 and B3 a bell and an email saying the class itself goes ahead. The new one is **Extra 3**.
- Step 5: both enter the same room. A started extra has no **Cancel**.
- Step 6: B1 can't enter. B2 sees the extra.
- Step 7: Record is refused while the setting is off or someone who can be heard has not said yes. H2 and B3 see **Recording** beside the extra and a card "Extra N" under the class's name in the Library; its page goes back to the class. B2 sees it only while the setting is on. Extra 1 never appears as Session 1 of this or another batch.
- Step 9: the box reads old time → new time. The extra keeps its number and length, and "used" does not change. B1 and B3 get a bell and an email with both times; the repeat sends nothing. An extra within 24 hours has **Cancel** and no **Move**.
- Step 8: the extra is cancelled with the class, and the class's cancel notice says so. Refunds count the sold sessions only. A strike, a make-up or money for an extra is a **BUG** (P1).

**Probe further:** complete a class, add an extra inside 14 days of its last session, then ban H2 as an admin: the extra is cancelled and B1 is told. Banning H3 instead leaves it.
