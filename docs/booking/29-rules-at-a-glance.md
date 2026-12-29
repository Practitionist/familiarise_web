---
title: Booking rules at a glance
type: reference
audience: the owner and anyone who needs a rule or its number without reading code
status: live
last-reviewed: 2026-12-29
---

# Booking rules at a glance

What are the rules, with their numbers, for each kind of booking? One table per product. The rules every booking shares come first and are not repeated below.

**Who can change it:** **Code** means only a code change. **Expert** means the expert sets it, on the plan or in settings. **Admin** and **Organisation** mean they set it in their own pages. A test compares the numbers here with the code, so a changed number fails until this page is updated.

A **strike** is a private mark on an expert's record. A **miss** is a session the expert's side cancelled or did not deliver.

## 1. Every booking

| Id  | Rule                                                                                  | Number                                | Who can change it | Enforced by                                                               | Why                                                     |
| --- | ------------------------------------------------------------------------------------- | ------------------------------------- | ----------------- | ------------------------------------------------------------------------- | ------------------------------------------------------- |
| A1  | Cancelling stops this long before the start                                           | 15 minutes                            | Code              | `CANCEL_FREEZE_BEFORE_START_MS` (`lib/booking/session-window.ts`)         | [Cancelling](./08-cancellation-flow.md)                 |
| A2  | Refund when the expert, their organisation or our staff cancel                        | 100% of what was not delivered        | Code              | `EXPERT_INITIATED_PCT` (`lib/payments/operations/cancellation-policy.ts`) | [Cancelling](./08-cancellation-flow.md)                 |
| A3  | Reminders before a session                                                            | 24 hours, 1 hour and 15 minutes       | Code              | `REMINDER_WINDOWS` (`scripts/appointments/send-appointment-reminders.ts`) | [Sweeps](./13-cron-jobs-and-background-tasks.md)        |
| A4  | The room opens before the start                                                       | 15 minutes                            | Code              | `LEARNER_JOIN_WINDOW_MS` (`lib/appointments/occurrences.ts`)              | [Late joiners](./24-late-joiners.md)                    |
| A5  | A learner who does not come                                                           | No refund; the expert is paid         | Code              | `classifySessionOutcome` (`lib/booking/session-outcome.ts`)               | [Outcomes](./26-session-outcomes.md)                    |
| A6  | A session does not count when nobody from the expert's side is in the room for        | 15 minutes, or half a shorter session | Code              | `VOID_LOSS_MINUTES` (`lib/booking/session-outcome.ts`)                    | [Outcomes](./26-session-outcomes.md)                    |
| A7  | A co-host runs the session for the expert; or only a co-host is missing               | Counts as held                        | Code              | `classifySessionOutcome` (`lib/booking/session-outcome.ts`)               | [Outcomes](./26-session-outcomes.md)                    |
| A8  | Time to object before a missed session is final                                       | 48 hours                              | Code              | `OUTCOME_REPORT_WINDOW_HOURS` (`lib/booking/misses.ts`)                   | [Outcomes](./26-session-outcomes.md)                    |
| A9  | Strikes that make our team review an expert                                           | 3 in 90 days                          | Code              | `EXPERT_STRIKE_THRESHOLD` (`lib/booking/expert-reliability-rules.ts`)     | [Exit right](./27-leaving-removal-and-freezes.md)       |
| A10 | Extra wait before a new expert is paid                                                | 3 days                                | Code              | `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`)                  | [Payouts](../finance/40-payouts/01-how-payouts-work.md) |
| A11 | An expert is new until their first earning is this old and they have earned this much | 30 days and ₹10,000                   | Code              | `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`)                  | [Payouts](../finance/40-payouts/01-how-payouts-work.md) |
| A12 | Taken times one learner may wait for                                                  | 3                                     | Code              | `BACKUP_INTEREST_CAP` (`lib/booking/interest/backup-interest-list.ts`)    | [After the sale](./25-rules-after-the-sale.md)          |
| A13 | Accounts that can't book, request a session or take a product                         | Staff and admin                       | Code              | `refuseBackofficeBuyer` (`lib/auth/backoffice-buyer.ts`)                  | [Trials](./09-trials.md)                                |
| A14 | No new bookings while the learner's account deletion request is open                  | Until it is taken back or refused     | Code              | `assertAccountTakesBookingsInTx` (`lib/booking/account-closing.ts`)       | [Trials](./09-trials.md)                                |
| A15 | Teams an expert may join while an organisation holds them exclusively                 | That organisation's plans             | Code              | `inviteCollaborator` (`lib/collaborators/service.ts`)                     | [Teams](../collaborators/02-permissions-and-roles.md)   |

An expert who cancels a confirmed booking gets one strike. Their organisation and our staff never cause one.

**Pay for a session later ruled not held.** On a class or a mentorship, pay already released (K11, M15) is taken back if it has not been sent to the bank, also out of a payout being prepared. Example: ₹800 for session 3 is ready on Monday, staff void session 3 on Tuesday, and Friday's payout leaves it out. If the session is later ruled held, or made up, the pay is dated and released again. In full: [pay for a session not held](./30-pay-for-a-session-not-held.md).

**When the bank already has that pay, it depends on whose fault it was.** The learner's refund is the same either way. A payout we marked failed counts as at the bank once the bank confirms it.

| Why the session was not held                      | The expert's pay for it                                              | Example: ₹1,500 refunded, ₹1,200 of it the expert's |
| ------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------- |
| The expert was absent or cut it short             | Comes back from later payouts; each payout still sends at least ₹250 | The expert owes ₹1,200                              |
| A platform problem, or any cause not the expert's | The expert keeps it; the platform bears it                           | The platform bears ₹1,200                           |

**A learner who left, was removed or was banned, or whose seat ended with a lost payment dispute,** and paid for a session later ruled not held gets that session's price back once the ruling is final, by itself and once. On a class cancelled as a whole, staff decide each seat. Example: a learner keeps session 1 (₹1,500) and leaves; session 1 is confirmed cut short, so ₹1,500 goes back and the expert's unsent ₹1,200 is taken back.

**A second refund waits for the first.** While one refund is being sent, the next on the same payment waits and is then paid by itself. Example: ₹24,000 is being sent when session 8 is confirmed as missed; its ₹1,500 follows.

**An organisation's share of a learner who left** is paid after that learner's own sessions, not after the class: the sessions were held, so the share is earned, and the expert is paid for them on the same basis. Example: the learner keeps session 1 (₹1,500) and leaves; the organisation's ₹300 is released seven days later, while the class runs on. If session 1 still waits for its verdict or its refund, so does the ₹300.

## 2. One-to-one sessions

| Id  | Rule                                                            | Number                                                | Who can change it          | Enforced by                                                                               | Why                                                     |
| --- | --------------------------------------------------------------- | ----------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| C1  | Length                                                          | 30 minutes to 8 hours                                 | Expert                     | `sittingDurationInHoursSchema` (`schemas/plans.ts`)                                       | [Offerings](./02-event-types-and-validation.md)         |
| C2  | Who picks the time                                              | The learner, from the expert's hours                  | Expert                     | `ExpertProfile.bookingMode` (the expert's settings)                                       | [Requests](./11-requests-and-approval.md)               |
| C3  | Notice to book and pay at once                                  | 15 minutes                                            | Code                       | `MINIMUM_BOOKING_LEAD_TIME_MINUTES` (`lib/payments/constants.ts`)                         | [Overview](./00-architecture-decisions.md)              |
| C4  | Notice for a paid request the expert reviews first              | 2 hours                                               | Code                       | `UNPAID_APPROVAL_LEAD_TIME_MS` (`lib/booking/lead-time.ts`)                               | [Requests](./11-requests-and-approval.md)               |
| C5  | How far ahead it can be booked                                  | 90 days                                               | Code                       | `MAX_BOOKING_HORIZON_DAYS` (`lib/booking/lead-time.ts`)                                   | [Overview](./00-architecture-decisions.md)              |
| C6  | Time to pay at checkout                                         | 30 minutes                                            | Code                       | `DIRECT_CHECKOUT_HOLD_MS` (`lib/payments/constants.ts`)                                   | [Checkout](./10-checkout-payment-integration.md)        |
| C7  | Time for the expert to answer a request                         | 48 hours                                              | Code                       | `PENDING_CONSULTATION_EXPIRATION_HOURS` (`scripts/appointments/expire-stale-requests.ts`) | [Requests](./11-requests-and-approval.md)               |
| C8  | Time to pay after the expert says yes, with a reminder half way | 24 hours, reminder after 12                           | Code                       | `APPROVAL_PAYMENT_EXPIRATION_HOURS` (`lib/payments/constants.ts`)                         | [Requests](./11-requests-and-approval.md)               |
| C9  | Requests one learner may have waiting                           | 3                                                     | Code                       | `MAX_ACTIVE_REQUESTS_PER_USER` (`lib/booking/request-caps.ts`)                            | [Requests](./11-requests-and-approval.md)               |
| C10 | Requests an expert takes at once                                | No limit until set                                    | Expert                     | `capacityRefusal` (`lib/booking/request-caps.ts`)                                         | [Requests](./11-requests-and-approval.md)               |
| C11 | Moves of a session                                              | 2 by the learner, 2 by the expert                     | Code                       | `MAX_LEARNER_RESCHEDULES` (`lib/booking/reschedule-caps.ts`)                              | [Moving](./07-rescheduling-flow.md)                     |
| C12 | A move closer than this needs the other person's yes            | 24 hours                                              | Code                       | `RESCHEDULE_MIN_LEAD_HOURS` (`lib/booking/lead-time.ts`)                                  | [Moving](./07-rescheduling-flow.md)                     |
| C13 | Longest time to answer a proposed new time                      | 72 hours                                              | Code                       | `PROPOSAL_MAX_LIFETIME_HOURS` (`lib/booking/reschedule-proposals.ts`)                     | [Moving](./07-rescheduling-flow.md)                     |
| C14 | Refund when the learner cancels                                 | 24 hours before: 100%; 2 hours before: 50%; later: 0% | Organisation, when it pays | `PLATFORM_DEFAULT_TIERS` (`lib/payments/operations/cancellation-policy.ts`)               | [Cancelling](./08-cancellation-flow.md)                 |
| C15 | The expert does not come                                        | Full refund and one strike                            | Code                       | `confirmClosedOutcomes` (`lib/booking/session-outcome-sweep.ts`)                          | [Outcomes](./26-session-outcomes.md)                    |
| C16 | The expert leaves too early: refund after                       | 14 days                                               | Code                       | `MAKEUP_WINDOW_DAYS` (`lib/booking/misses.ts`)                                            | [Outcomes](./26-session-outcomes.md)                    |
| C17 | Moved and left without a time: cancelled and refunded after     | 7 days, or 48 hours after the old start if sooner     | Code                       | `PARKED_MAX_DAYS` (`lib/booking/parked-booking.ts`)                                       | [Moving](./07-rescheduling-flow.md)                     |
| C18 | The expert's pay is released after the session                  | 48 hours                                              | Code                       | `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`)                                  | [Payouts](../finance/40-payouts/01-how-payouts-work.md) |

## 3. Mentorships

Moves and the learner's refund follow C11 to C14. The refund is on the sessions not yet held.

| Id  | Rule                                                                                                 | Number                                                                 | Who can change it | Enforced by                                                                | Why                                                     |
| --- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------- |
| M1  | Sessions a week                                                                                      | 1 to 7                                                                 | Expert            | `sessionsPerWeekSchema` (`schemas/plans.ts`)                               | [Offerings](./02-event-types-and-validation.md)         |
| M2  | Length of a session                                                                                  | 30 minutes to 4 hours                                                  | Expert            | `sessionDurationInHoursSchema` (`schemas/plans.ts`)                        | [Offerings](./02-event-types-and-validation.md)         |
| M3  | Length of the plan                                                                                   | 1 to 24 months, or 1 to 52 weeks                                       | Expert            | `MentorshipPlanSchema` (`schemas/plans.ts`)                                | [Offerings](./02-event-types-and-validation.md)         |
| M4  | How far ahead a plan may start                                                                       | 90 days                                                                | Code              | `PLAN_START_HORIZON_DAYS` (`lib/payments/checkout/renewal.ts`)             | [Plans](./16-recurring-events-journey.md)               |
| M5  | Who sets the times                                                                                   | The expert, one plan week at a time                                    | Code              | `mentorshipEntitlement` (`lib/booking/entitlement.ts`)                     | [Plans](./16-recurring-events-journey.md)               |
| M6  | First sessions must have times after payment, or the plan is refunded in full                        | 48 hours                                                               | Code              | `PAID_UNALLOCATED_HOURS` (`scripts/appointments/expire-stale-requests.ts`) | [Requests](./11-requests-and-approval.md)               |
| M7  | Reminders to the expert before that                                                                  | 12, 24 and 36 hours                                                    | Code              | `MENTORSHIP_NUDGE_HOURS` (`scripts/appointments/expire-stale-requests.ts`) | [Requests](./11-requests-and-approval.md)               |
| M8  | Reminders to set a later week's times, after it starts                                               | 0, 1 and 3 days                                                        | Code              | `WEEK_NUDGE_DAYS` (`lib/booking/week-nudge.ts`)                            | [Plans](./16-recurring-events-journey.md)               |
| M9  | Clients an expert takes on plans                                                                     | No limit until set, then 1 to 500                                      | Expert            | `MAX_ACTIVE_PLAN_CLIENTS_RANGE` (`schemas/plan-clients.ts`)                | [Plans](./16-recurring-events-journey.md)               |
| M10 | Sessions a learner may give back to the plan                                                         | 2 per plan, 24 hours ahead                                             | Code              | `RETURN_CAP` (`lib/booking/session-return-rules.ts`)                       | [Plans](./16-recurring-events-journey.md)               |
| M11 | Sessions an expert may give up with no strike, 24 hours ahead; a late or a further one adds a strike | 2 per plan                                                             | Code              | `FREE_DROPS` (`lib/booking/session-drop-rules.ts`)                         | [Moving](./07-rescheduling-flow.md)                     |
| M12 | The plan runs longer for each of those                                                               | 7 days                                                                 | Code              | `RETURN_EXTENSION_MS` (`lib/booking/session-return-rules.ts`)              | [Plans](./16-recurring-events-journey.md)               |
| M13 | The expert does not come                                                                             | The session goes back to the plan; one strike                          | Code              | `planNoShowEffect` (`lib/booking/plan-no-show-rules.ts`)                   | [Outcomes](./26-session-outcomes.md)                    |
| M14 | Sessions never used by the plan's end                                                                | Their share is refunded                                                | Code              | `mentorshipPlanEnd` (`lib/booking/entitlement.ts`)                         | [Plans](./16-recurring-events-journey.md)               |
| M15 | The expert's pay is released after each week's last session                                          | 7 days                                                                 | Code              | `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`)                   | [Payouts](../finance/40-payouts/01-how-payouts-work.md) |
| M16 | A session has ended with no result yet when the plan is cancelled                                    | Its result decides: held, the expert is paid; not held, it is refunded | Code              | `resolveBookingRefundContext` (`lib/booking/cancellation-scope.ts`)        | [Cancelling](./08-cancellation-flow.md)                 |

## 4. Webinars

| Id  | Rule                                                                          | Number                                        | Who can change it  | Enforced by                                                                            | Why                                                     |
| --- | ----------------------------------------------------------------------------- | --------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| W1  | Most seats                                                                    | 200                                           | Expert, up to this | `MAX_GROUP_SESSION_PARTICIPANTS` (`lib/events/capacity.ts`)                            | [Offerings](./02-event-types-and-validation.md)         |
| W2  | Length                                                                        | 30 minutes to 8 hours                         | Expert             | `sittingDurationInHoursSchema` (`schemas/plans.ts`)                                    | [Offerings](./02-event-types-and-validation.md)         |
| W3  | Notice to publish                                                             | 1 hour                                        | Code               | `EVENT_SCHEDULE_LEAD_MS` (`lib/booking/event-time-rules.ts`)                           | [Offerings](./02-event-types-and-validation.md)         |
| W4  | Seats are sold                                                                | Until it starts                               | Code               | `webinarSaleClosed` (`lib/booking/webinar-sale.ts`)                                    | [Late joiners](./24-late-joiners.md)                    |
| W5  | Time to pay for a seat                                                        | 12 minutes                                    | Code               | `SEAT_GATEWAY_TIMEOUT_MS` (`lib/payments/constants.ts`)                                | [Late joiners](./24-late-joiners.md)                    |
| W6  | A learner may leave with a full refund until                                  | 24 hours before; the expert may set up to 168 | Expert             | `EVENT_REFUND_WINDOW_HOURS_DEFAULT` (`lib/payments/operations/cancellation-policy.ts`) | [Leaving](./27-leaving-removal-and-freezes.md)          |
| W7  | Moves once a seat is sold                                                     | 2, each 24 hours ahead                        | Code               | `SOLD_EVENT_MOVES` (`lib/booking/event-move-limit.ts`)                                 | [Moving](./07-rescheduling-flow.md)                     |
| W8  | After a move, buyers may leave with a full refund for                         | 7 days, never past the new start              | Code               | `RETIME_FREE_LEAVE_MAX_MS` (`lib/booking/retime-leave.ts`)                             | [Leaving](./27-leaving-removal-and-freezes.md)          |
| W9  | The expert does not come: time to offer one new date, or everyone is refunded | 3 days, and one strike                        | Code               | `WEBINAR_NEW_DATE_DAYS` (`lib/booking/misses.ts`)                                      | [Moving](./07-rescheduling-flow.md)                     |
| W10 | Sold-out webinars and classes one learner may wait for                        | 5                                             | Code               | `EVENT_WAITLIST_USER_CAP` (`lib/booking/event-waitlist.ts`)                            | [After the sale](./25-rules-after-the-sale.md)          |
| W11 | The expert's pay is released after the webinar                                | 48 hours                                      | Code               | `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`)                               | [Payouts](../finance/40-payouts/01-how-payouts-work.md) |

## 5. Classes

Seats, time to pay, waiting lists and the free leave after a move follow W1, W5, W8 and W10.

| Id  | Rule                                                         | Number                                                                                           | Who can change it | Enforced by                                                                 | Why                                                     |
| --- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ----------------- | --------------------------------------------------------------------------- | ------------------------------------------------------- |
| K1  | Sessions                                                     | 1 to 7 a week for 1 to 24 months                                                                 | Expert            | `ClassPlanSchema` (`schemas/plans.ts`)                                      | [Offerings](./02-event-types-and-validation.md)         |
| K2  | Most sessions in one day                                     | 2                                                                                                | Code              | `MAX_CLASS_SESSIONS_PER_DAY` (`utils/scheduling-engine/sessionCaps.ts`)     | [Classes](./16-recurring-events-journey.md)             |
| K3  | When it can be sold                                          | Once every session has a time                                                                    | Code              | `classEnrolmentFrom` (`lib/booking/class-enrolment.ts`)                     | [Classes](./16-recurring-events-journey.md)             |
| K4  | Joining late                                                 | Closed after the first session starts, unless allowed; a late learner pays only for what is left | Expert            | `classEnrolmentFrom` (`lib/booking/class-enrolment.ts`)                     | [Late joiners](./24-late-joiners.md)                    |
| K5  | Refund for each session left when a learner leaves           | 24 hours before: 100%; 2 hours before: 50%; later: 0%                                            | Code              | `PLATFORM_DEFAULT_TIERS` (`lib/payments/operations/cancellation-policy.ts`) | [Leaving](./27-leaving-removal-and-freezes.md)          |
| K6  | Moves of the whole class once a seat is sold                 | 2                                                                                                | Code              | `SOLD_EVENT_MOVES` (`lib/booking/event-move-limit.ts`)                      | [Moving](./07-rescheduling-flow.md)                     |
| K7  | Moving one session                                           | Once; a learner may take back that session's share                                               | Code              | `moveClassSessions` (`lib/booking/class-session-move.ts`)                   | [Moving](./07-rescheduling-flow.md)                     |
| K8  | A missed session must be made up, or its share is refunded   | 14 days                                                                                          | Code              | `MAKEUP_WINDOW_DAYS` (`lib/booking/misses.ts`)                              | [Outcomes](./26-session-outcomes.md)                    |
| K9  | Misses that let every learner leave with the rest refunded   | 3 in 30 days, or 3 in all (15% of a longer class)                                                | Code              | `EXIT_WINDOW_MISSES` (`lib/booking/class-series.ts`)                        | [Exit right](./27-leaving-removal-and-freezes.md)       |
| K10 | The host ends the class early                                | Only after one session was held; the rest is refunded                                            | Expert            | `endEarlyState` (`lib/booking/class-end-early-rules.ts`)                    | [Cancelling](./08-cancellation-flow.md)                 |
| K11 | The expert is paid for each session held, this long after it | 7 days                                                                                           | Code              | `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`)                    | [Payouts](../finance/40-payouts/01-how-payouts-work.md) |

A missed class session is not a strike. It counts towards K9.

## 6. Trials

| Id  | Rule                                                           | Number                                                 | Who can change it              | Enforced by                                                         | Why                      |
| --- | -------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------ | ------------------------------------------------------------------- | ------------------------ |
| T1  | Length                                                         | 30 or 60 minutes                                       | Expert                         | `TRIAL_DURATION_MINUTES` (`schemas/trial-length.ts`)                | [Trials](./09-trials.md) |
| T2  | Price                                                          | Free, or the expert's price above our minimum          | Expert; Admin sets the minimum | `PlatformPricingConfig.minTrialPricePaise`                          | [Trials](./09-trials.md) |
| T3  | Trials with the same expert                                    | One; a cancelled one does not count                    | Code                           | `blockingTrialWhere` (`lib/trials/eligibility.ts`)                  | [Trials](./09-trials.md) |
| T4  | Trials one learner may ask for in a day                        | 3 in 24 hours                                          | Code                           | `MAX_TRIALS_PER_DAY` (`lib/trials/book-trial.ts`)                   | [Trials](./09-trials.md) |
| T5  | Notice to book                                                 | 15 minutes if free, 2 hours if paid                    | Code                           | `leadMsFor` (`lib/booking/lead-time.ts`)                            | [Trials](./09-trials.md) |
| T6  | Moves                                                          | 1 by each side, 24 hours ahead                         | Code                           | `MAX_TRIAL_RESCHEDULES_PER_SIDE` (`lib/booking/reschedule-caps.ts`) | [Trials](./09-trials.md) |
| T7  | The expert does not come                                       | Full refund and one strike; the learner may book again | Code                           | `freeTrialPair` (`lib/trials/free-trial-pair.ts`)                   | [Trials](./09-trials.md) |
| T8  | Moved and left without a time: ended and refunded after        | 7 days                                                 | Code                           | `PARKED_MAX_DAYS` (`lib/booking/parked-booking.ts`)                 | [Trials](./09-trials.md) |
| T9  | A trial counts as leading to a plan bought within              | 30 days                                                | Code                           | `TRIAL_CONVERSION_WINDOW_MS` (`lib/trials/conversion.ts`)           | [Trials](./09-trials.md) |
| T10 | Free trials for a learner who has not paid for a booking since | 3 in 30 days                                           | Code                           | `MAX_FREE_TRIALS` (`lib/trials/free-trial-limit.ts`)                | [Trials](./09-trials.md) |

A paid trial is paid for as in C8, and the learner's refund follows C14.

## 7. Extra sessions

Free sessions a host adds to a sold class or mentorship.

| Id  | Rule                                      | Number                         | Who can change it | Enforced by                                                        | Why                              |
| --- | ----------------------------------------- | ------------------------------ | ----------------- | ------------------------------------------------------------------ | -------------------------------- |
| E1  | How many                                  | 1 for every 4 sold, rounded up | Code              | `SOLD_SESSIONS_PER_EXTRA` (`lib/booking/extra-session-rules.ts`)   | [Extras](./28-extra-sessions.md) |
| E2  | Notice to add or move one                 | 24 hours                       | Code              | `RESCHEDULE_MIN_LEAD_HOURS` (`lib/booking/lead-time.ts`)           | [Extras](./28-extra-sessions.md) |
| E3  | Latest start after the class or plan ends | 14 days                        | Code              | `EXTRA_SESSION_WINDOW_DAYS` (`lib/booking/extra-session-rules.ts`) | [Extras](./28-extra-sessions.md) |
| E4  | Money, strikes and make-ups               | None                           | Code              | `extraSessionVerdict` (`lib/booking/extra-sessions.ts`)            | [Extras](./28-extra-sessions.md) |

## 8. Bookings with an organisation

| Id  | Rule                                                 | Number                                            | Who can change it | Enforced by                                                                                                 | Why                                                                                                               |
| --- | ---------------------------------------------------- | ------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| O1  | Who may book on the organisation's money             | An active member with a programme that covers it  | Organisation      | `resolveOrgFunding` (`lib/payments/checkout/org-funding.ts`)                                                | [Organisations](./17-org-funded-checkout.md)                                                                      |
| O2  | How many sessions a member may use                   | The programme's limit                             | Organisation      | `recordBookingUtilization` (`lib/api/organizations/program-helpers.ts`)                                     | [Organisations](./17-org-funded-checkout.md)                                                                      |
| O3  | Its own refund steps for the bookings it pays for    | Up to 6 steps                                     | Organisation      | `MAX_POLICY_TIERS` (`lib/payments/operations/cancellation-policy.ts`)                                       | [Organisations](./17-org-funded-checkout.md)                                                                      |
| O4  | Its staff set, move or make up an expert's sessions  | Only inside the expert's hours                    | Code              | `canOverride` (`lib/scheduling/allocate-route.ts`)                                                          | [Moving](./07-rescheduling-flow.md)                                                                               |
| O5  | After an expert leaves, who sets times still owed    | Only the expert                                   | Code              | `EXPERT_LEFT_ORGANISATION` (`app/api/organizations/[orgId]/appointments/[appointmentId]/allocate/route.ts`) | [Organisations](./17-org-funded-checkout.md)                                                                      |
| O6  | A booking the organisation and a member both pay for | Each is billed and refunded only for its own part | Code              | `owedBasePaise`, `takeCreditedBaseOff` (`lib/payments/billing/overage-base-carve.ts`)                       | [Extra charges](../finance/50-b2b/06-unpaid-member-charges.md#each-payer-is-billed-and-refunded-for-its-own-part) |

Example for O6: a ₹3,000 booking is ₹2,400 the organisation's and ₹600 the member's. Half is refunded, then the member never pays: the organisation is billed ₹300 of the ₹600, ₹1,500 in all. If it was billed ₹3,000 and the member then pays the ₹600, it is credited ₹600, and a full refund gives it ₹2,400, not ₹3,000.

## 9. Decided, not built yet

| Decision (28 December 2026)                                                                                                                                                               | Changes |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| **(planned)** A class may be sold once its first 4 weeks have times; the expert adds the rest later                                                                                       | K3      |
| **(planned)** In such a class, learners may leave after 14 days with no session ahead                                                                                                     | K9      |
| **(planned)** A learner may give back one newly added class session within 48 hours of the notice, if they already have a booking then or the date is outside the days the class promised | K7      |
| **(planned)** A class that promised recordings and has none for a session held: the host has 7 days to upload one or hold a free extra session. No automatic refund                       | K7      |
| **(planned)** An expert hears, at most once a week for each plan, that a mentorship sale was lost because their open hours are too few                                                    | M1      |

## Where in code

- The test that ties this page to the code: `__tests__/booking/rules-at-a-glance.test.ts`
- Every rule with its refusal and test: [up to the sale](./15-checklist.md) and [after the sale](./25-rules-after-the-sale.md)

## Deprecated & Superseded Approaches

- The numbers kept only in each topic page, with no list of who may change them.
