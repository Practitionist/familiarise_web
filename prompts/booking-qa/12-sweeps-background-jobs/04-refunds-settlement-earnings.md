# 12-d · Sweeps: refunds owed, settlement, earnings and calendar repair

**Needs:** read [README.md](README.md) "How a sweep case runs". Fixtures from 04, 06, 08. Money detail of the owed-refund machinery is in 08-e (MO-55…MO-59); these cases cover the jobs' cohorts, order and aftermath.
**Personas:** B1, B2, B3, H1, H2, ST, AD.
**Docs under test:** `scripts/payments/retry-auto-refunds.ts`, `scripts/refunds/reconcile-pending-refunds.ts`, `scripts/appointments/settle-cancelled-sessions.ts`, `scripts/earnings/{release-earnings,sync-payment-earnings}.ts`, `scripts/appointments/reconcile-occurrence-availability.ts`.

## SW-25 — Owed refunds and pending refunds: two jobs, one owner each `[sweep]`

**Why it matters:** `retry-auto-refunds` must skip anything `reconcile-refunds` owns, or money moves twice.

**How to run now:** not provable on a preview. Local run by the owner: `retry-auto-refunds`. Also `reconcile-refunds`. Mocked suites cover the logic: `__tests__/payments/refund-owed.test.ts` and `__tests__/payments/reconcile-reservation-match.test.ts`.

**Setup:** reuse MO-56 (owed marker, no refund row), MO-59 (owed marker + `PENDING` placeholder) and a third QA payment with a `PENDING` refund and **no** marker (owner-approved status write on a QA mock refund).

**Steps:** NEEDS-OWNER-RUN `retry-auto-refunds`, then `reconcile-refunds`, then `retry-auto-refunds` again. Record each JSON result (`scanned`, `refunded`, `owed.scanned`, `owed.refunded`, `owed.settled`, `owed.failed`, `owed.stuck`, `owed.aged`).

**Expect:** run 1 drives only MO-56; MO-59 and the third are skipped (a `PENDING` refund belongs to reconcile). Reconcile: mock/test refunds settle or stay `PENDING` under 24 h (never failed early). Run 3: a marker whose refund reconcile settled is cleared, not re-driven. No payment ends with refunds above `amount` (MO-30).

**Aftermath:** staff "Refunds the bookings owe" shrinks to what's genuinely stuck.

## SW-26 — A host-cancelled class session not made up in 14 days refunds one unit per seat `[sweep]` `[local]`

**Why it matters:** learners lose a session they paid for unless it's made up.

**How to run now:** not provable on a preview. Local run by the owner: `settle-cancelled-sessions`. Database tier covers the rule: `__tests__/db/booking/class-session-refunded-once.db.test.ts`. Mocked suite covers the logic: `__tests__/scripts/settle-cancelled-sessions.test.ts`.

**Setup:** H2's sold class (B2, B3 seats). H2 cancels one future session (06's per-session cancel; `hostCancelledAt` set). A second host-cancelled session that H2 makes up (live row with the same ordinal). Owner-approved: move both cancellations' miss time 15 days back (record the column the 14-day window reads; `missedAt` derives from it). Control: a third host-cancelled session 13 days back.

**Steps:** NEEDS-OWNER-RUN `settle-cancelled-sessions`; run again.

**Expect:** session 1: each seat refunded one unit under `occ:<occurrenceId>:pay:<paymentId>` (the same key as "skip make-up", so a seat that already skipped isn't paid again); `seatsSettledAt` stamped. Session 2 (made up): no refund. Control: untouched. A paid seat still `HELD` at settle time is escalated to a human (`held-paid-seat:` key) instead of refunded. Run 2: no new refunds.

**Aftermath:** each learner gets one bell with the unit amount; H2's earnings reverse by one unit per seat; the class page shows the session as "not made up, refunded".

## SW-27 — Voided sessions settle through the same machine `[sweep]`

**Why it matters:** a voided session (host absent, platform incident) must refund its seats exactly once.

**How to run now:** not provable on a preview. Local run by the owner: `settle-cancelled-sessions`. Database tier covers the rule: `__tests__/db/booking/void-confirmation.db.test.ts`.

**Setup:** a `VOIDED` QA session (SW-20 shape with host absent, or an incident void from SW-36) for a webinar or consultation, and one for a class. `seatsSettledAt` null.

**Steps:** NEEDS-OWNER-RUN `settle-cancelled-sessions`; run again.

**Expect:** webinar/consultation seat: its full refundable balance (a webinar its host confirmedly missed is due 3 days after the confirmation when no new date was set, and at the next run when the new date was missed too); class seat: one unit; `seatsSettledAt` stamped; a void on a mentorship that's live waits for plan end (SW-28); a void on a cancelled/expired/rejected plan is stamped without money (its own refund paid it). Run 2: nothing new.

## SW-28 — Plan end settles once, resumes where it stopped `[sweep]` `[local]`

**Why it matters:** SU-78/SU-79 assert the pro-rata refund; the job must settle each plan exactly once and not starve others.

**How to run now:** not provable on a preview. Local run by the owner: `settle-cancelled-sessions`. Mocked suite covers the logic: `__tests__/booking/settle-void-mid-plan.test.ts`. Database tier covers the rule: `__tests__/db/booking/incident-ended-plan.db.test.ts`.

**Setup:** two ended QA plans (SU-78 shape): P1 with 2 undelivered sessions; P2 with one session still `UNVERIFIED` (needs human) at plan end. Owner-approved: `planEndsAt` 1 h ago on both.

**Steps:** NEEDS-OWNER-RUN `settle-cancelled-sessions`; run again; ST decides P2's session (Set outcome); run again.

**Expect:** P1: plan `COMPLETED` (history reason `PLAN_ENDED`), a `plan-end:<mentorshipId>…` marker for the undelivered share, refunded (directly or via `retry-auto-refunds`), one bell. P2: record whether it waits for the human decision (the escalation message counts plans "holding an ended plan's settlement", SW-22) and settles after ST decides. Run 2 after settling: no second refund.

**Aftermath:** B1's plan page: "Plan ended · N sessions were not held." with the refund line; H1's allocate refuses with `PERIOD_ENDED`.

## SW-29 — Earnings release after the hold, and not before `[sweep]`

**Why it matters:** releasing too early pays out money a refund may need back.

**How to run now:** not provable on a preview. Local run by the owner: `release-earnings`. Database tier covers the rule: `__tests__/db/booking/delivered-tranche-release.db.test.ts`. Mocked suite covers the logic: `__tests__/maintenance/release-earnings-owed-refund.test.ts`.

**Setup:** H1 earnings: E1 past `holdUntil`, delivered, no refund in flight (owner-approved shift of `holdUntil` only); the three blocked shapes from MO-49 (PENDING refund, owed marker, undelivered session); E5 with `holdUntil` 1 h ahead; a mentorship earning whose plan has a voided session (mentorship misses don't hold, `EARNINGS_HOLDING_MISS`).

**Steps:** NEEDS-OWNER-RUN `release-earnings`; run again.

**Expect:** E1 → `READY`; the mentorship earning → `READY`; MO-49's three and E5 stay `PENDING`. The organisation arm (OX's LearnPro row, if past hold) follows the same rules. Run 2: nothing new.

**Aftermath:** H1's Earnings moves E1 from "Clears after your sessions and the hold" to "Cleared, less refunds, waiting for a payout".

## SW-30 — A paid booking with no earnings row gets one `[sweep]`

**Why it matters:** an expert who delivered but has no earnings row is never paid.

**How to run now:** not provable on a preview. Local run by the owner: `sync-payment-earnings`. Mocked suite covers the logic: `__tests__/payments/earnings-sync-healer.test.ts`.

**Setup (QA-ONLY, owner-approved):** a fresh mock-paid QA booking; delete its `ExpertEarnings` row (record the original values: gross, fee, share, `holdUntil`).

**Steps:** NEEDS-OWNER-RUN `sync-payment-earnings`; run again.

**Expect:** one new earnings row with the same gross, fee, share and hold rule as the original; run 2 creates nothing. A `SUCCEEDED` payment with amount 0 gets none (or a zero row; record).

## SW-31 — Calendar repair: stale tentative flags and double bookings `[sweep]`

**Why it matters:** a paid session still flagged tentative can be freed by the hold rule; an overlap is a broken promise.

**How to run now:** not provable on a preview. Local run by the owner: `reconcile-occurrence-availability`. Database tier covers the rule: `__tests__/db/booking/reconcile-double-booking-scan.db.test.ts`. Mocked suite covers the logic: `__tests__/maintenance/reconcile-tentative-clear-race.test.ts`.

**Setup (QA-ONLY, owner-approved):** on a mock-paid QA booking, set its occurrence `isTentative = true`. (Don't fabricate an overlap: R-05 should already be zero; if CC-53 found one, use it.)

**Steps:** NEEDS-OWNER-RUN `reconcile-occurrence-availability`.

**Expect:** the paid occurrence's `isTentative` back to false; the run result lists double bookings found (expect 0, or CC-53's); participant drift (an upcoming appointment with live sessions and no live seat) reported if any. Record the run's counters.

**Probe further:** between the flag write and the run, does the grid offer that time to another buyer (the hold rule treats a tentative session with a paid payment as occupied, MO-12)? It must not.

## SW-32 — Opening more hours places nothing by itself `[sweep]`

**Why it matters:** nothing goes on a calendar unless a person clicks (`docs/decisions/2026-11-19-booking-audit-decisions.md`); a job that placed the missing sessions again would put time on both calendars without asking.

**How to run now:** not provable on a preview. Local run by the owner: `reconcile-occurrence-availability`. The reminder that replaced automatic placing is covered by the mocked suite `__tests__/booking/week-nudge-scan.test.ts`.

**Setup:** B1's plan with a partial week (SU-45: "Schedule 2 now", one session unplaced). H1 then adds availability inside that plan week (Settings → Availability, a new window; restore it at SW-39).

**Steps:** NEEDS-OWNER-RUN `reconcile-occurrence-availability`.

**Expect:** no session is added: the plan still shows 2 of 3, the two existing sessions keep their ids and times, and neither party gets a notification from this job. H1 places the third session from the allocate page (one tap on "Auto-schedule this week"); the reminder for an unplaced week belongs to `expire-stale-requests` (SW-17).

**Aftermath:** B1 still sees one session to be scheduled; H1's tray shows 2 of 3 until H1 acts.
