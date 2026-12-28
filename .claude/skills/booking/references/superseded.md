# Booking: deprecated and superseded approaches

Recognise these leftovers and delete them; never reintroduce them.

- `APPOINTMENT_STATUS_BADGE`, `TRIAL_STATUS_BADGE`, `eventUnionStatusBadge`, `BOOKING_LABEL` and the organisation and operator status maps: replaced by `bookingStatus`.
- `setParticipantStatus`: replaced by `transitionParticipant` (`lib/booking/participants.ts`).
- The 1:1 learner's `session-no-show` bell and `CLASS_SESSION_NO_SHOW` email ("counts as held", no deadline, nothing to the expert): replaced by the proposed-verdict notice to both sides.
- Reschedule caps and the refund notice floor counted from `BookingStatusHistory`: both read the release records on `RescheduleRequest` now (`countedReleases`).
- A reschedule release with no request behind it, and a decline that left the sessions released: every release opens a request, and every ending that can restore does.
- An allocator that took only `auto-allocate:` (or its day-sharded keys) and no slot atoms: it takes the shared atomic slot batch.
- `schedulingPeriodEndsAt` read as the plan end: read `mentorshipPlanEnd`.
- Group-event "Unschedule": replaced by re-time and the `retimeDeadlineAt` free leave.
- `leadTimeFor` and the one 15-minute "Too soon" on every grid: replaced by `leadMsFor(purpose, { settled })` and the grid's `?purpose=`.
- The delivery-gated rolling mentorship cycle: replaced by fixed plan weeks in `mentorshipEntitlement`.
- A sold plan's cadence read from the live plan row: replaced by the frozen `Mentorship.sessionsPerWeek` / `sessionMinutes` (`soldTermsOf`).
- A 1:1 request and a trial priced and sized from the live plan, a re-mint of a live pay link at the new amount, and the same-calendar-day rule for consultations (`validateSameDaySlots`, `validateDayBasedConsecutiveSlots`): replaced by the agreed price, the booked session's length and one consecutive block.
- `linkCompletedTrialToMentorship` at checkout start: replaced by `convertCompletedTrial` at payment.
- A trial request with no time that the expert scheduled later, and a paid trial charged against a session-less placeholder: replaced by the learner's pick (`bookTrialInTx`); a paid trial holds its time as AWAITING_PAYMENT.
- Trials that could not be rescheduled or cancelled by the expert: each side moves a trial once (`confirmTrialProposal`) and the expert cancels through trial DELETE.
- A REJECTED PATCH that ended a booking being moved: refused by `assertNotBeingMoved`.
- `splitSlotsByDay`: deleted; grid windows sit on the UTC half-hour lattice.
- Dead-hour folding (`dead-hour-bands.ts`, "Unavailable · HH:MM–HH:MM" strips), per-cell run labels and the Open hours | Full day toggle (`openHoursWindow`, `GRID_ROW_PX`): use `hiddenRowStretch` (`lib/scheduling/week-grid-rows.ts`) for the one hidden stretch and `buildGridBlocks` for session labels; see `docs/calendar/allocate-heatmap-ux.md`.
- `exitRightFor(misses, N)` (three misses or a quarter of the series, so a 100-session class tripped at 3): replaced by `exitRightFor({ hostMissAts, misses, N })`, 3 host misses inside 30 days or max(3, 15% of N) in all.
- A whole-event cancel that committed with a seat's refund owned by another door's marker (first writer wins) and drove whatever marker it found: it refuses like every other cancel door and drives only its own keys.
- `EVENT_WAITLIST_RENOTIFY_COOLDOWN_MS` and `EVENT_WAITLIST_RETENTION_MS`: replaced by `INTEREST_RENOTIFY_COOLDOWN_MS` and `INTEREST_RETENTION_MS` in `lib/booking/interest/lifecycle.ts`, which slot backup interest now shares (it used to notify a row once ever and never purge).
- A capacity PATCH that wrote the submitted value as the instance override on every save, so an untouched field pinned an override: an override equal to the plan's default is stored as null (`capacityOverrideFor`).
- Re-planning a live webinar or class through Manage timings: refused with 409 `USE_RETIME`; a webinar is re-timed and a class moves as a series (`retimeClassSeries`).
- A re-plan that deleted the appointment when no payment, held session or history row protected it, so the booking came back under a new id: the row is kept and only its replaceable sessions are freed.
- A class save that added to its sessions only when the request carried `topUp`, which no screen sent for a class, so a second save re-planned it: the allocator derives the add from the save's shape (`classSaveAdds`).
- A class row and tray counted over the sessions that exist ("0/25 sessions", "36 to go"): both count against the plan's total (`classProgress`).
- `datetime-local` event times in the webinar editor and the class make-up, and the re-time dialog's blind date + time select (`retimeStartsOn`): replaced by the single-time picker and `event-time-rules.ts`.
- `SingleSessionPicker`, `TrialSlotPicker`, `TrialScheduleCalendar`, `TrialBookingModal`, the expert page's `SlotList`/`slot-list-policy`/`day-state`, and the class editor's and organisation allocate dialog's `datetime-local` boxes: replaced by `SingleTimePicker`.
- The INSTANT "contended → request" arm of `consultationCtaFor`: a held time is taken; the request door refuses instant-booking experts.
- Server-local `setDate` series generation in the class `crud-with-plan` POST: replaced by `seriesStartsFrom`.
- The monthly `CycleUnit` arm (`cycleUnit`, month-based `planCycleStart`/`planCycleIndex`): deleted; plans pace in plan weeks.
- A weeks plan ending at the purchase's wall time 7×N days on (a sub-day stub week): replaced by the zone midnight that closes week N.
- The public reliability line on the expert profile (`showsReliabilityNotice`) and a strike only for paid bookings: strikes are private and cover free confirmed bookings.
- A zero-rupee "credit restoration" `Refund` for a free booking that spent no credit: a free cancel stamps no marker (`isPriceFreePayment`).
- Trial lengths from 15 to 120 minutes in 15-minute steps: new saves take 30 or 60 (`TRIAL_DURATION_MINUTES`, `schemas/trial-length.ts`).
- The booking page offering Timings on a sold webinar or class: its row carried no seat count and the menu read a missing count as zero; `mapAppointmentDetail` now sets `raw.liveSeats` as the list mapper does.
- A Timings grid for a consultation or mentorship: a second allocate grid that knew neither the learner (their busy time was not greyed) nor the scheduling zone. The entry and the timings URL now lead to the allocate page; `buildManageTimingsSubject` and `ManageTimingsAppointmentLike` take a webinar or class only, and `manageTimingsGate` with its second detail read is gone (`readManageTimingsTarget` carries `liveSeats` and `scheduled`).
- No way to place the rest of a mentorship while a session was upcoming: the booking page's "Schedule the next N" and the Requests inbox both waited for every placed session to be over, and the list filed such a plan under Past with no action. "Schedule remaining sessions" (`sessionsToPlace`) covers the open plan week on both screens; `allocationWait` is unchanged, so the booking's state is not.
- A class's session rows numbered by their place in the list on the booking page and the public class page (a make-up read as the next number): replaced by the stored number (`storedSessionNumbers`).
- "Cancel this session" on a class with no learner seat (an owed make-up and a host miss with nobody behind them): refused with 409 `USE_TIMINGS` and not offered; the class is re-planned with "Set times".
- A class make-up placed without the per-day cap (three sessions of a class on one day through make-ups): `scheduleClassMakeUp` runs the series move's `assertClassDailyCap`, and the picker hides a full day.
- The make-up picker bounding the session's end by the deadline (`allowedEnd`) with its own copy of the window arithmetic, while the door judged the start: both read `makeUpStartDeadline`, and the picker bounds the start (`latestStart`).
- A skipped make-up on a free seat answered as a credit seat (a ₹0 "CREDITS" answer and a payment error on every click): refused with "nothing to refund" and not offered; told apart by `isPriceFreePayment`.

## Concurrency

- **Per-atom sequential slot locks.** `lockSlotInterval` used to take atoms one
  by one and unwind on a held atom, which eroded the earliest atoms' TTL and let
  two writers each hold half a window. It is now a thin wrapper over the atomic
  batch; write new code against `tryLockSlotBatch` or `lockSlotBatch`.
- **An allocator with no slot atoms, and day-sharded `auto-allocate:` keys.**
  Allocation once relied on the expert key and the exclusion constraint
  alone, so it could place over a live checkout hold. The day shards are
  collapsed into one key per expert.
- **The event key held across the gateway call.** Seat checkout once held
  `event-checkout:` through the order mint with TTLs up to 600 s for classes, so
  a slow gateway queued every other buyer.
- **The `trial-slot-booking:` namespace.** Nothing else read it, so a trial and
  a checkout for the same expert-minute never contended. Trials take the
  shared `slot-booking:` atoms; the namespace must not come back.
- **Fixed lifecycle timeouts.** The reschedule transaction ran up to 60 s, the
  cancel 10 s plus 30 s and the allocation 8 s plus 30 s, under a 150 s
  `auto-allocate:` key and a 53 s slot batch; the request budget replaced them.
- **A 24-hour in-flight lock on every idempotency key.** A crashed handler
  blocked its key for a day on every door; `rerunSafe` doors now free it after
  the 44 s lease.
- **A 1:1 or mentorship plan's expert judged by the plan alone.**
  `authorizeEventAccess` and `resolveEventHostActor` once took the expert named
  on an organisation's consultation or mentorship plan without reading their
  membership. Every plan kind now asks `isNamedExpertOfPlan`.
- "An organisation has no trials": its appointments list refused the TRIAL filter and only catalogue managers could open a trial on its plan. It lists the trials on the plans it owns (`orgPlanTrialWhere`), metadata only.
