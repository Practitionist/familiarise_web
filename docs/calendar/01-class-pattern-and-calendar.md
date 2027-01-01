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

## Decisions

### Why both views stay mounted

They are two views of one job. Each is mounted when first opened and then only made invisible, keeping its size so the grid can still scroll to its first hour when it loads out of sight. So going back finds the same rows, start date, week and picks. The two do not copy into each other: a pattern plans the whole class and the calendar adds single sessions, so turning one into the other would change what Save does.

**Look again when** the calendar's 60-second read costs too much while it is hidden.

## Where in code

- `app/dashboard/expert/[expertId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient.tsx`
- `components/scheduling/ClassPatternScheduler.tsx`, `lib/booking/{class-pattern,class-pattern-open-hours}.ts`

Tests: `__tests__/schedule/timings-view-switch.test.tsx`, `__tests__/schedule/timings-view-switch-real-grid.test.tsx`, `__tests__/scheduling/class-pattern-open-hours.test.tsx`.

## Deprecated & Superseded Approaches

- **Every pattern opening at 18:00**, whatever hours the host had published.
- **One view mounted at a time.** Switching threw away the pattern's rows, the calendar's week and the phone's picks.
