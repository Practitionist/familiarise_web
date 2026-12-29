---
title: Time zones and daylight saving
type: explanation
audience: engineers changing availability, class or plan times, or how a time is printed
status: live
last-reviewed: 2026-12-24
---

# Time zones and daylight saving

How does a local wall-clock time become an instant, and what happens on the two nights a year when clocks move? Weekly hours follow the expert's own local clock, class sessions and plan weeks follow the event's zone, and every booking sits on one half-hour grid in UTC. India has no daylight saving, so an Asia/Kolkata row means the same instants all year.

## 1. What a weekly row means

An `AvailabilityWindowWeekly` row means "this local window, every week, in this IANA zone". Every reader projects from these five columns alone.

| Column                                  | Meaning                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| `timezone`                              | The IANA zone the hours are kept in, such as `America/New_York`               |
| `localStartDay`                         | The expert's local weekday the window starts on                               |
| `localStartMinutes` / `localEndMinutes` | Minutes after local midnight                                                  |
| `localEndDay`                           | The local weekday it ends on; differs from the start day for an overnight row |

`weeklyRowIntervalsInRange()` (`utils/schedule/weekly-projection.ts`) builds the start and end wall clocks for each local date whose weekday is `localStartDay` and resolves them through the zone's rules. A New York Monday 09:00 to 12:00 row is 13:00Z to 16:00Z in summer and 14:00Z to 17:00Z in winter. The grid, the allocator, checkout, trial coverage, the validator and the co-host filter all use this one generator. The browser never projects a weekly row itself.

A row with missing or invalid local columns is a data error: every reader refuses it (`partitionWeeklyRows()`) and reports once per call, at most once an hour per instance. There is no fallback to the old UTC columns.

## 2. The two nights the clocks move

Look for the one place the two kinds of time differ: a skipped time.

```mermaid
flowchart TD
  accTitle: Clock change rules
  accDescr: A skipped local time is dropped for weekly availability but moved forward for a class session or plan boundary. A repeated local time takes its first occurrence for both.
  W["Local time on a<br/>clock-change night"] --> K{"What happened?"}
  K -->|"does not exist"| S{"What is it?"}
  K -->|"happens twice"| F["First occurrence"]
  S -->|"weekly hours"| X["Skipped that date,<br/>never shifted"]
  S -->|"class session or<br/>plan boundary"| M["Moved forward<br/>by the gap"]
```

The difference is deliberate. An open hour that does not exist has no buyer, but a class session that learners already bought must still be held. New York skips 02:30 on Sunday 8 March 2026: an expert's 02:30 hours offer nothing that night, while a class set for 02:30 meets at 03:30 EDT (07:30Z). On 1 November 2026 01:30 happens twice and both take the first one, 05:30Z. This is the JavaScript Temporal "compatible" default and the iCalendar rule, so calendar invites agree.

**Enforced by** `weeklyRowIntervalsInRange()` for hours and `cellInstant()` / `dayStartInstant()` (`lib/time/grid-zone.ts`) for class and plan times, which read offsets through `Intl` alone so a browser in Los Angeles and a server give the same instant.

## 3. Saving hours, and changing zones

The editor converts each typed time on a fixed probe date (1 January 1970), so the stored UTC minutes are the typed clock minus that date's offset, and `weeklyLocalColumnsForSave()` adds the same offset back. That recovers what the expert typed in every zone, including zones whose offset has changed since 1970. Every writer (the Availability save, onboarding, the zone conversion and the seed) derives the five columns this way. The old `startTimeUtc` and `utcOffsetMinutes` columns are still written for the overlap SQL and the reset batch, but no reader projects through them, and `__tests__/scheduling/weekly-dst-projection.test.ts` fails if any other file mentions the offset. Rows that touch are merged only when they share a zone and a local day and neither crosses local midnight.

- **The hours editor** edits weekly hours in the zone the rows carry, falling back to the profile zone, names it, and warns when the browser's zone differs. Custom dates use the same zone ([availability contract](../onboarding/03-availability-contract.md)).
- **A profile-zone change** asks once: "Convert my weekly hours to <zone>?". Converting (`POST /api/scheduling/availability/weekly/zone`) rewrites each row's zone and keeps its clock times. Keeping them leaves a standing note on the Availability page.
- **A conversion and a stale tab cannot undo each other.** The conversion checks the target against the saved profile zone before and inside its transaction (409 `ZONE_NOT_PROFILE_ZONE`), and a tab loaded earlier carries a digest of the old rows and zone, so its save is refused (409 `AVAILABILITY_CHANGED`). For example, an expert converts from Asia/Kolkata to Europe/London; an older tab saving Tuesday 18:00 to 20:00 Kolkata time is refused and the London hours stay.
- **Zones off the half-hour grid** (Asia/Kathmandu at +05:45, Australia/Eucla, Pacific/Chatham) cannot publish weekly hours, because every local :00 or :30 start would miss the grid checkout enforces (`weeklyZoneRefusal()`). They publish date-specific hours, which snap to the grid.
- **A stored zone is always real.** Every door that stores a zone parses it with `timeZoneSchema`, an IANA name and never a bare offset. An older bad value never crashes a page: it falls back to the scheduling zone, the device's or UTC.

## 4. One half-hour grid

The platform keeps one UTC half-hour grid (owner decision, 12 November 2026). A Kathmandu host scheduling a class is therefore offered :15 and :45 local times (18:15, not 18:00), because `atomPhaseMinutes()` gives the zone's offset from :00 and :30. The pattern scheduler refuses any other start (`OFF_GRID_TIME`), and the week grid labels each hour on its first local row. A webinar's start is checked against the grid in UTC (`isOnEventLattice()`), so the browser's minutes never decide; the one-hour lead is checked only by the server (`eventTimeRefusal()`).

## Class patterns and plan weeks

A class session and a plan week are not availability: the host scheduled it, so it must still happen on a transition night.

- **A skipped time moves forward** by the gap and the session is held. A New York class on Sundays at 02:30 meets at 03:30 EDT on 8 March 2026 and at 02:30 EDT the next Sunday, keeping its number of sessions and dates (`projectPattern()`, `lib/booking/class-pattern.ts`). A day's sessions are put in time order before the count is taken, so a moved session can fall after a later row.
- **A repeated time takes the first occurrence**, which only moves a session earlier and never off its date, so it cannot make two sessions collide.
- **A first session the expert picked is kept exactly**, even when it is the second 01:30, and the rest of the series follows the two rules above (`seriesStartsFrom()`).
- **Two sessions a skip runs together are shown to the host and never saved.** When the skipped one moves, or the skipped hour sits between two sessions, their windows can overlap although they were apart on the wall clock. Nuuk skips from Saturday 23:00 to Sunday 00:00 on 27 March 2027, so a Saturday 23:30 session and a Sunday 00:30 session both start at 01:30Z. `projectPattern()` returns the collision, the scheduler shows it and keeps Save off, and only one of the pair is held. Rows that already overlap on the wall clock are not a clock-change collision: `patternProblem()` refuses them from the session length and names both times, across midnight too, so Save stays off. A client that sends the clash anyway gets 400 `VALIDATION_ERROR` for a repeated half hour, or `EVENT_TIME_INVALID` from a series move.
- **A plan week runs from the first instant of its first day to the first instant of the day after its seventh**, using `dayStartInstant()`. Where midnight is skipped that is the transition itself, and where it repeats it is the first one. Checkout's first window, the allocator's week, the week reminder, a weeks plan's end, the calendar's day bounds, the cap messages, Home's "today" and the chat search's day all use it. A Santiago plan bought on Sunday 30 August 2026 ends its first week where Sunday 6 September begins, 04:00Z, because local midnight is skipped, so at 03:15Z a session left in that week may still be placed. A months plan whose end lands on a repeated time ends at the first (`planEndOf()`).

`__tests__/booking/clock-change-rules.test.ts` runs these on UTC, Los Angeles and Kolkata hosts, and `__tests__/dashboards/home-boundaries-clock-change.test.ts` pins Home.

## 5. Printing a time

A time on screen is one instant read in one zone, so the words must stay unambiguous on a transition night. A time rendered on the server goes through `formatInViewerZone` (`lib/time/viewer-zone.ts`): a bare date-fns `format()` read the server's zone and caused a hydration error.

- **A range** goes through `timeRange()` or `timeRangeParts()` (`lib/time/time-range.ts`), never two times joined by a dash. Around a clock change both ends name their zone: New York's 05:30Z to 06:30Z on 7 November 2027 reads "1:30 AM EDT – 1:30 AM EST". A viewer in Kolkata reads "11:00 AM – 12:00 PM".
- **An end on another local date carries it**: "11:30 PM – 12:30 AM (Mon 21 Dec)".
- **A single time names its zone only inside the repeated hour** (`clockTime()`, `formatForViewer()`, `formatClockTime()`), decided from the zone's own offsets (`repeatsClock()`), so a grid cell, its tooltip and the confirmation say which 1:30 was picked.
- **A list or week that spans a change names both offsets** (`zoneSpanLabel()`: "EDT (UTC-04:00) and EST (UTC-05:00)").
- **One booking page shows one zone.** `SwitchableZoneProvider` (`lib/time/zoned-format.tsx`) holds "Use my device's time zone", so the headline, rows and pickers move together.
- **A calendar day belongs to a zone as well.** The appointments month calendar takes its month, days and times from the page's zone (`useZoneClock()`), never the device's. A from or to date in the Library is the viewer's own day (`sessionDayRange()`, `lib/library/day-range.ts`): "from 3 Nov" in India starts at 18:30Z on 2 November.

`__tests__/time/time-range.test.ts`, `__tests__/time/time-range-surfaces.test.tsx` and `__tests__/dashboards/appointment-detail-one-zone.test.tsx` pin these.

## Rules for new code

1. Project a weekly row only through `weeklyRowIntervalsInRange`, `isInstantWithinWeeklyRow` or `createWeeklyCoverage`. Never derive a weekday or an instant from the UTC columns or the viewer's clock.
2. Write the local columns only through `weeklyLocalColumnsForSave` (or `weeklyRowLocalColumns` with the offset the UTC minutes were derived with), and carry all five through any path that recreates rows.
3. Refuse a row without local columns and report it once per call, never per row.
4. Resolve a class session, a plan boundary or a typed availability time only through `cellInstant` or `dayStartInstant`, never `fromZonedTime` or a host-local `Date`, whose answer on a transition night depends on the machine's zone.
5. Print a start and end only through `timeRange` or `timeRangeParts`, and compare instants, never printed times, to tell whether a window has a length.

## Where in code

- `utils/schedule/weekly-projection.ts`, `lib/scheduling/weeklyUtcOffset.ts`, `lib/scheduling/incomplete-weekly-rows.ts`
- `lib/time/{grid-zone,time-range,viewer-zone,zoned-format}.ts*`, `schemas/common/time-zone.ts`
- `lib/booking/{class-pattern,entitlement,event-time-rules}.ts`, `app/api/scheduling/availability/weekly/zone/route.ts`

## Deprecated & Superseded Approaches

- **Timezone handling pinned to IST for launch**, with the offset frozen at save time and the local columns left unwritten. A frozen offset is wrong half the year in any zone with daylight saving, so experts there were bookable an hour off.
- The non-IST drift warning, per-row weekly write routes, and the offset-based helpers (`utcStartDayIndex`, `weeklyRowOccurrencesInRange`, `isMinuteWithinWeeklySlot`). Delete any copy that resurfaces.
- Class and plan times resolved in the host's own zone with `fromZonedTime`, which landed a skipped time an hour early and closed a week on the previous evening.
- A time range built from two formatted times, a zone switch wrapping only part of a page, and a window's length read from its printed times.
- A class pattern read in the zone of whoever opened Manage timings. It now carries the class's own zone.
