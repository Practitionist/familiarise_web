# Recurring Events Journey: Mentorships & Classes

> Complete end-to-end lifecycle of recurring appointments from plan creation through final payout. Read this if you need to understand how mentorships and classes differ from one-time events (consultations/webinars), how slot allocation works for multi-session programs, and how the payout system interacts with session delivery.

---

## Table of Contents

1. [Overview](#1-overview)
2. [Expert Creates a Plan](#2-expert-creates-a-plan)
3. [Learner Discovers & Purchases](#3-learner-discovers--purchases)
4. [Slot Allocation](#4-slot-allocation)
5. [Sessions & Meetings](#5-sessions--meetings)
6. [Payout Lifecycle](#6-payout-lifecycle)
7. [Collaborators](#7-collaborators)
8. [Cancellation & Refunds](#8-cancellation--refunds)
9. [Cron Jobs & Automation](#9-cron-jobs--automation)
10. [Key Differences: Mentorship vs Class](#10-key-differences-mentorship-vs-class)
11. [Cross-References](#11-cross-references)

---

## 1. Overview

Recurring events are multi-session programs that span days, weeks, or months. The platform supports two recurring event types:

| Aspect           | **Mentorship**                     | **Class**                                          |
| ---------------- | ---------------------------------- | -------------------------------------------------- |
| Relationship     | 1:1 (one expert, one learner)      | 1:many (one expert + collaborators, many learners) |
| Duration         | `durationInMonths` (1-24)          | `durationInMonths` (1+)                            |
| Sessions/week    | `sessionsPerWeek` (0-7)            | `sessionsPerWeek` (1+)                             |
| Session duration | `sessionDurationInHours` (0.5-4)   | `sessionDurationInHours` (0.5-4)                   |
| Total sessions   | `sessionsPerWeek x weeks x months` | `sessionsPerWeek x weeks x months`                 |
| Capacity         | Always 1 learner                   | `maxParticipants` (configurable)                   |
| Trial            | Yes (30 or 60 min)                 | No                                                 |
| Collaborators    | No                                 | Yes (co-instructors, TAs, guest lecturers)         |
| Certificates     | No                                 | Not offered (none is issued)                       |
| Recording        | No                                 | Optional (Stream S3 or Supabase permanent)         |

Both share the same core flow: **Plan Creation -> Checkout -> Payment -> Slot Allocation -> Sessions -> Payout**.

---

## 2. Expert Creates a Plan

### 2a. Mentorship Plan

**UI Component:** `app/dashboard/expert/[expertId]/(features)/planner/components/EventPlannerForMentorship.tsx`
**Service:** `app/dashboard/expert/[expertId]/(features)/planner/services/plans/subscription-service.ts`
**API:** `POST /api/plans/mentorships` (`app/api/plans/mentorships/route.ts`)
**Schema validation:** `MentorshipPlanBodySchema` in `schemas/plans.ts` (the form edits rupees under `MentorshipPlanSchema`)

**What the expert fills in:**

| Field                                                    | Type          | Description                                                         |
| -------------------------------------------------------- | ------------- | ------------------------------------------------------------------- |
| `title`                                                  | String        | Plan name (uniqueness checked via `checkDuplicateTitle()`)          |
| `description`                                            | Text          | Plan description                                                    |
| `pricePaise`                                             | Int (paise)   | Total mentorship price (e.g., 50000 = Rs 500)                       |
| `durationInMonths`                                       | Int (1-24)    | How many months the mentorship runs                                 |
| `sessionsPerWeek`                                        | Int (0-7)     | How many sessions per week                                          |
| `sessionDurationInHours`                                 | Float (0.5-4) | Duration of each individual session                                 |
| `trialEnabled`                                           | Boolean       | Whether to offer a trial first                                      |
| `trialDurationMinutes`                                   | 30 or 60      | Trial session length                                                |
| `trialPricePaise`                                        | Int (paise)   | Trial price (0 = free, the default until paid-trial checkout ships) |
| `mentorshipContents[]`                                   | Array         | Session-by-session curriculum (title, description, order)           |
| `topics[]`                                               | Array         | Topic tags for discoverability                                      |
| `learningOutcomes[]`                                     | Array         | What the learner will learn                                         |
| `language`, `level`, `prerequisites`, `materialProvided` | Strings       | Metadata                                                            |

**What happens server-side:**

1. Validates input with Zod schema
2. Finds or creates `Topic` records
3. Calculates `totalSessions` using `ScheduleCalculationService.countWeeks()`:
   - `totalSessions = sessionsPerWeek x countWeeks(schedulingStart, schedulingEnd)`
   - Where `countWeeks()` counts Sunday-start weeks in the date range
4. Creates `MentorshipPlan` record with `MentorshipContent[]` (curriculum)
5. Returns the created plan

### 2b. Class Plan

**UI Component:** the offering editor's class adapter (`OFFERING_ADAPTERS` in `components/offerings/editor/adapters.ts`)
**Service:** `ClassService` in `components/planner/services/events/class-service.ts`
**API:** `POST /api/bookings/classes/crud-with-plan` (`app/api/bookings/classes/crud-with-plan/route.ts`), which creates the plan and its first class together. `/api/plans/classes` only lists plans (`GET`); it has no create handler.
**Schema validation:** `PostClassWithPlanBodySchema`, built on `ClassPlanBodySchema` in `schemas/plans.ts`

**Additional class-specific fields:**

| Field                          | Type    | Description                                                       |
| ------------------------------ | ------- | ----------------------------------------------------------------- |
| `maxParticipants`              | Int     | Capacity limit for enrollment                                     |
| `sessionsPerWeek`              | Int     | Sessions per week (replaces `sessionsPerWeek`)                    |
| `recordingEnabled`             | Boolean | Whether sessions are recorded                                     |
| `classContents[]`              | Array   | Ordered curriculum items (title, description, hoursAllotted)      |
| `collaborators`                | Via UI  | Co-instructors invited through CollaboratorsTab                   |
| `lateJoinUntilSession`         | Int?    | Last session a learner may still join before it starts (#1819)    |
| `lateJoinersGetPastRecordings` | Boolean | Whether a late joiner sees recordings of earlier sessions (#1819) |

**Key difference from mentorship:** Class plans support co-instructors — `Collaborator[]` rows carrying `collaboratorType: CLASS`, whose revenue shares are stored as integer basis points in `revenueShareBps` (#784 merged the old `ClassCollaborator` and `WebinarCollaborator` models into one `Collaborator`; #772 B5 moved the share off a float percentage) — and the capacity system via `maxParticipants`.

---

## 3. Learner Discovers & Purchases

### 3a. Discovery

Learners find plans through:

- **Explore pages:** Browse experts and their plans
- **Plan detail pages:** e.g., `app/explore/programs/plans/classes/[classPlanId]/page.tsx`
- **Direct links:** Shared by experts

### 3b. Checkout Flow

**Checkout pages:**

- Mentorship: `app/checkout/plans/mentorship/[planId]/page.tsx`
- Class: `app/checkout/plans/class/[planId]/page.tsx`

**What the learner sees:**

- Plan details (title, description, curriculum, duration)
- Expert profile and reviews
- Price with optional discount code
- Referral credit balance (if any)
- Payment gateway selection (Razorpay for India, Stripe for international)

**API call:** `POST /api/checkout` (`app/api/checkout/route.ts`)

**Checkout request includes:**

- `planId` (required)
- `paymentGateway` (required)
- `schedulingPeriodStartsAt` (for mentorships; the buyer answers "When do you want to start?")
- `discountCode` (optional)
- `referralCreditAmount` (optional)

### 3b-i. Class batches and late join (#1819)

A class listing (`ClassPlan`) runs as one or more batches, and each batch is one `Class` row with its own sessions and seats. The explore page shows one card per batch, labelled by its start date and weekday pattern (for example "Starts Mon 28 Sep · Mondays", or "Varies" when the days drift), with running and upcoming batches first, finished batches collapsed under "Past batches", the seats left, the class leave rule (each remaining session refunded on the 24-hour and 2-hour ladder, before and after the first session alike) and an "Enrol in this batch" button that opens checkout with that batch's `eventId`. One pure function, `deriveBatchCards` in `lib/booking/batch-cards.ts`, produces those cards for the explore page, the checkout header and the host's class list, so all three agree on order, label and state.

On the class and webinar pages the registration card comes first, straight under the title: beside the content on a wide screen, where it stays in view, and before the content on a phone, with the host below. It names the date in the viewer's zone, the price and one action. For a class it also says "8 sessions · 3 seats left" ("5 of 8 sessions left" for a late joiner, dated from the next session) and links to the full schedule with "See all dates".

#### Why the card moved instead of a second one beside the title

A small copy of the card would need the sold-out, waitlist, enrolled and closed states too, and would offer two buttons for one decision. There is one card, so the two cannot disagree. It used to sit under the host's profile, and on a phone under the whole page.

By default a batch stops taking enrolments when its first session starts. A host can instead let learners join until a later session through "Let learners join until session N" in the class editor, which writes `ClassPlan.lateJoinUntilSession` (at least 1 and at most the plan's `totalSessions`; empty means session 1). A learner who joins after the first session pays only for the sessions that have not started, as described in `docs/finance/10-money-in/01-checkout-and-pricing.md`, and the seat records that count in `AppointmentParticipant.sessionsPurchased`. Checkout refuses a batch past its cutoff with the typed 409 `ENROLMENT_CLOSED`. A host-cancelled or voided session still owed its make-up is sold with the seat, a session whose make-up window lapsed into refunds is not, and a batch with a session number no row ever placed is refused with the typed 409 `CLASS_NOT_SCHEDULED` by the quote and the checkout alike ([late joiners](24-late-joiners.md)).

A late joiner does not see recordings of the sessions that ran before their seat unless the host turns on "Late joiners can watch earlier recordings" (`ClassPlan.lateJoinersGetPastRecordings`). A learner whose only seats on the listing are late joins also does not see recordings of the listing's other batches, because those would replay the sessions they did not buy. The class recordings list, the learner's recordings list and the single-recording read all apply both rules through the recordings loader (`loadRecordingViews` in `lib/stream/recording-slots.ts`).

As of #1766 the mentorship's scheduling window is the first cycle only. The server derives `schedulingPeriodEndsAt` as the start plus one cycle (seven zone-days for a weekly plan) in the expert's scheduling timezone through `firstCycleWindow`, and a `schedulingPeriodEndsAt` sent by an older client is accepted and ignored rather than refused. The same checkout writes `Mentorship.sessionsTotal` from the plan, which freezes the entitlement at purchase.

### 3c. Payment Processing

**Handler:** `lib/payments/checkout/orchestrate.ts` -> `handleCheckout()`

**Sequence:**

```
Learner clicks "Pay"
    |
    v
POST /api/checkout
    |-- Validate input (Zod)
    |-- Authenticate user
    |
    v
handleCheckout()
    |-- Create Payment record (status: PENDING)
    |-- For Mentorship:
    |   |-- Create Mentorship record (status: PENDING)
    |   |-- Create placeholder Appointment (appointmentType: MENTORSHIP)
    |   |-- Store schedulingPeriod dates
    |-- For Class:
    |   |-- Create Appointment linked to Class (appointmentType: CLASS)
    |   |-- Enroll learner (connect to appointment)
    |-- Create payment intent with gateway
    |-- Return payment URL/link to frontend
    |
    v
Learner completes payment on Razorpay/Stripe
    |
    v
Gateway sends webhook -> POST /api/checkout/verify (or /api/webhooks/razorpay, /api/webhooks/stripe)
    |
    v
Webhook handler (lib/payments/webhooks/handlers.ts):
    |-- Verify signature
    |-- Update Payment.paymentStatus = SUCCEEDED
    |-- Call createEarningsFromPayment() -> creates ExpertEarnings
    |-- Call createInvoiceFromPayment() -> creates Invoice with GST
    |-- Send payment success notification (Novu + email)
    |-- For Mentorship: update status to APPROVED
```

**Important:** The two-phase commit pattern is used here. Appointments are created with tentative slots (`isTentative = true`) before payment confirmation. The webhook atomically confirms them. See `docs/booking/06-booking-lifecycle.md` for the full pattern explanation.

---

## 4. Slot Allocation

This is the core scheduling engine that converts a purchased plan into concrete appointment time slots.

### 4a. Architecture

```
Frontend (useScheduling hook)
    |
    v
Validation: POST /api/bookings/{mentorships|classes}/[id]/validate
    |
    v
Allocation: PATCH /api/bookings/{mentorships|classes}/[id]/allocate
    |
    v
ScheduleValidationService (business rules)
    |
    v
allocate (lib/booking/allocation; write transaction after the locks)
    |
    v
Database: Appointment + AppointmentOccurrence records created
```

**Core services:**

- `utils/scheduling-engine/ScheduleCalculationService.ts` -- Pure math, no DB. Counts weeks, calculates required slots, groups by day/week.
- `utils/scheduling-engine/ScheduleValidationService.ts` -- Business rule validation. Checks conflicts, availability match, consecutive slots, weekly limits (mentorships only) and the per-day cap.
- `lib/booking/allocation/` -- The allocator. Each mode file takes the distributed locks and opens its own write transaction; `commit/create-appointments.ts` writes the occurrences.

**Frontend hook:** `app/dashboard/expert/[expertId]/(features)/shared/hooks/useScheduling.ts`

### 4b. The Three Allocation Modes

| Mode                                      | Trigger                                   | How It Works                                                                                                                                                                                                                |
| ----------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Auto** (`isAuto: true`)                 | Expert clicks "Auto-allocate"             | System searches expert's `AvailabilityWindowWeekly` for first-fit consecutive blocks. Uses Redis distributed lock (`lockAutoAllocate`) to prevent concurrent allocations. Searches forward from `schedulingPeriodStartsAt`. |
| **Manual** (`slots: string[]`)            | Expert selects specific times on calendar | Expert provides exact ISO datetime strings for each slot. Must pass all validation checks (no conflicts, within availability, within scheduling period).                                                                    |
| **Requested** (`useRequestedSlots: true`) | Learner proposed times during checkout    | Uses slots pre-proposed by learner in the booking request. Expert approves by triggering allocation with this flag.                                                                                                         |

### 4c. How each recurring kind gets its times

- **Mentorship.** The expert places one plan week at a time on the week grid, by hand or with "Auto-schedule this week". The auto search first keeps a free day between sessions, then packs.
  - Before any of this, the plan had to be deliverable: publishing it for the first time, or changing its cadence, ran `planPublishFeasibility` (`lib/booking/feasibility.ts`), which counts a session on the zone-day it starts. A published plan saved unchanged is not re-checked.
  - At checkout the buyer is told when the expert's hours, counting today's bookings, have room for fewer sessions a week than the plan promises. Checkout refuses only when the first week holds nothing.
- **Class.** The host schedules from a weekly pattern (`ClassPatternScheduler`, `lib/booking/class-pattern.ts`): "Mon and Thu at 18:00 from 1 Dec" becomes the N sessions on the host's wall clock. Saving goes through the manual mode above.
  - The auto search for a class spaces sessions first, then places one a day, and only then stacks two on a day. A class has no weekly limit: the host may run it faster than the plan's sessions a week, and only the per-day cap of two limits it (owner decision, 2026-11-12). Mentorships keep their plan-week rules.
  - **A class may be scheduled in parts until it is sold.** The plan's total is T and K sessions hold a confirmed time. With K = 0 a save is the first plan. The grid does not send a short hand pick: Save stays off until the whole count is picked. When the server can place only some of an exact pick (or of an auto-schedule), it answers `SLOT_SHORTAGE` with the counts, and the "Only N of M sessions fit" confirm resends the same request with `allowPartial`. A hand pick of fewer than T with `allowPartial` is accepted as a server rule; no screen sends one yet. With K > 0 the server reads the save's shape (`classSaveAdds` in `lib/booking/allocation/counts.ts`), and no screen sends a flag:

    | The save                                                               | What the server does                                                                                                                                                                                        |
    | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | Auto-schedule                                                          | Adds. It searches for the T − K sessions still missing around the scheduled ones and frees nothing. With nothing missing it answers 200 with `noChange`, and the grid says the sessions already have times. |
    | A hand pick of at most T − K sessions                                  | Adds. The scheduled sessions keep their ids and times. Fewer than T − K needs `allowPartial`.                                                                                                               |
    | A hand pick of the whole plan (T, less delivered or imminent sessions) | Re-plans: the replaceable sessions are freed and the picks written, on the same booking row. This is what the weekly-pattern form sends.                                                                    |
    | Any other count                                                        | 400 `VALIDATION_ERROR`: "This class has K of its T sessions scheduled. Pick up to T − K more to add to them, or pick all T to plan the class again."                                                        |

    The two accepted shapes never overlap while a scheduled session can still be replaced. Two saves on one class never interleave: the event, booking and expert locks are taken before the class is read, so a second tab waits (or answers 409 `EVENT_CHECKOUT_BUSY` or `LOCK_CONTENTION` when it cannot) and is then judged against what the first one saved. It gets a 400 when its count no longer fits or its times are now the class's own, or it adds again when both still hold. The in-transaction re-count (`assertHeldSessionCountInTx`, 409 `RESCHEDULE_STATE_CHANGED`) is the backstop behind those locks. An add is not replayed on a repeated `Idempotency-Key`: the key is stamped only on a booking row that has none, so it replays the first plan and a whole re-plan. A repeated add is a new request: by hand it is refused with a 400 for the same two reasons, and auto-schedule places whatever is still missing or answers `noChange`. A class cannot be sold before it is whole: checkout answers 409 `CLASS_NOT_SCHEDULED` while a session number has no row (`classEnrolmentFrom` in `lib/booking/class-enrolment.ts`).

  - **Session numbers follow the dates.** After every save on a class that has never had a learner seat, its sessions are numbered 1 to K in start order in the same transaction (`numberClassSessionsInTx` in `lib/booking/allocation/commit/number-class-sessions.ts`), so a session added between two saved ones takes the number its date gives it and the later ones move up. The number is what materials, curriculum titles, recordings and the checkout label read, so "Session 2" is the second session by date for all of them. A session that has started or been delivered keeps its number. Nothing is renumbered while a cancelled, voided or released row holds a number, or once a seat has existed (a seat stores the numbers it was sold): those classes keep the numbers they have, and an added session takes the next one. The rule is the numbering step's own, whatever the request carries.
  - The grid follows the same count (`classProgress` in `lib/appointments/class-progress.ts`). While some sessions are scheduled and some are missing, the tray reads "25 of 36 scheduled · pick 11 more", the grid takes picks only for the missing ones, and a scheduled session cannot be picked over. A whole class is planned again from all its sessions, on the grid or the weekly-pattern form. The host's list row reads "25 of 36 scheduled" and the details header "25 of 36 sessions scheduled" only while the class can still take sessions: unsold, DRAFT or SCHEDULED, and inside its dates (`classTakesSessions`). A sold, completed, cancelled or ended class counts the sessions it has, so a session cancelled and refunded never reads as one "to go" and a later edit of the plan's total does not change a finished batch.
  - A class's stored dates start at its first scheduled session (`followClassSessions` in `lib/booking/allocation/event-data.ts`), so a session can be added only on or after it; the tray says so while the grid is adding.
  - Before a seat sells there is no per-session cancel or make-up: the class is re-planned with "Set times", and the session cancel door answers 409 `USE_TIMINGS`.
  - After a seat sells, the class moves only as a series (`retimeClassSeries`, "Move") or session by session through cancel and make-up. The allocator refuses a re-plan with 409 `USE_RETIME`, and the refusal names the button; the add described above is refused the same way, and only a request that itself carries `topUp` appends sessions to a sold class. A series move re-reads the class inside its transaction and refuses with 409 `RETIME_NOT_ALLOWED` when the class or its movable sessions changed since the host planned the move. A new time outside an accepted co-host's published hours is refused with 409 `COHOST_OUTSIDE_HOURS`, for the series move and the make-up alike. Only the host sees these controls; co-instructors do not.
  - A class start off the UTC half-hour grid, under an hour ahead, or one that cannot place every session is refused at creation with 400 `EVENT_TIME_INVALID`.

Worked example. Priya publishes a class of 12 sessions, 2 a week, 60 minutes, from her IST calendar. She picks "Tue and Fri at 19:00, from Tue 1 Dec". The scheduler lists 1, 4, 8, 11, 15… Dec at 19:00 IST (13:30 UTC), and flags 11 Dec as Busy because a 1:1 is booked at 19:00 that day. She moves Fridays to 19:30, the list is clean, and "Schedule 12 sessions" saves 24 half-hour atoms through the allocator.

Had her December been full, the grid's auto-schedule would have offered "Only 8 of 12 sessions fit" and saved 8. Opening four more evenings a week later and pressing auto-schedule again adds sessions 9 to 12 to the same booking: the 8 saved dates, their session ids and the booking's link do not change.

Three weeks in, with 8 seats sold, she needs evenings back. "Move" asks for one new time for each of the 6 sessions still 24 hours or more away. She picks "Sat at 10:00", and the 6 sessions move in place. Learners are told and may leave with a full refund until `retimeDeadlineAt`. Nobody's sessions are cancelled, so no miss is recorded.

### 4c. Slot Math

**Atomic unit:** 30-minute slots. There are 48 slots per day (00:00-23:30 UTC).

**For a mentorship** the allocator places one cycle at a time (#1766). With `sessionsPerWeek=2`, `sessionDurationInHours=1` and a frozen `sessionsTotal=8`:

1. `nextBatch` comes from `mentorshipEntitlement` -- 2 sessions for a fresh plan week, the next week's 2 once those two are placed, and 0 once this plan week and the next are both full. Delivery never gates it; the expert reaches the allocate page from "Set times" on the booking page or the appointments list whenever it is above 0 (`sessionsToPlace`).
2. `slotsPerSession = ceil(sessionDurationInHours / 0.5) = ceil(1 / 0.5) = 2` slots
3. `requiredSlots = nextBatch x slotsPerSession = 2 x 2 = 4` thirty-minute slots for this run

The allocate page's footer, the Requests tab's required count and the server's `calculateRequiredSlots` all read the same `nextBatch`, and the heading on the allocate page is `Schedule the next N sessions · this cycle <start> – <end> · <held> of <total> scheduled`, produced by `mentorshipCycleHeading`. A mentorship that already holds sessions always takes the additive arm of the allocator: nothing is deleted or excluded, the batch must be exactly `nextBatch` sessions, and the held count is re-checked under the per-event advisory lock so a stale tab cannot append a second cycle.

**For a class**, the math is still period-based: `weeks = countWeeks(startDate, endDate)`, `totalSessions = sessionsPerWeek x weeks`, `totalSlots = totalSessions x slotsPerSession`, and slots are shared across all enrolled learners.

### 4d. Availability Model

Experts set their availability in two ways:

1. **Weekly recurring** (`AvailabilityWindowWeekly`):
   - `startDay/endDay`: Day of week enum (MONDAY-SUNDAY)
   - `startTimeUtc/endTimeUtc`: Minutes since midnight UTC (0-1439, stored as `Int @db.SmallInt`)
   - `utcOffsetMinutes`: Timezone offset for display
   - Can span overnight (e.g., Friday 22:00 UTC to Saturday 02:00 UTC)

2. **Custom one-off** (`AvailabilityWindowCustom`):
   - `startsAt/endsAt`: Full ISO timestamps
   - For special availability dates

**Timezone handling:** Dashboard sends times in user's local timezone. `utils/schedule/formatting.ts` (`formatSlotsForApi()`) converts to UTC, handling overnight and DST edge cases.

### 4e. Validation Pipeline

Before allocation, `ScheduleValidationService` checks:

1. All slots are in the future
2. No conflicts with existing non-tentative appointments
3. All slots fall within expert's weekly or custom availability
4. All slots are within the mentorship/class scheduling period
5. Slots are consecutive where required (per session)
6. Weekly distribution limits are respected (no more than `sessionsPerWeek` sessions in a Sunday-start week)
7. **For classes:** `maxParticipants` occupancy check via `occupancyPolicy.ts`

### 4f. What Gets Created

For a mentorship with 8 sessions, 2 slots per session:

```
Mentorship (id: "sub_123", status: SCHEDULED)
  |
  +-- Appointment #1 (appointmentType: MENTORSHIP, mentorshipId: "sub_123")
  |     +-- AppointmentOccurrence (startsAt: Mon 10:00, endsAt: Mon 10:30, completionStatus: SCHEDULED)
  |     +-- AppointmentOccurrence (startsAt: Mon 10:30, endsAt: Mon 11:00, completionStatus: SCHEDULED)
  |
  +-- Appointment #2
  |     +-- AppointmentOccurrence (Wed 14:00 - 14:30)
  |     +-- AppointmentOccurrence (Wed 14:30 - 15:00)
  |
  ... (8 appointments total, each with 2 slots)
```

For a class, the same appointment structure is created during allocation (1 appointment per session). When new learners enroll via checkout, `handleClassCheckout()` links them to ALL existing `AppointmentOccurrence` records via the M2M `user` relation -- no new Appointments are created per enrollee. All participants (expert + all learners) share the same slots.

---

## 5. Sessions & Meetings

### 5a. Before the Session

- Both expert and learner see upcoming sessions on their dashboard calendars
- Appointment reminders sent via Novu (email/push) at configured intervals (cron: `appointment-reminders`, every 6h)
- Stream.io chat channel created for communication between sessions

### 5b. During the Session

- Expert starts the session -> Stream.io video call via `Meeting` with `streamCallId`
- Both parties join via `app/meetings/` pages
- **For classes:** All enrolled learners + collaborators join the same call
- **Recording:** If `recordingEnabled = true` on the plan, expert can start/stop recording
  - Played from Stream S3 while READY; the `transfer-recordings` job copies it to R2 before the 14-day Stream URL expires

### 5c. After the Session

**Completion tracking** (`AppointmentOccurrence.completionStatus`):

| Status        | Meaning                                                              |
| ------------- | -------------------------------------------------------------------- |
| `SCHEDULED`   | Future session, not yet held                                         |
| `COMPLETED`   | Session held -- `Meeting` record exists OR manually marked           |
| `UNVERIFIED`  | Past the end time but no `Meeting` record (possible offline session) |
| `CANCELLED`   | Explicitly cancelled                                                 |
| `RESCHEDULED` | Replaced via reallocation                                            |

**Auto-complete cron** (`scripts/appointments/auto-complete-appointments.ts`, runs hourly):

- Finds slots where `endsAt < now()` and `completionStatus = SCHEDULED`
- If `Meeting` exists for that appointment -> mark `COMPLETED`
- If no `Meeting` -> mark `UNVERIFIED`

---

## 6. Payout Lifecycle

### 6a. Current Implementation

**Earnings creation:** When payment succeeds (webhook), `createEarningsFromPayment()` in `lib/payments/payouts/earnings-service.ts` creates an `ExpertEarnings` record:

- `grossAmountPaise`: Full payment amount (in paise)
- `platformFee`: `grossAmountPaise x 20%` (from `PAYOUT_CONSTANTS.PLATFORM_FEE_PERCENTAGE`)
- `expertShare`: `grossAmountPaise - platformFee` (80%)
- `status`: PENDING
- `holdUntilAt`: `now() + HOLD_PERIOD_HOURS[type]`

**Hold periods** (from `lib/payments/payouts/constants.ts`):

| Event Type   | Hold Period        | Rationale                       |
| ------------ | ------------------ | ------------------------------- |
| Consultation | 24 hours           | One-time, quick dispute window  |
| Webinar      | 48 hours           | Group event, more complexity    |
| Mentorship   | 168 hours (7 days) | Recurring, higher scam risk     |
| Class        | 24 hours           | Group recurring, faster release |

**Earnings lifecycle:**

```
PENDING (in hold) -> READY (hold expired) -> PAID (in payout batch)
                  -> HELD (dispute opened) -> READY (dispute resolved)
                  -> REFUNDED (refund processed)
```

**Automated cron jobs:**

| Job                   | Schedule                             | What It Does                                            |
| --------------------- | ------------------------------------ | ------------------------------------------------------- |
| `release-earnings`    | Every 15 minutes                     | PENDING -> READY when `holdUntilAt <= now()`            |
| `create-payout-batch` | Monday 20:00 UTC (Tuesday 01:30 IST) | Groups READY earnings by expert, creates Payout records |
| `process-payouts`     | Hourly                               | Sends APPROVED payouts to RazorpayX                     |

**Batch creation logic:**

1. For each expert with READY earnings:
   - Sum `expertShare` amounts
   - Check >= Rs 250 minimum (`MINIMUM_PAYOUT_AMOUNT`)
   - Check verified default `PayoutAccount` exists
   - Create `Payout` record (auto-approve if < Rs 5000, else needs admin approval)
   - Link all READY `ExpertEarnings` to the payout

**Payout processing:**

1. Get or create Contact in RazorpayX
2. Get or create Fund Account (bank/UPI)
3. Calculate TDS deduction (Section 194J: 10% with PAN, 20% without, threshold Rs 50K/FY)
4. Create payout via RazorpayX API with idempotency key
5. Status: APPROVED -> PROCESSING -> COMPLETED (via webhook)

### 6b. Current Gap for Recurring Events

**The problem:** For a 3-month mentorship with 12 sessions priced at Rs 6,000, the current system creates ONE earnings record for the full Rs 6,000 with a 7-day hold. The expert gets the full amount after 7 days -- before delivering any of the 12 sessions.

**Risk:** A scammer expert could collect payment, deliver zero sessions, and receive the full payout. The learner's only recourse would be to file a dispute after the fact.

**Planned fix:** Milestone-based payouts (see GitHub issue). Each completed session triggers release of 1/N of the total earnings, with its own 7-day hold period.

---

## 7. Collaborators

Collaborators are additional experts who participate in class or webinar delivery. Only applicable to classes and webinars (not mentorships or consultations).

### 7a. Invitation Flow

**Service:** `lib/collaborators/service.ts`
**UI:** `components/collaborators/CollaboratorsTab.tsx` (embedded in class/webinar plan creation form)

1. Plan owner searches for expert by name/email
2. Sets `role` (CO_INSTRUCTOR, TEACHING_ASSISTANT, GUEST_LECTURER, CONTENT_CREATOR)
3. Sets `revenueSharePercentage` (0-90%, validated: total shares cannot exceed 90%, owner keeps min 10%). The percentage is the API surface only; `pctToBps()` converts it to `revenueShareBps` at the database boundary, so the 90% cap is enforced as 9000 bps.
4. Invitation created with status: PENDING
5. Invitee receives Novu notification
6. Invitee responds via `InvitationsPanel` component: ACCEPT or DECLINE

**Revenue share validation:** Uses serializable Prisma transaction to prevent concurrent invitations from overshooting the 90% cap.

### 7b. Revenue Split

When payment comes in for a class with collaborators:

```
Payment Rs 1,000 for a class with:
  - Owner (60% share)
  - Co-instructor A (25% share)
  - Co-instructor B (15% share)

Step 1: Platform fee calculated ONCE on total gross
  grossAmountPaise = Rs 1,000
  platformFee = Rs 1,000 x 20% = Rs 200
  totalExpertPool = Rs 1,000 - Rs 200 = Rs 800

Step 2: Pool split among participants by share percentage
  Owner (60%):  expertShare = Rs 480
  Collab A (25%): expertShare = Rs 200
  Collab B (15%): expertShare = Rs 120
```

Each party gets their own `ExpertEarnings` record with `role = OWNER` or `COLLABORATOR` and `sharePercentage` set accordingly. **Important implementation detail:** only the owner's record carries the `grossAmountPaise` and `platformFee` values; collaborator records have `grossAmount = 0` and `platformFee = 0`, with only `expertShare` populated (see `earnings-service.ts:124-125`).

### 7c. Access & Permissions

- ACCEPTED collaborators can access the event via `authorizeEventAccess()` (read access to plan, join meetings)
- PUT/DELETE operations remain owner-only (enforced via DB filter)

---

## 8. Cancellation & Refunds

### 8a. Cancellation

See `docs/booking/08-cancellation-flow.md` for full details.

**For recurring events:**

- `Mentorship.status` -> `CANCELLED` with `cancellationReason`, `cancellationNotes`, `cancelledAt`, `cancelledBy`
- `Class.status` -> `CANCELLED`
- All future `AppointmentOccurrence` records -> `completionStatus: CANCELLED`
- Completed sessions remain marked as `COMPLETED`

**One plan session, not the whole plan.** Each side has a door that sends a single placed session back to the plan, and each moves the plan's end (`planEndsAt`) 7 days later, twice per plan at most:

- The learner returns a session 24 hours or more ahead (`returnSessionToPlan`, `lib/booking/session-return.ts`).
- The expert drops a session before it starts with "I can't make this session" (`dropSessionToPlan`, `lib/booking/session-drop.ts`): no strike with 24 hours' notice or more, a strike inside 24 hours, refused while a reschedule is open.
- An expert who does not turn up gets a strike once the no-show is confirmed, and a live plan whose money is still held reopens until 7 days after the later of its end and the confirmation (`applyPlanNoShowTx`, `lib/booking/plan-no-show.ts`), once per session whichever door confirms it.

Each side may also move each session twice (`lib/booking/reschedule-caps.ts`). Nothing in these three paths refunds at once; a session never retaken is refunded by the plan-end settlement.

### 8b. Refund Policy

**Current:** Full or partial refund via `Refund` model, processed through original payment gateway.

**For recurring events with milestone payouts (planned):**

- PAID milestones: Not refundable (sessions delivered)
- READY milestones: Refundable
- PENDING milestones (session completed, in hold): Refundable
- PENDING milestones (session not completed): Refundable immediately

Existing `refundedSharePaise` field on `ExpertEarnings` tracks partial refund amounts.

---

## 9. Cron Jobs & Automation

Recurring events depend on these automated jobs:

| Job                          | Schedule                | Purpose                                                                        | Source                                                                                      |
| ---------------------------- | ----------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `auto-complete-appointments` | Hourly                  | Mark past sessions COMPLETED/UNVERIFIED                                        | `scripts/appointments/auto-complete-appointments.ts`                                        |
| `tentative-occurrences`      | Every 2 hours           | Clean up stale tentative slots (> 24 hours, `TENTATIVE_EXPIRATION_HOURS = 24`) | `app/api/cleanup/tentative-occurrences/`                                                    |
| `expire-stale-requests`      | Daily                   | Mark PENDING requests as EXPIRED (> 30 days)                                   | `app/api/cleanup/`                                                                          |
| `release-earnings`           | Hourly                  | PENDING -> READY when hold expires                                             | `jobs/earnings/release-earnings.ts`                                                         |
| `create-payout-batch`        | Weekly Mon              | Collect READY earnings into batches                                            | `jobs/payouts/create-payout-batch.ts`                                                       |
| `process-payouts`            | Weekly Mon              | Send approved payouts to gateways                                              | `jobs/payouts/process-payouts.ts`                                                           |
| `appointment-reminders`      | Every 6h                | Send upcoming session reminders                                                | `app/api/cleanup/appointment-reminders/`                                                    |
| `transfer-recordings`        | Every 15 min            | Queue one READY Stream recording copy to R2                                    | `netlify/functions/recording-transfer-background.mts`                                       |
| `expire-recordings`          | 00:05, 01:05, 02:05 UTC | Queue bounded retention and asset cleanup                                      | `netlify/functions/stream-maintenance-background.mts` → `lib/stream/recording-retention.ts` |

The shared catalog in `lib/cron/schedule.ts` owns runtime ticker cadences. Recording copy runs every 15 minutes; recording retention uses three slices in the daily window. The ticker authenticates background admission with the server cron bearer; 202 means queued, while the core records completion. Background execution currently requires Netlify as active cron host. Other table rows describe their domain purpose; consult the generated [cron inventory](../jobs/01-cron-jobs-reference.md) for current scheduling and execution bounds rather than inferring Actions ownership from a source path.

---

## 10. Key Differences: Mentorship vs Class

| Aspect                | Mentorship                                             | Class                                                                                                     |
| --------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| **Prisma models**     | `MentorshipPlan` -> `Mentorship` -> `Appointment[]`    | `ClassPlan` -> `Class` -> `Appointment[]`                                                                 |
| **Participant count** | Always 1:1                                             | 1:many (up to `maxParticipants`)                                                                          |
| **Appointments**      | 1 Appointment per session, each has N slots            | 1 Appointment per session (shared by all participants via M2M user relation on slots)                     |
| **Slot sharing**      | Slots connected to expert + 1 learner                  | New enrollees are linked to ALL existing slots of ALL appointments (`handleClassCheckout` line 1510-1524) |
| **Collaborators**     | Not supported                                          | `Collaborator[]` (`collaboratorType: CLASS`) with `revenueShareBps` shares                                |
| **Trial**             | Yes (`Trial` model)                                    | No                                                                                                        |
| **Recording**         | No                                                     | Optional                                                                                                  |
| **Certificate**       | No                                                     | Not offered (none is issued)                                                                              |
| **Capacity**          | No (1:1)                                               | Yes (per-instance `maxParticipants`; full means sold out)                                                 |
| **Curriculum model**  | `MentorshipContent` (session-by-session)               | `ClassContent` (ordered, with `hoursAllotted`)                                                            |
| **Scheduling field**  | `sessionsPerWeek`                                      | `sessionsPerWeek`                                                                                         |
| **Request model**     | `Mentorship.status` (PENDING -> APPROVED -> COMPLETED) | `Class.status` (DRAFT -> SCHEDULED -> COMPLETED)                                                          |
| **Hold period**       | 168h (7 days)                                          | 24h                                                                                                       |

---

## 11. Cross-References

| Topic                                    | Document                                            |
| ---------------------------------------- | --------------------------------------------------- |
| Full booking lifecycle (all event types) | `docs/booking/06-booking-lifecycle.md`              |
| Slot math and calculations               | `docs/booking/03-interval-math-and-calculations.md` |
| API reference for allocation/validation  | `docs/booking/04-api-reference.md`                  |
| Concurrency and distributed locking      | `docs/booking/12-concurrency-and-locking.md`        |
| Checkout and payment integration         | `docs/booking/10-checkout-payment-integration.md`   |
| Cancellation flow                        | `docs/booking/08-cancellation-flow.md`              |
| Trial sessions (mentorship-only)         | `docs/booking/09-trials.md`                         |
| Event capacity (class/webinar-only)      | `docs/booking/02-event-types-and-validation.md`     |
| Payout architecture                      | `docs/finance/40-payouts/03-expert-payouts.md`      |
| Earnings lifecycle                       | `docs/finance/40-payouts/02-earnings-lifecycle.md`  |
| Collaborator revenue sharing             | `docs/collaborators/03-revenue-sharing.md`          |
| Cron jobs overview                       | `docs/booking/13-cron-jobs-and-background-tasks.md` |

---

## Deprecated & Superseded Approaches

- **A class's second save re-planned it.** Only a request carrying `topUp` added to a partly scheduled class, and no screen sent it for a class, so "Schedule 26 now" on 25 saved sessions replaced them (new session ids, and a saved date could be dropped). The server now derives the add from the save's shape.
- **Session numbers in save order.** An added session took the next number whatever its date, and a re-plan handed freed numbers back in the old rows' order, so materials and recordings could sit under a different session than the schedule showed. An unsold class is now numbered in date order after every save.
- **Timings opening a partly scheduled class on a fresh weekly pattern.** Nothing there said that 25 of 36 sessions were already scheduled, or that saving would replace them. On a wide screen it now opens on the calendar, which keeps them and adds the rest; both views show "25 of 36 scheduled · 11 left", and the row's action reads "Plan remaining 11".
- **Class counts over the sessions that exist.** The host's row read "0/25 sessions" and the tray "36 to go" for 25 of 36 scheduled; both now count against the plan's total.
- **Certificate toggle (removed from the offer).** `ClassPlan` and `WebinarPlan` still carry a `certificateProvided` column, but no code issues a certificate, so nothing offers or shows one: the plan editors have no toggle, checkout, the explore cards and the pricing page say nothing about one, and the plan write routes parse any sent value to `false` (`certificateNotOffered` in `schemas/plans.ts`). A stored `true` is shown on no screen, and the webinar and class plan lists (`/api/plans/webinars`, `/api/plans/classes`) and the organisation catalog leave the column out of their JSON; other responses that return a whole plan row, such as a booking with its plan nested, still carry it as stored, so an API reader must not treat it as a promise. Do not add a reader or a toggle back until a certificate generator exists.
