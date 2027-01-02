# API Reference

## Endpoints Overview

| Event Type   | Validate (POST)                             | Allocate (PATCH)                            |
| ------------ | ------------------------------------------- | ------------------------------------------- |
| Consultation | `/api/bookings/consultations/{id}/validate` | `/api/bookings/consultations/{id}/allocate` |
| Mentorship   | `/api/bookings/mentorships/{id}/validate`   | `/api/bookings/mentorships/{id}/allocate`   |
| Webinar      | `/api/bookings/webinars/{id}/validate`      | `/api/bookings/webinars/{id}/allocate`      |
| Class        | `/api/bookings/classes/{id}/validate`       | `/api/bookings/classes/{id}/allocate`       |

All endpoints require session-based authentication. The `{id}` parameter accepts UUID or CUID format.

---

## Slot Endpoint Authentication

All `/api/scheduling/` endpoints are covered by `AUTHENTICATED_API_PREFIXES` in middleware, meaning they require a valid session cookie. Two sub-paths are exempted as public:

| Path                                            | Auth Required | Notes                                                                   |
| ----------------------------------------------- | ------------- | ----------------------------------------------------------------------- |
| `/api/scheduling/availability/`                 | No            | Public -- read-only rows (see below); the zone conversion checks itself |
| `/api/scheduling/availability-with-allocation/` | No            | Public -- includes allocation data for calendar display                 |
| `/api/scheduling/appointments` (GET)            | Yes           | Non-privileged users are filtered to their own profile only             |
| `/api/scheduling/appointments` (POST)           | Yes           | Admin/staff only                                                        |
| `/api/scheduling/appointments/[id]` (GET)       | Yes           | Requires participant check (expert or learner on the appointment)       |

The public `/api/scheduling/availability/` prefix serves three reads and one write. `GET weekly?expertProfileId=` lists an expert's weekly rows (the account page's zone prompt), and `GET weekly/[id]` and `GET custom/[id]` return one row (checkout's picked window). `POST weekly/zone` converts the caller's weekly rows to their profile zone and checks the session itself. No route here creates or deletes a row, and only the zone conversion rewrites existing ones: an expert edits their hours through the Availability page's whole-schedule save, `PUT /api/user/experts/[id]` with `availability`, which carries the stale-copy digest (409 `AVAILABILITY_CHANGED`), the schedule-type compare-and-set and the preview of bookings left outside. Any other verb on these routes gets the framework's 405, and `/api/scheduling/availability/custom` without an id is not a route, so it gets the API's JSON 404.

**No `PATCH`, `PUT` or `DELETE`** on the `[id]` route: slots change only through the allocator (`lib/booking/allocation`), which carries the locks, the revalidation and the GiST backstop.

### Status Filters

The `/api/scheduling/appointments` GET endpoint supports status filtering. The accepted status values depend on the event type:

| Event Type                | Status Enum         | Valid Values                                      |
| ------------------------- | ------------------- | ------------------------------------------------- |
| Consultation / Mentorship | `AppointmentStatus` | PENDING, APPROVED, APPROVED_PENDING_PAYMENT, etc. |
| Webinar / Class           | Event status        | SCHEDULED, COMPLETED, CANCELLED                   |

---

## Validate Endpoints

**Method**: `POST /api/bookings/{type}/{id}/validate`

Pre-flight check before allocation. Returns which slots have conflicts, which are outside availability, and which are valid.

```mermaid
sequenceDiagram
    participant Client
    participant API as POST /validate
    participant Zod
    participant VS as ScheduleValidationService
    participant DB

    Client->>API: {slots: ["2025-01-15T10:00:00Z", "2025-01-15T10:30:00Z"]}
    API->>Zod: validationRequestSchema.parse(body)
    Zod-->>API: Validated slots
    API->>DB: Fetch event + expert
    API->>VS: Check conflicts, availability, schedule
    VS->>DB: Query existing appointments
    VS-->>API: Conflict results
    API-->>Client: {data: {conflicts, outsideAvailability, validSlots}}
```

### Request

```json
{
  "slots": ["2025-01-15T10:00:00Z", "2025-01-15T10:30:00Z"]
}
```

Slots must be ISO 8601 datetime strings. Array must have at least 1 element.

### Response (200)

```json
{
  "data": {
    "conflicts": [
      {
        "slot": "2025-01-15T10:00:00Z",
        "existingAppointment": {
          "type": "CONSULTATION",
          "with": "John Doe",
          "time": "10:00 AM - 10:30 AM"
        }
      }
    ],
    "outsideAvailability": [{ "slot": "2025-01-15T14:00:00Z" }],
    "validSlots": ["2025-01-15T10:30:00Z"]
  }
}
```

### Mentorship/Class Extensions

Mentorship and class validate endpoints return additional fields:

```json
{
  "data": {
    "conflicts": [],
    "outsideAvailability": [],
    "validSlots": ["..."],
    "weeklyDistribution": {
      "2025-01-12": 2,
      "2025-01-19": 1
    },
    "totalScheduled": 3,
    "totalRequired": 10
  }
}
```

---

## Allocate Endpoints

**Method**: `PATCH /api/bookings/{type}/{id}/allocate`

Places or replaces an event's sessions on its one booking row. Three allocation modes:

```mermaid
sequenceDiagram
    participant Client
    participant API as PATCH /allocate
    participant Zod
    participant SA as allocate (lib/booking/allocation)

    alt Auto mode
        Client->>API: {isAuto: true}
        API->>Zod: allocationRequestSchema.parse(body)
        API->>SA: allocate({mode: "auto", eventType, eventId})
        SA-->>API: {success: true, appointments: [...]}
    else Manual mode
        Client->>API: {isAuto: false, slots: ["..."]}
        API->>Zod: allocationRequestSchema.parse(body)
        API->>SA: allocate({mode: "manual", eventType, eventId, slots})
        SA-->>API: {success: true, appointments: [...]}
    else Requested mode
        Client->>API: {isAuto: false, useRequestedSlots: true}
        API->>Zod: allocationRequestSchema.parse(body)
        API->>SA: allocate({mode: "requested", eventType, eventId})
        SA-->>API: {success: true, appointments: [...]}
    end

    API-->>Client: {data: appointments, warnings?}
```

### Auto Mode Request

```json
{ "isAuto": true }
```

System finds the first available slots automatically. For consultations/webinars: first consecutive block. For mentorships/classes: distributed across weeks.

### Manual Mode Request

```json
{
  "isAuto": false,
  "slots": ["2025-01-15T10:00:00Z", "2025-01-15T10:30:00Z"]
}
```

Slot count must be an exact multiple of `slotsPerSession`. Duplicates are rejected.

### A save on an event that already has sessions

The body does not say whether a save adds or re-plans; the server decides from stored state (`resolveAllocationModeAndPastSlots` in `lib/booking/allocation/counts.ts`).

| Event                                            | The save                                                            | Result                                                                                                                                                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any, with a released session awaiting a new time | Exactly the released sessions                                       | The release is replaced; every other session stays.                                                                                                                                                                                                 |
| Mentorship holding a confirmed session           | The open plan week's batch                                          | Adds.                                                                                                                                                                                                                                               |
| Class holding K of its T sessions, no live seat  | `isAuto: true`                                                      | Adds the missing T − K; 200 with `noChange: true` when none is missing or none fits.                                                                                                                                                                |
|                                                  | `slots` for at most T − K sessions                                  | Adds; fewer than T − K needs `allowPartial: true` (400 `SLOT_SHORTAGE` otherwise).                                                                                                                                                                  |
|                                                  | `slots` for the whole plan (T, less delivered or imminent sessions) | Re-plans on the same booking row.                                                                                                                                                                                                                   |
|                                                  | `slots` for any other count                                         | 400 `VALIDATION_ERROR`, naming both counts.                                                                                                                                                                                                         |
| Class or webinar with a live seat                | Anything, `topUp: true` included                                    | 409 `USE_RETIME`; see `add-sessions`. One exception: `isAuto: true` on a class whose sessions are all placed answers 200 with `noChange: true` and writes nothing. A sold class short of its plan is refused even when auto-schedule finds no room. |

`topUp: true` forces the add. It is needed only to append beyond the plan's total; it is honoured for the expert and staff, as `allowPartial` and `override` are. `weeklyPattern` (`[{ weekday, startMinutes }]`, 0 = Sunday) is kept as the days a class promises.

A repeated `Idempotency-Key` replays the latest batch: a first plan, a later plan week, an add or a re-plan. An older batch is not replayed. The screens change the key after every known answer (a save or a 4xx) and keep it after a lost one or a 5xx.

A re-plan never changes the booking's id: the `Appointment` row is kept and only its replaceable sessions are replaced.

### Requested Mode Request

```json
{
  "isAuto": false,
  "useRequestedSlots": true
}
```

Approves pre-created appointments from a learner's request. Verifies appointments exist and clears `isTentative` flags.

### Response (200)

```json
{
  "data": [
    {
      "id": "appointment-id",
      "appointmentType": "CONSULTATION",
      "appointmentOccurrences": [
        {
          "id": "slot-id",
          "startsAt": "2025-01-15T10:00:00.000Z",
          "endsAt": "2025-01-15T10:30:00.000Z",
          "isTentative": false
        }
      ]
    }
  ],
  "warnings": []
}
```

---

## Lifecycle Endpoints (#1846)

The endpoints in this section end, restore or remove a booking or an offering, and they were added or changed by #1846. The writers among them take the booking's appointment lock or the offering's checkout lock before their transaction, and they answer a held lock with the structured 423 `APPOINTMENT_BUSY` or 409 `EVENT_CHECKOUT_BUSY` and an unreachable Redis with a 503, never with a 500.

### Abandon an unpaid booking

**Method**: `POST /api/bookings/[bookingId]/abandon`

This is the one door a buyer uses to walk away from a booking they have not paid for (#1527 decision 11). The `bookingId` is the Appointment id. A consultation, mentorship or trial ends `CANCELLED`, and a webinar or class seat hold releases only the caller's own `HELD` seat. The caller's `PENDING` payment expires by compare-and-swap, its referral credits and organisation engagement are given back, and the gateway order is cancelled after the transaction commits. The dispatch lives in `lib/booking/abandon.ts`, and [06-booking-lifecycle.md](./06-booking-lifecycle.md) describes each arm.

A successful call answers 200 with the body below.

```json
{
  "abandoned": true,
  "kind": "consultation",
  "paymentsExpired": 1,
  "slotsReleased": 2
}
```

The refusals carry a `code` next to the `error` text, as the following table shows.

| Status | Code              | Meaning                                                                                                                                                     |
| ------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 404    | `NOT_FOUND`       | No booking with this id exists, or it is not the caller's; the two answers are the same so the door reveals nothing about other people's bookings.          |
| 409    | `NOT_ABANDONABLE` | The booking has already moved on (confirmed, cancelled or expired).                                                                                         |
| 409    | `ALREADY_PAID`    | A payment on the booking has been captured, including one that committed while the door was running, so the buyer must use Cancel, which quotes the refund. |

### Withdraw a reschedule proposal

**Method**: `POST /api/appointments/[appointmentId]/reschedule/withdraw`

The initiator of an open proposal may take it back, and so may anyone acting for the same side when an organisation actor opened the move: the learner for a sponsor admin's move, the plan's expert for a host-organisation operator's. A move the side's own party opened is theirs alone. `rescheduleWithdrawAuthority` (`lib/booking/reschedule-withdraw.ts`) decides it for this route and for the booking detail read, which stamps `viewerMayWithdraw` on the open proposal so the card can offer "Keep my time". The withdrawal restores the released slots and the request's origin status through `lib/booking/reschedule-restore.ts`. If the original time was booked while the proposal was open, the restore meets the overlap constraint (SQLSTATE 23P01), the transaction rolls back, and the route answers 409 with the code `ORIGINAL_TIME_TAKEN`. The proposal then stays open, and agreeing a new time is the way forward. A proposal the other party answered first answers 409 `PROPOSAL_NOT_OPEN`, and a caller with no open proposal of their own on the booking gets 404. The initiator must still act for the side they opened it from (`actsForRescheduleSide` in `lib/booking/reschedule-side.ts`, the same side check the respond route applies): an expert or host-organisation operator who has since lost the booking, or a paying-organisation admin who has left, gets 403 `NO_LONGER_A_PARTY`.

### Delete an offering

**Methods**: `DELETE /api/plans/consultations/[consultationPlanId]`, `DELETE /api/plans/mentorships/[mentorshipPlanId]`, `DELETE /api/bookings/webinars/[webinarId]` and `DELETE /api/bookings/classes/[classId]`

Each route deletes an offering only while nothing has ever touched it (#1527 decision 6). The route checks ownership before it takes any lock, so a stranger cannot hold buyers' checkout busy; a plan route answers 403 for someone else's plan, and a webinar or class route answers 404 for someone else's instance. It then runs one Serializable transaction under the offering's `event-checkout:` lock through `deleteUntouchedOffering` in `lib/booking/offering-delete.ts`, with the no-history guard from `lib/offerings/delete-guard.ts` inside the `deleteMany` WHERE. That lock is the key checkout takes for a mentorship plan, webinar or class; consultation checkout locks its slot atoms instead, so for a consultation plan the Serializable transaction and the in-WHERE guard carry the race on their own. The guard counts a payment of any status and any learner seat ever held, and a mentorship plan also counts its trials. A delete that matches zero rows answers 409 with the code `OFFERING_IN_USE`, and the offering should be archived instead.

The Offerings card and the server share this one rule. The guard fragments live in `lib/offerings/delete-guard.ts`; the DELETE routes put them inside their `deleteMany` WHERE, and the card's `canDelete` (`lib/data/offering-stats.ts`) queries with them. Any history means Archive instead of Delete: a booking, a payment of any status, a learner seat ever held, or, for a mentorship plan, a trial. A webinar or class plan is deletable from the card only while none of its instances has history. A consultation plan has no checkout lock key, because checkout locks its slot atoms instead, so for that kind the Serializable transaction and the in-WHERE guard carry the race on their own.

The two `DELETE /api/bookings/{webinars,classes}/crud-with-plan/[id]` routes were removed in #1846, because they had no callers and no guard. The `crud-with-plan` collection routes keep their `POST` and `PATCH` handlers.

### Preview a trial cancellation

**Method**: `GET /api/trials/[trialId]/cancel/preview`

This route returns what cancelling the trial right now would pay back, and it never writes. It asks the same rule as trial DELETE (`resolveTrialCancelActor`: the learner, the expert, or a catalog manager of the organisation that owns the plan), so it answers 404 wherever the cancel would. The response is `{ "paid": false }` when there is nothing to refund, and otherwise it is `{ "paid": true, ... }` with the quote in the appointment cancel preview's shape (`paymentId`, `refundPct`, `estimatedRefundPaise`, `refundablePaise`, `currency`, `fundingRail`, `hoursUntilNextSession` and `prorated`) plus `grossPaise`, the amount paid, for the dialog's breakdown line. The response is sent with `Cache-Control: no-store`.

### Cancel a trial

**Method**: `DELETE /api/trials/[trialId]`

The optional JSON body carries `confirmedRefundPaise`, which is the `estimatedRefundPaise` the caller saw in the preview, and `expectedPaid`, which is `true` when the dialog showed the preview's paid quote. The learner's dialog for a trial awaiting payment sends `{ confirmedRefundPaise: 0, expectedPaid: false }`; the expert's dialog on an unpaid trial sends an empty body, which a trial paid since then refuses with `REFUND_QUOTE_REQUIRED`. Both fields are parsed by `TrialCancelBodySchema` in `schemas/trials.ts`, and the clients build the body with `trialCancelRequest`. An empty body confirms nothing; any other body that fails the schema answers 400 `VALIDATION_FAILED` with the issues. When the trial has an appointment, the route re-quotes the refund under that appointment's lock; a trial with no appointment yet has no lock, and its status compare-and-swap alone decides. Either way it cancels the trial and tombstones any session in one transaction, and then refunds exactly the confirmed quote. A free or unpaid trial needs no body. It answers 200 with `{ data: { id, status }, refund? }`. The refusals specific to a paid trial are listed in the following table, and each carries the current `quote` so the dialog can show it and ask again.

| Status | Code                    | Meaning                                                                                                            |
| ------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 409    | `REFUND_QUOTE_REQUIRED` | The trial is paid and the body carried no valid `confirmedRefundPaise`.                                            |
| 409    | `REFUND_QUOTE_CHANGED`  | The confirmed amount no longer matches the refund quoted under the lock.                                           |
| 409    | `REFUND_QUOTE_CHANGED`  | The body said `expectedPaid: false` but the trial is now paid; the message reads "Your payment just went through". |

The compare-and-swap narrows to the status the caller read, so a trial accepted or paid since that read answers 409 `ILLEGAL_TRANSITION` instead of being cancelled on a stale view.

`PATCH /api/trials/[trialId]` with `status: "CANCELLED"` no longer cancels a paid trial. It answers 409 `REFUND_QUOTE_REQUIRED` with the quote and points the caller at the cancel dialog, and its compare-and-swap carries `paymentId: null`, so a capture that commits first also turns the cancel into a 409.

---

## Calendar Endpoint

`GET /api/calendar/[appointmentId]?u=<userId>&t=<token>` serves one attendee's `.ics` for a booking, and it is the only booking endpoint that takes no session. The link comes from `calendarLinks` (`lib/appointments/calendar-links.ts`), which the booked email and the checkout success page render beside a Google Calendar template URL. The token is an HMAC over the appointment id and the user id with the purpose label `calendar-ics`, signed with the shared link secret (`signToken` in `lib/newsletter/tokens.ts`).

| Case                                                                                               | Answer                                                |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| The token verifies and the user holds a paid seat with a session ahead                             | 200 `text/calendar`, every upcoming confirmed session |
| A bad token, a missing or deleted booking, a seat that is no longer paid, or a fully refunded seat | 404 `Not found`, the same body for every case         |
| More than 30 requests a minute from one IP (`calendarLimiter`)                                     | 429 with `Retry-After`                                |

Every answer carries `Cache-Control: private, no-store`. A paid seat is a `LEARNER` participant row that `paidParticipant(userId)` admits (`calendarSeatWhere`, which the checkout success page also checks before it offers the links), the same predicate the group-event room uses. A full refund leaves the payment `SUCCEEDED`, so the route also loads the seat's own payment and refuses it when `isFullyRefundedPurchase` (`lib/payments/utils/refund-balance.ts`) counts pending and completed refunds covering it; a partial refund and a free seat keep the file. Both checks live in `holdsCalendarSeat` (`lib/appointments/calendar-links.ts`), which the checkout success page calls too, so a refunded or cancelled seat stops serving the file at once and the two can never disagree. The file carries the title, each session's start and end in UTC, and the dashboard link (`/dashboard/go/auto/appointments/<id>`), never the video link and never another person's details. The route reads the client IP that middleware stamps, which the `/api/(.*)` matcher covers.

---

## Offering Editor Reads

`GET /api/plans/webinars/{id}/editor` and `GET /api/plans/classes/{id}/editor` return the same plan detail as the public plan GET, for the offering editor only. The caller must be signed in and be the plan's owner or an ACCEPTED co-host; anyone else, like a missing plan, gets 404. Every answer carries `Cache-Control: private, no-store`, while the public GET keeps its shared cache (`s-maxage=60, stale-while-revalidate=300`), so the editor never starts a save from a copy up to six minutes old.

---

## Notify-me Endpoint

`POST /api/scheduling/event-waitlist` joins and `DELETE /api/scheduling/event-waitlist` leaves the notify-me list of a sold-out webinar or class (`app/api/scheduling/event-waitlist/route.ts`). Both take the body `{ "kind": "WEBINAR" | "CLASS", "eventId": "<id>" }`. `GET /api/scheduling/event-waitlist` lists the caller's own open rows for the learner's alerts list; the plan pages still read the viewer's state on the server. The middleware already requires a session for everything under `/api/scheduling/`, `POST` and `DELETE` are limited per user by `eventMutationLimiter`, `GET` carries no limiter, because it is a small read: the event-waitlist list holds at most five open rows per learner (`EVENT_WAITLIST_USER_CAP`), and the backup-interest list it mirrors holds at most three (`BACKUP_INTEREST_CAP`), and every answer carries `Cache-Control: no-store`.

`GET` answers 200 with `{ data: Alert[] }`, oldest row first, validated by `EventWaitlistListResponseSchema` (`schemas/interest.ts`). Each alert carries `kind`, `eventId`, `planId`, `planTitle`, `nextSessionAt` (ISO, or null when no live session is left), `status` (`WAITING` or `NOTIFIED`), `notifiedAt` (ISO or null), `checkoutHref` (the same link the notice carries) and `seatAvailable` (whether checkout would sell a seat right now: the event is on sale and at least one seat is free, so it turns false again if another buyer takes the reopened seat; a row stays open, showing `seatAvailable: false`, while its event is not on sale but has not ended, for example an archived plan or a running class past its late-join cut-off; the stale-request sweep expires it only once the event is completed or cancelled, its appointment is deleted, or no live session is left) and `notForYou` (why that free seat is not for the caller, for example "This seat is only for members of Acme.", else null). For example, Priya waiting on Hannah's webinar after a notice gets `{ "kind": "WEBINAR", "eventId": "web-1", "planId": "plan-1", "planTitle": "Deep work", "nextSessionAt": "2026-11-12T04:30:00.000Z", "status": "NOTIFIED", "notifiedAt": "2026-11-10T06:00:00.000Z", "checkoutHref": "/checkout/plans/webinar/plan-1?eventId=web-1", "seatAvailable": true, "notForYou": null }`.

| Case                                                                       | Answer                                                                         |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Join succeeds, or the caller is already on the list                        | 200 `{ data: { status } }`                                                     |
| Leave                                                                      | 200 `{ left: true }`, or `{ left: false }` when no open row                    |
| Missing event or a plan the caller may not view                            | 404 `EVENT_NOT_FOUND`, the same answer for both                                |
| Event cancelled, past or archived                                          | 409 `EVENT_CLOSED`; a class past its enrolment cut-off, 409 `ENROLMENT_CLOSED` |
| The caller is the host or an accepted co-host                              | Refused like checkout (`assertNotSelfBooking`)                                 |
| The host turned the waitlist off                                           | 409 `WAITLIST_DISABLED`                                                        |
| Seats are still available                                                  | 409 `EVENT_NOT_FULL`                                                           |
| The caller already holds a seat, or may not buy one again                  | The existing seat refusals (`alreadyHeldSeatError`, `assertSeatRemintable`)    |
| The list holds `min(waitlistMax ?? 200, 200)` open rows                    | 409 `WAITLIST_FULL`                                                            |
| The caller is already waiting on five sessions (`EVENT_WAITLIST_USER_CAP`) | 409 `EVENT_WAITLIST_CAP`                                                       |

The checks run in that order, and nothing here reserves a seat. See [the event seat waitlist decision](../decisions/2026-11-07-event-seat-waitlist.md).

---

## Scheduling-Surface Endpoints

These routes carry the scheduling surfaces' refusals: the plan publish gate, plan checkout, class creation, the class series move, and the trial and reschedule holds. Each carries a `code` next to its `error` text and is a state the caller can act on, not a fault.

| Route                                                                                         | Status and code                                                                                                                                       | When                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /api/plans/mentorships/[mentorshipPlanId]`                                               | 422 `PLAN_NOT_FEASIBLE`                                                                                                                               | The feasibility gate runs only when the cadence (sessions a week or session length) changes, or the plan is being published for the first time, and no week of the expert's published hours can hold the cadence. A published plan saved unchanged runs neither this gate nor the pack price floor (`assertMentorshipPlanFloor` runs only when the price or terms change). A draft saves with the same reasons as `feasibilityWarnings`. |
| `POST /api/plans/consultations`, `PUT /api/plans/consultations/[consultationPlanId]`          | 200/201 with `feasibilityWarnings`                                                                                                                    | A consultation the save leaves published is checked against the expert's open hours over the next four weeks. When no window holds one whole session, the plan is saved with one `SESSION_LONGER_THAN_WINDOWS` warning, which the editor's save toast shows. It never refuses, because hours change later. A draft is not checked.                                                                                                       |
| `PUT /api/user/experts/[id]` (with `availability`, and its `?preview=availability`)           | 409 `AVAILABILITY_CHANGED`                                                                                                                            | The stored schedule no longer matches the digest the page loaded (schedule type, profile zone, weekly and custom rows): another tab, device or conversion changed the hours. Nothing is written; the page loads the latest hours and asks for the changes again. A save without `availability` (the Profile page) never reads or writes hours.                                                                                           |
| `POST /api/scheduling/availability/weekly/zone`                                               | 409 `ZONE_NOT_PROFILE_ZONE`                                                                                                                           | The target is not the saved profile zone, checked before the transaction and again inside it, so a profile-zone save in between refuses it.                                                                                                                                                                                                                                                                                              |
| `GET /api/plans/mentorships/[mentorshipPlanId]/feasibility`                                   | 404                                                                                                                                                   | The plan does not exist, or its caller may not open it (`canViewPlanDetail`, the by-id read's rule): a draft, an archived plan or an unverified expert's plan for anyone but its expert, an organisation-only plan for anyone but its active members.                                                                                                                                                                                    |
| `GET /api/plans/mentorships/[mentorshipPlanId]/feasibility`                                   | 200 with `alreadyHeld`                                                                                                                                | The viewer paid for this plan and it still has sessions to schedule: checkout's own refusal (409 `MENTORSHIP_ALREADY_ACTIVE`), shown with Pay off. Null otherwise, for an unpaid hold too. The viewer's own live plans of this offering never count against them in `fits`. A plan id that is not an id answers 400.                                                                                                                     |
| `GET /api/plans/mentorships/[mentorshipPlanId]/feasibility`                                   | 200 with `fits`, `needed`, `weeks`, `nextStartsAt`, `noFreeTime`                                                                                      | Of the first `weeks` plan weeks' `needed` sessions, `fits` can get a time. `nextStartsAt` is the later start the plan gets, and the counts are from it.                                                                                                                                                                                                                                                                                  |
| `POST /api/checkout` (a mentorship plan)                                                      | 409 `EXPERT_NO_FREE_TIME`; `PLAN_TERMS_CHANGED`; `PLAN_START_MOVED` with `nextStartsAt`, `zone`; or `ROOM_UNCONFIRMED` with `fits`, `needed`, `weeks` | No start has free time; the plan is not what the sent `planTermsShown` say, or changed since this key's order; the first week asked for has none, or the renewed plan ends later (`afterRenewedPlan: true`), so send `nextStartsAt`; or `needed - fits` is over the sent `acceptedUnplacedSessions`.                                                                                                                                     |
| `POST /api/checkout` (a mentorship plan)                                                      | 409 `PLAN_CLIENTS_FULL`                                                                                                                               | As many other people as the expert's plan client limit already hold one of their plans. A buyer who holds one is never refused.                                                                                                                                                                                                                                                                                                          |
| `GET /api/user/experts/[id]/plan-clients`                                                     | 403                                                                                                                                                   | The caller is not the profile's owner; the count and the limit are private.                                                                                                                                                                                                                                                                                                                                                              |
| `GET /api/experts/[expertProfileId]/plan-client`                                              | 401                                                                                                                                                   | No signed-in viewer. The answer is only the viewer's own `holdsPlan`, never the limit or count.                                                                                                                                                                                                                                                                                                                                          |
| `POST /api/bookings/classes/crud-with-plan`                                                   | 400 `EVENT_TIME_INVALID`                                                                                                                              | A start that is off the UTC half-hour grid, less than an hour ahead, or unable to place every session. Nothing is written.                                                                                                                                                                                                                                                                                                               |
| `POST /api/bookings/{webinars,classes}/crud-with-plan` with `organizationId`                  | 403; 409 `NOT_ACTIVE_ORG_EXPERT`, `HOST_OUTSIDE_HOURS`                                                                                                | An organisation's create: the caller does not hold `catalog.manage` on an active hosting organisation; the named expert is not its active expert; a session falls outside the expert's published hours.                                                                                                                                                                                                                                  |
| `POST /api/appointments/[appointmentId]/retime` and `…/retime-series`                         | 409 `MOVE_LIMIT_REACHED`                                                                                                                              | The webinar or class series was already moved twice while a learner held a confirmed seat.                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/appointments/[appointmentId]/retime-series`                                        | 409 `RETIME_NOT_ALLOWED`                                                                                                                              | The class is no longer published, or its movable sessions (live, confirmed, at least 24 hours away) differ from the ones the move planned against, or the count of new starts does not match.                                                                                                                                                                                                                                            |
| the same route                                                                                | 400 `EVENT_TIME_INVALID`                                                                                                                              | A new start is off the grid or less than 24 hours ahead, two new times overlap, or a zone day would hold more than two sessions of the class.                                                                                                                                                                                                                                                                                            |
| the same route                                                                                | 409 `SCHEDULE_CONFLICT`; the lock's own code                                                                                                          | The host's or a co-host's calendar is taken at a new time; or another writer holds the event checkout, the appointment or the host slot batch (`EVENT_CHECKOUT_BUSY` 409, `APPOINTMENT_BUSY` 423, or a 503 lock-unavailable code).                                                                                                                                                                                                       |
| the same route, and the webinar `retime` and class `make-up` routes                           | 409 `COHOST_OUTSIDE_HOURS`                                                                                                                            | A new time is outside an accepted co-host's published hours as they stand at the write. The sentence names the co-host and the time in the caller's zone. No role and no flag overrides it, staff included. Nothing is written and nobody is told.                                                                                                                                                                                       |
| `POST /api/appointments/[appointmentId]/move-sessions`                                        | 409 `RETIME_NOT_ALLOWED`                                                                                                                              | The class is not published, or a listed session is not one of its upcoming confirmed sessions, is under 24 hours away, is a make-up, or was already moved once by this door.                                                                                                                                                                                                                                                             |
| `POST /api/appointments/[appointmentId]/add-sessions`                                         | 409 `CLASS_DATES_FULL`, `CLASS_DATES_NOT_ALLOWED`, `NOT_ACTIVE_ORG_EXPERT`                                                                            | Too few sold sessions are undated; the class is not on; its expert left the organisation                                                                                                                                                                                                                                                                                                                                                 |
| the same route                                                                                | 409 `USE_TIMINGS`                                                                                                                                     | The class has no learner seat; its times change with "Set times".                                                                                                                                                                                                                                                                                                                                                                        |
| the same route                                                                                | 400 `EVENT_TIME_INVALID`                                                                                                                              | A new start is off the grid, under 24 hours ahead or the session's current time, two new times overlap, a session is listed twice, or a zone day would hold more than two sessions.                                                                                                                                                                                                                                                      |
| the same route                                                                                | 409 `COHOST_OUTSIDE_HOURS` or `SCHEDULE_CONFLICT`                                                                                                     | A co-host has not published a new time, or the host or a co-host is busy then. The sentence names who and when. Nothing moves.                                                                                                                                                                                                                                                                                                           |
| `POST /api/appointments/[appointmentId]/extra-sessions`                                       | 409 `EXTRA_SESSION_NOT_ALLOWED`                                                                                                                       | The class is not published or the plan is not approved or completed, no learner holds a confirmed seat, or the plan's payment is disputed, lost or fully refunded.                                                                                                                                                                                                                                                                       |
| `POST /api/appointments/[appointmentId]/extra-sessions`                                       | 409 `EXTRA_SESSIONS_USED_UP`                                                                                                                          | The class or plan has had one extra for every four sold sessions, rounded up.                                                                                                                                                                                                                                                                                                                                                            |
| `POST …/extra-sessions/[extraId]/move`                                                        | 409 `RETIME_NOT_ALLOWED`                                                                                                                              | The extra starts within 24 hours, was cancelled or is over, or is not part of this class or plan.                                                                                                                                                                                                                                                                                                                                        |
| `POST …/extra-sessions/[extraId]/cancel`                                                      | 409 `SESSION_NOT_CANCELLABLE`                                                                                                                         | The extra has started, or is not part of this class or plan.                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/appointments/[appointmentId]/end-early`                                            | 409 `CLASS_END_NOT_ALLOWED`                                                                                                                           | No session was held yet, one is running or not decided, every session was held, or the class is not running.                                                                                                                                                                                                                                                                                                                             |
| the same route                                                                                | 409 `CLASS_END_QUOTE_CHANGED`                                                                                                                         | The refund differs from the `expectedRefundPaise` the host was shown. Nothing changes.                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/appointments/[appointmentId]/occurrences/[occurrenceId]/give-up`                   | 409 `MOVED_SHARE_UNAVAILABLE`                                                                                                                         | The session was not moved after this learner bought, has started, is not on their seat, was already refunded another way, or the seat was free.                                                                                                                                                                                                                                                                                          |
| the same route                                                                                | 409 `MOVED_SHARE_CHANGED`                                                                                                                             | The amount differs from the one the dialog showed. Nothing is refunded.                                                                                                                                                                                                                                                                                                                                                                  |
| `POST /api/appointments/[appointmentId]/reschedule`                                           | 409 `PAY_LINK_LIVE`                                                                                                                                   | The booking holds a `PENDING` payment that has not passed its `expiresAt`.                                                                                                                                                                                                                                                                                                                                                               |
| the same route                                                                                | 403 `TRIAL_PARTY_ONLY`                                                                                                                                | The caller is neither the trial's expert nor its learner.                                                                                                                                                                                                                                                                                                                                                                                |
| `PATCH /api/bookings/webinars/{id}/allocate` and `PATCH /api/bookings/classes/{id}/allocate`  | 409 `EVENT_CHECKOUT_BUSY`                                                                                                                             | A seat checkout holds the webinar or class while the allocator takes the event checkout lock; retry in a moment. The allocate body names the code `errorCode`.                                                                                                                                                                                                                                                                           |
| `POST /api/scheduling/request-for-approval`                                                   | 400 `OUTSIDE_AVAILABILITY`                                                                                                                            | A requested time is outside the expert's published hours. The check runs inside the request transaction and uses the trial door's code and copy. It runs only here: a held request keeps its time if the hours shrink later. The row id the request names (`availabilityWindowWeeklyId` or `availabilityWindowCustomId`) is not looked up: every Availability save gives the rows new ids.                                               |
| `PATCH /api/bookings/consultations/[consultationId]` and the mentorship twin                  | 503 with the lock's own code                                                                                                                          | The approval lock service is unavailable (`BookingLockUnavailableError`). Contention with another approval still answers 409.                                                                                                                                                                                                                                                                                                            |
| `PATCH /api/bookings/consultations/{id}/allocate` and the organisation allocate door          | 409 `ALREADY_ALLOCATED`                                                                                                                               | The consultation already has a confirmed session, whatever the body says: "This booking already has a time. Use Reschedule to move it."                                                                                                                                                                                                                                                                                                  |
| the same routes (a released session)                                                          | 409 `PROPOSE_TIMES_REQUIRED`                                                                                                                          | The expert released a paid session without proposing times; only the learner's acceptance of proposed times, a withdrawal or the expiry ends it.                                                                                                                                                                                                                                                                                         |
| the same routes (a released session)                                                          | 409 `NEEDS_ACCEPTANCE`                                                                                                                                | A picked time is less than 24 hours away and no proposal was accepted.                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/appointments/[appointmentId]/reschedule`                                           | 409 `RESCHEDULE_WINDOW`                                                                                                                               | A session less than 24 hours away was released with no proposed times (or by a trial party or an operator, or after it started).                                                                                                                                                                                                                                                                                                         |
| the same route                                                                                | 400 `PROPOSAL_TOO_SOON`                                                                                                                               | A proposed time is less than 15 minutes away, or less than 2 hours away while the booking is unpaid (24 hours for a trial or an operator). A short-notice proposal can no longer be opened once the session's join window is open (400 `PROPOSAL_WINDOW_CLOSED`).                                                                                                                                                                        |
| the same route                                                                                | 409 `TIME_NOT_BOOKABLE`, 409 `TIMES_TAKEN`                                                                                                            | An expert's proposed times would be refused when the learner accepts them (outside the plan week or the expert's hours, or taken); the request is withdrawn and the booking keeps its time.                                                                                                                                                                                                                                              |
| `POST /api/scheduling/request-for-approval`                                                   | 422 `IDEMPOTENCY_KEY_REUSED`                                                                                                                          | The `Idempotency-Key` already made a request for another plan or time.                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/checkout`                                                                          | 409 `PLAN_ARCHIVED`                                                                                                                                   | The plan is archived.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/checkout` (a class)                                                                | 409 `CLASS_PRICE_CHANGED`                                                                                                                             | The body names the session numbers the page showed (`classSessionsShown`, required for a class: ascending, each once; 400 without it). The sessions on sale at commit are not that set, or the count priced earlier in the request moved. Nothing is written, and an order the buyer already has open for the class stays payable; the page reads the plan again and the buyer confirms the new sessions and price.                      |
| the same route, a repeat attempt                                                              | 200 with `reused: true`, or a fresh checkout                                                                                                          | A class attempt is identified by its `classSessionsShown` list (as a set). The same key and list replays the first order; a new key showing the list the open order's seat stores resumes it, whatever is on sale now. Any other list is a new attempt: the open order is expired, its seat released, and the request is checked out afresh.                                                                                             |
| `PATCH /api/bookings/webinars/crud-with-plan` and the class twin                              | 400 `EVENT_TIME_INVALID`                                                                                                                              | Publishing a draft that has no time.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST` and `PATCH` on both `crud-with-plan` routes                                            | 409 `SCHEDULE_CONFLICT`, 409 `COHOST_OUTSIDE_HOURS`                                                                                                   | A time given to a webinar or class, a draft included, that the host or a co-host is busy at, or that a co-host has not published. The sentence names the time and who. Nothing is saved.                                                                                                                                                                                                                                                 |
| The booking, plan, trial, checkout, request and respond routes                                | 400 `MALFORMED_JSON`                                                                                                                                  | The body is not valid JSON (`readJsonBody` in `lib/api/parse.ts`).                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/trials`                                                                            | 409 `FREE_TRIAL_LIMIT`                                                                                                                                | The learner has booked three free trials in the last 30 days and bought nothing since. The body carries `retryAt` (`freeTrialAgainAt`)                                                                                                                                                                                                                                                                                                   |
| `POST /api/trials`                                                                            | 429 `RATE_LIMITED`                                                                                                                                    | The learner already requested three trials in the last 24 hours, counted in Postgres inside the booking transaction (`MAX_TRIALS_PER_DAY`, `bookTrialInTx` in `lib/trials/book-trial.ts`). The body carries `retryAfterSeconds` and `retryAt` (ISO 8601), and the response carries `Retry-After`.                                                                                                                                        |
| `POST /api/checkout` (a 1:1), `POST /api/scheduling/request-for-approval`, `POST /api/trials` | 400 `SLOT_TOO_FAR`                                                                                                                                    | The start is more than 90 days ahead (`MAX_BOOKING_HORIZON_DAYS` in `lib/booking/lead-time.ts`, refused by `slotStartRefusal` in `lib/payments/utils/slot-validation.ts`): "Bookings open up to 90 days ahead. Pick an earlier time." A mentorship's plan weeks, a webinar and a class are not bound by it.                                                                                                                              |
| `POST /api/appointments/[appointmentId]/reschedule`                                           | 400 `SLOT_TOO_FAR`                                                                                                                                    | A proposed time for a 1:1 or a trial is more than 90 days ahead. A plan session is bound by its plan week instead.                                                                                                                                                                                                                                                                                                                       |
| `PATCH /api/bookings/consultations/{id}/allocate` and the organisation allocate door          | a `[TOO_FAR]` validation refusal                                                                                                                      | A picked time for a consultation is more than 90 days ahead (`ScheduleValidationService`), with the same sentence.                                                                                                                                                                                                                                                                                                                       |
| The allocate routes                                                                           | the refusal's own status, with `takenSlotStarts` or `retryAfterSeconds`                                                                               | A `TIMES_TAKEN` refusal names the picked starts another booking took in `takenSlotStarts`, so the grid drops only those. A by-hand save the pre-save check refuses as a booked time stays a 400 `VALIDATION_ERROR` and names the booked picks in the same field. The expert reads which of their own bookings it is. An `ALLOCATION_RACE` refusal carries `retryAfterSeconds` in the body and a `Retry-After` header.                    |
| The webinar and class allocate routes                                                         | 409 `COHOST_OUTSIDE_HOURS` with `takenSlotStarts`                                                                                                     | A session is outside an accepted co-host's published hours, before the write or by the time of it. The sentence names the co-host and the time in the zone the page sent as `displayZone` (labelled unless it is the caller's saved zone, which is used when none is sent), and `takenSlotStarts` holds that session's start. `override` does not lift it.                                                                               |
| `POST /api/appointments/[appointmentId]/cancel` and `…/reschedule`                            | 423 `APPOINTMENT_BUSY`                                                                                                                                | The lock is held, or the request ran out of its 22 s budget before the write committed (`lib/api/request-budget.ts`): "We couldn't finish this in time, so nothing was changed. Please try again in a moment." Nothing was written either way. Once a cancel has committed, a spent budget fails nothing: the refund may answer `status: "PENDING"` and `eventRefund.deferred` may count seats left to the refund sweep.                 |
| The allocate routes                                                                           | 409 `LOCK_CONTENTION`                                                                                                                                 | A lock is held, or the allocation ran out of the request's 22 s before its write committed: "We ran out of time before saving these times, so nothing was changed. Please try again in a moment." Nothing was placed.                                                                                                                                                                                                                    |
| The doors behind `Idempotency-Key` (`withIdempotency`)                                        | 409 `IDEMPOTENCY_IN_FLIGHT`                                                                                                                           | The first request with this key has not settled. Every door frees a crashed claim after 44 s (`IN_FLIGHT_LEASE_MS`) and then runs the retry, which repeats nothing the first run had committed.                                                                                                                                                                                                                                          |
| `POST /api/admin/mentorships` (`action: CANCEL`)                                              | 409 `USE_CANCEL_DOOR`                                                                                                                                 | The mentorship has a booking. This door only marks a row cancelled; a booking's sessions, seats, payments and refund end through the booking's own cancel. The body carries the `appointmentId`.                                                                                                                                                                                                                                         |

`POST …/move-sessions` takes `{ moves: [{ occurrenceId, startsAt }] }`, one to ten sessions, and applies all or none. The same list again, with or without its `Idempotency-Key`, answers the first move and writes and sends nothing. `GET …/move-sessions` answers the moved sessions with their old start: for a seat holder only those moved after they bought, each with the share they may take back or already took, where `taken` is `null` while it is open, then `refunded`, `pending` (sent, not settled by the bank) or `owed` (not sent yet, or a credit a person returns); for the host side every one, with no money. `POST …/give-up` takes the share the dialog showed, `{ amountPaise, credit }`, and a repeat answers the first refund.

`POST …/add-sessions` takes `{ starts: [ISO 8601] }`, one to ten, all or none; the same list again answers the first add. Its `GET` answers what is left to date and the promised days. `GET …/move-sessions` lists those sessions in `added`, each with `outsideUsualDays`, `giveBackUntil` and the viewer's `share` (`toOrganisation` when a sponsor gets it back), which `…/occurrences/[occurrenceId]/give-up` returns.

`POST …/extra-sessions` takes `{ startsAt, minutes }` and answers `{ extra, allowed, used, attendeesWithClash }`. It also gives 400 `EVENT_TIME_INVALID` and the move's 409s: `SCHEDULE_CONFLICT`, `COHOST_OUTSIDE_HOURS` and `HOST_OUTSIDE_HOURS`; a mentorship's learner being booked elsewhere is a `SCHEDULE_CONFLICT` too. The same start and length again answers with the extra already there and tells nobody. `GET …/extra-sessions` answers the extras of the class or mentorship in time order, cancelled ones marked, with `allowed`, `used`, `longestMinutes` and `lastSoldEndsAt`, to the host side and to confirmed learners; anyone else gets 404. `POST …/extra-sessions/[extraId]/cancel` takes no body, and a repeat answers the same. `POST …/extra-sessions/[extraId]/move` takes `{ startsAt }`, answers as the add does, and gives the same refusals for the new time.

The series move is idempotent: it runs inside `withIdempotency` (`lib/api/idempotency.ts`), so a repeated `Idempotency-Key` replays the first answer instead of moving the sessions twice. The `retimeDeadlineAt` it returns is the leave-by date stored on the event, for classes and webinars alike (`extendRetimeLeave` in `lib/booking/retime-leave.ts`).

---

## Error Codes

| Status | Cause                   | Example                                                                   |
| ------ | ----------------------- | ------------------------------------------------------------------------- |
| 400    | Zod validation failure  | `"slots: Each slot must be a valid ISO 8601 datetime string"`             |
| 400    | Business rule violation | `"Consultation requires exactly 2 slots (1 hour) but 3 provided"`         |
| 400    | Duplicate slots         | `"Duplicate slots detected: 3 slots provided but only 2 are unique"`      |
| 404    | Event not found         | `"consultation not found"`                                                |
| 409    | Slot conflict           | `"Slot already booked: 1/15/2025 (conflicts with consultation for John)"` |
| 500    | Transaction failure     | `"Allocation failed"`                                                     |

### Zod Error Format

Zod errors are formatted as semicolon-separated field:message pairs:

```
"slots: Each slot must be a valid ISO 8601 datetime; isAuto: Required field"
```

---

## Zod Schema Reference

**File**: `schemas/slotAllocation/validationSchemas.ts`

### allocationRequestSchema

| Field               | Type     | Required    | Description                                                                                                                              |
| ------------------- | -------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `isAuto`            | boolean  | Yes         | `true` for auto allocation, `false` for manual/requested                                                                                 |
| `useRequestedSlots` | boolean  | No          | `true` to approve pre-created learner appointments                                                                                       |
| `slots`             | string[] | Conditional | ISO 8601 datetimes on the UTC half-hour, at most `MAX_ALLOCATION_SLOTS`. Required if `isAuto: false` and `useRequestedSlots` is not true |

### validationRequestSchema

| Field   | Type     | Required    | Description                                                                                                                                               |
| ------- | -------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slots` | string[] | Yes (min 1) | ISO 8601 datetime strings to validate, under the same rule as the allocate body (one shared schema): on the UTC half-hour, at most `MAX_ALLOCATION_SLOTS` |

### eventIdSchema

Validates URL path parameter `{id}`. Accepts UUID (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) or CUID (`cxxxxxxxxxxxxxxxxxxxxxxxxx`).

---

## Type Definitions

**File**: `utils/scheduling-engine/types.ts`

| Type                    | Description                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `EventType`             | `"consultation" \| "mentorship" \| "webinar" \| "class"`                                              |
| `AllocationMode`        | `"auto" \| "manual" \| "requested"`                                                                   |
| `AllocationRequest`     | `{eventType, eventId, mode, slots?}`                                                                  |
| `AllocationConstraints` | `{schedulingPeriod, slotsRequired, sessionDuration, sessionsPerWeek, ...}`                            |
| `ValidationResult`      | `{isValid, errors: string[], warnings: string[]}`                                                     |
| `SlotConflictResult`    | `{conflicts[], outsideAvailability[], validSlots[]}`                                                  |
| `AllocationResult`      | `{success, appointments?, error?, warnings?}`                                                         |
| `TimeSlot`              | `{startTime, endTime, isAvailable, isBooked}`                                                         |
| `ProgressInfo`          | `{scheduled, required, remaining, sessionDuration, displayText}`                                      |
| `ExpertAllocationData`  | `{userId, scheduleType, slotsOfAvailabilityWeekly[], slotsOfAvailabilityCustom[]}`                    |
| `EventConfig`           | `{durationInMonths?, durationInHours?, sessionDurationInHours?, sessionsPerWeek?, schedulingPeriod?}` |

## Deprecated & Superseded Approaches

- **Only the first batch's `Idempotency-Key` was kept,** so a retried later week answered an error.
- **A co-host's closed hours as a nameless 400.** The allocate routes answered `VALIDATION_ERROR` naming neither the co-host nor the time, and did not read the hours again at the write.
- **Moves that ignored a co-host's published hours.** The series move, the webinar move and the make-up checked only whether a co-host was busy, so they saved a time the co-host had not published. They now answer 409 `COHOST_OUTSIDE_HOURS`.
- **A booked pick refused with a sentence only.** The pre-save check's 400 named no time, so the refused picks stayed selected until the next poll.
- **A class save that added only when the body carried `topUp`.** Without the flag a second save re-planned the class; the add is now derived, and the flag is needed only for sessions beyond the plan's total.
- **Per-row availability writes.** `POST /api/scheduling/availability/{weekly,custom}`, `PUT`/`PATCH`/`DELETE` on `{weekly,custom}/[id]` and the custom list `GET` had no caller and none of the whole-schedule save's protections. Deleted; write hours through `PUT /api/user/experts/[id]`.
