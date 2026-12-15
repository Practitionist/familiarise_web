# Booking System

The booking system handles slot allocation and validation for all five event types: consultations, subscriptions, webinars, classes, and trials. It supports three allocation modes (auto, manual, requested) with a three-layer validation pipeline.

```mermaid
graph TD
    subgraph Frontend
        A[useScheduling Hook] --> B[AllocationService API Client]
        C[useCalendarData Hook] --> D[UnifiedCalendar / TimePicker]
    end

    subgraph "API Layer"
        B --> E["POST /api/bookings/{type}/{id}/validate"]
        B --> F["PATCH /api/bookings/{type}/{id}/allocate"]
    end

    subgraph "Validation Pipeline"
        E --> G[Zod Schema Validation]
        F --> G
        G --> H[ScheduleValidationService]
        H --> I["allocate (lib/booking/allocation)"]
    end

    subgraph "Database"
        I --> J[(Prisma / PostgreSQL)]
        H --> J
    end
```

## Core Concepts

- **30-minute atomic slots** -- all scheduling is built on 30-min intervals (48 per day)
- **5 event types** -- consultation (one-time, 1:1), subscription (recurring, 1:1), webinar (one-time, 1:many), class (recurring, 1:many), trial (one-time, 1:1, free)
- **3 allocation modes** -- auto (system finds slots), manual (user selects), requested (consultee pre-selects, consultant approves)
- **3 validation layers** -- Zod schemas (input format) -> ScheduleValidationService (business rules) -> Prisma (DB constraints)
- **Sunday-to-Saturday weeks** -- `ScheduleCalculationService.countWeeks()` is the single source of truth
- **`isTentative` flag** -- marks slots pending payment or reschedule. A lapsed payment hold (30 minutes for a 1:1 checkout) is released by the abandoned-payments sweep, and the backstop sweep releases a slot still unpaid 24 hours after its last write (`TENTATIVE_EXPIRATION_HOURS = 24`) unless one of [its exclusions](./13-cron-jobs-and-background-tasks.md#b-cleanup-tentative-slots) applies; a released slot is `CANCELLED` with `deletedAt` set, never deleted. Users can self-release via `DELETE /api/checkout/pending/[paymentId]`
- **`timezone` + `localStartDay`/`localEndDay` + `localStartMinutes`/`localEndMinutes`** -- source of truth for weekly availability: a local wall-clock window in an IANA zone, projected per date so it follows DST (see `19-dst-and-timezone-posture.md`)
- The canonical scheduling glossary — availability window, bookable interval, appointment occurrence, appointment, engagement, meeting, trial, auth session — lives in [`docs/enterprise/00-foundations/06-scheduling-glossary.md`](../enterprise/00-foundations/06-scheduling-glossary.md), which this document assumes rather than restates.

## Reading the audit trail

Every guarded status transition appends one `BookingStatusHistory` row inside the same transaction as the state change, creation appends one more from the literal `"CREATED"` so a booking that has not moved yet still has a timeline, and the reschedule proposals raised against a booking are kept as `RescheduleRequest` rows. Those two tables together are the booking's audit trail, and the way to read them is `getBookingTimeline` in [`lib/data/booking-history.ts`](../../lib/data/booking-history.ts), which merges both sources into a single newest-first list of status edges, actors and reasons. It resolves the trail through both the nullable `appointmentId`, which the transition helpers now fill from each row's own pre-image, and the polymorphic `entityId` column, which is what still makes the rows visible where no single appointment can be named — a subscription or class owning several live appointments, a trial not yet scheduled, and every row written before #1333. The surface over it is `GET /api/staff/appointments/[appointmentId]/timeline`, which renders on the operator's booking page (`<tree>/appointments/<appointmentId>`) in the staff and admin consoles. Reading it requires ADMIN or STAFF: ADR 20 gives organization roles no per-session drill-in, so the read model's scope parameter accepts only the privileged `all` kind and refuses anything else.

## Source Code Map

### Backend Services (`utils/scheduling-engine/`)

| File                            | Purpose                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ScheduleCalculationService.ts` | Pure math: countWeeks, calculateRequiredSlots, getSlotsPerCall, groupSlotsByDay/Week, progress                                                   |
| `ScheduleValidationService.ts`  | Unified validation: future check, conflict detection, schedule matching, event-specific rules                                                    |
| `intervals.ts`                  | Booking-status math for a bookable interval (available / partially-booked / fully-booked) against `weeklyRowIntervalsInRange`                    |
| `interval-validation.ts`        | Validates a submitted interval against `MAX_DURATION_MINUTES` (12h) and the 30-minute/15-minute increment rules an availability row must satisfy |
| `interval-meta.ts`              | Overlap and metadata helpers shared by availability rows and appointment intervals, keyed off `TimeSlotMeta`                                     |
| `types.ts`                      | Shared types: EventType, AllocationMode, AllocationRequest, ValidationResult, etc.                                                               |

### Allocation module (`lib/booking/allocation/`)

| File or folder                    | Purpose                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| `index.ts`, `allocate.ts`         | The public `allocate` and the mode router                                                       |
| `modes/`                          | `auto.ts`, `manual.ts`, `use-requested.ts`: each owns its lock envelope and write transaction   |
| `commit/`                         | Release tentative rows, create appointments, reconnect enrolled attendees, subscription org cap |
| `search/`                         | `findAvailableSlots` and the day-by-day walk over availability                                  |
| `event-data.ts`, `guards.ts`, ... | Event loading and status moves, in-transaction guards, replay, counts, collaborators, notices   |

See [01-architecture.md](./01-architecture.md) for the call graph and the lock envelope.

### Zod Schemas (`schemas/slotAllocation/`)

| File                   | Purpose                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `validationSchemas.ts` | allocationRequestSchema, validationRequestSchema, eventIdSchema, formatZodError helper |

Auto-allocation itself has no client-side engine: the client submits `isAuto: true` and the server (`utils/scheduling-engine/`, preference scoring in `preferenceScoring.ts`) picks the slots. The client-side allocation code below pre-validates and submits only the manual and requested modes; the old client-side auto-allocator (strategies, scoring, week distribution) was deleted once it stopped serving anything but a test oracle.

### Frontend Hooks (`hooks/scheduling/`)

| File                    | Purpose                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `useScheduling.ts`      | Central hook for the Allocate Slots calendar: manual/requested submission, event-specific blocking, weekly distribution |
| `useCalendarData.ts`    | Calendar data sync: fetch, polling (`availabilityPolling.ts`), server-calculated slot status                            |
| `useInFlightGuard.ts`   | Runs at most one instance of an async action at a time, keyed by string — guards double-click races on join/allocate    |
| `useLazyJoinMeeting.ts` | Lazy-loads and joins a Stream call from a slot/appointment, built on `useInFlightGuard`                                 |

### Frontend Utilities (`lib/scheduling/`)

| File                             | Purpose                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `allocationService.ts`           | API client wrapper for the allocation/validation endpoints                                              |
| `allocationAlgorithms.ts`        | Client-side pre-validation + submission for manual and requested allocation modes only (no auto engine) |
| `allocationMessages.ts`          | Single catalog of user-facing allocation messages, bucketed by the event's scheduling timezone          |
| `availabilityPolling.ts`         | Pure poll-decision logic for the availability heatmap (60s interval; polling, not push, by design)      |
| `calendarUtils.ts`               | Calendar cell status, slot selection validation and session grouping                                    |
| `schedulingTimezone.ts`          | Resolves the scheduling timezone stamped on a Subscription/Class, from the consultant's `User.timezone` |
| `intervalSelectionValidation.ts` | Pure client-side selection rules for the Allocate Slots calendar, unit-testable apart from the hook     |
| `slot-status-tokens.ts`          | Single colour vocabulary for slot availability states, shared by every calendar/grid surface            |
| `slot-picker-focus.ts`           | Where the slot picker should be scrolled/focused when it opens, for every surface that places slots     |
| `time-picker-subject.ts`         | Turns one appointment into what the reschedule page's slot picker needs                                 |
| `manage-timings-subject.ts`      | Turns a consultation/subscription/webinar/class into what the "manage timings" page needs               |

### Frontend Components (`components/scheduling/`)

`UnifiedCalendar.tsx` (wrapped by `SafeUnifiedCalendar.tsx` for lazy-loading and error handling) is the shared week-grid calendar; `TimePicker.tsx` and `SlotStatusLegend.tsx` build on it, and `slot-picker-policy.ts` describes the four surfaces that place slots on a consultant's calendar as data rather than as boolean props.

### API Routes (`app/api/bookings/`)

| Pattern                                     | Method | Purpose                     |
| ------------------------------------------- | ------ | --------------------------- |
| `/api/bookings/consultations/{id}/allocate` | PATCH  | Allocate consultation slots |
| `/api/bookings/consultations/{id}/validate` | POST   | Validate consultation slots |
| `/api/bookings/subscriptions/{id}/allocate` | PATCH  | Allocate subscription slots |
| `/api/bookings/subscriptions/{id}/validate` | POST   | Validate subscription slots |
| `/api/bookings/webinars/{id}/allocate`      | PATCH  | Allocate webinar slots      |
| `/api/bookings/webinars/{id}/validate`      | POST   | Validate webinar slots      |
| `/api/bookings/classes/{id}/allocate`       | PATCH  | Allocate class slots        |
| `/api/bookings/classes/{id}/validate`       | POST   | Validate class slots        |

## Quick Navigation

| I want to...                                                                   | Go to                                                                                                                                                                          |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Get the big-picture lifecycle**                                              | [06-booking-lifecycle.md](./06-booking-lifecycle.md)                                                                                                                           |
| See why the system is built this way                                           | [00-architecture-decisions.md](./00-architecture-decisions.md)                                                                                                                 |
| Understand the system architecture                                             | [01-architecture.md](./01-architecture.md)                                                                                                                                     |
| Learn event type rules and validation                                          | [02-event-types-and-validation.md](./02-event-types-and-validation.md)                                                                                                         |
| Understand slot math and calculations                                          | [03-interval-math-and-calculations.md](./03-interval-math-and-calculations.md)                                                                                                 |
| Look up API endpoints                                                          | [04-api-reference.md](./04-api-reference.md)                                                                                                                                   |
| Debug an error or see recent fixes                                             | [05-troubleshooting-and-changelog.md](./05-troubleshooting-and-changelog.md)                                                                                                   |
| Understand rescheduling                                                        | [07-rescheduling-flow.md](./07-rescheduling-flow.md)                                                                                                                           |
| Understand cancellation                                                        | [08-cancellation-flow.md](./08-cancellation-flow.md)                                                                                                                           |
| Learn about trial sessions                                                     | [09-trials.md](./09-trials.md)                                                                                                                                                 |
| See how checkout connects to booking                                           | [10-checkout-payment-integration.md](./10-checkout-payment-integration.md)                                                                                                     |
| Learn about concurrency and locking                                            | [12-concurrency-and-locking.md](./12-concurrency-and-locking.md)                                                                                                               |
| See all cron jobs and background tasks                                         | [13-cron-jobs-and-background-tasks.md](./13-cron-jobs-and-background-tasks.md)                                                                                                 |
| Set up local dev and run tests                                                 | [14-local-development-and-testing.md](./14-local-development-and-testing.md)                                                                                                   |
| Run the release checklist                                                      | [15-checklist.md](./15-checklist.md)                                                                                                                                           |
| Follow a recurring event end to end                                            | [16-recurring-events-journey.md](./16-recurring-events-journey.md)                                                                                                             |
| Understand org-sponsored bookings                                              | [17-org-funded-checkout.md](./17-org-funded-checkout.md)                                                                                                                       |
| **Check legal status transitions**                                             | [18-state-machines.md](./18-state-machines.md)                                                                                                                                 |
| **Understand the DST stub**                                                    | [19-dst-and-timezone-posture.md](./19-dst-and-timezone-posture.md)                                                                                                             |
| Know what a grid poll costs                                                    | [20-availability-grid-cost.md](./20-availability-grid-cost.md)                                                                                                                 |
| Look up booking table columns and indexes                                      | [21-schema-reference.md](./21-schema-reference.md)                                                                                                                             |
| Know what a late learner pays, is counted for and is refunded                  | [24-late-joiners.md](./24-late-joiners.md)                                                                                                                                     |
| Learn why a Prisma create must not mix `connect` with scalar ids               | [engineering-log-2026-09-18-prisma-create-input-shape.md](./engineering-log-2026-09-18-prisma-create-input-shape.md)                                                           |
| Read the requests/heat-map train's Sentry evidence, PRs and follow-ups         | [engineering-log-2026-09-18-requests-heatmap-train.md](./engineering-log-2026-09-18-requests-heatmap-train.md)                                                                 |
| Read the Muse Spark booking sweep's verdict split, money P0s and follow-ups    | [engineering-log-2026-09-19-muse-spark-sweep.md](./engineering-log-2026-09-19-muse-spark-sweep.md)                                                                             |
| Understand why an approval pay-link now charges GST                            | [../decisions/2026-09-19-pay-link-gst-parity.md](../decisions/2026-09-19-pay-link-gst-parity.md)                                                                               |
| Read the booking v2 direction (multi-week redesign, retention, attendance)     | [../decisions/2026-11-03-booking-v2-direction.md](../decisions/2026-11-03-booking-v2-direction.md)                                                                             |
| Read the train-B decisions (Regular time, plan-end choice, frozen terms)       | [../decisions/2026-11-04-booking-v2-train-b.md](../decisions/2026-11-04-booking-v2-train-b.md)                                                                                 |
| Understand calendar links, the 15-minute reminder and "host is live"           | [../decisions/2026-11-07-attendee-comms.md](../decisions/2026-11-07-attendee-comms.md)                                                                                         |
| Understand the notify-me list for sold-out webinars and classes                | [../decisions/2026-11-07-event-seat-waitlist.md](../decisions/2026-11-07-event-seat-waitlist.md)                                                                               |
| Read the V2A and V2B booking research behind it                                | [research/README.md](./research/README.md)                                                                                                                                     |
| Understand booking mode, the pay-link window, request caps and the grid states | [../enterprise/70-design-decisions/33-booking-mode-pay-link-window-and-request-caps.md](../enterprise/70-design-decisions/33-booking-mode-pay-link-window-and-request-caps.md) |
| Understand the payment system                                                  | [../finance/00-overview/01-money-map.md](../finance/00-overview/01-money-map.md)                                                                                               |
| Check the database schema                                                      | [../../prisma/schema.prisma](../../prisma/schema.prisma)                                                                                                                       |

## Recommended Reading Order

For new developers, read in this order:

1. **[06-booking-lifecycle.md](./06-booking-lifecycle.md)** -- End-to-end overview of how bookings flow from browse to completion
2. **[02-event-types-and-validation.md](./02-event-types-and-validation.md)** -- The 5 event types and their rules
3. **[01-architecture.md](./01-architecture.md)** -- Service layer, data model, data flows
4. **[03-interval-math-and-calculations.md](./03-interval-math-and-calculations.md)** -- How 30-minute slot math works
5. **[04-api-reference.md](./04-api-reference.md)** -- API endpoints and schemas
6. **[10-checkout-payment-integration.md](./10-checkout-payment-integration.md)** -- How bookings connect to payments
7. **[12-concurrency-and-locking.md](./12-concurrency-and-locking.md)** -- Race condition prevention
8. **[13-cron-jobs-and-background-tasks.md](./13-cron-jobs-and-background-tasks.md)** -- Background lifecycle management
9. **[14-local-development-and-testing.md](./14-local-development-and-testing.md)** -- Set up your dev environment and run tests

Then reference these as needed:

- [07-rescheduling-flow.md](./07-rescheduling-flow.md), [08-cancellation-flow.md](./08-cancellation-flow.md) -- Modify existing bookings
- [09-trials.md](./09-trials.md) -- Trial session specifics
- [05-troubleshooting-and-changelog.md](./05-troubleshooting-and-changelog.md) -- Debug errors

## Related Documentation

- **Payments**: [../finance/README.md](../finance/README.md) -- Payment architecture, checkout flows, refunds, payouts
- **Notifications**: [../notifications/README.md](../notifications/README.md) -- Novu workflows triggered by booking events
- **Agent-run booking QA suite**: `prompts/booking-qa/` -- exhaustive QA prompts for every booking journey (consultations, subscriptions, webinars, classes, trials, money, concurrency, time zones, dashboards, sweeps, copy and accessibility), run with the Chrome DevTools and Supabase MCPs; start at its `README.md`
- **Booking-specific Claude Code skills**: `.claude/skills/booking/` -- doctrine and workflow skills for agents working in this subsystem
- **Distributed Locking**: [../upstash/redis/locking/00_README.md](../upstash/redis/locking/00_README.md) -- Redis locking deep dive
- **Cron Setup**: [../guides/cron-setup.md](../guides/cron-setup.md) -- Deployment-specific cron configuration
