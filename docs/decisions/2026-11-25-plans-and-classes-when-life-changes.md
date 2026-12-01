# ADR: What happens to a plan or a class when life changes part-way through

- **Status**: Accepted (owner decisions, 2026-11-25). The owner approved every rule in the section "Decided rules" as recommended. Rules 1, 3, 4, 5 and 11 and the erasure check in rule 12 are **(built)**; every other rule is **(planned)** and names the work that builds it. The column "Today" describes `dev` as it was read on 2026-11-25; a built rule's column reads "Before".
- **Date**: 2026-11-25
- **Author**: Platform engineering
- **Related**: [Class series money rules](2026-09-25-class-series-money-rules.md), [Session outcome report window](2026-11-23-session-outcome-report-window.md), [Product lifecycles](2026-11-13-product-lifecycles.md), [Subscription demand bounds](2026-11-13-subscription-demand-bounds.md), [Cancellation flow](../booking/08-cancellation-flow.md), [Recurring events journey](../booking/16-recurring-events-journey.md), [Earnings lifecycle](../finance/40-payouts/02-earnings-lifecycle.md); issue #3053 (paying an expert per delivered class session)
- **Supersedes**: nothing. It fills gaps the records above left open.

## Context

A plan (a subscription of 1:1 sessions) and a class (a series of group sessions) run for weeks. The buyer pays once, at the start. Over those weeks people fall ill, travel, lose interest, quit, get banned, or ask their bank for the money back. A booking that lasts one hour rarely meets these events. A booking that lasts twelve weeks meets several.

A read-only walk through about forty such situations compared what the code does with what a reasonable buyer or expert would expect. Most situations were already handled. This record decides the ones that were not, and states a few existing rules plainly so they can be published.

Two worked bookings are used throughout:

- **The plan**: 24 sessions over 12 weeks for ₹36,000 (3,600,000 paise), so ₹1,500 a session. The expert's share is 80 %, ₹1,200 a session.
- **The class**: 8 weekly sessions, 20 seats at ₹8,000 (800,000 paise) a seat, so ₹1,000 a session per seat. The expert's share is ₹800 per seat per session.

Vocabulary: a _strike_ is an entry on the expert's reliability record (`lib/booking/expert-reliability.ts`); three in ninety days puts the expert in an operations review. A _tranche_ is the part of a plan's earning that belongs to one cycle of sessions. A _void_ is a session that took place badly or not at all through no fault of the learner, and is owed again or refunded.

## Decided rules

Each rule lists what happens today, the rule, a worked example, and the abuse the rule is shaped to resist.

### 1. A chargeback freezes the booking for the learner who raised it **(built)**

- **Before**: when a learner's bank opens a dispute, the expert's earnings on that payment are held. On a 1:1 booking, cancel and reschedule are refused for both sides (`hasActiveDisputeForAppointment` in `lib/payments/dispute-guard.ts`), and a session return is refused by its own check (`lib/booking/session-return.ts`); a class or webinar can be cancelled or re-timed (rule 5), and a learner's own seat leave is not refused. Sessions already placed still run, and nothing stops new ones being placed. If the dispute is lost, the plan stays live.
- **Rule**: while the dispute is open, no new session can be placed, and sessions already placed in the future are released back to the plan with no strike. Both sides are told. If the platform wins, the plan resumes and its end date moves out by the days it was frozen. If the platform loses, the plan ends with no further refund and no strike. For a class, only the disputing seat is suspended; the class runs on for everyone else.
- **Example**: on the plan, 5 sessions are delivered and the learner disputes the payment in week 6. Under the old behaviour, a lost dispute left the learner with 19 sessions to use for nothing while the expert had to teach them unpaid or cancel and take a strike. Under the rule, sessions stop on the day the dispute opens.
- **Abuse resisted**: taking the service and the money back at once. A dispute cannot be used as a free pause either, because only a dispute the learner _loses_ resumes the plan, and every dispute is visible to operations.

- **Decided 2026-11-28, a partly lost dispute**: the plan ends, and the ordinary plan-end settlement refunds only what is undelivered and still held; a payment lost in full is owed nothing more. On a ₹24,000 plan of 24 sessions with 5 delivered and ₹10,000 lost to the dispute, the plan ends and a further ₹9,000 is refunded, so the learner ends with ₹19,000 back and ₹5,000 is kept for the 5 delivered sessions.
- **Decided 2026-11-29, a partly lost dispute on a class or webinar seat**: the plan rule. The seat ends, and the learner is refunded what is undelivered and still held; a payment lost in full is owed nothing more. On an ₹8,000 seat of 8 sessions with 2 delivered and ₹3,000 lost to the dispute, ₹6,000 is undelivered and ₹3,000 of it already went back through the bank, so a further ₹3,000 is refunded: the learner ends with ₹6,000 back and ₹2,000 is kept for the 2 delivered sessions.
- **Decided 2026-12-01, an owed refund when the dispute ends with no figure**: the refund is kept whole and waits until the bank's figure is known; nothing is paid on a guess. When the figure arrives, the owed amount comes off by what the bank returned, as a cancel's owed refund does, and the rest is refunded. If no figure has arrived 7 days after the dispute closed, an operator is asked once and the refund keeps waiting. On an ₹8,000 seat with ₹6,000 owed, a dispute that closes with no figure leaves the ₹6,000 waiting; a figure of ₹3,000 then refunds ₹3,000; with no figure by day 7, one operator finding is raised and the ₹6,000 is still held.
- **Decided 2026-12-01, a dispute decided against the platform with no deducted figure** (replaces the rule of 23 Nov that such a loss is booked at the whole disputed amount): nothing final is posted. The expert's earning and the learner's owed refund are held; no ledger reversal, credit note or tax write is made on a guess, and the booking stays frozen as while the dispute was open. When the figure arrives everything is settled once on it, and the booking's verdict runs once. After 7 days without a figure the payment is listed for an operator, who records the figure from the gateway's dashboard. On an ₹8,000 payment lost with no figure at 10:00 and ₹3,000 confirmed at 12:00, one ₹3,000 reversal and credit note are written, never an ₹8,000 one, and the plan or seat ends once.
- **As built**: frozen means an open dispute on one of the booking's payments (`bookingIsFrozen` in `lib/payments/dispute-guard.ts`). A plan also carries a mark of when its sessions were actually paused: a history row on the subscription with reason `PAYMENT_DISPUTE_PAUSED`, closed by `PAYMENT_DISPUTE_RESUMED` or `PAYMENT_DISPUTE_ENDED` (`PLAN_FREEZE_MARK` in `lib/booking/dispute-freeze.ts`).
  - **The freeze** (`freezePlanForDispute` in `lib/booking/dispute-freeze.ts`) is applied whenever a live dispute is met: in the transaction that records it, on a redelivered event, on an update that leaves it live, and by the poll of stored disputes (`reconcile-disputes`, which reaches a live dispute on every run while its response deadline is within seven days, and otherwise once it has gone a day without a change). An open reschedule proposal is closed with the note `PAYMENT_DISPUTE_OPENED`, which the reschedule caps skip, so it costs neither side a move. Every session of the plan placed in the future, and every one the proposal had released, goes back to the plan through the ordinary occurrence transition (no strike, no return allowance spent), and the host's waiters are told. The first application writes the pause mark and sends the expert and the learner one bell each after the commit, with an email when a session was cancelled. A later application finds the mark, returns any session placed since to the plan, and tells neither side again. Every application reads the dispute it acts for in the freezing transaction and does nothing once that dispute is decided, so the poll, which decides from an earlier gateway read, cannot pause a plan whose verdict committed first. A consultation keeps its one session and is judged normally if its time passes.
  - **While open**: the allocator in every mode (`guardAllocationInTx`), the incident rebook and the plan-end pass ask the guard inside their own transaction; a placing door answers 409 `DISPUTE_ACTIVE` and the plan-end pass waits. A reschedule that ends on a frozen booking puts nothing back. Cancel, reschedule, the reschedule answer and the session return already refused.
  - **Verdict** (`applyDisputeVerdictToBooking`, called from `settleDisputeVerdict` by the webhook and by the reconcile poll, in the transaction whose compare-and-set records the verdict): the booking follows the money. Settled in the platform's favour (won, a closed warning, closed with nothing deducted), a plan that carries an open pause mark, and that no other live dispute still holds, has its end moved out by the time since the mark; the mark is closed and both sides get a "Plan resumed" bell with the new end date. A plan that was never paused is not extended and nobody is told. Settled against it (lost, charge refunded, closed with a deduction), every session placed ahead and an open reschedule proposal go back to the plan by the freeze's own release (no strike, no allowance or cap spent, the host's waiters told), with no pause mark written when no pause happened, and the plan's end is set to the verdict time whether or not it was paused; the plan-end pass ends it through its usual path. A dispute first seen already decided (a created event that carries a verdict, or one the discovery pass finds) takes this verdict once, in the transaction that records it: lost ends the plan or the seat with no freeze, and won leaves the booking as it was.
  - **Class or webinar**: the room door (`resolveMeetingAccess`) refuses the seat whose own payment is disputed; nothing is written, so the seat is back when the dispute closes in the platform's favour, with no make-up for sessions missed. A dispute settled against the platform ends the seat in the verdict's transaction (history reason `payment_dispute_lost`); its room access is revoked and its place opens to the waitlist. What is undelivered at the verdict and still held, less what the bank returned, is stamped owed in the same transaction (`dispute-lost:<disputeRowId>:pay:<paymentId>`, `releasedSeatOwedPaise` in `lib/booking/class-series.ts`) and the refund sweep sends it. The event runs on. A refund the payment already owed when the verdict arrives (the event was cancelled, or the learner left, while the seat was disputed) comes off by what the bank returned (`netOwedOfDisputeReturn`), so the learner ends with what is undelivered and not already returned whichever came first, the cancel or the verdict.
  - **A verdict with no figure** (lost, charge refunded or closed, with no deduction recorded) books nothing final and leaves the booking frozen (`settleDisputeVerdict`, `BOOKING_FROZEN_DISPUTE_WHERE`); the fill that records the figure runs the settlement and the booking's verdict once, in its own transaction, and that verdict nets a cancel's owed refund only when the refund was stamped before the dispute's `decidedAt`. Meanwhile nothing is netted by that dispute. The refund drive keeps the marker, spends no attempt and rests it for 6 hours while the figure is missing (`awaitsDisputeFigure` in `lib/payments/operations/refund-owed.ts`, read before the drive, again inside the refund's own transaction, and before a zero balance may clear the marker). The replay or discovery walk that fills the figure (`fillUnrecordedDeduction`, a compare-and-set on the missing figure) reduces the marker by it in the same transaction and makes it due (`netOwedOnDisputeFigure`); the refund sweep sends the rest under the marker's own key, so a replay pays nothing twice. Seven days after the dispute's `decidedAt` with no figure, the Refunds needs-human list carries one row for the payment (`readStuckOwedRefunds` in `lib/backoffice/needs-human.ts`) with a "Record the amount taken" action (`POST /api/admin/disputes/[disputeId]/deduction`), which runs the same fill and settlement, until the figure arrives or the marker clears.
  - **Notices**: the freeze and the resume use the general notice bell (`general-announcement`), whose title and body are free text, so each reads correctly whether or not a session was placed. Neither has an email of its own. A verdict against the platform sends the two sides nothing of its own: the sessions it returns are cancelled with no per-session notice, and the plan-end pass's plan-ended bell is the one notice both get, never a paused notice followed by an ended one.
  - **Limit**: the pause mark's time is when the freeze was applied, so a plan frozen late (by a redelivery or the poll) is extended from then, not from when the bank opened the dispute.

### 2. The expert bears a lost chargeback, delivered sessions included (existing behaviour, now stated)

- **Today and rule**: a lost dispute reverses the expert's share in proportion to the amount lost, all of it when the whole payment is lost (`settleLostDispute` in `app/api/webhooks/utils.ts`). A share not yet paid out is simply reversed. A share already paid in a completed payout becomes an amount the expert owes, net of the tax withheld on it (that tax is reversed separately); it is recovered from later payouts, or collected by operations when nothing was booked automatically. Operations contest a dispute by hand through the admin dispute route (`app/api/payments/disputes`), with a written summary and uploaded documents; nothing attaches attendance records automatically, and a dispute raised before the first session has none. The owner's intent is that a dispute over delivered sessions is always contested with their attendance record; attaching it automatically is **(planned)** with no work scheduled. The terms an expert accepts must state who bears a lost dispute.
- **Example**: on the plan above, lost in full, the expert loses ₹6,000 for five sessions taught.
- **Abuse resisted**: collusion. If the platform absorbed the loss for delivered sessions, a learner and an expert acting together could charge back and keep the payout, and the platform would pay twice.
- **Alternative rejected**: the platform absorbs the loss for sessions with confirmed attendance. Kinder to experts, and one freelancing marketplace does this when its time-tracking rules were followed, but it opens the collusion route and needs a new ledger path.

### 3. A moderation ban refunds what was not delivered, whoever was banned **(built)**

- **Before**: a ban cancels the banned person's live bookings. A plan or a consultation is refunded its full remaining balance (`lib/moderation/cancel-user-engagements.ts`), delivered sessions included, and a plan with no session placed ahead is not collected at all. When the banned person is an expert, their class is cancelled and each seat is already refunded from its series ledger, keeping delivered sessions. When the banned person is a learner, their own class or webinar seat is refunded in full.
- **Rule**: a plan refunds its undelivered sessions in full and nothing for delivered ones, whoever was banned. A banned learner's class seat follows the same rule, and a webinar seat is refunded only if the webinar has not ended. Every live plan is collected, placed ahead or not. A consultation is a single session and keeps its full refund while that session has not been held. An operator can add a goodwill refund by hand in a serious case.
- **Example**: 8 of 24 sessions delivered, then a ban. The refund is ₹24,000, not ₹36,000, and the expert keeps ₹9,600 for the eight sessions taught. This holds whether the expert or the learner was banned. A learner banned after 3 of 8 class sessions is refunded ₹5,000, not ₹8,000.
- **Abuse resisted**: a learner who behaves badly enough to be banned no longer gets eight delivered sessions for free.

### 4. A conduct-removal case that support does not decide in time refunds what was not delivered **(built)**

- **Before**: a host removes a learner from a class for conduct. The seat is released with no refund and support has 72 hours to decide. If the deadline passes, the learner is refunded the full remaining balance of the seat (`lib/support/conduct-removal-case.ts`).
- **Rule**: on lapse, refund the undelivered sessions only, measured at the moment of removal. A session that was under way when the learner was removed counts as not delivered: the learner was put out of the room and support did not rule against them in time, so the doubt goes to the learner.
- **Example**: removed after session 3 of 8, or ten minutes into session 4. The refund is ₹5,000, not ₹8,000, and the host keeps ₹2,400 for three sessions taught. The host no longer pays for the platform's missed deadline. A webinar seat removed while the webinar is running is refunded in full; one removed after it ended is refunded nothing.
- **Abuse resisted**: a host cannot remove a learner five minutes into a session and keep that session's pay by default.

### 5. One seat's dispute does not stop a class being cancelled **(built)**

- **Before**: the cancel route (`app/api/appointments/[appointmentId]/cancel/route.ts`) refuses while any payment on the booking is disputed. A class is one booking carrying every seat's payment, so one seat's dispute blocks the host and staff from cancelling the class for all twenty.
- **Rule**: the booking-wide refusal applies to 1:1 bookings only. A class or a webinar can be cancelled or re-timed; every other seat is refunded as usual, and the disputed seat's refund waits for its dispute.

### 6. An expert who does not turn up to a plan session is held to account **(planned)**

- **Today**: the session quietly returns to the learner's allowance. Nobody is told, no strike is recorded (the detector in `scripts/appointments/detect-consultant-no-shows.ts` covers consultations only), and the plan's end does not move.
- **Rule**: once the no-show is confirmed (the 48-hour report window closes, or a report confirms it), both sides are told, the plan's end moves out 7 days so the session can be retaken, and a strike is recorded.

### 7. An expert can drop one plan session honestly **(planned)**

- **Today**: an expert who cannot make one session can propose a new time (the learner must accept), cancel the whole plan, or not show up. The learner can return a session to the plan twice with 24 hours' notice (`lib/booking/session-return-rules.ts`); the expert has no equivalent.
- **Rule**: an "I can't make this session" action. The session returns to the plan, the plan's end moves out 7 days, and both sides are told. There is no strike with 24 hours' notice or more, and a strike inside 24 hours. At most two strike-free uses per plan.
- **Abuse resisted**: the cap of two stops an expert stretching a paid plan for months, and the strike inside 24 hours keeps short-notice cancelling costly.

### 8. The expert's reschedule cap counts per session **(planned)**

- **Today**: an expert may reschedule twice per booking in total, however many sessions it has; a learner may move each session twice (`lib/booking/reschedule-caps.ts`).
- **Rule**: an expert may move each session at most twice, the learner's rule. A single-session consultation is unchanged.
- **Example**: on the plan, an expert who moved two sessions in the first three weeks is no longer left with nothing but cancelling or not showing for the other nine weeks.

### 9. Leaving a class follows one ladder before and after the first session **(planned)**

- **Today**: before any session has been held, a learner inside the host's refund window (24 hours by default) is refused and gets nothing. After the first session, the same learner can leave and is refunded each remaining session on the notice ladder (`lib/booking/seat-leave.ts`).
- **Rule**: one ladder throughout. Each remaining session refunds at its own notice tier: in full at 24 hours or more, half between 2 and 24 hours, nothing under 2 hours.
- **Example**: five hours before session 1 the refund is ₹7,500 (half of session 1, all of sessions 2 to 8). Under the old behaviour it was ₹0 five hours before and ₹7,000 one hour after.

### 10. A class pays the expert once, after its last session (existing behaviour, now stated)

- **Today and rule for launch**: a class seat's earning is released 24 hours after the last session ends, plus 3 days for a new expert (`lib/payments/payouts/earnings-hold.ts`, gate in `scripts/earnings/release-earnings.ts`). The class creation form and the earnings page must say so **(planned)**. A plan pays per delivered cycle.
- **Example**: a class running 5 January to 23 March pays its ₹1,28,000 (20 seats) on 24 March.
- **Later**: paying for each delivered class session after its own hold. The design, the peer practice and the fraud cases are in issue #3053.

### 11. Operator rulings on session outcomes **(built)**

These four extend the [session outcome report window](2026-11-23-session-outcome-report-window.md) record, whose "As built" section names the code. Each bullet states the rule, then where the build differs.

- When an operator marks "expert absent" on a consultation, the expert always gets a strike and the learner always gets the money back where money was paid. A consultation is one call, and it has no make-up feature, so nothing waits 14 days. A booking still live is cancelled and refunded in full. A booking that had already completed, or a session already voided as cut short, is refunded in full at once. An unpaid booking records the strike only. During a declared outage the operator is refused, because an outage is not the expert's fault. _As built:_ the unpaid booking's session is also voided. Two cases get no refund from this door: a booking already cancelled keeps what its cancellation paid and records the strike only, and a paid booking whose other sessions stand is refused (`NO_SHOW_OTHER_SESSIONS_STAND`), which a consultation sold as one call should never be. While another session of the booking is still undecided the door refuses and asks for that session first (`NO_SHOW_SIBLING_SESSION`).
- A session that was voided and not yet settled is refunded in full whoever cancels the booking, because it was not delivered and that was not the learner's doing: a ₹1,000 consultation whose session was cut short and voided pays ₹1,000 back when the learner cancels it. The cancellation settles that session, so an operator's later "expert absent" on the cancelled booking adds only the strike. While the void's negative verdict is unconfirmed the booking cannot be cancelled by anyone, as a class cannot: every money effect of an unconfirmed void waits for its confirmation, and a cancel does not settle a session that awaits its verdict. The refusal says what is waiting, that it is confirmed within 48 hours or by support, and that the session is refunded in full once confirmed. If the verdict is overturned to held, the session was delivered and the booking can no longer be cancelled. _As built:_ the 100 % applies to a consultation's void once any negative verdict on it is confirmed (`unsettledVoidIds` in `lib/booking/cancellation-scope.ts`); the refusal is 409 `CANCEL_WAITS_FOR_VERDICT` at the cancel and its preview, and a consultation that cost nothing is not refused. A plan's voided session is priced as an unused session of the plan, at the ladder's top rung, and a paid plan's cancel is refused in the same way while one of its voids carries an unconfirmed negative verdict (a moderation ban's cancel of a plan is not).
- While any session of a plan carries a "learner absent" verdict that nobody has confirmed, no tranche of that plan is released. A verdict on strong evidence that nobody disputes is confirmed when its 48-hour window closes, so it holds the plan about 48 hours. Windows can overlap: a second absence 24 hours after the first keeps the plan held until the second window closes, 72 hours after the first opened. A weak or disputed verdict holds the plan until an operator decides, with no cap; the ageing alert on the operator queue chases it (`alertStaleNeedsHuman`, after `NEEDS_HUMAN_ESCALATE_DAYS`). _As built:_ as stated. A dated tranche still does not wait for the plan's later sessions (`RELEASE_GATES_BESIDE_DELIVERY` in `scripts/earnings/release-earnings.ts`).
- When an operator relabels a void that was waiting for confirmation, the 14-day make-up window counts from the relabel, the date the learners were told. _As built:_ a void that was already confirmed, or never needed a confirmation, keeps the start it had.

### 12. Smaller rules decided without alternatives **(planned)**

- **(built)** An erasure request processed by an admin runs the same live-booking check as a self-serve account deletion (`liveBookingsForUser` in `lib/compliance/erasure/scrub-user.ts`), so a learner with a live plan is not scrubbed while the plan runs on. The check also counts a paid seat on a class or webinar until its last session ends, on both doors.
- A learner is told when a week of their plan closes with sessions unplaced, with the way to cancel for a refund; operations are told after two such weeks in a row.
- A learner is told after two absences in a row what is left on the plan and how to cancel it.
- A learner whose plan-end refund is waiting on a session under review is told the plan is in review.

## What peers do

Cited briefly to justify the rules above. These are from public search summaries read on 2026-11-25; the source pages were not opened, so each is indicative, not authoritative.

| Question                                           | Public practice found                                                                                                                                                                                                                    |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An expert misses one lesson of a package           | Preply, italki, Wyzant and Outschool credit, refund or reschedule that one lesson; the rest of the package stands                                                                                                                        |
| Who bears a lost chargeback                        | Preply, italki, Airbnb and Outschool recover it from the tutor or host; Upwork absorbs it only when its tracking rules were followed                                                                                                     |
| When a teacher is paid for a multi-session product | Topmate and Exly (India): within about a week of each session. UrbanPro (India): after all classes or by milestone. Preply: after each confirmed lesson. Outschool: 7 to 10 days after a fixed-length course starts. Maven: at enrolment |
| A session lost to a platform outage                | The teacher is paid when it is made up, and not paid if it is refunded                                                                                                                                                                   |
| Pausing a subscription                             | Preply lets a learner pause once per 28-day cycle; this product has no pause and offers two session returns instead                                                                                                                      |

## Rules that stay as they are, stated so they can be published

The walk found these existing rules to be sound but nowhere stated to the people they bind.

1. A plan week that passes with sessions unplaced cannot be caught up later. The sessions come back as money when the plan ends.
2. There is no pause. A learner can return a session twice, each with 24 hours' notice and each extending the plan 7 days, or cancel the plan.
3. A learner's cancel of a whole plan refunds never-placed sessions in full and placed ones on the 24-hour and 2-hour ladder. One placed session inside 24 hours cannot be cancelled on its own for a part refund; an absence counts as delivered.
4. An expert's cancel refunds every undelivered session in full whatever the notice, and records a strike. This includes a class called off for low enrolment.
5. A missed class session is not refunded. The recording is the remedy.
6. A cancelled or voided class session has 14 days to be made up before it refunds.
7. A sold plan keeps the price, cadence, session length and split it was sold with. An expert's later edits apply to new buyers only.
8. A new payout account waits 48 hours before it is used.
9. A refund for a session lost to a platform outage reduces the expert's earning for that session unless the session is made up.

## Not verified here

- Every "Today" statement is from reading code, not from running it. Amounts follow from the stated unit prices.
- The peer practice comes from search summaries, not from the platforms' own pages.
- These situations were not traced and are not decided here: an organisation-sponsored learner who leaves the organisation or whose organisation is suspended mid-plan; a missing or changed payout account and a reversed payout mid-plan; mid-series edits to a class (capacity, price, added sessions); a co-presenter removed mid-series.
- Whether holding a class expert's share until the series ends fits the platform's arrangement with its payment aggregator is a question for the accountant and counsel.

## Build plan

| Rules                               | Work                                                                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 3, 4, 5 and the erasure check in 12 | One pull request: bans, lapsed removal cases, class cancel under a seat dispute, admin erasure                       |
| 1                                   | Its own pull request, after the refunds and disputes work in flight merges, because both change the dispute handlers |
| 6, 7, 8, 9 and the notices in 12    | One pull request, after the session outcome reports work merges, because rule 6 builds on confirmed voids            |
| 10 (wording)                        | With the checkout and notices work                                                                                   |
| 11                                  | In the session outcome reports pull request                                                                          |
