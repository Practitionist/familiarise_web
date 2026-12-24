# DST & Timezone Posture (read before touching availability)

> Status: **weekly availability follows the expert's local clock** (#872). This
> page states how a weekly row becomes real instants, what the save path must
> write, and the rules for any code that touches availability time math.

## What a weekly row means

An `AvailabilityWindowWeekly` row means "this local wall-clock window, every
week, in this IANA zone". Five columns carry that meaning and every reader
projects from them alone:

| Column                                  | Meaning                                                                                |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| `timezone`                              | The IANA zone the hours are kept in, for example `America/New_York`.                   |
| `localStartDay`                         | The consultant's local weekday the window starts on.                                   |
| `localStartMinutes` / `localEndMinutes` | Minutes after local midnight (0–1439).                                                 |
| `localEndDay`                           | The local weekday the window ends on; differs from the start day for an overnight row. |

`weeklyRowIntervalsInRange` (`utils/schedule/weekly-projection.ts`) turns a row
into half-open UTC intervals. For every local date in the range whose weekday is
`localStartDay`, it builds the local start and end wall clocks and resolves them
through the zone's own rules, so a New York Monday 09:00–12:00 row is
13:00Z–16:00Z in summer and 14:00Z–17:00Z in winter. Two transition nights need a
rule, and the generator applies it in one place:

- **Spring forward.** A local time that does not exist (New York 02:30 on
  2026-03-08) is skipped for that date. It is never shifted to 03:30. A class
  session at that time does move to 03:30; the two rules differ on purpose (see
  [class patterns and plan weeks](#class-patterns-and-plan-weeks)).
- **Fall back.** A local time that occurs twice (New York 01:30 on 2026-11-01)
  resolves to its first occurrence, 05:30Z.

India has no DST, so an `Asia/Kolkata` row projects to the same instants it
always did.

## Who reads it

The grid (`processWeeklySlots`), checkout and trial coverage
(`findUncoveredAtom` over `loadPublishedCoverage`), the shrink notice
(`findUncoveredUpcoming`), the allocator (`lib/booking/allocation/search` through
`createWeeklyCoverage` and `weeklyRowIntervalsInRange`), the validator
(`validateMatchesSchedule`) and the co-host filter on the grid route all share
this one generator. The client never projects weekly rows itself: the expert page
and the allocation calendars draw what the grid endpoint returns, and the
settings editor reads the local columns straight into its form.

A row whose local columns are NULL or invalid is a data error. Every reader
refuses it through `partitionWeeklyRows` and reports once per call through
`reportIncompleteWeeklyRows`, throttled to one Sentry event per hour per
instance. There is no fallback read of the UTC columns.

## What the save path writes

The editor converts each typed slot on the probe date `WEEKLY_SAVE_PROBE_DATE`
(1970-01-01), so the stored `startTimeUtc`/`endTimeUtc` are the typed wall clock
minus the zone's offset on that date. `weeklyLocalColumnsForSave`
(`lib/scheduling/weeklyUtcOffset.ts`) adds the same offset back, which recovers
exactly what the consultant typed in every zone, including zones whose offset has
changed since 1970. Every writer derives the five columns this way before it
validates, merges and stores the row: the settings PUT (the Availability page's
save), onboarding, the zone conversion route and the seed. No route writes a
single row.

Coalescing (`mergeAdjacentWeeklyRows`) compares the local columns: two rows fold
only when they share a zone and a local day, neither crosses local midnight, and
one ends exactly where the next begins. The pairwise overlap check
(`slotsOverlap`) also compares the local week.

`startTimeUtc`, `endTimeUtc`, `endDay` and `utcOffsetMinutes` are still written
for the overlap SQL and the reset batch, but no reader projects through them. A
guard test (`__tests__/scheduling/weekly-dst-projection.test.ts`) fails if any
file other than the writers mentions `utcOffsetMinutes`.

## Zones and the consultant's choices

- The hours editor (one component on the Availability page and in onboarding)
  edits weekly hours in the zone the rows carry, falling back to the profile
  zone. It labels the zone ("Times are in America/New_York and follow daylight
  saving automatically") and shows a banner when the browser's zone differs
  from it. Custom dates are instants shown and typed in that same zone, and
  that arm labels it too; see `docs/onboarding/03-availability-contract.md`.
- When a consultant changes their profile timezone, the account page asks once:
  "Convert my weekly hours to <new zone>?". Converting calls
  `POST /api/scheduling/availability/weekly/zone`, which rewrites each row's
  `timezone` and keeps its local clock times. Keeping them leaves the rows in their
  own zone, and the availability page shows a persistent note saying so.
- **The conversion and a stale tab cannot undo each other.** The conversion
  checks the target against the saved profile zone twice: before its
  transaction, and again inside it, with the rows it rewrites. A profile-zone
  save that lands in between refuses the conversion with 409
  `ZONE_NOT_PROFILE_ZONE`. The other way round, an Availability tab loaded before
  a conversion carries an availability digest that names the old rows' zone and
  the old profile zone, so its save is refused with 409 `AVAILABILITY_CHANGED`
  instead of writing the hours back in the old zone. Example: an expert in
  Asia/Kolkata moves to Europe/London and converts; a tab still open from
  before then saves Tuesday 18:00–20:00 in Kolkata time. That save is refused,
  and the Tuesday rows stay at 18:00–20:00 London time. See
  `docs/onboarding/03-availability-contract.md` for the digest.
- **UTC+05:45 and other off-grid zones are refused for weekly hours.** The booking
  grid is 30 minutes in UTC, so a zone whose offset is not a whole number of
  30-minute atoms (Asia/Kathmandu, Australia/Eucla, Pacific/Chatham) puts every
  local :00/:30 start off the grid checkout enforces. `weeklyZoneRefusal`
  answers every weekly write with the `ZONE` refusal and points the consultant at
  date-specific availability, which snaps to the grid.
- **A :45-offset host still schedules events on the UTC grid.** The platform keeps
  one UTC half-hour grid (owner decision, 2026-11-12). A host in Asia/Kathmandu
  (UTC+05:45) who schedules a class is offered the local times that land on it,
  :15 and :45 (18:15 rather than 18:00), because `atomPhaseMinutes`
  (`lib/time/grid-zone.ts`) gives the zone's offset from :00 and :30 (15 minutes
  at +05:45, 0 at +05:30). The pattern scheduler (`ClassPatternScheduler`,
  `lib/booking/class-pattern.ts`) lists only those starts and refuses any other
  with `OFF_GRID_TIME`. The week grid (`WeekGrid`) prints the hour label on the
  first row of each local hour, so a Kathmandu column reads 18:00 over its 18:15
  row. The webinar schema (`schemas/plans.ts`) checks the start with
  `isOnEventLattice` (`lib/booking/event-time-rules.ts`) in UTC, so the browser's
  minutes never decide. Neither the browser nor the schema checks the one-hour
  lead; the server's `eventTimeRefusal` does.

## Class patterns and plan weeks

A class session and a plan week are not availability, and they follow a
different rule on a transition night, because a session the host scheduled
must still happen that day. Every wall time is resolved through `cellInstant`
(`lib/time/grid-zone.ts`), which reads the zone's offsets through Intl alone,
so the server, a browser in Los Angeles and a host in Kolkata get the same
instant. This is the JavaScript Temporal default ("compatible") and the
iCalendar rule for a local date-time, so calendar invites agree with it.

**Availability and class sessions differ on a time that does not exist, on
purpose.** Take New York at 02:30 on Sun 2026-03-08, which the clocks skip. An
expert's weekly hours that start at 02:30 offer nothing at 02:30 that night: the
time is skipped and never shifted. A class session set for Sundays at 02:30 is
held at 03:30 EDT (07:30Z) that night, because learners already bought it. On a
repeated time both take the first occurrence.

- **A time that does not exist moves forward by the gap, and the session is
  held.** A New York class on Sundays at 02:30 meets at 03:30 EDT (07:30Z) on
  2026-03-08 and at 02:30 EDT (06:30Z) the Sunday after. The class keeps its
  number of sessions and its dates (`projectPattern` in
  `lib/booking/class-pattern.ts`). A day's sessions are put in time order
  before the count is taken: with rows at 02:30 and 03:00 on Sun 2027-03-14,
  03:00 EDT (07:00Z) comes before the moved 02:30 (03:30 EDT, 07:30Z), so a
  class with one session left takes 03:00.
- **Two times a skip runs together are shown to the host and never saved.** A
  collision is two sessions of the pattern whose rows are at least a session
  length apart on the wall clock but whose sessions overlap once the skipped one
  moves, whatever their dates. With 30-minute sessions at 02:30 and 03:30 on Sun
  2027-03-14, both would start at 07:30Z. A skip at midnight carries a session
  into the next date: Nuuk jumps from Sat 2027-03-27 23:00 to Sunday 00:00, so a
  Saturday 23:30 row and a Sunday 00:30 row both start at 01:30Z. The projection
  orders every session by instant across midnight before taking the count, so a
  Sunday 00:00 row (01:00Z) comes before that Saturday 23:30 (01:30Z).
  `projectPattern` returns each collision (each session's own date and time as
  entered, where the moved one lands, and the size of the jump from the zone's
  offsets) and holds only one of the two. The scheduler
  (`ClassPatternScheduler`) shows `patternCollisionCopy` and keeps Save off: "On
  Sun, 14 Mar the clocks go forward an hour, so 2:30 am doesn't exist that day:
  the 2:30 am session would move to 3:30 am and run into the 3:30 am session.
  Change one of the two times." on one date, and "The clock change moves the
  Sat, 27 Mar, 11:30 pm session to Sun, 28 Mar, 12:30 am, where it overlaps the
  Sun, 28 Mar, 12:30 am session. Change one of the two times." across midnight.
  Every date and time in the notice comes from the display helpers
  (`formatDayLabel`, `formatClockTime`, `formatDateTimeLabel` in
  `lib/time/display.ts`), so it reads like the session list beside it; a wall
  time is printed at the UTC instant carrying its fields, which gives a time the
  clocks skip a label too. The zone is not repeated: the scheduler states it. A collision
  can also happen with neither start moving, when the skipped hour lies between
  two sessions: Nuuk's Saturday 22:30 (00:30Z) and Sunday 01:00 (02:00Z) are 150
  minutes apart on the wall clock but 90 apart in time, so two-hour sessions
  overlap; so do New York's 01:30 EST (06:30Z) and 03:00 EDT (07:00Z) on
  2027-03-14 with 90-minute sessions. The collision then records both sessions
  as entered (`kind: "shortened"`) rather than a moved start, and the host reads
  "The clocks skip an hour between the Sat, 27 Mar, 10:30 pm session and the
  Sun, 28 Mar, 1:00 am session, so they are closer together than they look and
  overlap. Change one of the two times." Rows that already overlap on the wall clock
  (Saturday 22:30 and Sunday 00:00 with two-hour sessions) are not a clock-change
  collision; the allocator refuses them on Save. If a client sends the same times
  anyway, manual allocation refuses the repeated half-hour with a 400
  `VALIDATION_ERROR` ("The same time was picked twice. Pick each time once.")
  and the series move refuses overlapping times with `EVENT_TIME_INVALID`
  ("Two of the new times overlap. Space the sessions apart."). The create route
  places one row per weekday, so it cannot meet a collision.
- **A time that happens twice means the first one.** A London class on Sundays
  at 01:30 meets at 00:30Z (01:30 BST) on 2026-10-25, then 01:30Z (GMT) on
  2026-11-01. A months plan whose end lands on a repeated time ends at its first
  occurrence (`planEndOf` in `lib/booking/entitlement.ts`). A repeated time
  cannot cause a collision: taking the first occurrence only moves a session
  earlier and never off its date, so two rows are never closer than on the wall
  clock (01:00 and 01:30 on 2026-10-25 start at 00:00Z and 00:30Z; 01:30 and
  02:00 at 00:30Z and 02:00Z). The same holds where the repeat touches midnight:
  Santiago repeats Sat 2027-04-03 23:00–24:00, and Saturday 23:30 and Sunday
  00:00 start at 02:30Z and 04:00Z; Havana repeats Sun 2026-11-01 00:00–01:00,
  and Saturday 23:30 and Sunday 00:30 start at 03:30Z and 04:30Z.
- **A first session the expert picked is kept exactly as picked.** The class
  create route builds the series with `seriesStartsFrom`, which keeps the picked
  instant as session 1 even when it is the second 01:30 (01:30Z on 2031-10-26),
  and resolves the rest of the series by the two rules above.
- **A plan week runs from the first instant of its first day to the first
  instant of the day after its seventh.** `dayStartInstant` gives that instant:
  the transition itself where midnight is skipped, the first midnight where it
  repeats. Checkout's first window (`firstCycleWindow`), the allocator's week
  (`subscriptionEntitlement`), the week reminder (`planWeekStartsAt`), a weeks
  plan's end (`weeksPlanEndOf`) and the calendar's day bounds (`dayRangeBounds`)
  all use it, as do the day and week spans the cap messages print
  (`schedulingDayBucket`, `schedulingWeekBucket`), Home's "today" and "this
  month" (`homeBoundaries`) and the chat search's day (`parseSearchDays`). Example: a Santiago plan bought on Sun 2026-08-30 ends its first
  week where Sun 2026-09-06 begins, 04:00Z (01:00 -03; local 00:00 is
  skipped), so at 03:15Z a plan with one session left in that week may still
  place it.

`__tests__/booking/clock-change-rules.test.ts` pins every example above and runs
them on UTC, Los Angeles and Kolkata hosts in child processes; Home's
boundaries are pinned in `__tests__/dashboards/home-boundaries-clock-change.test.ts`.

- **A stored zone is always a real one.** Every door that stores a zone a person
  or their browser sent (`PUT /api/user/[id]`, both onboarding bodies, the quiet
  hours, the weekly-hours conversion) parses it with `timeZoneSchema`
  (`schemas/common/time-zone.ts`): an IANA name, never a bare offset such as
  `+05:30`, which has no clock changes. An older bad value never crashes a page:
  `resolveViewerZone` and `useDisplayZone` fall back to the scheduling zone, the
  device's or UTC.

## How a time is printed

A time on screen is one instant read in one zone, so the words have to stay
unambiguous on the two nights a year the clocks move.

- **A range goes through `lib/time/time-range.ts`.** `timeRange` prints one
  string and `timeRangeParts` its two halves, for the pages ("1:30 – 2:30 PM"),
  for the grids and pickers ("1:30 pm – 2:30 pm") and for the hours editor
  ("13:30 to 14:30"). Every screen that shows a start and an end uses it: the
  appointments row and drawer, the Next up card, the booking page, the proposal
  card, checkout, the class page, the collaboration card, the scheduling grid's
  blocks and tray, a refused custom date in Settings and the onboarding Review
  step's custom dates.
- **Around a clock change both ends name their zone.** New York's 05:30Z–06:30Z
  on 2027-11-07 is one hour long and reads "1:30 AM EDT – 1:30 AM EST"; across
  the skipped hour, 06:30Z–07:30Z on 2027-03-14 reads "1:30 AM EST – 3:30 AM
  EDT". A viewer in Kolkata reads the first one as "11:00 AM – 12:00 PM".
- **A single time names its zone only inside the repeated hour.** `clockTime`
  (pages), `formatForViewer` (a date with a time) and `formatClockTime` (grids) print "1:30 am EST" for the second 1:30
  and "2:30 am" for every other time, so a grid cell's name, its tooltip, the
  tray and the confirmation say which one was picked. `repeatsClock` decides it
  from the zone's own offsets.
- **An end on another local date carries it.** 04:30Z–05:30Z on 2026-12-21 reads
  "11:30 PM – 12:30 AM (Mon 21 Dec)" in New York. An end at midnight is on the
  next date too.
- **The line over a list or a week names every offset in it.** `zoneSpanLabel`
  prints "EDT (UTC-04:00) and EST (UTC-05:00)" for a list or a grid week that
  spans the change, and one label otherwise.
- **One booking page shows one zone.** `SwitchableZoneProvider`
  (`lib/time/zoned-format.tsx`) wraps the page and holds "Use my device's time
  zone", so the headline, "Opens at", the rows and the page's own pickers move
  together. `useViewerZone` answers the switched zone there, named.

`__tests__/time/time-range.vt.test.ts` pins every example above,
`__tests__/time/time-range-surfaces.vt.test.tsx` the Next up card and the two
availability sentences, and
`__tests__/dashboards/appointment-detail-one-zone.test.tsx` the switch.

## Rules for new code

1. Project a weekly row only through `weeklyRowIntervalsInRange`,
   `isInstantWithinWeeklyRow` or `createWeeklyCoverage`. Never derive a weekday or
   an instant from the UTC columns or the viewer's clock.
2. Write the local columns only through `weeklyLocalColumnsForSave` (or
   `weeklyRowLocalColumns` with the offset the UTC minutes were derived with), and
   carry all five through any path that recreates rows.
3. Refuse a row without local columns and report it once per call; never per row.
4. Resolve a class session time or a plan boundary only through `cellInstant`
   or `dayStartInstant`, never through `fromZonedTime` or a host-local `Date`,
   whose answer on a transition night depends on the machine's own zone.
5. Print a start and an end only through `timeRange` or `timeRangeParts`, never
   as two formatted times joined by a dash. Compare the instants, never the
   printed times, to tell whether a window has a length.

## Deprecated & Superseded Approaches

- **A range built from two formatted times, and a zone switch inside the session
  list.** Each screen joined two clock times itself, so the repeated hour read
  "1:30–1:30 AM" and an overnight end had no date. The booking page's switch
  wrapped only its session list, so the headline above it stayed in the profile
  zone.
- **A window's length read from its printed times.** The onboarding Review step
  left out a custom window whose two ends print the same clock time, so a whole
  day, and the repeated hour, were saved but not shown.
- **Frozen-offset projection.** Until #872 each row was projected with the
  `utcOffsetMinutes` captured at save time (`utcStartDayIndex`,
  `weeklyRowOccurrencesInRange`, `isMinuteWithinWeeklySlot`), so an expert in a
  DST zone was bookable an hour off after every transition. Those helpers are
  deleted; remove any copy that resurfaces.
- **The non-IST drift warning.** Weekly saves outside Asia/Kolkata used to report
  a Sentry warning as the signal that this work was due. It was removed with the
  flip.
- **Host-zone resolution of class and plan times.** Class patterns, plan-week
  boundaries and months plan ends were resolved with `fromZonedTime`, so a
  skipped time landed an hour early (New York 02:30 became 01:30 EST), a
  repeated time depended on the host's own zone, and a skipped midnight closed
  a plan week on the previous evening. Replaced by `cellInstant`.
- **Today's offset for the local columns.** The dual-write derived the local
  columns from the save-time offset, while the editor converted on 1970-01-01,
  which stored the wrong local hour for DST zones saved in summer.
- **Per-row weekly writers.** `POST /api/scheduling/availability/weekly` and
  `PUT`/`PATCH`/`DELETE` on `weekly/[id]` wrote one row outside the save's
  stale-copy digest. Deleted; those routes only read.
- **The class pattern in the viewer's zone.** Manage timings did not pass the
  class's `schedulingTimezone`, so its weekly pattern was read in the profile
  zone of whoever opened it. `readManageTimingsTarget` and
  `buildManageTimingsSubject` now carry the class's own zone.
