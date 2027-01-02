# The weekly pattern and the calendar

"Set times" plans a class in two views: a weekly pattern (`ClassPatternScheduler`) and the calendar, or the phone's one-by-one picker. `ManageTimingsClient` holds both.

## What the pattern opens with

- **The rows** come from the host's open hours over the 28 days from the first possible day: on each usual weekday, the time open in the most weeks, then the one nearest the evening. A closed usual day gives its place to an open one (`lib/booking/class-pattern-open-hours.ts`). A day with no open time to use starts at 18:00.
- **A row the host has changed is theirs.** Open hours that load later never replace it.
- **The count** beside the preview has every session in one place: "4 fit · 0 outside your hours · 1 clash · 2 not checked". A co-host's closed time has its own number when there is one.
- **"Not checked"** has two causes, and the save checks those times itself either way:
  - a session past the 28 days, which Save does not ask about;
  - every session while the calendar has not loaded, or is loading for new dates. Save then asks for confirmation first, as it does when a session falls outside the host's hours.

**Example.** Hannah opens Tuesdays 9:00 to 12:00 and plans a six-session class once a week. The pattern opens on Tuesday at 10:00 or 11:00, whichever is free in more weeks, and not on Monday at 18:00.

## One date of a series that does not work

In the weekly pattern each date has two choices while the class is planned or planned again:

| Choice | The date                       | The rest                                                                     |
| ------ | ------------------------------ | ---------------------------------------------------------------------------- |
| Move   | Takes the time the host picks  | Stays                                                                        |
| Skip   | Is struck through in its place | Stays, and the pattern gains a date at the end: the class keeps its sessions |

**Example:** Mondays 4 January to 22 March. Skipping 25 January adds 29 March. "Undo" puts a date back.

The changes live in the form (`lib/booking/class-pattern-changes.ts`), and the save sends the same list of times as any pattern, so the allocator judges each date as before. The preview stops the save for a date it knows will be refused: one that overlaps another session of the class, a third one on a day, or one outside the dates the class already has. A session of a class that is sold keeps its own move and cancel doors, so the series move of a sold class does not offer these.

The line over the dates names the class's first and last session day and is read out after each change.

## A class that already has sessions

Above the form each view says what its save does to them (`savedSessionsLine`): a weekly pattern replaces the sessions still to come, the calendar adds the missing ones, and once every session is scheduled both replace. Once one session has been given, a plan keeps every given one and every one starting within 24 hours; before that it replaces them all.

## Auto-schedule finds too few times

"Auto-schedule" in the calendar spreads a class at its plan's sessions a week. When some weeks have no free time, nothing is saved yet and the host is asked: "Only 9 of 12 sessions fit". Each week without a session is named by the day and time the class usually meets, with the reason and the nearest free time of three other days:

> Mon, 25 Jan is taken. Free instead: Tue, 26 Jan at 6:00 pm · Wed, 27 Jan at 6:00 pm · Thu, 28 Jan at 5:00 pm

- **One press takes a time** for that date, and a second press gives it back. "Schedule 12 now" saves the nine times the search showed and the three taken.
- **An offered time is one the save accepts.** It is judged by the search's own rules (open hours, bookings, co-hosts, notice, the class's dates), and no two dates are offered the same time or a third session on one day. Only a booking made in between can still refuse it.
- **A class may meet more often in one week than its plan says**, which is why a time in a week that already has its session is offered.

`missingClassDates` (`lib/booking/allocation/search/missing-dates.ts`) finds them; `PartialOfferDialog` and `MissingDates` show them.

## Decisions

### Why both views stay mounted

They are two views of one job. Each is mounted when first opened and then only made invisible, keeping its size so the grid can still scroll to its first hour when it loads out of sight. So going back finds the same rows, start date, week and picks. The two do not copy into each other: a pattern plans the whole class and the calendar adds single sessions, so turning one into the other would change what Save does.

**Look again when** the calendar's 60-second read costs too much while it is hidden.

## Where in code

- `app/dashboard/expert/[expertId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient.tsx`
- `components/scheduling/ClassPatternScheduler.tsx`, `MovePatternDate.tsx`, `lib/booking/{class-pattern,class-pattern-open-hours,class-pattern-changes}.ts`

Tests: `__tests__/schedule/timings-view-switch.test.tsx`, `__tests__/schedule/timings-view-switch-real-grid.test.tsx`, `__tests__/scheduling/class-pattern-open-hours.test.tsx`, `__tests__/scheduling/class-pattern-one-date.test.tsx`, `__tests__/booking-algorithm/missing-class-dates.test.ts`, `__tests__/db/booking/class-short-search.db.test.ts`.

## Deprecated & Superseded Approaches

- **Changing the whole pattern for one bad date.** A series with one holiday in it could only be planned on another weekday, or date by date in the calendar.
- **Every pattern opening at 18:00**, whatever hours the host had published.
- **One view mounted at a time.** Switching threw away the pattern's rows, the calendar's week and the phone's picks.
