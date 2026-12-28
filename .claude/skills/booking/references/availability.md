---
name: booking-availability
description: How an expert's published availability becomes bookable slots — weekly versus custom rows, the scheduleType discriminator, coalescing on save, the 30-minute atom, union coverage validation, the grid endpoint, the occupancy and dead-hold rules, and the three allocation modes with partial allocation and the collaborator guard. Load when working on availability rows, the booking calendar grid, slot generation, conflict detection, or anything under utils/scheduling-engine/, app/api/scheduling/, or the allocate routes.
---

# Booking Availability

Availability is stored as coarse rows, published through one of two mutually
exclusive modes, generated into 30-minute atoms for display, and validated back
against the union of those rows at write time. Most bugs here are a
disagreement between two of those four stages.

## 1. Weekly xor custom — the `scheduleType` discriminator

`ExpertProfile.scheduleType` is a non-nullable `enum ScheduleType { WEEKLY,
CUSTOM }` with no default, so an expert publishes in exactly one mode. Both
relations exist side by side. The Availability save
(`PUT /api/user/experts/[id]`) and the onboarding sync replace both tables,
so rows of the dormant mode do not persist through either. Every reader still
gates on the discriminator rather than unioning both tables, so a stray row of
the dormant mode is never offered.

`AvailabilityWindowWeekly` rows mean "this local wall-clock window, every week,
in this IANA zone", and every reader projects them from their five local columns
alone: `timezone`, `localStartDay`, `localStartMinutes`, `localEndMinutes` and
`localEndDay`. `weeklyRowIntervalsInRange` (`utils/schedule/weekly-projection.ts`)
resolves each local date through the zone's rules, so the instants move across
DST while the wall clock stays put; a spring-forward local time is skipped for
that date and a fall-back one takes its first occurrence. A row with NULL local
columns is refused by every reader (`partitionWeeklyRows`) and reported once per
call (`reportIncompleteWeeklyRows`). The UTC columns (`startDay`, `endDay`,
`startTimeUtc`, `endTimeUtc`, `utcOffsetMinutes`) are still written for the
overlap SQL, but nothing projects through them. Writers derive the local columns
with `weeklyLocalColumnsForSave` (`lib/scheduling/weeklyUtcOffset.ts`), which
adds back the zone's offset on the editor's 1970-01-01 probe date, and a zone
whose offset is off the 30-minute grid (UTC+05:45) is refused with `ZONE`. See
`docs/booking/19-dst-and-timezone-posture.md`.
`AvailabilityWindowCustom` holds date-specific rows as `startsAt`/`endsAt` and
has no `isAvailable`, so a custom row is purely additive and can never express a
blackout. Neither model has a `deletedAt` column: removing a weekly or custom
row is a hard delete (the Availability page's save and the onboarding sync
replace both tables, and deleting the profile empties them), so a reader never
has to filter a tombstone and history lives in `Appointment` and
`AppointmentOccurrence`, not in availability rows.

**When a custom row ends.** A weekly row never expires; a custom row ends at its
`endsAt`. "Ended" is the instant comparison `endsAt <= now`, so it needs no time
zone, and it has one definition in `lib/scheduling/past-windows.ts`:
`hasCustomWindowEnded` for a row in hand and `liveCustomWindowWhere` as the
Prisma filter. Nothing deletes an ended row. It stays stored until the expert's
next Availability save, which rewrites the table from the submitted set and
drops it (`dropUnchangedPastWindows`). Until then no reader offers or counts it:

- the grid, the allocator and checkout bound their reads by time;
- the profile reads (`GET /api/user/experts/[id]` and `getExpertDetail`)
  leave it out of what they return, so the Availability editor never shows it;
- the completion score (`lib/profiles/profile-completion.ts`) and the Home
  checklist (`firstRunProfileSelect` in `lib/data/expert-first-run.ts`)
  count only custom rows that have not ended, so a CUSTOM expert whose every
  date has ended reads as having no availability. The two differ on the mode:
  the checklist counts the rows of the active mode only, while the completion
  score adds weekly rows and live custom rows without reading `scheduleType`,
  so a dormant weekly row still earns the score's availability credit.

The availability digest is the exception, on purpose: it hashes every stored
row, ended ones included, so the owner read and the save compare the same rows
and a row that ends in between cannot make the save look stale. The owner GET
therefore reads every row, computes the digest, and only then drops the ended
rows from its body. Do not filter that read or the digest by the clock.

**Row ids.** No booking references an availability row. A learner's pick carries
the id of the row it was cut from as a request parameter
(`availabilityWindowWeeklyId` or `availabilityWindowCustomId`) to checkout and
to the request door, and the Availability save gives every row a new id. The
request door also writes the submitted id into the request's `requestNotes`
text; that text is not a foreign key, is never looked up, and can name a row a
later save replaced. Both
doors therefore judge the picked time against the union of published rows
(section 3) and treat an id that no longer exists as normal: checkout reads a
named row only to check whose it is and carries on without it, and the request
door does not look it up.

## 2. Rows coalesce on save

An expert's hours have three writers, and none of them writes one row at a
time. The Availability page saves the whole schedule through
`PUT /api/user/experts/[id]` (`app/api/user/experts/[id]/route.ts`):
one Serializable transaction under `withSerializableRetry` that carries the
stale-copy digest, the compare-and-set on `scheduleType`, the refusal of an
empty schedule (`EMPTY`) and the preview of bookings left outside
(`docs/onboarding/03-availability-contract.md`). Onboarding writes through
`syncAvailabilitySlots` (`utils/onboarding-server.ts`), and
`POST /api/scheduling/availability/weekly/zone` moves the weekly rows into the
profile zone in place. Every other route under
`app/api/scheduling/availability/` only reads: `GET weekly` lists an expert's
weekly rows for the account page's zone prompt, and `GET weekly/[id]` and
`GET custom/[id]` return the window checkout was sent with.
`__tests__/scheduling/availability-routes-read-only.test.ts` pins the verbs
each of those modules exports. Send a new kind of edit through the page's save;
never add a write verb beside the reads.

The page's save and onboarding fold the submitted set with the pure helpers in
`utils/scheduling-engine/mergeAdjacentWeeklyRows.ts`, then delete both tables
and create the folded rows, so every row id, weekly or custom, changes on every
save. Nothing may rely on an availability row id surviving a save: checkout
treats a named row that has vanished as normal and validates against the union
of rows (§3). Despite the file name the module covers both modes, and the two
rules differ because the row shapes do.

Weekly rows merge on their local columns (`mergeAdjacentWeeklyRows`): only on
exact adjacency, only within one zone and one local day, and never when either
row crosses local midnight; a row without local columns is left alone.

Custom rows merge on adjacency **or overlap** (`mergeAdjacentCustomRows`),
keeping the later `endsAt`. Every save recreates the rows, so every id changes on
each save; no booking references a row (section 1), so nothing may require a
named id to still exist.

Both folds stop at `MAX_DURATION_MINUTES` (`utils/scheduling-engine/interval-validation.ts`, twelve
hours). A merge that would cross that bound starts a new row instead, because
`isValidTimeRange` rejects anything longer and the settings loader filters its
rows through that validator — a thirteen-hour merged row would vanish from the
form and the next save would delete it.

## 3. Checkout validates against the union of rows, atom by atom

Every slot is uniformly 30 minutes (ADR B1), but there is no single canonical
constant, and the copies are **not interchangeable**: they are declared under
at least eight names and fall into three genuinely different behaviours, plus a
fourth category that is not an atom at all. Read the table before assuming two
of them can be swapped.

| Declaration                                                                            | File                                                                                                                                                                                      | Behaviour                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SLOT_GRID_MS`                                                                         | `lib/payments/utils/slot-validation.ts`                                                                                                                                                   | **Rejects off-grid.** `slotStartRefusal` refuses a client-picked start with `SLOT_NOT_ON_GRID` when `start % 30min !== 0`. The only place 30 minutes is a constraint _on a timestamp_.                                                         |
| `SLOT_ATOM_MS`                                                                         | `utils/appointmentlock.ts`                                                                                                                                                                | **Floors to the grid.** `Math.floor(startsAt / SLOT_ATOM_MS) * SLOT_ATOM_MS`, then steps. Deliberately a superset: a `:15` start takes both the `:00` and `:30` atoms, so two writers can never hold disjoint keys for the same booked minute. |
| `ATOM_MS`, `slidingIntervalMillis`, `SCHEDULING_INTERVAL_MS`, `SLOT_MS`, `thirtyMinMs` | `utils/scheduling-engine/availabilityCoverage.ts`, `utils/scheduling-engine/intervals.ts`, `lib/appointments/occurrences.ts`, `schemas/appointments.ts`, `lib/booking/allocation/search/` | **Steps from an arbitrary anchor.** Never consults the epoch — it steps from whatever start it is handed, so a window opening at `:15` yields `:15`/`:45` atoms.                                                                               |
| `THIRTY_MIN_MS`                                                                        | `utils/scheduling-engine/intervals.ts`                                                                                                                                                    | **Not an atom.** Used only as a `Math.floor(ms / X)` _bucket divisor_ for index keys in `buildAppointmentIndex` and in `lib/booking/overlap-meta.ts`. It has no window semantics, so "the atom" is the wrong name for it.                      |
| `intervalDurationMs`                                                                   | `utils/scheduling-engine/interval-meta.ts`                                                                                                                                                | **A duration, not a grid.** The "is this 30-minute interval already full?" threshold.                                                                                                                                                          |

Only the exported `SCHEDULING_INTERVAL_MS` (`lib/appointments/occurrences.ts`) and
`THIRTY_MIN_MS` (`utils/scheduling-engine/intervals.ts`) are importable, and
neither is the one you usually want. The rest are module-private. Do not add a
ninth, and do not "consolidate" by pointing one call site at another: the
difference between flooring and anchoring is load-bearing in both
`appointmentlock.ts` and `availabilityCoverage.ts`.

`utils/scheduling-engine/availabilityCoverage.ts` is the write-time gate.
`windowAtoms(start, end)` chops the half-open window into atoms and
`findUncoveredAtom` returns the first atom that **no** row covers, so no single
row need cover the whole window — coverage is per-atom across the union.
`loadPublishedCoverage` makes "published" concrete: it reads `scheduleType` and
returns weekly rows only in WEEKLY mode and custom rows only in CUSTOM mode,
never querying the dormant arm, so a stale row from a previous schedule mode
cannot cover an atom no surface offers. It also **fails closed** on the profile
itself — a missing or soft-deleted `ExpertProfile` returns
`{ scheduleType: null, weeklyRows: [], customRows: [] }`, so a deleted expert
publishes nothing whatever rows survived the deletion. As of wave 5 (#1323)
two callers enforce this inside their transaction: checkout
(`revalidateInsideLock` in `lib/payments/checkout/revalidate.ts`), and every trial
time writer through `trialWindowRefusal` (`lib/trials/slot-check.ts`) — the
learner's pick, the expert's accept and a trial reschedule — which refuses
even when the expert is the one scheduling, because a trial is a booking.

The display path matches: `mergeConsecutiveSlots` (`utils/scheduling-engine/intervals.ts`)
joins free slots on **exact** adjacency — the merged end is the next start — and,
as of #1320, **across** availability rows, accumulating every covering id into
`availabilityWindowIds` (the first row's id also stays on the slot alone as
`availabilityWindowId`, for compatibility). Merging across rows was forbidden until union validation
replaced the single-row-id check, and the old ±60 s tolerance had to go with it:
rows ending 10:30 and starting 10:31 would otherwise be offered as one window
whose 10:30 atom no row publishes, which checkout's union coverage then rejects.

## 4. Generation and the grid endpoint

`ScheduleCalculationService` is a static date and duration utility, **not** the
generator. Generation happens in two places that must agree:
`processAvailabilitySlots` (`utils/scheduling-engine/intervals.ts`) for the grid and the
`findAvailableSlots` (`lib/booking/allocation/search/find-available-slots.ts`) for the allocator.

What makes them agree is that both project weekly rows through the same
generator, `weeklyRowIntervalsInRange` (`utils/schedule/weekly-projection.ts`),
which walks the range one local date at a time, starting a day early so an
overnight row keeps the tail that falls inside it. Checkout, the validator and
the allocator test atoms through `createWeeklyCoverage`, built on the same
generator — the invariant is that the grid offers only atoms the validator
accepts, pinned in `__tests__/booking-algorithm/weekly-day-semantics.test.ts`
and `__tests__/scheduling/weekly-dst-projection.test.ts`. The auto-allocator may
place a session in the post-midnight tail of an overnight row, provided that
day's and week's caps still have room.

Segmentation and merging carry two more boundary rules. `processAvailabilitySlots`
does not cut a block at the viewer's midnight: `breakDownSlotsByDuration` snaps
each window start up to the absolute UTC half-hour lattice and keys the window by
the viewer day its own start falls on (`dateInISO`, `dayOfWeek`), so a block that
crosses midnight keeps every atom and a viewer in a :45 zone (Kathmandu, Eucla)
sees on-lattice cells. The merge (`mergeConsecutiveSlots`) requires exact
adjacency; a tolerance advertises a seam no row publishes. The expert page reads
the same windows through `windowsForDay`, with no merge of its own.

The grid is `GET /api/scheduling/availability-with-allocation/[expertId]` with
`startDateInUtc`, `endDateInUtc` and `timezone`, public in `middleware.ts`. The
expert page asks for `zonedWeekWindow` bounds — viewer-zone local midnight to the
local midnight seven days later, end exclusive — so the week's last 23:30 atom is
inside the window; the dashboard grid's `dayRangeBounds` (`lib/time/grid-zone.ts`)
is end-exclusive the same way.
Both grids poll it, so a stale tab self-corrects. The learner's expert-page
queries (`useAvailabilityWindow`, `useAvailabilityMonth`) poll every 60 s plus
jitter while the tab is visible, refetch on focus, back off to 5 minutes after
three failed polls in a row, and send the ETag so an unchanged poll is a 304
(`createGridPollInterval` in `lib/scheduling/availabilityPolling.ts`). The
allocator's calendar (`hooks/scheduling/useCalendarData.ts`) polls on the same
60 s cadence through `createAvailabilityPoller`, paused while the tab is hidden
and refetched on a stale return. Freshness stays a user-experience
concern (ADR 16, `docs/enterprise/70-design-decisions/16-slot-freshness-without-realtime.md`):
checkout's recheck under the slot lock is the only correctness mechanism, and a
taken slot answers 409 `code: "SLOT_TAKEN"`, which returns the buyer to a
refetched grid with "That time was just taken — pick another." The checkout page re-asks the grid once before Pay, and skips that advisory check while the buyer's own hold marker (`checkout-hold:<planId>:<startsAt>`, in `localStorage` in `use-consultation-checkout.tsx`) is live, so a second tab of the same browser reaches checkout's resume path. Any other browser asks `POST /api/checkout/own-open-order` whose hold it is: the buyer's own sends them to that order's pay page (`payPagePath`), anyone else's gets the turn-away.

The ETag (`lib/scheduling/availabilityGridMarker.ts`) folds in more than the
rows, because three things change a cell without any row changing: the earliest
live hold's `expiresAt`, unpaid trial's `paymentDueAt` or unanswered request's hold deadline (`nextHoldExpiry`), so a hold that lapses by the clock
changes the tag; the lead time and its bucket (`leadMs`, `leadTimeBucket`), so a
cell that enters the lead time, or a grid drawn for another purpose, changes it;
and, when the overlay is asked for, the mentorship quota fold. The change
marker (`MARKER_VERSION` `av9`) reads what a learner who is an expert hosts and
co-hosts beside the grid's expert, and also reads the newest seat row
(`AppointmentParticipant.updatedAt`) of the expert and the learner on the
window's appointments, because a free seat given up or taken back writes no
other row, and the horizon bucket (`horizonBucket`) when the window reaches past
the booking horizon. The response sends `Vary: Cookie` with
`Cache-Control: private, max-age=30`, because the body depends on the signed-in
viewer. When a poll returns a changed body the calendar re-reads this booking's
own sessions (`hooks/scheduling/useCalendarData.ts`).

The route also returns per-cell flags the client paints as their own
states. Two of them go only to a viewer who already receives booking detail
(`includeAppointmentDetails` resolved true: the owning expert and staff), and
both are computed from the detail read the route already makes, with no extra
query or include. `outsidePublishedHours` marks a fully booked cell that
`synthesizeOrphanCells` produced and that one of the host's own bookings
overlaps: a booked session the published hours do not cover ("Needs
attention"); a learner's or a co-host's busy time out there is never flagged.
`onHold` marks a fully booked cell where every one of the host's bookings is an
unconfirmed hold (`isUnconfirmedHold` and `buildHeldBuckets` in
`lib/booking/overlap-meta.ts`): a tentative `SCHEDULED` row (an unpaid checkout,
a request awaiting an answer, an unpaid trial) or any row of an
`APPROVED_PENDING_PAYMENT` request. A row released for a reschedule and a
confirmed row of a booking being moved are not holds, and a half-hour that the
learner being booked for or a co-host also occupies stays "Booked": their rows
are busy time and nothing more, so the route never reads whether they are
holds. The same viewer's `overlappingAppointments` entry carries `draft: true`
when the booking is a webinar or class still in `DRAFT` whose plan the grid's
expert owns (`isOwnDraftEvent` in `lib/booking/overlap-meta.ts`); a draft the
expert only co-hosts is an ordinary entry. For every other viewer
(the public, a learner, an organisation operator, who gets the busy/free grid
without detail) the body carries none of these keys, so a draft is busy time
and nothing more, pinned in
`__tests__/scheduling/grid-route-flags.test.ts`. Adding a field to the
body moves `MARKER_VERSION`, so a cached body of the older shape is never
revalidated into place. A free cell outside an accepted co-host's published hours is flagged
`outsideCoHostHours` (with `outsideCoHostHoursOf`, first names, for a viewer who
may see names): it is labelled and not selectable, because the allocator
refuses a webinar or class time a co-host has not published
(`[COLLABORATOR_SCHEDULE]`). The host's `override` does not lift that refusal:
it waives the host's own published hours and no one else's
(`validateCollaboratorSchedulesAndConflicts` in
`utils/scheduling-engine/ScheduleValidationService.ts`). The class series
move, the make-up and the webinar move refuse the same time with 409
`COHOST_OUTSIDE_HOURS`, naming the co-host and the time
(`verifyCohostsFreeForMove` in `lib/booking/class-sessions.ts`, over
`findWindowOutsideCohostHours` in `lib/collaborators/availability.ts`): the
hours are read inside the write transaction, after the locks, once per co-host
for the whole move. A busy co-host stays 409 `SCHEDULE_CONFLICT`. The
single-time picker and the class pattern form send `coHostClosed=1` with the
event, so the grid answer also carries co-hosts' closed time beyond the host's
own hours (`hostClosed` runs); `atomIndex` in
`lib/scheduling/single-session-options.ts` turns it into the
`outside-cohost-hours` state, which is never selectable. A cell that
starts later than `MAX_BOOKING_HORIZON_DAYS` (90, `lib/booking/lead-time.ts`)
is flagged `beyondHorizon` ("Too far ahead", not selectable) for a 1:1 session,
request or trial, placed or moved; a mentorship's plan weeks, a webinar and a
class are not bound by it. A trial's block reads "Trial session", with the
learner's name for the host. In a reschedule, a session of the same booking
that is not being moved is not selectable. The caller names the writer it draws for with
`?purpose=book|request|allocate|reschedule` (default `book`) and `&unpaid=1`,
and the route applies that writer's lead time from `leadMsFor`
(`lib/booking/lead-time.ts`, §6): a cell whose start is at or before
`now + leadMs` is "Too soon", the same boundary the writers refuse. The body
carries a top-level `leadMs`, and the client re-applies it between polls
(`isTooSoonAt` in `lib/scheduling/week-grid-model.ts`), so a cell flips to
"Too soon" on the clock without waiting for the next poll. With `mentorshipId`
(and optionally `releasing`, the occurrence ids a reschedule is moving, which
count as released) it adds the **quota overlay**: a `GridQuota`
(`lib/scheduling/grid-quota.ts`) with the cycle `unit`, `capacity`, the open plan
week as `weekNumber` of `weekCount`, `filled`, `remainingThisCycle`, `allBooked`,
the exclusive `windowStart`/`windowEnd`, the fixed `planEndsAt`, the per-day cap
and the `fullDays` already at it. Cells before the open plan week, in a full open
week, on a full day, or at or after the plan end paint "Limit reached", and the
footer reads "Week 3 of 26 · 2 of 3 booked" (or "Week 4 of 26 is set · next
opens Mon 16 Mar"). The overlay is authorized and folded before the conditional
GET, so a 304 never serves it to a caller who has lost access. The fixed plan week
(§6) is the only
weekly counter; there is no Sunday-week cap on a mentorship.

Host-cancelled class sessions keep their row (no `deletedAt`) for make-up and
refund accounting, so every occupancy reader filters occurrences through
`OCCUPYING_OCCURRENCE_WHERE` (`utils/scheduling-engine/occupancyPolicy.ts`): live,
not host-cancelled, not `CANCELLED`. `RESCHEDULED` rows still occupy.

## 5. Occupancy, and when a hold is dead

`utils/scheduling-engine/occupancyPolicy.ts` answers "what blocks this slot".
`OCCUPIED_REQUEST_STATUSES` is `PENDING`, `APPROVED`, `APPROVED_PENDING_PAYMENT`
and `SCHEDULED`; `OCCUPIED_EVENT_STATUSES` is `SCHEDULED` (a published event stays
`SCHEDULED` until it completes), and a `DRAFT` webinar or class occupies through
its placed sessions (below);
trials occupy at `SCHEDULED` and `AWAITING_PAYMENT`, because a paid trial holds
the learner's picked time from the request until it is paid or its
`paymentDueAt` passes. The capture re-checks that time as it does
for a consultation, against both parties and the expert's co-host seats
(`occurrence-fix-pins.test.ts` pins it). `buildExpertOccupancyWhere`
asks both questions the grid and allocator once asked separately: busy if
connected to a live slot **or** if the appointment runs under one of their
plans.

**A draft's placed sessions hold time.** `buildOccupiedAppointmentFilter` has a
second arm for a webinar and a class: status `DRAFT` with at least one session
that is confirmed (`isTentative: false`) and passes `OCCUPYING_OCCURRENCE_WHERE`.
Those are the rows the allocator and the plan editor write for a draft and the rows
`occurrence_no_confirmed_overlap` already arbitrates, so every reader of the
shared definition sees what the database enforces: the grid, the pre-save
check, the auto search, checkout and capture, the trial and reschedule pickers,
the co-host checks and the reconcile's double-booking scan. An accepted
co-host is busy too, through `buildCohostCommitmentFilter`, which rides the same
status scoping. The editor checks a draft's times before it writes them, as
publishing does (`assertEditorTimesFree` in `lib/booking/editor-event-times.ts`):
the host and every accepted co-host free, and each co-host's published hours
covering the time. A refusal names the time and who is busy and saves nothing. A
new date re-places a draft's sessions and a cleared one frees them, on the same
booking row; a booking with a payment or a seat is never touched, and neither is
an event another tab published since the save read it (`assertStillDraft`, re-read
under the event lock, 409 `ILLEGAL_TRANSITION`). Only a draft
saved before that rule has tentative sessions; they hold nothing until its time
is changed or it is published, which checks and confirms them. The arm qualifies the appointment, not each row: a draft
holding both confirmed and tentative live sessions would have both counted by
the readers that then list its sessions with `OCCUPYING_OCCURRENCE_WHERE`; no
writer produces that mix. A draft holds time and runs nothing: a job that
reminds about, judges, voids or cancels sessions reads through `NOT_DRAFT_EVENT`
(`__tests__/booking/draft-event-runs-nothing.test.ts`). The draft never blocks itself:
a re-plan and a publish leave out the event's own appointment
(`excludeAppointmentIds`), and an add leaves nothing out, so its own saved
sessions are busy to its next pick, as they must be. The weekly pattern form's
preview follows the save it leads to: planning a class that already has
sessions again, it reads the grid with `replan=1`, which leaves the class's own
appointment out for its owning host without changing the lead time
(`__tests__/scheduling/class-pattern-scheduler-replan.test.tsx`).
`__tests__/booking-algorithm/draft-event-occupancy.test.ts` pins the predicate
and `draft-event-readers.test.ts` each reader on its own query.

A hold that is no longer live must stop blocking, and the rule lives in two
places asserted to agree by `hold-expiry-predicate.test.ts`:
`isOccupiedByLiveAppointment` (`utils/scheduling-engine/ScheduleValidationService.ts`)
is the JS predicate, and `buildDeadHoldFilter` (`occupancyPolicy.ts`) is its SQL
twin, added in wave 5 (#1328) for callers that select slots and so cannot run
the predicate — checkout's first step and the trial route.

A payment row is **dead** when the sweep marked it `EXPIRED`, the gateway marked
it `FAILED`, or it is still `PENDING` past its `expiresAt` — never by the clock
alone, because a `SUCCEEDED` row keeps its `expiresAt` and must never free the
slot it paid for. The hold is free only when _every_ payment row is dead and
there is at least one; in Prisma that needs `some: {}` alongside `every`, since
`every` is vacuously true on an appointment with no payments. Two shapes
qualify: an `APPROVED_PENDING_PAYMENT` request, and — new in wave 5 (#1328) — a
`PENDING` request whose `bookingSource` is `DIRECT_CHECKOUT`, which never sees a
expert approval and so stayed blocked until the sweep caught up. A `PENDING`
`REQUEST_SUBMITTED` request waits on the expert, not a payment, and occupies
only while its hold window lasts: 48 hours for a consultation, 30 days for a
mentorship (`requestHoldCutoff`, from the same `requestHoldDeadline` window
the request caps count by, so the cap and the calendar let go at the same
instant). Past it the time is free by the clock, swept or not. A booking being
moved (an open reschedule request or a released session, `BEING_MOVED_COUNTS`)
keeps its hold, because a reschedule puts the parent back to `PENDING`. An
`AWAITING_PAYMENT` trial lapses by its own `paymentDueAt`, because its order is
minted after the hold and may be missing; it keeps its time with no deadline or
with a `SUCCEEDED` payment. Two holds on one time cannot both confirm: the capture
re-checks, past its window against live holds too
(`references/money-boundary.md` §9).

## 6. Allocation modes, partial allocation, and the collaborator guard

There is one endpoint per event type — `PATCH
/api/bookings/{consultations|mentorships|webinars|classes}/[id]/allocate` —
and the mode comes from the body, not the URL: `useRequestedSlots` wins, else
`isAuto` (a required field), else manual, which needs a non-empty `slots` array
of ISO datetimes. `AllocationMode` is the union `"auto" | "manual" |
"requested"` in `utils/scheduling-engine/types.ts`.

As of wave 5 (#1329), `allowPartial` lets the expert say "place what fits
now, the rest later". It defaults to false, is honoured only for the event's
expert or a privileged caller (`body.allowPartial === true && canOverride`),
reaches the `auto` and `manual` paths, and applies only to recurring event
types — a consultation or webinar is one session, so it either fits or it does
not. A partial success returns `partial`, `placedSessions`, `requiredSessions`
and `unplacedSessions`; a refusal returns `SLOT_SHORTAGE` with
`placeableSessions` so the client can offer the partial option instead of a
dead end. The learner learns of it through the Novu workflow
`appointment-partially-scheduled`. By hand (`assertPickedSessionCount` in
`lib/booking/allocation/counts.ts`) a short pick is accepted on a fresh
allocation and on a top-up, never while released sessions are being re-placed
or an in-progress plan is re-planned, which want an exact count.
The partial-offer dialog offers the partial save for a mentorship and for a
class. A class saved in part is added to by its next save while it is unsold
(the allocator derives the add from the sessions it holds; see the booking
skill's class rows), so the class dialog offers "Schedule N now" and says the
rest can be added later with "Set times" and that the class cannot be sold until
every session is scheduled (`CLASS_NOT_SCHEDULED` at checkout). The tray's
"Save N now", a short pick by hand, is offered for a mentorship only. The phone
button (`MobileAutoSchedule`) exists for a consultation and a mentorship only.

The allocator lives in `lib/booking/allocation/`. `allocate` (`allocate.ts`) routes to
one file per mode: `modes/auto.ts` (`autoAllocate`), `modes/manual.ts`
(`manualAllocate`) and `modes/use-requested.ts` (`useRequestedSlots`). Each mode file
takes its own locks and opens its own write transaction. The shared write steps
are in `commit/`, the slot search in `search/`, and the multi-tab and replay guards
in `guards.ts` and `idempotency.ts`.

Published hours are checked against a request once, at the request door
(`assertSlotsStillPublished` inside `request-for-approval`, 400
`OUTSIDE_AVAILABILITY`, the trial door's code and copy). After that a held
request keeps its time for every approver. `manualAllocate` computes
`heldIntervalStartsOf(existingAppointments)`, passes it as `heldSlotStarts` to
`ScheduleValidationService`, and runs `assertSlotsStillPublished` on only the
new times, unless the caller may and does set `override` (the expert or
staff), which skips that check for new times too. The override covers the
host's own hours only: an accepted co-host's published hours and busy time are
checked whether or not it is set. On the grid it is set only by the allocate
page's "Place outside my hours", which places a 1:1 or a mentorship
(`TimePickerPolicy.placesOutsideHours`) and sends it only while a pick sits on
closed time; the grid behind "Set times" never offers or sends it, and the
class weekly-pattern form always sends it. `useRequestedSlots` passes its requested times as `heldSlotStarts`
and takes no `override` argument. Do not add a re-check of held times against
published hours at approval, and do not read an unchecked request door as
acceptable. A consultation validator has no same-day rule: one consecutive
block of the exact length is valid across midnight.

Allocation goes through **one handler route** as of #1702:
`lib/scheduling/allocate-route.ts` carries the whole auth → limiter → Zod →
`allocate` → typed-error contract, and each of the four `PATCH …/allocate`
routes is a thin delegator that only resolves its own typed segment param. There
is no per-event-type copy of the allocate logic to drift out of sync.

A conflict on allocation answers one of a typed family, not a bare 409: `AllocationErrorCode`
carries, among others, `LOCK_CONTENTION` (Redis lock busy or a replay in flight),
`ALREADY_ALLOCATED` (confirmed slots already exist; a second auto-allocate on an
allocated event is this 409), `RESCHEDULE_STATE_CHANGED` (the stale-tab case — the
tentative-slot count moved since the client loaded the page), `SLOT_TAKEN` (a chosen
time went to someone else mid-allocation), `TIMES_TAKEN` (a picked time is held
by another writer right now; the body names the taken times in the viewer's zone
and the other picks are kept), `ALLOCATION_RACE` (auto found no free set after
its re-searches; retryable), `SEARCH_TIMEOUT` (503, the auto search ran out of
time), `TOO_CLOSE_TO_START` (an unpaid approval whose first session starts too
soon to pay for), `CHECKOUT_IN_PROGRESS` (the buyer's own checkout is still
being paid), `PROPOSAL_AWAITING_CLIENT` (placing times over the expert's own
open proposal that names times; withdraw it first, `resolveConsumedPreferenceRequests`
in `lib/booking/allocation/preference.ts`) and `SESSION_HAS_REMEDY`. The full union is `AllocationErrorCode` in
`utils/scheduling-engine/types.ts`. Conflict text names a time, never another
party. A client must branch on `errorCode`, never on the message wording: only
`ALREADY_ALLOCATED` closes the dialog and drops the row; every other code keeps
the dialog open and refetches the grid, because the underlying request is still
live and retriable.

The check before the write is not part of that family: a picked time it finds
outside the rules is a 400 `VALIDATION_ERROR` with one plain sentence
(`validationRefusal` in `lib/booking/allocation/refusal-copy.ts`). When a
by-hand save is refused there as a booked time (`[CONFLICT]`, the host's
calendar or the learner's), the 400 also names the booked picks in
`takenSlotStarts`, from the validator's structured `conflicts`. The grid treats
named times alike at either status (`classifyAllocationFailure` in
`hooks/scheduling/useScheduling.ts`): those picks leave the selection, the other
picks stay, the toast names the times and the grid refetches. The status stays
400 because every mode's pre-save refusal is one, and clients read a 409 as "the
calendar moved under a valid request".

Every session start obeys one lead-time contract, `leadMsFor(purpose, { settled })`
in `lib/booking/lead-time.ts`: `book` (an instant checkout) is 15 minutes;
`request` and `allocate` are 15 minutes once the booking is settled (paid or
free) and 2 hours while the client still has to pay; `reschedule` is 24 hours,
whoever moves it. `isTooSoonFor(purpose, ctx, startMs, nowMs)` is the one
boundary (a start at or before now plus the lead is too soon), used by checkout's
`slotStartRefusal`, the reschedule route and both asserts below; request-for-approval refuses a
priced request inside 2 hours with 409 `REQUEST_TOO_SOON` (`assertRequestLeadFits`);
an unpaid approval is refused by `assertUnpaidApprovalFits`. All three allocator
modes pass `leadMsFor("allocate", { settled })` into the search and the
validator, and the grid paints "Too soon" from the same function (§4). The
pre-lock overlap probe checks each chosen interval on its own, so an unrelated
session between two picks is not a conflict.

For a mentorship the auto search first sweeps with spacing: it keeps a free
day between sessions (placed now or already held), so a week of 3 lands
Mon/Wed/Fri rather than Mon/Tue/Wed. The unconditional earliest-fit sweep after
it reconsiders everything the spaced sweep declined, so spacing never costs a
placement (`isSpacedFrom` in `find-available-slots.ts`).

A custom row is an absolute range and may span several days (rows coalesce on
adjacency, so back-to-back days fold into one row). The auto search walks it as
one slice per day of the plan's `schedulingTimezone` (`customRowDaySlices` in
`lib/booking/allocation/search/recurrence.ts`): each slice runs from that day's
first instant to the next day's (`dayStartInstant`, the exclusive bounds
`dayRangeBounds` uses), clipped to the row, with the cuts rounded up to the UTC
half-hour lattice so a :45 zone's atom across midnight stays on the day it
starts. Every covered day is a candidate under the same spacing, daily cap and
lead time. `customSpansInStartOrder` clips rows to the walk's window first (the
recurring period, or the single-session horizon of 8 weeks for a consultation
and 4 for a webinar, the same as the weekly arm) and yields the slices in start
order, so a row begun before the period still offers its in-period tail. The
recurring sweep files every slice in its period up front, so its cost is bounded
by the period; only the single-session walk consumes them lazily, so its first
fit stops the slicing. Consultations and webinars carry no
`schedulingTimezone`, so they slice in the default `Asia/Kolkata`; the zone only
sets the walk's granularity, not which blocks are found, because a block is
checked against the merged availability index and may span a slice cut. A
fall-back day's slice is 25 hours, the longest day in every inhabited zone,
which is why `MAX_CANDIDATE_STARTS_PER_ROW` is 50. The validator and the manual path judge custom rows by containment. The grid
route keeps custom rows of any length (it used to drop rows over 24 hours);
`processCustomSlots` clips each to the requested range and each atom is keyed
by its own viewer day.

A mentorship is paced in fixed plan weeks (`mentorshipEntitlement` in
`lib/booking/entitlement.ts`). Week k is `[day0 + 7k, day0 + 7k + 7)`, where
`day0` is the plan start's zone-day in `schedulingTimezone`. The open week is the
current plan week, or the next one as soon as the current one is full, never
further; `nextBatch` is `sessionsPerWeek` minus the sessions held in that week,
bounded by what remains. Delivery does not gate the next week. `cycle.count` is
the number of plan weeks to the plan end and `cycle.ordinal` the zero-based open
week; `planWeekNumber`, `planWeekStartsAt` and `rescheduleWindow` are exported
for copy, reminders and the reschedule picker. Copy reads "Week N of W"
(`mentorshipCycleHeading`, the grid footer). The rail above the allocate grid
(`PlanWeekRail`) shows every plan week from `planWeeks`
(`lib/booking/plan-weeks.ts`), which only reads the entitlement: a past week
needs attention only when the sessions still owed no longer fit the weeks left.
Its cards never pick a week, because only the open one can be placed.

No job places sessions: nothing goes on a calendar unless a person clicks.
`scripts/appointments/reconcile-occurrence-availability.ts` only clears stale
tentative flags (only where nobody else holds the time; it reports the rest), detects double bookings and reports participant drift. Do not
add a placing pass to it or to any other job. Every allocation writes how its
batch was placed on the approval's `BookingStatusHistory.reason` as a stable
token (`SCHEDULE_REASON` / `scheduleReason` in
`lib/booking/allocation/schedule-choice.ts`): `schedule:auto`,
`schedule:by-hand`, or `schedule:reschedule` when released sessions are
re-placed or a reschedule is confirmed, derived on the server and never from a
client flag. `scheduleReasonWords` turns a token into the timeline's words and
still reads `schedule:week-auto`, `schedule:week-by-hand` and `schedule:top-up`
on stored history rows; never write those three, and never read a token to
decide behaviour. Every plan with an unplaced current week gets the week
reminder on days 0, 1 and 3 (`lib/booking/week-nudge.ts`), which links to the
allocate page's one-tap "Auto-schedule this week".

Also as of wave 5 (#1329), the co-host guard runs in **every** allocation mode:
`assertCollaboratorsFree` (`lib/booking/allocation/collaborators.ts`) calls
`assertCollaboratorsAvailableForWindows` (`lib/collaborators/availability.ts`)
from all three paths, short-circuits for anything that is not a webinar or
class, checks only `ACCEPTED` collaborators against live slots on a half-open
overlap, and throws `CollaboratorUnavailableError` → 409
`COLLABORATOR_UNAVAILABLE`. As of #1319 "live" means the shared occupancy
predicate rather than the tentative flag: the slot's appointment must be in an
occupying state and must not be a dead hold, so a co-host's live checkout hold
blocks an allocation even though its slot is still tentative. It was previously reachable from one route only, so
a class scheduled through the allocator could land on a time a co-host was
already busy (AE-2, #784).

Beside it, automatic and manual allocation re-read each co-host's published
hours in the write transaction (`assertInsideCohostHours`, same file) and refuse
with 409 `COHOST_OUTSIDE_HOURS`, naming the co-host and the session's time and
carrying its start in `takenSlotStarts`, so the grid drops that pick alone. The
pre-write check gives the same answer. The automatic search never picks such a
time: `loadCohostBlockedStarts` (`lib/collaborators/availability.ts`) hands it
every half-hour a co-host has not published or is busy at, read once per run,
inside the search budget, and only when the plan has a co-host. A page that
shows times in another zone than the saved one sends it as `displayZone`, and
the refusal names the time in it, labelled. Too little shared time is a
`SLOT_SHORTAGE` with the true `placeableSessions`.

## 7. Grid states, and how they are painted

`lib/scheduling/interval-status-tokens.ts` is the single status vocabulary the
dashboard heat map, the mobile day list and the legend
(`components/scheduling/SlotStatusLegend.tsx`) all read, so a swatch can never
document a paint the cells do not use.

**Colour is meaning, by family.** Green is bookable, ink (the brand's
near-black) is yours, amber is in flux, red is act now, neutral is not
available. The hex values live in one place, `lib/scheduling/slot-palette.ts`
(`SLOT_PALETTE`, a fill, border and text per family, for light and for dark).
`tailwind.config.ts` turns them into `--slot-*` variables through a plugin's
`addBase` (light on `:root`, dark under `SLOT_DARK_SCOPE`, the selector
`app/globals.css` declares its dark tokens on) and into `slot-*` colour
utilities (`bg-slot-open-fill`, `border-slot-flux-border`,
`text-slot-not-available-text`). A token names its family and the module writes
the utilities out; no component names a hue or a `dark:` variant.
`__tests__/scheduling/slot-palette-colours.test.ts` and
`status-tokens-contrast.test.ts` read the palette for both themes: every
identifying border clears 3:1 against the theme's `--card` and every text 4.5:1
against its fill (past has no border and closed paints nothing; both are exempt
as inactive), and every class the table writes compiles to a real utility.

**Every state also carries a non-colour cue** (a glyph, a border style or a
pattern), so no two states differ by hue alone, and no two states share a glyph.
`resolveSlotStatusKey` is the one place a cell's state is decided, in this
precedence order:

| Key                  | Label                        | Family        | Non-colour cue                  |
| -------------------- | ---------------------------- | ------------- | ------------------------------- |
| `justTaken`          | Just taken                   | alert         | strike-through                  |
| `selected`           | Picked                       | picked        | check glyph                     |
| `thisEvent`          | This booking                 | this booking  | person glyph, 2 px border       |
| `rescheduling`       | Being moved                  | flux          | dashed border, move glyph       |
| `needsAttention`     | Needs attention              | alert         | warning glyph; host only        |
| `onHold`             | On hold                      | flux          | hourglass glyph; host only      |
| `fullyBooked`        | Booked                       | booked        | lock glyph                      |
| `partiallyBooked`    | Partly taken                 | flux          | hatch; not selectable           |
| `unavailable`        | Closed                       | none          | closed hatch on the gridcell    |
| `past`               | Past                         | past          | no border, the lightest fill    |
| `outsidePeriod`      | Outside this booking's dates | not available | calendar glyph                  |
| `tooSoon`            | Too soon                     | not available | clock glyph                     |
| `beyondHorizon`      | Too far ahead                | not available | double-chevron glyph            |
| `limitReached`       | Limit reached                | not available | ban glyph                       |
| `outsideCoHostHours` | Outside a co-host's hours    | not available | people glyph; names the co-host |
| `available`          | Open                         | open          | solid border, no glyph          |

A booked cell over the host's own draft keeps the `fullyBooked` state and
colours and is named "Draft class" (or "Draft webinar"): `draftEventLabel` in
`lib/scheduling/week-grid-model.ts` feeds the cell's accessible name
(`stateLabelOf`) and the block's label (`blockLabel`), and `busyTooltip` leads
with the two ways to free the time, the draft's Timings page and Delete under
Group programs. It is a label, not a state, so the legend still counts it as
"Booked".

"Just taken" outranks "Picked": a pick that the latest poll proves gone paints
"Just taken" for exactly one committed render, then is deselected and announced
(`useJustTaken` in `lib/scheduling/use-just-taken.ts`). "Needs attention" and
"On hold" are kinds of booked time: they only refine a fully booked cell
(attention over hold over booked), come from the route's host-only flags (§4),
apply only to time that has not ended, and are never selectable
(`isOccupiedStatusKey` groups the three). The five not-available reasons
(`NOT_AVAILABLE_REASON_KEYS`) share one look and differ only by glyph and
words; the legend lists them together under a "Not available" heading. A glyph
is drawn once, at the start of each same-look run in a column, not in every
half-hour cell.

**A learner sees a near-binary grid.** `slotAudienceFor` reads the surface (a
host's when `showExpertLegend` says so, else when the mode is `allocate`),
and `paintKeyFor(key, "learner")` maps every state except Open, Picked, Just
taken, This booking, Past and Closed to one look, `notAvailable` ("Not
available", a minus glyph). It is paint only: `WeekGrid` paints the look and
joins runs by it, `buildGridBlocks` draws no block for it, and the legend is
told looks (`BUYER_LEGEND_KEYS` is Open, Picked, Just taken, Not available),
while the cell keeps its own state in `data-slot-state`, its accessible name,
its tooltip and what a click answers. `notAvailable` is a look, never a state:
no combination of facts resolves to it. The legend shows only what the grid
painted this render (`legendKeysFor`). Requested times are painted on the
allocate grid as a "Requested" ink outline (`REQUESTED_OUTLINE`), not as a
state.

The week grid's layout is structure, not palette; `docs/calendar/allocate-heatmap-ux.md`
owns it. Rules an agent must keep:

- The grid is a continuous ruled canvas of half-hour rows that share the
  frame's height, 24 to 40 px (`fittedRowPx` in
  `lib/scheduling/week-grid-rows.ts`, set as `--grid-row` by `WeekGrid.tsx`).
  Closed time is a hatch on the gridcell (`CLOSED_CANVAS`); the `unavailable`
  token itself stays paint-free. The canvas lines, rules and header use the
  app's semantic colours (`border`, `foreground`, `background`, `muted`), so
  they follow the theme with the palette.
- At most one stretch of rows is hidden: the longest run closed on all seven
  days, at least four hours after an hour's padding, wherever it falls on the
  viewer's clock (`hiddenRowStretch`). It is revealed in place from "Earlier",
  "Later" or one labelled break row. Never hide a second stretch, a lunch gap,
  or a row that holds a booking, a pick or a session of this booking.
- Busy and picked runs render as `aria-hidden` blocks from `buildGridBlocks`
  (`lib/scheduling/grid-blocks.ts`) over cells that keep their names, focus and
  `data-slot-*` attributes; cells carry no visible text.
- The click, the hover ghost and the cell's name and tooltip (`pickNotes`) share
  `expandToSession`: a start names the range it picks, or why no session fits
  (`noRoomForSession`). A click on a picked session removes the whole session
  (`splitIntoSessions`).
- A class's weekly pattern opens on the host's own open hours
  (`lib/booking/class-pattern-open-hours.ts`) and never overwrites a changed
  row. Its preview counts fit, outside hours, clash and not checked apart; an
  unread calendar is "not checked", never "outside your hours". The pattern and
  the calendar stay mounted once opened, so a switch loses nothing.
- Picks, meters, the shortage, the ways forward and the actions live in
  `SessionTray`; the legend opens from the "Key" button (`SlotKeyButton`);
  facts about the plan live in `SchedulingContextBar`, never in stacked
  banners, with the booking's dates as the one emphasised chip.
- The allocate grid keeps its unsaved picks for the tab
  (`lib/scheduling/pick-draft.ts`). A restored pick inside the loaded weeks is
  checked with `describeAtom` before it is picked again; one in a week not
  loaded yet is restored as it was and checked when that week loads. Never
  skip the check for a loaded pick, and never drop a pick only because its
  week is not loaded.

## 8. Per-day rows in the display zone

The grid draws per-day row lists in the display zone, never from a browser-local
`Date` (`lib/time/grid-zone.ts`). `dayRows` returns every 30-minute UTC atom
whose start falls on that calendar date in the zone: 48 on a normal day, 46 or 50
across an hour shift, 47 or 49 across a half-hour shift. Cells stay on the UTC
:00/:30 grid whatever the offset, so a viewer at UTC+05:45 reads "9:15–9:45"
labels, and the repeated fall-back hour is labelled "1:00 am (2nd)". `atomPhaseMinutes` gives a zone's phase (15 at +05:45), so a :45 host's class pattern offers :15 and :45 local starts (`lib/booking/class-pattern.ts`) and `WeekGrid` prints the hour label on the first row of each local hour. A pick that crosses local midnight is one session on the day it starts (`sessionDayKeys` in `lib/scheduling/intervalSelectionValidation.ts`). A host's picker for their own event sends `purpose=reschedule` with `classId` or `webinarId`; the grid then leaves that event's own appointment out of the busy time, paints accepted co-hosts' commitments busy and flags a free cell outside a co-host's published hours `outsideCoHostHours` (labelled, not pickable), and the excluded id joins the ETag.
`cellInstant` and `dayStartInstant` resolve instants through the zone's rules.

The display zone is the viewer's profile zone when it is valid
(`resolveGridZone`), with a "Use my device's time zone" switch
(`components/scheduling/ZoneSwitch.tsx`) offered only when it would change
anything (`canSwitchToDeviceZone`). The grid labels the zone it shows times in.

## 9. The mobile day list

Below the `md` breakpoint a learner picking times gets
`components/scheduling/MobileDayListPicker.tsx`, chosen by
`components/scheduling/TimePicker.tsx`: day chips over `DAY_LIST_DAYS` (14) days
and a list of times, built by `lib/scheduling/day-list.ts` from the same grid
endpoint, the same status tokens and the same quota overlay. It starts at the
plan's allowed window and pages through it, refuses a pick that overlaps another
pick or lands on a full day (`pickConflict`), and drops stale picks the same
"Just taken" way. It judges each atom with the week grid's own resolver
(`describeAtom`), from the same answer: the policy's `purpose` goes to the
server, the `leadMs` the server returns decides "Too soon" and is re-applied
between polls, the weekly limit applies, and in a reschedule a new time may
overlap the moving session's own slot, so it offers exactly what the desktop
grid would let a click take. Each `TimePickerPolicy` (`components/scheduling/time-picker-policy.ts`)
carries a `lead`: allocate is `allocate`, unpaid from `AllocationRequest.settled`;
both reschedule policies are `reschedule` (24 h); rebook is `book`. A
mentorship reschedule clamps the picker to `rescheduleWindow`
(`lib/booking/entitlement.ts`), the allocator's own window computed with the
moved sessions released, so a pick the auto-confirm would drop is never offered.

The single-time picker (`components/scheduling/SingleTimePicker.tsx`) takes the
same lead for its caller's purpose: a priced plan in REQUEST mode uses the 2-hour
request lead (`singleTimeLeadMs` in `lib/scheduling/single-session-options.ts`).
A buyer's free times are exactly `windowsForDay` windows that `isBookableWindow`
accepts, which requires `bookingStatus` `available`; a partly booked window is
never offered to a buyer, because every writer refuses a half-taken half-hour.
A time over a booking is counted as taken; one the request door reported held
is shown taken with "Notify me". It reads one month through `useAvailabilityMonth`.

The expert's allocate and availability grids stay desktop-only behind
`DesktopOnlyNotice`. On a phone the allocate page shows "Auto-schedule in my open
hours" under the notice (`components/scheduling/MobileAutoSchedule.tsx`): one
auto-mode allocation of a consultation or mentorship, with `topUp` (and
`allowPartial`) for a plan that already holds confirmed sessions. The timings
page of a webinar or class shows `MobileSetTimes` instead of the grid: one time
at a time through `SingleTimePicker`, and for a part-scheduled class only the
missing sessions, which the allocator adds.

## 10. The hours editor

The Availability page and the onboarding wizard mount one editor; the rule set
and the per-arm zone table are in `docs/onboarding/03-availability-contract.md`
("The hours editor"). `useAvailabilityEditor`
(`hooks/scheduling/use-availability-editor.ts`) holds the rows of both arms and
every edit; `AvailabilityEditor`, `AvailabilityGrid` and `CopyDayHours`
(`components/schedule/`) draw them; `utils/schedule/editor-slots.ts` turns
stored rows into editor rows and holds `copyDayWindows`. Each mount keeps only
its persistence: the page's digest, preview and save in
`useExpertSettingsForm`, the wizard's own shape in
`utils/schedule/onboarding-hours.ts`. Change editing behaviour in the shared
pieces, never in one mount.

Both arms are shown and typed in one zone, the schedule's: the zone the stored
weekly rows carry; with none, the account's zone, else the device's (onboarding
uses the zone the sync will stamp). Custom rows stay instants; the zone only
decides the day and clock time they are shown and typed at, and the custom
calendar, its "today" and the Review step follow it. Never read the device's
local date in the editor: calendar cells are plain dates computed in UTC
(`plainDate`). The server gives a custom row no home zone. A custom row snaps
on its own date, in the editor and the save alike, through one conversion
(`customSlotInstants`), so pass the row's date key to
`normaliseSlotToSchedulingGrid` whenever the row is a custom one. Weekly hours
snap on the 1970 save probe date in both places, where Asia/Kathmandu is still
+05:30, so use Australia/Eucla to exercise a :45 lattice on the weekly arm
(`availability-grid-snap.test.ts`).

A schedule-type switch keeps both types' typed rows in both mounts; a save
stores the selected type only, and the unselected type's note says so.

## Deprecated & Superseded Approaches

- **No partial save for a class.** While a class's next save re-planned it, the
  grid's "Only N of M sessions fit" dialog placed nothing for a class and
  pointed to Availability. An unsold class is now added to, so it gets the
  mentorship's offer.
- **An automatic search blind to co-hosts, and a write that re-read only their
  bookings.** Auto-schedule picked host-only time and was refused; hours a
  co-host removed between the check and the write were booked into.
- **Moves that checked a co-host's busy time only.** The class series move, the
  make-up and the webinar move accepted a time a co-host had not published, and
  their pickers showed it as "Open" or "Outside your hours". Both now follow
  the allocator's rule.
- **An override that also waived co-hosts' published hours.** `override` used
  to skip the co-hosts' published-hours check along with the host's, so a host
  could place a webinar or class session at a time a co-host had not published.
  It now skips only the host's own check; staff get no way round a co-host's
  hours either.
- **Custom dates typed in the device's zone, and a type switch that emptied
  the other type.** The custom arm used the browser's zone and local date, and
  the Availability page cleared the type being left on toggle. See §10.
- **The onboarding-only schedule form** (`ExpertPreferredScheduleForm`). A
  second editor with unlabelled inputs that re-sorted rows on every keystroke
  and typed weekly hours in the device's zone whatever zone the rows were
  stamped with. Replaced by the shared editor in §10.
- **The Open hours | Full day toggle (`openHoursWindow`), fixed 24 px rows
  (`GRID_ROW_PX`) and the legend in the tray.** Retired; the current rules are
  in §7 and the record is in `docs/calendar/allocate-heatmap-ux.md`.
- **The locked palette with stripe angles.** An earlier grid told "outside
  period" and "past" apart only by a 45° versus 135° stripe and gave
  "rescheduling" the "partly booked" amber with a dashed border. The token table
  in §7 replaced it with a distinct cue per state.
- **Seven hues, four textures and light-only Tailwind steps.** The tokens were
  fixed class strings (emerald, indigo, orange, amber, rose, sky, slate) with no
  dark pair; the not-available reasons each had a texture (dotted border,
  horizontal rules, cross-hatch, wide stripe), past was faded with opacity, and
  the labels read Free, Selected, Partly booked, Outside period and Unavailable.
  Replaced by the family palette in `slot-palette.ts` and the labels in §7.
- **A draft's placed sessions held time only in the database.** A webinar or
  class counted as busy only when `SCHEDULED`, while the allocator confirms a
  draft's sessions, so the grid painted their times Open, the auto search
  picked them and the save was refused by the overlap constraint as "just
  booked", on every retry; a co-host of the draft saw nothing at all. A draft
  now occupies through its confirmed sessions (§5).
- **A draft's times typed in the editor, unchecked and tentative.** The editor
  wrote them without asking any calendar, so a draft could sit on a sold booking
  or be sold over, and the host learned of it at publish; a new date moved the
  class's period and left its sessions behind. The editor now holds them as
  Timings does. Never write a draft's sessions tentative.
- **Every hold painted "Booked", and one grid for every viewer.** A hold and an
  uncovered session read as an ordinary booking, and a learner saw each
  not-pickable reason as its own state. See the host-only flags (§4) and the
  learner's look (§7).
- **Browser-local grid rows.** Cells were once built from the browser's local
  `Date`, which dropped or doubled an hour on DST days and could not draw
  :30/:45 offsets. Use `dayRows` and `cellInstant`.
- **The Sunday-week mentorship cap.** The client counted mentorship sessions
  per calendar week beside the rolling cycle, so the two caps disagreed at cycle
  edges. The fixed plan week is the only weekly counter.
- **The delivery-gated rolling cycle.** A mentorship's next 7-day window once
  opened only after the previous batch was delivered, anchored on the last
  session's end. Plan weeks are now fixed from the plan start (§4).
- **`splitSlotsByDay`.** Blocks were cut at the viewer's midnight, which pushed
  :45-zone viewers off the half-hour lattice. Deleted; windows snap to the UTC
  lattice and are keyed by their own start's viewer day.
- **One 15-minute "Too soon" on every grid, and an inclusive `dayRangeBounds`
  end.** The grid now honours the caller's purpose (`leadMsFor`), and the range
  end is the next day's first instant.
- **Partly booked windows offered as "Request".** `isBookableWindow` now requires
  `available`.
- **`leadTimeFor`.** Replaced by `leadMsFor(purpose, { settled })`.
- **Dropping custom rows longer than 24 hours from the grid.** The grid route
  discarded them as unreasonable, so a coalesced multi-day row drew an empty
  grid while the allocator placed sessions in it. The range clip bounds the work.
- **Matching a custom row on its start day only.** The auto search used to offer
  a custom row on the UTC day its `startsAt` fell on (`matchCustomSlotToDay`) and
  walk at most 48 starts from there, so a multi-day row offered only its first
  24 hours and a row that began before the period offered nothing. Replaced by
  the per-day slices in §6.
- **A single-instant overlap probe.** The allocator once probed one span from
  the earliest to the latest pick, so a session between two picks read as taken.
- **The expert page's slot list and day marks** (`SlotList`, `slot-list-policy`,
  `day-state`) and the trial day strip (`TrialSlotPicker`). Replaced by the
  single-time picker and `monthSummary`.
- **Row-by-row availability writes.** The write verbs on `weekly`,
  `weekly/[id]`, `custom` and `custom/[id]`, the custom list `GET` and their
  database coalescers (`coalesceExpert*Rows`, `coalesceAndResolve*`) had no
  caller and skipped the save's digest and schedule-type check. Deleted (§2).
