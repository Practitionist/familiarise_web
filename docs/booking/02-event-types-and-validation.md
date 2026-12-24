# Event Types & Validation

## Event Type Comparison

| Aspect                   | Consultation                     | Mentorship                                               | Webinar                   | Class                                                       | Trial                      |
| ------------------------ | -------------------------------- | -------------------------------------------------------- | ------------------------- | ----------------------------------------------------------- | -------------------------- |
| **Relationship**         | 1:1                              | 1:1                                                      | 1:many                    | 1:many                                                      | 1:1                        |
| **Frequency**            | One-time                         | Recurring                                                | One-time                  | Recurring                                                   | One-time (free)            |
| **Duration field**       | `durationInHours` (total)        | `sessionDurationInHours` (per call) + `durationInMonths` | `durationInHours` (total) | `sessionDurationInHours` (per session) + `durationInMonths` | Fixed 0.5h (1 slot)        |
| **Slot grouping**        | Consecutive (may cross midnight) | 1 call/day max, consecutive within day                   | Consecutive               | Max 2-3 sessions/day, consecutive within session            | Single slot                |
| **Scheduling period**    | None                             | Required [startDate, endDate]                            | None                      | Required [startDate, endDate]                               | None                       |
| **Appointments created** | 1                                | 1 per call (many)                                        | 1                         | 1 per session (many)                                        | 1                          |
| **Weekly limit**         | N/A                              | `sessionsPerWeek` (0-7)                                  | N/A                       | None (two a day at most)                                    | N/A                        |
| **Status field**         | `status`                         | `status`                                                 | `status`                  | `status`                                                    | `status` (TrialStatus)     |
| **Allocation modes**     | auto, manual, requested          | auto, manual, requested                                  | auto, manual              | auto, manual                                                | Expert-scheduled           |
| **Min duration**         | 0.5h                             | 0.5h per session                                         | 0.5h                      | 0.5h per session                                            | 0.5h (fixed)               |
| **Payment**              | Required                         | Required                                                 | Required                  | Required                                                    | Free                       |
| **Uniqueness**           | Multiple allowed                 | Multiple allowed                                         | Multiple allowed          | Multiple allowed                                            | One per expert per learner |

---

## Consultation

Single one-time session between expert and learner.

**Config**: `durationInHours` (0.5-4 hours) on the plan. Each request keeps the price it was made at in `Consultation.agreedPricePaise`; the length is read from the booked session (see "Agreed price and booked length" in [the booking lifecycle](./06-booking-lifecycle.md)).
**Slots**: `slotsPerSession = Math.ceil(minutes / 30)`, where the minutes are the length of the session the booking holds (`bookedSessionMinutes` in `lib/appointments/occurrences.ts`), or the plan's length when the booking has no session row at all.
**Rules**: The slots must be one consecutive block of exactly the booked length. The block may cross midnight, because contiguity and length, not the calendar day, keep it one session. Exactly one Appointment is created. `validateConsultation` (`utils/scheduling-engine/ScheduleValidationService.ts`) enforces this on the server, and `validateConsultationSelection` (`lib/scheduling/intervalSelectionValidation.ts`) applies the same rule in the browser.

**Example.** Hannah Anderson sells a 1-hour consultation. Priya Anderson requests Mon 16 Nov 2026 from 23:30 to 00:30 IST. That is two half-hour atoms, back to back, one on each side of midnight. The server accepts it as one session. The old rule judged the day in Asia/Kolkata for every host, so a session that crossed 18:30 UTC was refused on allocate, reschedule-accept and incident rebook even though the request door had accepted it.

```mermaid
flowchart TD
    A[Validate consultation slots] --> B{Duration valid?}
    B -->|No| X1[Error: invalid duration]
    B -->|Yes| C{Correct slot count?}
    C -->|No| X2[Error: wrong number of slots]
    C -->|Yes| E{All consecutive?}
    E -->|No| X4[Error: must be consecutive]
    E -->|Yes| F[Valid]
```

**Booking flows**:

- **Direct checkout**: Learner selects slot, pays. Appointment created with `isTentative: true`, confirmed on payment webhook.
- **Request-based**: Learner submits preferred slots. Expert approves/rejects via "Use Requested Slots" mode.

---

## Mentorship

Recurring sessions over a period of months. Most complex event type.

**Config**: `sessionDurationInHours` (per call) + `durationInMonths` + `sessionsPerWeek` (0-7) + `schedulingPeriodStartsAt/EndsAt`
**Total calls**: `Mentorship.sessionsTotal`, the entitlement frozen at purchase (#1766); a pre-#1766 row falls back to `plan.totalSessions`
**Slots this run**: `nextBatch * Math.ceil(sessionDurationInHours / 0.5)`, where `nextBatch` is the current cycle's remaining capacity from `mentorshipEntitlement`

Since #1766 the stored `schedulingPeriodStartsAt/EndsAt` describe the first cycle only, and the validated period is the current cycle's window, which starts at the latest of the stored start, the last held session's end and now and runs one cycle in the scheduling timezone. The plan-total gate compares every live call plus the proposed ones against `sessionsTotal`, so a call delivered in an earlier cycle still draws down the entitlement even though it sits outside the window in view.

**Rules**:

- All slots within the current cycle's window (`MentorshipValidationResult.mentorshipPeriod`)
- Max 1 call per **scheduling-timezone** day (consecutive slots within that call). The same-day check buckets by `ScheduleCalculationService.dayKey()` in the event's `schedulingTimezone` (default Asia/Kolkata) on both the client and the server (ADR B9), so the verdict is identical everywhere; the old browser-local `toDateString()` bucketing disagreed with the server's for slots near day boundaries.
- Weekly limit: `sessionsPerWeek` calls per Sunday-Saturday **scheduling-timezone** week (`ScheduleCalculationService.weekKey()`)
- Weekly distribution validation counts **calls** (complete session groups), not raw slots

**Important**: The weekly cap still buckets by Sunday-to-Saturday scheduling-timezone weeks, while a cycle window is seven zone-days from wherever the last held session ended. A window that straddles two Sunday weeks therefore only has room in the days of the week that is not already at its cap.

```mermaid
flowchart TD
    A[Validate mentorship slots] --> B{Within scheduling period?}
    B -->|No| X1[Error: outside period]
    B -->|Yes| C[Group slots by day]
    C --> D{Each day has complete session?}
    D -->|No| X2[Error: incomplete call]
    D -->|Yes| E{Consecutive within each day?}
    E -->|No| X3[Error: gaps in call]
    E -->|Yes| F[Group by week]
    F --> G{Weekly limit respected?}
    G -->|No| X4[Error: too many calls/week]
    G -->|Yes| H{Max 1 call per scheduling-timezone day?}
    H -->|No| X5[Error: multiple calls on one day]
    H -->|Yes| I[Valid]
```

**Delegates to**: `MentorshipValidationService` for full validation.

---

## Webinar

Single one-time event with multiple attendees.

**Config**: `durationInHours` (0.5-4 hours)
**Slots**: `slotsPerSession = Math.ceil(durationInHours / 0.5)`
**Rules**: Consecutive slots required. Exactly one Appointment created. Expert-scheduled (no request-based flow).

**Setting its time**: the host picks the start on their own calendar with the single-session picker (`SingleSessionPicker`). The picker lists every half-hour start of a day, labelled Free (inside published hours, unbooked), Outside your hours (allowed for an event), Outside a co-host's hours (never selectable), Busy or Too soon, in the host's zone. The server applies `eventTimeRefusal` (`lib/booking/event-time-rules.ts`) on create and on a changed time: the start must be on the UTC half hour and at least an hour away, or it answers 400 `EVENT_TIME_INVALID`. The end is the start plus whole minutes, so a 90-minute webinar's slot (and its co-host check) covers 90 minutes. For example, an IST host picks Thu 18:30, a 1.5 h webinar, and the session is stored as 13:00–14:30 UTC.

**After it sells**: once any buyer seat is live, the webinar is never re-planned through Manage timings (409 `USE_RETIME`); the host re-times it at least 24 hours out, and every attendee may leave with a full refund until `retimeDeadlineAt`.

**Enrollment**: Learners enroll via checkout. A full event is sold out — registration closes until the organizer raises its capacity.

---

## Class

Recurring sessions with multiple attendees over months.

**Config**: `sessionDurationInHours` (per session) + `durationInMonths` + `sessionsPerWeek`
**Total sessions**: `countWeeks(startDate, endDate) * sessionsPerWeek`
**Rules**: Complete sessions per day (slot count % slotsPerSession == 0), consecutive within day, at most two sessions a day, scheduling period. There is no weekly limit: a host may run a class faster than the plan's `sessionsPerWeek`, and only the per-day cap limits it. This is a deliberate owner decision (2026-11-12); "enforce the plan's cadence" is the fallback if learners complain. Mentorships keep their plan-week rules. Auto-schedule still spreads sessions at the plan's cadence.

```mermaid
flowchart LR
    A[Validate class slots] --> B[Group by day]
    B --> C{Complete sessions?}
    C -->|No| X1[Error]
    C -->|Yes| D{Consecutive?}
    D -->|No| X2[Error]
    D -->|Yes| E[Group by day]
    E --> F{At most 2 sessions a day?}
    F -->|No| X3[Error]
    F -->|Yes| G[Valid]
```

Expert-scheduled. Learners enroll via checkout; a full event reads as sold out.

**Scheduling a class**: the host schedules from a weekly pattern on the Manage timings page (`ClassPatternScheduler`): a first possible day plus weekday and time rows ("Mon and Thu at 18:00"). The pattern is projected into the plan's N sessions on the host's wall clock (`projectPattern` in `lib/booking/class-pattern.ts`), so a daylight-saving change keeps 18:00 at 18:00. The rows start from the host's own open hours over the next 28 days (`lib/booking/class-pattern-open-hours.ts`): the usual spread of weekdays, each at the time free in the most weeks and nearest the evening, with a closed weekday swapped for an open one. They are read once and never replace a row the host has changed; with no open hours the rows are the usual spread at 18:00. Each session is labelled against the host's calendar before saving, and one line counts those that fit, fall outside the hours, clash and were not checked (past the 28 days read, or a calendar that has not loaded), and saving sends exactly those times through the allocator's manual mode, which re-checks overlap, co-hosts and the two-a-day cap. A pattern is checked against the UTC half-hour grid, so a host in a :45-offset zone such as Asia/Kathmandu is offered :15 and :45 local times (see the DST and timezone posture page). The week grid stays available as the calendar view. The editor's start date produces the default series through the same projection (`seriesStartsFrom`). The offering card's "Schedule now" link opens the scheduler for a class with no sessions yet.

**Creating a class takes two steps.** The class editor asks for no date. A save sends none, so it never touches the sessions a class already has. When the saved class has no session, the editor opens its "Set times" page, where "Do this later" leads back to the Classes list (`nextStepAfterSave` in `components/offerings/editor/next-step.ts`). "Set times" on the class's card and on its Appointments row leads there again.

**A published class without times** is public and cannot be bought. For example, a host publishes an eight-session class on Friday and sets its times on Sunday: until then the page says "Dates to be announced" and offers "Notify me when dates are set". The same holds while only some of the eight have times, because checkout sells a class only once every session is placed (409 `CLASS_NOT_SCHEDULED`, `assertClassEnrolmentOpen`). Publishing gives the class its booking row with no sessions (`ensureClassBooking`), which is what people wait on. The save that places the last missing session tells everyone still waiting, once (`stageClassDatesSetNotices`). See [the decision](../decisions/2026-12-23-a-class-is-created-without-a-calendar.md). A webinar still needs its time before it is published.

**An organisation's class** works the same way. Its form has no date, and the save opens the organisation's own "Set times" page, `/dashboard/organization/[orgId]/catalog/class/[classId]/timings`; the Catalog links there from every class nobody has bought. The page is `ManageTimingsClient` with `actsForHost`: the weekly pattern, or one time at a time (`MobileSetTimes`) on every screen width. It saves through the same allocate route as the expert's page.

### Why an organisation plans inside the expert's published hours

Only the expert may go outside their own hours. The allocate route already strips an organisation's `override`, so the page offers and accepts no such time: the picker lists none and the pattern can't be saved with one. The page has no week grid because the grid reads the expert's own calendar, which an organisation may not see. For the same reason a class's saved sessions read as booked when an organisation plans it again: only the expert's own read frees them. An organisation can still pick any other free time.

**Creating a class with a start**: the class create route (`app/api/bookings/classes/crud-with-plan/route.ts`) refuses with 400 `EVENT_TIME_INVALID`, before any write, a start that is off the UTC half-hour grid, less than an hour ahead, or unable to place every session of the series. The editor sends no start; this rule is for other callers of the route.

**A draft given a start holds its times.** The editor checks a draft class's or webinar's times as publishing does and stores the sessions confirmed, exactly as Manage timings does: the host and every accepted co-host must be free, and each co-host's published hours must cover the time (`assertEditorTimesFree` in `lib/booking/editor-event-times.ts`). The host may run outside their own hours. A refusal is a 409, `SCHEDULE_CONFLICT` or `COHOST_OUTSIDE_HOURS`, that names the time and who is busy; nothing is saved and the form keeps what was typed. For example, a host saves a draft class for Mondays at 15:30 IST from 3 March and already has a 1:1 on Monday 24 March at 15:30: the save answers "You already have something booked at Mon 24 Mar, 3:30 PM. Pick another time."

Giving a draft another date replaces its sessions, and clearing the date frees them; both keep the same booking row, so links to it still work. A save that leaves the date alone leaves the sessions alone, wherever Manage timings has moved them since. A draft with no date saves with no sessions. A booking with a payment or a learner's seat is refused as before. So is a save that moves or clears the date of an event another tab has published since: it answers 409 `ILLEGAL_TRANSITION` and the published sessions stay.

A draft holds time and runs nothing. No reminder, outcome, completion, incident void or maintenance cancel reads it (`NOT_DRAFT_EVENT` in `utils/scheduling-engine/occupancyPolicy.ts`), and its room cannot be opened.

**Cancelling a draft**: a `DRAFT` webinar or class, including one with sessions already placed, can move to `CANCELLED` through the normal cancel door (`EVENT_ALLOWED_FROM` in `lib/booking/transitions.ts`), so the host is never stuck with it. `SCHEDULED` is still reachable from `DRAFT` only by publishing.

**What locks an event's times in the editor** is a learner's live seat, as in the allocator (`hasLearnerSeat` in `lib/booking/editor-event-times.ts`). A payment whose buyer has left locks nothing. The webinar editor then shows the time without a picker and links to the booking page, where "Move" tells everyone.

**After it sells**: the allocator refuses to re-plan a class with a live buyer seat (409 `USE_RETIME`). The host either moves every session at least 24 hours away to a new pattern in one step (`retimeClassSeries`, "Move"), moves chosen sessions once each (`moveClassSessions`, "Move this session"), or cancels one session and schedules a make-up within 14 days with the single-session picker; all three hold the two-a-day cap in the class's scheduling zone (`assertClassDailyCap`). A series move records no host miss and gives every seat a free leave until `retimeDeadlineAt`; a move of one session records no miss either and lets a learner take back only that session's share; a cancel counts as a miss toward learners' exit right.

---

## Capacity

Capacity applies to the two group event types, webinars and classes. It lives in
two places, and the difference matters.

`WebinarPlan.maxParticipants` and `ClassPlan.maxParticipants` are the plan's
default: the number a newly created instance starts with.
`Webinar.maxParticipants` and `Class.maxParticipants` are nullable per-instance
overrides. The effective capacity of an event is its own value when it has one
and the plan's otherwise, which is what `effectiveMaxParticipants` in
`lib/events/capacity.ts` computes. Every surface that counts seats — the
checkout gates, the explore pages, the planner cards, the participants screen —
reads from that module, so there is one answer to "is this event full".

A seat is a live `AppointmentParticipant` row with the `LEARNER` role, whether
or not its payment has settled: a `HELD` seat holds its place for the checkout
window, and an abandoned checkout releases it when
`scripts/payments/cleanup-abandoned-payments.ts` flips the row to `CANCELLED`
(or immediately, if the buyer cancels the pending checkout). The host's own row
has another role, so it never takes a seat.

Two readers count seats, and they read different things on purpose:

- **The server gates** (checkout, the allocation lock, the revalidation) read
  the roster inside the lock through `getWebinarCapacity` and `getClassCapacity`.
- **Public payloads** (the plan detail routes, and the explore detail and
  checkout pages built from them) carry a seat _count_ per event, taken with
  `seatHoldingParticipant(now)` so a lapsed unpaid hold stops counting, and turn
  it into capacity with `eventCapacityFromCount`. The plan list routes carry no
  seat data. No public payload carries who holds the seats: those responses are
  public and CDN-cached, so an attendee id in them would be readable by anyone.

"Am I enrolled" is the viewer's own and is read on their own request. The
explore detail pages are server components that look up the signed-in viewer's
seats with `viewerSeatAppointmentIds` and pass the result down;
the explore list asks `GET /api/participants/event-seats`, which answers
`private, no-store` with only the caller's plan ids.

The organizer edits capacity from the planner, which submits to
`PATCH /api/bookings/{webinars,classes}/crud-with-plan`. Raising it simply
reopens registration; there is no queue to notify. Lowering it below the number
of people already registered is rejected with a 400 and a message naming the
current count, and the check runs inside the update transaction so a booking
cannot slip in between the check and the write. Nobody is ever removed from an
event by a capacity change.

---

## Sharing

A webinar or class plan page is built to be shared in a chat.

- **Link-preview tags.** `generateMetadata` on both detail pages (through
  `lib/seo/event-plan-share.ts`) sets the tab title, a description (the
  subtitle, else the opening of the description), the canonical URL and the
  Open Graph and Twitter tags. It runs behind the same `canViewPlanDetail`
  gate as the page, so a hidden plan gets a generic title and `noindex`
  instead of leaking its name.
- **Preview image.** Each page's `opengraph-image` route draws a 1200x630 PNG
  with `renderEventPlanShareImage`, about 20 to 50 KB, because WhatsApp drops
  large images; a host-uploaded cover can be several MB. The image is drawn for
  an anonymous visitor, so it names the plan only when anyone may see it. It
  carries no price, date or seats left, because messaging apps cache a preview
  for days. Responses are cacheable for five minutes.
- **Search.** `app/sitemap.ts` lists the plans that are publicly discoverable
  (`eventPlanDiscoverableWhere`), owned by a profile that is not erased and
  still holding a session that has not finished (`lib/data/indexable-plans.ts`,
  capped at 5,000 per kind). It is read at request time so a build never
  queries the database, and a database failure leaves the static routes.
- **No `Event` markup.** Google's Event structured-data documentation says
  virtual-only events are not supported (checked 2026-11-01), so these pages
  carry no schema.org `Event`.

---

## Trial

Free one-time session that lets a learner try a mentorship plan before committing.

**Config**: Fixed 0.5h (1 slot), no payment
**Slots**: 1 slot per trial
**Rules**: At most one live or delivered trial per expert and learner (`trial_one_blocking_per_pair_key`, a partial unique index in `prisma/sql/check-constraints.sql`); a cancelled trial stays as history and the learner may request again. Concurrency: `lockTrialPick` (`lib/trials/book-trial.ts`) takes the learner lock, then the shared slot-batch atoms over the expert's calendar (and the buyer's own, when the buyer is also an expert), in checkout's global lock order after the expert's request-cap lock; `bookTrialInTx` re-checks the pair inside the transaction.

**Status lifecycle**: `AWAITING_PAYMENT` (paid) or `SCHEDULED` (free) at request -> `SCHEDULED` -> `COMPLETED` -> `CONVERTED`, with a `CANCELLED` branch

```mermaid
flowchart TD
    A[Validate trial request] --> B{Live or delivered trial with this expert?}
    B -->|Yes| X1[Error: trial already requested]
    B -->|No| C{Expert approved?}
    C -->|No| X2[Refused: no trial is created]
    C -->|Yes| D[Lock via lockTrialPick: learner lock, then slot batch]
    D --> E{Slot available?}
    E -->|No| X3[Error: slot conflict]
    E -->|Yes| F[Create appointment, status: SCHEDULED]
    F --> G[Session happens]
    G --> H[Auto-complete cron marks COMPLETED]
    H --> I{Learner subscribes?}
    I -->|Yes| J[Status: CONVERTED, link to mentorship]
    I -->|No| K[Remains COMPLETED]
```

**Data model**: `Trial` links to `LearnerProfile`, `ExpertProfile`, `MentorshipPlan`, and optionally to `Appointment` (when scheduled) and `Mentorship` (when converted via `convertedToMentorshipId`).

For full details see [09-trials.md](./09-trials.md).

---

## Extra session

A free session a host adds to a sold class or mentorship. It is a booking of its own (`EXTRA_SESSION`) with one session, linked to the sold booking by `extraOf`. A host adds, moves and cancels one (`lib/booking/extra-session-doors.ts`) from the "Extra sessions" section of the class or mentorship page (`components/appointments/detail/ExtraSessions.tsx`), where everybody in it also sees the times and joins. What it was sold with and whether it still stands is read in `lib/booking/extra-session-parent.ts`.

- **Who may add one:** the plan's named expert, or an operator of the organisation on its class or plan (`resolveEventHostActor`).
- **On which class:** a published one with at least one paid or free seat confirmed. A class that has finished still counts, until the 14 days below run out.
- **On which mentorship:** one that is approved or completed. Not while its payment is under a bank dispute, and not once that payment was lost or refunded in full.
- **How many:** one for every four sold session numbers, rounded up (`extraSessionUse`, `lib/booking/extra-session-rules.ts`). A number counts once, missed or made up. An extra that started or was missed stays used. A cancel before the start gives its place back, but never its number. A mentorship counts the sessions it sold less the ones support refunded (`schedulableSessionsOf`).
- **When:** on the half hour, at least 24 hours ahead, and at most 14 days after the last sold session of a class ends, or after the plan's end.
- **How long:** half-hour steps, and no longer than most of the sold sessions (`usualSessionMinutes`); a plan with none placed uses its plan's session length.
- **Moving one:** `moveExtraSession` keeps the row, its number, its length and its place in the allowance. The old time and the new one must both be at least 24 hours ahead, and the new one keeps every limit of adding. There is no limit on how often. The history row carries the old time, and `movedAt` stays empty, because that stamp opens a class's free leave.
- **Whose time:** inside the published hours of the host and every accepted co-host, and free for all of them. No override. A learner who is busy then is counted in `attendeesWithClash` and never blocks it. It is not counted in the two-a-day class cap. A mentorship's one learner being busy does refuse it, and the refusal does not say with what.
- **When the class is cancelled:** `transitionClassEvent` cancels every extra still ahead in the same transaction. A class that completes leaves them alone. `transitionMentorshipRequest` does the same for a plan that is cancelled or expires, and a plan that completes keeps its extras. A lost bank dispute, or a refund that ends the learner's place, cancels them too and tells both sides (`endExtrasOfPaidBackPlan`).
- **Who is in it:** the seat on the class or mentorship decides, read when the person joins (`resolveMeetingAccess`). A learner who left, was refunded or has a payment under a bank dispute can't enter.
- **When that place ends:** the person leaves the extra's open room too. Every job that empties or refills a booking's rooms finds them through `withExtraSessions` (`lib/booking/extra-sessions.ts`): a seat that ends (leave, removal, refund, lost dispute, cancel), a conduct block, a co-host who leaves the team, a member who leaves the organisation, and an account that is suspended or erased. The seat or team place on the class or mentorship decides, never the extra's learner copy.
- **Fifteen more minutes:** an extra extends as a session of its parent does. A class's extra checks the host and the presenters, not the learners; a mentorship's checks its learner.
- **Its room:** shaped like the class's own (stage, muted learners, the class's capacity) or, for a mentorship, a 1:1 room (`roomAppointmentType`, `lib/meetings/room-type.ts`). The host and co-hosts are the class's. The "host is live" bell goes to the class's seats and opens the class.
- **Learner copies:** each extra still ahead holds one participant row per confirmed learner, which only marks the learner busy. `syncExtraSeats` (`lib/booking/extra-session-seats.ts`) runs where a class seat is confirmed or ended.
- **Money:** none. It has no payment, and no price, refund, earning, class end or public count reads it.
- **Time:** it is busy time for the expert, accepted co-hosts and its seats, also after the class or mentorship has completed.
- **After it ends:** it closes as completed, whether anybody came or not. Nothing is reported, voided or made up.
- **Everything else** (reminders, recording retention, calendar file, support, erasure, a maintenance freeze) reads the class or mentorship behind it. `lib/booking/extra-sessions.ts` holds the shared helpers.

## Validation Layers

### Layer 1: Zod Schemas

**File**: `schemas/slotAllocation/validationSchemas.ts`

Input format validation at the API boundary. Runs before any business logic.

**Schemas**:

```typescript
// Allocation request (PATCH /allocate)
allocationRequestSchema = z
  .object({
    isAuto: z.boolean(), // Required
    useRequestedSlots: z.boolean().optional(),
    slots: z.array(z.string().datetime()).optional(),
  })
  .refine((data) => {
    if (data.isAuto) return true; // Auto: no slots needed
    if (data.useRequestedSlots) return true; // Requested: no slots needed
    return data.slots && data.slots.length > 0; // Manual: slots required
  });

// Validation request (POST /validate)
validationRequestSchema = z.object({
  slots: z.array(z.string().datetime()).min(1),
});

// Event ID (URL parameter): the shared id rule, isId from schemas/common/id.ts
// (a uuid of any version, or a Prisma cuid of 24 or 25 characters)
eventIdSchema = z
  .string()
  .min(1)
  .refine((id) => isEventIdFormat(id));
```

**Error handling**: `formatZodError()` converts Zod errors to `"field: message; field2: message2"` format. `safeParse()` wrapper returns `{success, data}` or `{success: false, error}`.

### Layer 2: Business Rules (ScheduleValidationService)

**File**: `utils/scheduling-engine/ScheduleValidationService.ts`

Server-side enforcement of all business rules. Runs inside the allocation transaction.

```mermaid
flowchart TD
    A[validate] --> B[validateSlotsInFuture]
    B --> C[validateMatchesSchedule]
    C --> D[validateNoConflicts]
    D --> E{Has scheduling period?}
    E -->|Yes| F[validateSchedulingPeriod]
    E -->|No| G[Event-specific validation]
    F --> G

    G --> H{eventType}
    H -->|consultation| I[validateConsultation]
    H -->|mentorship| J[validateMentorship]
    H -->|webinar| K[validateWebinar]
    H -->|class| L[validateClass]
```

**Conflict detection** uses range overlap, not exact match:

```
slotStart < existingSlotEnd AND existingSlotStart < slotEnd
```

This catches partial overlaps that exact-match would miss.

**Schedule matching** (weekly availability):

- Projects each row from its local columns (`timezone`, `localStartDay`, `localStartMinutes`, `localEndMinutes`, `localEndDay`) through `createWeeklyCoverage` (`utils/schedule/weekly-projection.ts`), the same generator the grid and the allocator use, so a row keeps its local clock across DST.
- Handles overnight rows, whose end lands on the next local day.
- Each 30-minute slot must sit wholly inside one occurrence of a published row.
- Refuses a row whose local columns are NULL, reported once per validation.

### Layer 3: Database Constraints

Prisma enforces:

- Foreign key relationships (appointment -> event, slot -> appointment)
- NOT NULL constraints on required fields
- Enum constraints (`AppointmentsType`, `AppointmentStatus`, `DayOfWeek`)
- All appointment creation runs inside one Prisma transaction. On a request path its connection wait and run are cut from what is left of the 22 s request budget ([Request budgets](./12-concurrency-and-locking.md#request-budgets)), never a fixed timeout

---

## Availability Types

Experts configure one of two schedule types:

### Weekly

Recurring weekly patterns stored in `AvailabilityWindowWeekly`:

- `startDay`: DayOfWeek enum (SUNDAY, MONDAY, ..., SATURDAY) -- **source of truth** for which day, expressed in the expert's own local calendar
- `startTimeUtc`: Int (minutes since midnight UTC, 0-1439)
- `endTimeUtc`: Int (minutes since midnight UTC, 0-1439)
- `endDay`: DayOfWeek enum recording whether the row crosses midnight **in UTC**, which is a narrower question than whether it crosses midnight locally; an Asia/Kolkata 23:00–02:00 row is 17:30–20:30 UTC and is therefore stored as a single same-day row
- `utcOffsetMinutes`: Int frozen at write time, derived from the expert's `User.timezone` by `lib/scheduling/weeklyUtcOffset.ts` and never accepted from the request body

### Custom

Specific date/time ranges stored in `AvailabilityWindowCustom`:

- `startsAt`: Exact DateTime
- `endsAt`: Exact DateTime
- Validated using overlap detection: `proposedStart < availEnd AND availStart < proposedEnd`

The `scheduleType` field on `ExpertProfile` determines which availability set is used.

Every write of a schedule to either table — the onboarding wizard and the settings page's whole-schedule save — validates through the one contract in `lib/scheduling/availability-contract.ts` (window length, order, overlap, no already-ended custom window, at least one window for the chosen type). The WEEKLY↔CUSTOM switch is blocked while anything is booked; shrinking hours within a type is allowed and reported. The rules and the switch guard are documented in [docs/onboarding/03-availability-contract.md](../onboarding/03-availability-contract.md).

## Deprecated & Superseded Approaches

- **Every weekly pattern opened at 18:00.** The first rows ignored the host's published hours, so a daytime host saw every session outside them. A calendar still loading was also counted as outside the hours.
- **A required "First session" on an organisation's class form.** Organisations had no page to set times on, so their class was dated when it was created and repeated that weekday and time. They now have the page, and the two forms are the same. The create route still takes a `startDate` from other callers.
- **A first session in the class editor.** The editor asked for one start and repeated its weekday and time, and a class could not be published without it. Manage timings did the same job again with a real weekly pattern. The editor now has no calendar and a class can be published first.
- **A draft's editor times stored tentative and unchecked.** They held nothing until publishing checked them, while the same draft placed from Manage timings held its times at once, and changing a draft class's start moved its period but not its sessions. A draft saved that way still publishes: its sessions are checked and confirmed then.
