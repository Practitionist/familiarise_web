---
title: Plans and classes
type: explanation
audience: engineers changing how a mentorship or a class is sold, scheduled or ended
status: live
last-reviewed: 2027-01-01
---

# Plans and classes

How does a plan or a class run from purchase to its last session? A **mentorship** is one learner's plan of weekly sessions with one expert. A **class** is many learners on one shared run of sessions. Each purchase has one `Appointment` and one `AppointmentOccurrence` per session. Money and payouts are in [finance](../finance/README.md), co-hosts in [collaborators](../collaborators/00-overview.md).

|                  | Mentorship                           | Class                                                  |
| ---------------- | ------------------------------------ | ------------------------------------------------------ |
| Buyers           | One learner                          | Up to `maxParticipants` seats                          |
| Sessions         | 1 to 7 a week, 30 minutes to 4 hours | A fixed total, at most two a day                       |
| Who places times | The expert, one plan week at a time  | The host, all at once or in parts until a seat is sold |
| Status           | `Mentorship.status`                  | `Class.status`                                         |
| Trial            | Yes ([trials](./09-trials.md))       | No                                                     |
| Paid             | At checkout                          | Per seat at checkout                                   |

No certificate is issued for either.

## 1. A mentorship

### What is frozen at purchase

`purchaseTermsOf()` stamps the sessions sold (`sessionsTotal`, weeks times sessions a week, a month counting as four weeks), the weekly cap, the session length and the fixed plan end (`planEndsAt`) on the mentorship. A later plan edit applies to new buyers only. A weeks plan ends at the midnight closing its last week, so a 26-week plan of 3 sessions sells 78.

The buyer picks a start up to 90 days ahead. Checkout refuses a buyer who still has unscheduled sessions of the same plan (409 `MENTORSHIP_ALREADY_ACTIVE`) and an expert at their optional client limit (409 `PLAN_CLIENTS_FULL`). A first publish or a new cadence checks that it can be delivered at all ([offerings](./02-event-types-and-validation.md)). A renewal is possible from an approved or completed plan and never starts before that plan ends.

**A renewal follows the plan it renews.** A dropped, returned or missed session, an outage or a won dispute can end that plan later. In the same transaction (`followPlanEnd()`, `lib/booking/renewal-window.ts`) a renewal with no session set then starts at the new end, unpaid or paid. One with sessions set keeps them, overlaps the old plan, and ends later by as much, so no week is lost. **Decided** 1 January 2027 by the owner. Example: the old plan ends on 8 instead of 1 February; sessions set from 1 February stay, and the renewal ends a week later. A page or order that showed the earlier start gets 409 `PLAN_START_MOVED`; a payment already on its way buys the later one.

**A week before a plan ends, its learner may hear it once** ([when](../notifications/02-workflows-and-api.md)).

**A plan starts in the first week its expert has free time in.** Plan week 2 opens only once week 1 is full or over, so a plan with a full first week would be refunded after 48 hours. `judgePlanStart()` (`lib/booking/plan-start.ts`) looks from the picked start, week by week up to 90 days ahead, and the plan starts on the first day of the first week with room. Its weeks run from there. Checkout says "Your plan starts on 8 January. Your expert is full before that." Checkout decides it again before the gateway order and in the commit, and a changed start answers 409 `PLAN_START_MOVED` with `nextStartsAt`. A renewal follows it from the end of the plan it renews; past the 90 days, only its first week is looked at.

**With no free time at all, a plan is not sold.** When no plan week has room by the end of the 90th day on the expert's calendar, it is refused for every payer and for a renewal (409 `EXPERT_NO_FREE_TIME`): "This expert has no free time in the next 90 days. You can buy this plan once they open more hours." With only earlier weeks free, it asks for one. **Decided** 1 January 2027 by the owner. A ₹7,500 plan sold then would be refunded in 48 hours and lose about ₹265 in gateway fees. When this turns a buyer away, a bell and an email tell the expert to add hours (`lib/booking/no-free-time-notice.ts`): once, then weekly at most, never that somebody tried.

**Example.** On 1 January Riya opens a ₹7,500.00 plan of 5 sessions a week, 20 in all. Her expert is full until 7 January. The plan starts on 8 January, all 20 sessions fit, and it ends at midnight after 4 February.

**A first week with some free time keeps its start.** With 2 free days in week 1, none in week 2 and enough in weeks 3 and 4, 12 of 20 sessions count as fitting, because each later week opens on its own first day. A session that would end after its plan week, or after the plan, is never counted.

**Some open hours are enough to sell.** From that start, checkout counts how many sessions of the first weeks (four, or fewer for a shorter plan) can get a time in the expert's hours, after booked time and other sold plans' unplaced sessions. Those move to other free times of their week when that gives the new plan room; none is dropped. When some can't, the page asks for a tick above Pay. A changed start or a new count clears it. The page sends the missing number as `acceptedUnplacedSessions`, and the terms it shows (409 `PLAN_TERMS_CHANGED` when they changed). `assertMentorshipDemandRoom()` counts again before the gateway order and in the commit, answering 409 `ROOM_UNCONFIRMED` when more sessions lack a time than were accepted.

**A buyer holds one unpaid order of a plan.** Pay pressed again resumes it while its start and count still stand (`acceptRoomOnResume`). Another start or payer, or a plan the expert changed since, replaces it once the new sale has passed its checks: the old order is `EXPIRED` and its plan `CANCELLED`. Money that still arrives on the old one is refunded. A paid plan keeps its terms.

**Example.** Priya picks a 4-week plan of 3 sessions a week, and Hannah's hours still fit 6 of its 12 sessions. Priya reads "Only 6 of your 12 sessions in the first 4 weeks can get a time right now." With the tick, the request carries `acceptedUnplacedSessions: 6` and she pays for all 12. If another buyer takes one first, the server asks again. With none placed in 48 hours she is refunded in full; otherwise the rest is refunded when the plan ends.

**Example.** Priya buys Hannah's plan of 12 weeks, 2 sessions of an hour a week, for ₹12,000.00 (1,200,000 paise), starting Monday 11 January 2027 IST. The mentorship records 24 sessions and ends at midnight after 4 April.

### Placing sessions, one plan week at a time

Plan weeks are fixed seven-day blocks from the start day in the plan's zone. The open week is the current one, or the next once the current one is full. The allocator accepts at most `sessionsPerWeek` minus what that week already holds (`mentorshipEntitlement()`), and nothing is placed unless a person clicks. Each batch placed sends its own booked notice.

```mermaid
sequenceDiagram
  accTitle: Release a week, schedule it, roll on
  accDescr: A plan week opens, the expert is reminded, places the sessions by hand or with one tap, and the next week opens once this one is full or past.
  participant S as expire-stale-requests
  participant X as Expert
  participant A as Allocator
  participant D as Postgres
  S->>X: reminder, 09:00 on day 0, 1 and 3
  X->>A: place or auto-schedule this week
  A->>D: sessions for the open week only
  alt week now full
    D-->>X: next week is open
  else nothing placed
    D-->>X: the week stays owed
  end
  Note over D: repeat until the plan end
```

The reminder runs inside the stale-request job (`nudgeUnplacedPlanWeeks`), only between 08:00 and 21:00 in the expert's zone and outside their quiet hours. The auto search keeps a free day between sessions first, then packs. There is no soft reserve: another buyer can book a time this plan might have wanted.

The weekly reminder reads only `APPROVED` plans with a confirmed session. A new plan with nothing placed gets the 12, 24 and 36 hour nudges instead ([requests](./11-requests-and-approval.md#5-expiry)).

**Example.** Priya's first week is placed. On Monday 18 January, the first day of her second week, two sessions are still owed. At 09:00 IST Hannah is reminded and taps "Auto-schedule this week". Both are placed, so the week of 25 January opens.

### Changing and ending sessions

| Action                       | Who      | Rule                                                                                                                          |
| ---------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Move a session               | Either   | Twice per session per side, within one plan week per release (409 `RELEASE_ONE_WEEK`)                                         |
| Return a session to the plan | Learner  | 24 hours or more ahead, twice per plan, each moving the plan end 7 days                                                       |
| "I can't make this session"  | Expert   | Before it starts, the end moves 7 days; a strike inside 24 hours and from the third on                                        |
| Expert does not turn up      | Outcomes | A strike once confirmed; a live plan whose money is held reopens until 7 days after the later of its end and the confirmation |

**What the learner is told about the plan** (`tellPlanLearner`, `lib/booking/plan-learner-notice.ts`), once each and always with what to do: a week that ended with sessions never placed (operations too after two such weeks in a row, `closedWeekShort`; such a week, or an expert to remind, makes the job run by itself, `hasWeekNoticeToSend`), every second absence of theirs in a row (in the absence notice itself; a session in between with no result yet ends the row), and a plan whose end waits for a session's result.

None of these refunds at once. Who may do what is in [rescheduling](./07-rescheduling-flow.md) and [cancellation](./08-cancellation-flow.md).

### How a plan ends

The expert's money matures week by week as sessions are verified delivered ([earnings](../finance/40-payouts/02-earnings-lifecycle.md)).

```mermaid
stateDiagram-v2
  accTitle: Mentorship from purchase to end
  accDescr: A bought plan is pending until the first week is placed, then approved. It completes when delivered or at its end, or expires unplaced, or is cancelled.
  [*] --> PENDING: bought at checkout
  PENDING --> APPROVED: first sessions placed
  PENDING --> EXPIRED: nothing placed in 48 h
  APPROVED --> APPROVED: place the open week
  APPROVED --> COMPLETED: all delivered
  APPROVED --> COMPLETED: plan end, unused refunded
  APPROVED --> EXPIRED: never confirmed, 30 days
  PENDING --> CANCELLED: cancel
  APPROVED --> CANCELLED: cancel
```

At the plan end `settle-cancelled-sessions` completes the plan and stamps a refund of the unused share, `floor(paid × unused / sessions)`, less what was already returned. Delivered means held and judged, so a learner's no-show counts as delivered and an expert's does not. The plan waits, without refunding, while a session is still scheduled or waiting for a person's verdict, a void is unconfirmed, a reschedule is open, a dispute has frozen it, or a support remedy is not yet paid.

**Example.** Priya's plan ends with 20 of 24 sessions delivered. The refund is floor(1,200,000 × 4 / 24) = 200,000 paise, ₹2,000.00.

A support refund of some sessions removes exactly that many (`sessionsRefunded`), so the plan-end formula stays exact and the expert never delivers a session whose earnings were already reversed. Its amount is `min(floor(paid × k / sessions), refundable)`.

## 2. A class

A class listing (`ClassPlan`) runs as **batches**: each batch is one `Class` with its own sessions and seats. The explore page shows one card per batch with its start, weekdays and seats left, running and upcoming first, and checkout opens with that batch (`deriveBatchCards` in `lib/booking/batch-cards.ts`).

### Scheduling it

The host picks a weekly pattern ("Tue and Fri at 19:00 from 1 December") and `ClassPatternScheduler` projects it on their wall clock. A start off the UTC half-hour grid is skipped. Before a seat sells, the class may be scheduled in parts. With `T` sessions in the plan and `K` already timed, the shape of the save decides what happens:

```mermaid
flowchart TD
  accTitle: Saving times on a class
  accDescr: A save with auto schedule adds the missing sessions, a hand pick of at most the missing count adds them, a pick of the whole re-plan count re-plans the replaceable sessions, and any other count is refused.
  S{"Save the class times"} -->|"first save, K = 0"| P["plan it"]
  S -->|"auto-schedule"| A["add T - K missing<br/>sessions"]
  S -->|"pick up to T - K"| B["add them"]
  S -->|"pick the whole<br/>re-plan count"| R["re-plan the<br/>free sessions"]
  S -->|"another count"| X["400"]
  S -->|"a seat is sold"| U["409 USE_RETIME"]
```

The re-plan count is `T` less the sessions already delivered or imminent.

| Outcome                              | Answer                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| Only some of an exact pick fits      | 400 `SLOT_SHORTAGE` with the counts; "place these" resends with `allowPartial` |
| A hand pick below the count, no flag | 400 `SLOT_SHORTAGE`; the grid keeps Save off until the count is full           |
| Nothing missing                      | Success with `noChange`                                                        |
| Two saves at once                    | The second waits on the event, booking and expert locks, then is judged afresh |
| A class that is not whole            | Cannot be sold: 409 `CLASS_NOT_SCHEDULED`                                      |

Sessions of a class that has never had a seat are renumbered 1 to K in start order on every save, so "Session 2" is the second by date for materials, recordings and checkout. A held or delivered session keeps its number, and once a seat exists nothing is renumbered, because a seat stores the numbers it was sold. A repeated `Idempotency-Key` replays the latest save, an add included ([the replay rule](04-api-reference.md)).

Only a live, unsold class inside its dates is counted against its plan, as in "25 of 36 scheduled". A sold, completed, cancelled or ended class counts the sessions it has (`classTakesSessions`).

A class's stored dates start at its first scheduled session, so a session is added only on or after it. After a seat sells, the class moves only as a series ("Move") or by cancelling a session and offering a make-up, and gets sessions only through "Add dates" (§2). A new time outside a co-host's published hours is refused (409 `COHOST_OUTSIDE_HOURS`). Only the host sees these controls.

**Example.** Hannah runs a class of 12 sessions, 2 a week, an hour each. "Tue and Fri at 19:00 from 1 December" clashes with a 1:1 on 11 December, so she moves Fridays to 19:30 and saves 12 sessions. Three weeks and 8 sold seats later, "Move" asks for one new time for each of the 6 sessions still 24 hours or more away. Learners are told and may leave with a full refund until the move's deadline.

### Joining

By default enrolment closes when the first session starts. "Let learners join until session N" (`ClassPlan.lateJoinUntilSession`) allows later joiners, who pay only for sessions not yet run, and the seat stores the numbers it was sold ([late joiners](./24-late-joiners.md)). A late joiner does not see recordings of earlier sessions unless the host turns that on, nor the other batches' recordings of the listing if every seat they hold is a late one. How the recordings are stored is [the Stream docs](../stream/README.md).

### Missed sessions and completion

A host-cancelled or voided session is a miss. The host owes a make-up within 14 days, or that session is refunded. A learner may leave with a refund of the sessions not yet held after 3 host misses in any 30 days, or total misses of at least 3 or 15 % of the class, whichever is larger (`exitRightFor`; [leaving and removal](25-rules-after-the-sale.md)).

A class completes when every sold session is placed, counted by session number so a session and its make-up count once, or when its scheduling period ends (`classIsFinished`). A class between batches stays `SCHEDULED` and nothing is refunded. At completion, seats sold sessions that no row ever placed are marked for a refund of those sessions' own prices. That period follows the sessions: after a re-plan or a series move it starts at the first live one and reaches at least the last (`followClassSessions()`).

**Example.** Hannah's 12-session class runs to 28 February 2027 with sessions 1 to 4 placed. Priya paid ₹1,200.00. Session 4 ends on 3 December 2026 and the class stays open. If the other 8 are never placed, it completes on the first run after 28 February and Priya gets ₹800.00.

**Adding dates to a sold class.** "Add dates" (`AddClassDatesButton`, `addClassSessions`) gives sessions the learners bought their dates, all or none. The host may, or an operator of the organisation that owns the plan while its expert is active there, inside the expert's open hours. Each date is 7 days ahead or more and ends by the class's stored end, with the host and co-hosts free. It takes the lowest sold number no session holds. Every learner gets one required bell and email. For 48 hours a learner may give such a session back when they already had a booking then, or its day was not promised. Both are stored with the notice (`session-add-record.ts`), so a later booking changes nothing. Example: a Monday class of 8 sessions gets a Tuesday date; Priya takes back its ₹1,000.00 and keeps her place. A sponsor that paid gets it back instead.

**What a class promises.** `Class.promisedTimes` holds its weekly times: the host's pattern, or its sessions' days when they are no more than it meets a week (`lib/booking/class-rhythm.ts`). One date moved leaves it. A whole-series move replaces it with the new usual times if over half the sessions keep their days, else with none. Older classes promise none.

**(planned)** Selling a class with its usual days set and its first 25% dated. Today every session needs a time first. `remindClassDatesLow` reminds the host of a sold class with sessions undated: below 14 days of dates, 7 and none.

## 3. Decisions

### Why nothing is placed on a calendar unless a person clicks

The rule and its rejected options are in [the overview](./00-architecture-decisions.md#why-nothing-is-placed-on-a-calendar-unless-a-person-clicks). A job that placed weeks once put a session beside a make-up the host owed, and filled a class its host was scheduling by hand.

### Why a plan is an entitlement with a fixed end

**Decided** 4 November 2026 by the owner. **Enforced by** `purchaseTermsOf()` and `mentorshipPlanEnd()`.

A plan sells a number of sessions and a date, so a plan edit cannot change what a buyer bought and unused sessions can be refunded by a formula. A monthly cycle gated on delivery made the expert return about 24 times and could strand sessions.

| Considered                       | Why not                                                  |
| -------------------------------- | -------------------------------------------------------- |
| Read the plan at each use        | An edit changed the cap and length of plans already sold |
| Rolling cycles gated on delivery | Placing stalled until the previous cycle was delivered   |
| A stored "missed" counter        | It drifts; missed is derived from the sessions           |

**Example.** Hannah raises her plan to 3 sessions a week. Priya's plan keeps 2.

**(planned)** The expert's own weekly pattern with a rolling four-week placement, a catch-up week, and an offer of extra weeks instead of a refund at plan end.

### Why a class listing has one registration card

**Enforced by** the panel of the class and webinar pages (`components/explore/details/DetailsFrame.tsx`).

The card sits beside the content on a wide screen and before it on a phone. A small second copy would need every state and offer two buttons for one decision.

## Where in code

- `lib/booking/entitlement.ts`, `week-nudge.ts`, `release-weeks.ts`, `session-return.ts`, `session-drop.ts`, `plan-refund.ts`, `class-completion.ts`, `class-enrolment.ts`, `class-series.ts`, `batch-cards.ts`, `feasibility.ts`, `plan-start.ts`
- `lib/booking/allocation/counts.ts`, `commit/number-class-sessions.ts`, `lib/payments/checkout/mentorship-demand.ts`, `renewal.ts`
- `scripts/appointments/settle-cancelled-sessions.ts`, `auto-complete-appointments.ts`
- Tests: `__tests__/booking/class-end-completion.test.ts`, `__tests__/booking/week-nudge-scan.test.ts`

## Deprecated & Superseded Approaches

- A checkout that refused a mentorship when the expert's first weeks had too little room.
- A plan sold, with a tick, to an expert with no free time at all.
- A full first week sold from the day picked.
- A cycle of 7 days that opened only after the previous one was delivered, and a background job that placed weeks or filled classes.
- One `Appointment` per plan session, and class learners linked to each session.
- A class's second save re-planning it unless a flag said to add, session numbers in save order, and counts over only the sessions that exist.
- Completing a class one hour after its last placed session.
- A certificate toggle. Add none back until a generator exists.
