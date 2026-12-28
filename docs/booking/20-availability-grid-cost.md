# What the Availability Grid Costs (#1319 PR 9)

> Status: **measured, 2026-09-02**, against the shared Supabase instance
> (`pzmbxqdgibfkhjwzeprf`, `ap-south-1`) from a developer laptop. Every number
> below came from `EXPLAIN (ANALYZE, BUFFERS)` and from Prisma's own query
> event log; nothing here is an estimate unless it says so.

`GET /api/scheduling/availability-with-allocation/[expertId]` is the busiest
read in the booking subsystem, because ADR 16 decided that slot freshness is
polled rather than pushed. Every calendar that is open anywhere in the product
re-asks this endpoint once every sixty seconds
(`lib/scheduling/availabilityPolling.ts`), and the overwhelming majority of
those polls get back exactly the answer the client already had. This page
records what one poll actually costs, so that the conditional GET added in the
same pull request can be judged against a number rather than an intuition.

## How the endpoint spends a poll

The route does its work in phases. The authorization gates run first and are
skipped entirely on the public path. Then it reads the expert's profile
together with the weekly and custom availability rows, and then it asks the
occupancy question — one `appointment.findMany` carrying
`buildExpertOccupancyWhere`, which is a five-arm `OR` across consultation,
mentorship, webinar, class and trial, intersected with a slot-participation
arm. The expert Allocate-Slots calendar asks the same question with a much
richer `include` so it can render tooltips.

The table below reports each phase as Prisma executes it. "Statements" is the
number of SQL statements Prisma sends for that phase, which is the figure that
matters most in production: `PG_POOL_MAX=1` on Netlify serialises every Prisma
read onto one connection, so statements are round trips and round trips are
latency. "Wall" is the median of five runs after the connection was warm.

| Phase                                            | Statements | Wall (median) | Notes                                                         |
| ------------------------------------------------ | ---------- | ------------- | ------------------------------------------------------------- |
| Org-admin membership gate (detail path only)     | 1          | 33 ms         | Skipped on the public path and for the owning expert.         |
| Profile + weekly + custom availability read      | 3          | 59 ms         | Prisma splits the two relations into their own statements.    |
| Occupancy, public path (`appointment.findMany`)  | 5          | 80 ms         | The grid a learner or a trial browser sees.                   |
| Occupancy, detail path (tooltips + participants) | 15         | 145 ms        | The expert Allocate-Slots calendar.                           |
| **Total, public poll**                           | **8**      | **~140 ms**   | Anonymous browsing; no session read at all.                   |
| **Total, detail poll**                           | **18**     | **~205 ms**   | Plus the membership gate when an org admin is allocating.     |
| New change-marker read (this PR)                 | 1          | 32 ms         | One statement, and 32 ms is essentially the round-trip floor. |

Passing `learnerUserId` — which the allocate surfaces do, so the grid and
the allocator agree on what is free for both parties — adds a second
`appointment.findMany` and about five more statements on top of the totals
above.

## Bounding the poll itself (#1703, 2026-09-18/19)

Two guards were added around the endpoint rather than inside its query plan,
because the failure they close is a caller asking for too much, not the query
being slow. `MAX_AVAILABILITY_WINDOW_DAYS = 32` in the route refuses a window
wider than a month (32 rather than 31 since #1785, because a 31-day month that
ends daylight-saving time spans 31 days and one hour of elapsed time, and the
expert page's calendar reads a whole month in one call — see
`22-explore-booking-dialog.md`): the grid's cost is
proportional to window width, so a
caller asking for a whole scheduling period (six or twelve months) ran past
the roughly 26-second edge-function ceiling and got a bare timeout instead of
a JSON error. Every real client asks for a day, a week or a month, so the
refusal only ever catches a caller that should have paginated. Separately,
`availabilityGridLimiter` in `middleware.ts` caps the route at 120 requests a
minute per IP, and every `429` it returns carries the server's own
`Retry-After`, which the client's availability poller reads before it decides
how long to back off — jittered by ±10-15 seconds per tick so a fleet of
tabs recovering from a shared 429 does not re-synchronise into the next one.

## The marker's window scope carries a version string (`av3`)

The window-scoped tuple described in the section above (#1697 item 1) is
this train's own change, landed in #1721: the marker moved from a
expert-wide scope to the requested-window scope, because the
expert-wide scope turned one booking into a simultaneous full-grid
re-demand from every open calendar for that expert, all serialised on a
pool of one. `MARKER_VERSION` (`lib/scheduling/availabilityGridMarker.ts`)
is folded into the ETag alongside the tuple, so a client holding a tag from an
older shape can never collide with the new shape's tag. The version moves
whenever the tuple's or the body's shape changes: window scoping was `av3`, the
seat arm described under "The change marker" was `av5`, the two host-only cell
flags (`outsidePublishedHours`, `onHold`) on a detail viewer's body were `av6`,
a draft's confirmed sessions counted as busy, with `draft` on a detail viewer's
booking entry, were `av7`, freeing an unpaid trial's time once its pay deadline
passes was `av8`, and it is `av9` today, the version that reads an unanswered
request's hold window and the calendar of a learner who is an expert too.

## A conditional GET that computes the right tag and still never 304s (#1723)

The marker was verified correct on this train — week A's ETag stays stable
across an unrelated week-B booking, and week B's own tag changes — but the
conditional-GET path built on it does not close the loop. A request carrying
the exact `If-None-Match` value the previous response returned still gets a
full `200` with the full body, reproduced with curl and with node's `fetch`,
with and without a session cookie, on both a deploy preview and production.
Every poller and every focus-refetch is therefore paying the full read this
page measures, on every tick, rather than the one-statement marker read the
conditional GET exists to substitute. The fix is filed as #1723 rather than
guessed at here; the suspects are ordered in that issue, starting with
whether Netlify's request adapter for a `cache-control: private` route even
forwards `if-none-match` into `NextRequest.headers`.

## The plan of the occupancy query

Prisma compiles the occupancy filter into a single `SELECT` over `Appointment`
with fifteen `LEFT JOIN`s: the five event tables, their four plan tables, and
then the same five tables a second time for the plan-ownership arm. Two
`EXPLAIN (ANALYZE, BUFFERS)` runs against the busiest expert in the
database (73 slot rows, 45 distinct appointments) gave this:

| Measure                      | Run 1   | Run 2  |
| ---------------------------- | ------- | ------ |
| Planning time                | 19.6 ms | 8.9 ms |
| Execution time               | 9.0 ms  | 7.6 ms |
| Buffers read while planning  | 2263    | 195    |
| Buffers read while executing | 347     | 347    |
| Sequential scans in the plan | 17      | 17     |
| Rows returned                | 0       | 0      |

The striking part is that planning costs more than execution, and that the
query costs the same whether it returns rows or not. Postgres seq-scans
`Appointment` (1,091 rows), both copies of each event table and every plan
table, because at this data size a scan genuinely is cheaper than an index
probe. The expert-selective work — the slot participation arm — is the one
part that does use an index (`_AppointmentParticipant_B_index`, then a hash
semi-join). In other words, the endpoint pays a fixed cost per poll that is
almost independent of how busy the expert is, and that fixed cost is a
whole-table read of the booking core.

## What a minute of polling costs

One open calendar issues one poll per minute. On the public path that is 8
statements and roughly 140 ms of function time per calendar per minute; on the
expert's Allocate-Slots page it is 18 statements and roughly 205 ms. For
N open calendars the arithmetic is linear, because there is no shared cache in
front of the route — the `Cache-Control` is `private`, since the same URL
answers differently by session.

| Open calendars | Statements per minute (public) | Statements per minute (detail) | With conditional GET |
| -------------- | ------------------------------ | ------------------------------ | -------------------- |
| 1              | 8                              | 18                             | 1                    |
| 10             | 80                             | 180                            | 10                   |
| 50             | 400                            | 900                            | 50                   |
| 200            | 1,600                          | 3,600                          | 200                  |

The response body is worth counting too. A generated grid costs a measured 405
bytes per thirty-minute cell; the expert in the database with the most
weekly availability rows (26) produces 62 cells and a 25 KB body for a one-week
window, and the month view is roughly four times that. Every one of those bytes
is currently serialized, sent and re-parsed on a poll that changed nothing.

## The change marker

The conditional GET added in this pull request is designed to answer "has
anything this response depends on changed?" in a single statement before any
of the work above happens, and to return `304 Not Modified` when the answer is
no; as the previous section records, the 304 arm does not fire on the deployed
platform today (#1723), so the marker currently buys the stable tag but not the
skipped read. The marker
lives in `lib/scheduling/availabilityGridMarker.ts` and is deliberately one raw
`SELECT` rather than ten Prisma aggregates: cost here is round trips, and ten
aggregates would be ten round trips, which is slower than the query the marker
exists to skip. Its measured plan is 3.4–5.5 ms of planning and 3.3–4.7 ms of
execution, with 21–24 index scans against 4–7 sequential scans, and 32 ms of
wall time end to end — which is the network round trip and almost nothing else.

The marker is a tuple of the values below, hashed together with the request
parameters into a strong ETag:

1. `ExpertProfile.updatedAt`, which covers `scheduleType` flipping between
   weekly and custom, and which doubles as the existence check that keeps the
   route's 404 reachable.
2. The maximum `updatedAt` across the expert's `AvailabilityWindowWeekly`
   and `AvailabilityWindowCustom` rows, which covers every availability edit,
   including the coalescing that #1323 does on save, together with the count
   of those rows. The count is what catches a deletion: removing an older row
   leaves the maximum timestamp untouched, and without the count the grid
   would answer 304 for a calendar that just lost a window.
3. The maximum `AppointmentOccurrence.updatedAt` over the occurrence rows that
   overlap the requested window and belong to an appointment that reaches this
   expert, together with the count of those rows. Reachability is the same
   set the occupancy query paints from: the denormalized `expertProfileId`
   (#440), the expert's own seat, the learner's seat when the request
   names one, ownership through one of the expert's plans, and an ACCEPTED
   co-host seat; every candidate must also own at least one occurrence that
   overlaps the window. The count is what catches a reschedule that moves a run
   out of the window in place, because the maximum over the survivors does not
   move (#1697 item 1).
4. The maximum `updatedAt` over the parent request rows of those same
   appointments. This is what catches a status flip that starts or stops
   occupying a cell without rewriting the slot.
5. The maximum `Payment.updatedAt` over those same appointments, so a capture
   that flips a payment without rewriting the slot or the request still moves
   the tag.
6. The earliest still-future hold deadline on those appointments: a `PENDING`
   payment's `expiresAt`, an unpaid trial's `paymentDueAt`, or the end of an
   unanswered request's hold window (48 hours for a consultation, 30 days for a
   mentorship). A request that is being moved is left out, as
   `buildDeadHoldFilter` leaves it out, because it keeps its time. This is the
   clock fold, and it is the only entry that is not a row version.
7. The maximum `AppointmentParticipant.updatedAt` over the seat rows of this
   expert, and of the learner when the request names one, on those same
   appointments. A free seat given up or taken back writes no other row, so
   this is what moves the tag for a seat change alone.

When the requested window reaches past the 90-day booking horizon of a 1:1
(`MAX_BOOKING_HORIZON_DAYS` in `lib/booking/lead-time.ts`), the ETag input also
carries the half-hour bucket that `now` plus the horizon falls in
(`horizonBucket`), so a cell stops reading "Too far ahead" on time. The
response sends `Vary: Cookie` beside `Cache-Control: private, max-age=30`,
because the body depends on the signed-in viewer.

A learner who is an expert too is busy on their own calendar, so when the
request names one, the appointments they host or co-host and their co-host rows
are read beside the grid's expert (the `calendars` set in the statement). Their
published hours are not read: those do not change this grid.

### Why the clock fold works

A hold lapsing is the one input that changes the answer without changing a row:
the occupancy read compares its deadline against `now`, so a slot can free
itself while the database sits still. Carrying the raw earliest deadline in the
ETag would not help, because that value does not change when the clock passes it. Carrying the earliest deadline **that is still
in the future** does: the moment `now()` crosses it, that row falls out of the
subquery, the minimum moves to the next hold or to null, and the ETag changes.

### A host moving their own event

When the request carries `purpose=reschedule` together with a `classId` or
`webinarId`, and the caller is the expert who owns that event, the route
leaves the event's own appointment out of the busy time (the host's and the
accepted co-hosts'), so a host may land a session on the time it already holds,
and it paints the event's ACCEPTED co-hosts' busy time as busy. A free cell
outside a co-host's published hours is flagged `outsideCoHostHours` and labelled
(with the co-host's first name when exactly one is known). It cannot be picked,
because the allocator refuses a webinar or class time a co-host has not published, whether or not the host sets `override`: the override waives the host's own published hours only. Anyone else sending the same parameters still sees the event's
sessions as busy. The excluded appointment id is appended to the ETag input
(`excludedAppointmentId` in `lib/scheduling/availabilityGridMarker.ts`) only
when it is set, so every other request keeps its tag. The single-session picker
(`SingleSessionPicker`, used by the webinar move dialog and the class make-up)
and the class pattern scheduler send the event through
`lib/scheduling/use-availability-window.ts`, so their grids carry this
behaviour.

Those two pickers let a host place a session outside the host's own hours, where
the grid has no cell to flag. They send `coHostClosed=1`, and the answer then
also carries each unbroken stretch some co-host has not published, as one entry
with `outsideCoHostHours` and `hostClosed`. The pickers show such a time as
"Outside a co-host's hours" and never let it be picked. For example, a host
publishes 09:00 to noon and the co-host 10:00 to 14:00: 09:00 cannot be picked,
12:30 can (the host waives their own hours) and 13:30 for an hour cannot. The
move's write asks the same question again (`findWindowOutsideCohostHours`), so a
picker left open while the co-host removes hours is refused. The calendar grid
does not send the parameter, and its answer is unchanged.

### A host planning their class again

The weekly pattern form (`ClassPatternScheduler`) in its schedule mode replaces
every saved session of an unsold or draft class, and the allocator's conflict
read leaves the class's own appointment out for that save. The form's preview
asks the grid the same question: it sends `replan=1` with the `classId` when the
class already has sessions, and for the expert who owns the class the route
leaves that appointment out of the busy time exactly as it does for a move. The
lead time is not touched: `replan=1` is not a purpose, so the cells keep the
lead of whatever `purpose` the request names (a move's `purpose=reschedule`
would have painted the 24-hour notice a new plan does not owe). Anyone else
sending it still sees the sessions busy. The calendar view never sends it: a
pick there adds to the saved sessions, so they stay busy to it.

### What the marker does not cover

Two things, both deliberate, and both in the safe direction.

The marker is conservative rather than exact. As of #1697 it is scoped to the
requested window as well as to the expert, because the expert-only
scope turned one booking into a simultaneous full-grid re-demand from every
open calendar for that expert, all serialised on a pool of one. An edit to
a booking in another week now leaves this week's tag alone; an edit inside the
window still recomputes even when the changed cell is not painted. The
availability and co-host arms remain expert-wide, because a weekly row or
a seat can change what any window paints.

Authorization is not in the marker at all, and does not need to be. The route
computes the ETag **after** its permission gates, so a caller who has lost org
admin or expert ownership is refused up there and never reaches the
conditional branch. The gates' own resolved outcome — whether appointment
details are included, and which learner id was accepted — is hashed into the
tag, so the two payload shapes for the same URL cannot collide.

### A defect found while measuring

Both occupancy branches select `payment: { select: { expiresAt: true } }`, but
`isOccupiedByLiveAppointment` reads `p.paymentStatus`, and the public branch
also omits `consultation.bookingSource`. With those fields undefined the
`allPaymentsDead` test can never be true, so the route's expired-hold handling
is currently inert and the grid paints a lapsed hold as busy until the sweep
tidies it. This is a correctness bug, not a performance one, and it is left for
its own change. It means the clock fold described above is, today, defensive
rather than load-bearing — the ETag will change when a hold lapses even though
the current response would not have changed. That is over-invalidation, which
is the harmless direction.

## Indexes

No new index was added, and none was needed. The marker's plan shows every
expert-scoped arm already served by an existing index:
`AppointmentOccurrence_expertProfileId_startsAt_endsAt_idx` for the
denormalized arm, `_AppointmentParticipant_B_index` for both participation
arms, the four `*Plan_expertProfileId_idx` indexes for the plan-ownership
arms, `Payment_expiresAt_paymentStatus_idx` for the clock fold, and the primary
keys for the profile and the event rows. The sequential scans that remain are
on tables of 200 to 1,800 rows, where the planner is right to prefer a scan and
will switch on its own as those tables grow.

One index is worth revisiting later rather than now. Computing the maximum
`updatedAt` for an expert's slots currently reads all of that expert's
rows through the composite above — 73 rows, 0.06 ms, at today's scale. A
`@@index([expertProfileId, updatedAt])` would turn that into a one-row
backward seek. It was not added because `AppointmentOccurrence` is written on every
allocation, and paying a write-path cost for 0.06 ms of read is not a trade
worth making until an expert's slot count is measured in thousands.

## A note on the data

The database this was measured against is seeded, not organic: 1,795
`AppointmentOccurrence` rows, 1,091 appointments, 83 experts, and no `PENDING`
payment with a future `expiresAt` anywhere. Most seeded slot rows also leave
the denormalized `expertProfileId` null, which real allocations never do —
`createAppointments` (`lib/booking/allocation/commit/create-appointments.ts`) sets it on every slot it creates. The absolute
milliseconds are therefore a floor, and the plan shapes are what should be
trusted: the occupancy query's cost is structural (fifteen joins, whole-table
reads, planning heavier than execution) and will grow with the tables, while
the marker's cost is a single indexed probe per input and will not.

## What we did not do

We did not build the `ExpertBusyInterval` read-model table (U8 in the
wave-5 plan) — a denormalized, pre-merged busy-interval projection that the
grid would read instead of recomputing occupancy from appointments. It is
deferred until the measurement says the query, rather than the payload and the
round trips, is the bottleneck under load. Today it plainly is not: the
occupancy query executes in under ten milliseconds and spends more time being
planned than run, while the cost that actually shows up is eight to eighteen
serialized round trips and a 25 KB body, both of which the conditional GET
removes outright. A read model would also introduce a second source of truth
for occupancy that must be kept in step with every booking write, which is
exactly the kind of machinery worth deferring until a load measurement demands
it. Revisit under #874 when capacity work provides one.

## Deprecated & Superseded Approaches

- **Pickers that dropped the co-host flag.** The single-time picker and the class pattern form read only whether a cell was booked, so a time a co-host had not published read "Open".
