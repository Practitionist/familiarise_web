# Rescheduling Flow

## Table of Contents

- [Overview](#overview)
- [Design Philosophy: Why Rescheduling Works This Way](#design-philosophy-why-rescheduling-works-this-way)
- [The Learner Journey (Frontend)](#the-learner-journey-frontend)
- [The Expert Journey](#the-expert-journey)
- [End-to-End Sequence: The Full Picture](#end-to-end-sequence-the-full-picture)
- [Reschedule Types](#reschedule-types)
- [Multi-Appointment Complexity (Mentorships)](#multi-appointment-complexity-mentorships)
- [Reschedule Detection in Auto-Allocation](#reschedule-detection-in-auto-allocation)
- [API Reference](#api-reference)
- [Event-Type-Specific Behavior](#event-type-specific-behavior)
- [Slot Lifecycle During Reschedule](#slot-lifecycle-during-reschedule)
- [Reschedule vs Cancellation: A Comparison](#reschedule-vs-cancellation-a-comparison)
- [Payment Handling](#payment-handling)
- [Error Scenarios and Edge Cases](#error-scenarios-and-edge-cases)
- [Known Issues](#known-issues)
- [Related Documents](#related-documents)

---

## Overview

Rescheduling allows a learner to request new time slots for an existing appointment without creating a new booking and without triggering any payment operation. The original payment is fully reused -- there is no charge, no refund, and no new invoice.

**Who can trigger a reschedule:** For consultations and mentorships, the learner who booked, or the expert from the booking's Reschedule page. Neither the allocate page nor the timings URL moves a session that has a confirmed time: both answer "This booking already has a time. Use Reschedule to move it." with a link to that page (`AlreadyScheduledNotice` in `components/scheduling/`). The timings URL answers it for a consultation or a mentorship while a confirmed session has not ended, and otherwise redirects to the allocate page; the allocate page answers it for a consultation with any live confirmed session, ended or not. Webinars and classes are **not** learner-reschedulable; group events are organiser-managed. A trial is moved once by each side, always to one named window, by `confirmTrialProposal` (see [09-trials.md](./09-trials.md) "Rescheduling a trial").

**Notice, and who must agree.** The threshold is 24 hours (`RESCHEDULE_MIN_LEAD_HOURS` in `lib/booking/lead-time.ts`, tested through `isShortNotice`). With 24 hours or more before the session and a new time 24 hours or more away, a learner's proposal inside the expert's published hours with both calendars free confirms itself, and an expert's proposal waits for the learner. A move from a session less than 24 hours away, or to a time less than 24 hours away, is an agreed move: either party may propose times (a release with no times is refused with 409 `RESCHEDULE_WINDOW`), it never confirms itself, and the other side must accept before the session's join window opens, 15 minutes before the start. A proposal still open then expires and the session stands as it was: the join gate and the detail read end it and restore the booking at that instant (`settleLapsedProposal`), the lists render it restored from then (`withLapsedMoveRestored`), and the expiry job writes the same on its next run. A proposed time must also clear the lead its acceptance needs: 15 minutes, or 2 hours while the booking is unpaid. A session that has started, a trial and a platform operator's release keep the plain 24-hour refusal. See the [decision record](../decisions/2026-11-14-allocation-reschedule-and-short-notice-moves.md), decision 3, for the full table and worked examples.

**The 24-hour boundary.** A start exactly 24 hours away counts as short notice, because `isTooSoonFor("reschedule", ...)` (`lib/booking/lead-time.ts`) treats a start at or inside the lead as inside it. The reschedule route's release side and the webinar re-time (`retimeWebinar` in `lib/booking/event-retime.ts`) now use that one function, as the rest of the booking code does. Two readers still allow a start exactly 24 hours away: `rescheduleReleasable` (`lib/booking/reschedule-proposals.ts`) and the class series move (`lib/booking/class-retime.ts`). They differ from the route by one instant and are known leftovers.

**The new window keeps the length the booking was sold at.** A 1:1's or a trial's session length is read from the session the booking holds (`bookedSessionMinutes` in `lib/appointments/occurrences.ts`: the live session, else the latest session row), not from the plan's length today; nothing stores a second copy. For example, Priya Anderson bought a 60-minute 1:1 from Hannah Anderson, and Hannah later edited the plan to 30 minutes. Priya's reschedule still needs a 60-minute window. A reschedule window may also cross midnight, because the consultation validator checks contiguity and exact length, not the calendar day.

**A platform operator's release has a way back.** It opens a `RescheduleRequest` with the role `OPERATOR`, so it follows the same clock as any request with no times: the expert places a new time or keeps the original, and after 72 hours (or 24 hours before the session, if sooner) the expiry puts the original time back where it is still free. It counts against nobody's reschedule limit, sets no notice for a later cancel, and releases only confirmed sessions. The parties read "Familiarise support asked for a new time"; the operator's typed reason stays in the audit log and the booking's history, and the operator gets none of the notices.

**A live payment blocks a reschedule.** A booking that holds its time on a `PENDING` payment which has not passed its `expiresAt` (a pay link, or a checkout still open) cannot be rescheduled: the route answers 409 `PAY_LINK_LIVE` with "This booking is still waiting for payment. Pay for it or cancel it first, then reschedule." The check runs inside the reschedule transaction, so a capture can never land on a booking that has already moved. For example, Hannah Anderson approves Daniel Brown's 60-minute consultation for Mon 10:00 IST and sends a pay link that is valid until Sat 15:00 IST; if Daniel asks to reschedule at Sat 14:00 IST he is refused, and at Sat 15:01 IST, once the link has lapsed, he is allowed. Only the trial's two parties (the expert and the learner of that trial) may start a trial move; anyone else, including a different organisation operator, gets 403 `TRIAL_PARTY_ONLY`.

**Stale-tab guard (#1012):** Re-allocation after a reschedule must send `expectedTentativeSlotCount` matching the live tentative set. A second tab that submits after the first finished receives 409 instead of delete+recreating confirmed slots.

**Planner webinar time/duration edits (#1071):** Host edits go through `replaceContiguousSlotRun`, which reconciles the live N×30min atoms in place (tentative-flip first so `occurrence_no_confirmed_overlap` cannot self-collide, then update / create / soft-retire). This is distinct from learner allocate-reschedule; class planner PATCH does not rewrite session slot runs when only `sessionDurationInHours` changes.

**Code location:** `app/api/appointments/[appointmentId]/reschedule/route.ts`

---

## Design Philosophy: Why Rescheduling Works This Way

Before diving into the technical flow, it is important to understand the architectural decisions behind rescheduling. These decisions are not arbitrary; each one addresses a real problem.

### Why mark slots as "tentative" instead of deleting them?

When a learner reschedules, the system does **not** delete the old slots. Instead, it marks them with `isTentative: true`. This is a deliberate choice for several reasons:

1. **Audit trail preservation.** Deleted rows are gone forever. Tentative flags preserve the history of what was originally booked, which matters for dispute resolution and debugging.

2. **Slot count integrity.** The auto-allocation algorithm uses the count of existing slots (tentative + non-tentative) to determine how many new slots to create. If we deleted the old slots, the algorithm would not know how many slots the event originally required and could allocate the wrong number. See [Reschedule Detection in Auto-Allocation](#reschedule-detection-in-auto-allocation) for the full explanation.

3. **Graceful abandonment handling.** If a learner initiates a reschedule but never follows through, a cron job can clean up stale tentative slots after a timeout period (currently 24 hours, `TENTATIVE_EXPIRATION_HOURS = 24`). Deletion would leave the event in a broken state with fewer slots than expected.

4. **No payment side effects.** Deleting slots could trigger cascading effects in the payment system (refund calculations, earnings adjustments). Marking as tentative keeps the payment records cleanly attached.

### Why 24 hours, and why an agreed move inside it?

With less than 24 hours' notice one side cannot be moved by the other alone: the expert has prepared, and the learner may have arranged their day. So inside 24 hours a move happens only when the other side accepts it (`needsOtherSideAcceptance` in `lib/booking/reschedule-proposals.ts`): no auto-confirm, no bare release, and no placement of a released session under 24 hours away without an accepted proposal (`assertReplacementNotice`, 409 `NEEDS_ACCEPTANCE`). An emergency move both sides agree to therefore needs no support step. Cancel tiers, refunds, strikes and no-show outcomes are unchanged.

Every released session is checked: a release that includes any session less than 24 hours away needs proposed times.

### Why does the mentorship type need special handling?

Consultations, webinars, and classes are simple: one event, one appointment, a handful of slots. Mentorships are fundamentally different:

- A mentorship can span months (e.g., a 6-month plan with 2 calls per week = 48+ sessions).
- Each session is its own `Appointment` record.
- Each appointment has its own set of `AppointmentOccurrence` records.
- The learner might want to reschedule just 3 sessions out of 48, and those 3 sessions could be spread across 3 different appointments.

This one-to-many-to-many relationship requires the API to look beyond the single appointment ID in the URL and traverse the entire mentorship's appointment tree. Without this, partial rescheduling of mentorships would be impossible.

---

## The Learner Journey (Frontend)

This section walks through exactly what the learner (the person who booked the appointment) sees and does when they want to reschedule.

### Step 1: Finding the Reschedule Button

The learner navigates to their bookings page and finds the appointment they want to change. Each booking card (`EventCard.tsx`) has a "Reschedule" action button. This button is only visible when the appointment is in a reschedulable state (approved or confirmed, not already pending).

### Step 2: The Decision Tree

What happens next depends on the event type:

```mermaid
flowchart TD
    A[Learner clicks 'Reschedule'] --> B{What event type?}

    B -->|Consultation| C[No dialog needed]
    C --> D["All slots marked tentative<br/>(always entire_booking)"]
    D --> API[POST /reschedule]

    B -->|Webinar or Class| E[No dialog needed]
    E --> F["All slots marked tentative<br/>(always entire_booking)"]
    F --> API

    B -->|Mentorship| G{Is it multi-session?}
    G -->|Single session sub| H[No dialog needed]
    H --> API

    G -->|Multi-session sub| I[Reschedule Options Dialog appears]
    I --> J[Option 1: Individual Session]
    I --> K[Option 2: Multiple Sessions]
    I --> L[Option 3: Entire Mentorship]

    J --> M[Select ONE session checkbox]
    M --> N["POST /reschedule with slotIds=[selected]"]

    K --> O[Select 2+ session checkboxes]
    O --> P["POST /reschedule with slotIds=[selected]"]

    L --> Q["POST /reschedule with NO slotIds<br/>(all sessions affected)"]

    N --> API
    P --> API
    Q --> API

    API --> R[Success: page updates to show<br/>pending reschedule state]
    API --> S[Error: toast with reason]
```

### Step 3: The Mentorship Dialog (Multi-Session Only)

For multi-session mentorships, a dialog (`showRescheduleDialog`) presents three options:

| Option                 | What it does                           | When to use                                   |
| ---------------------- | -------------------------------------- | --------------------------------------------- |
| **Individual Session** | Reschedule exactly 1 session           | "My Tuesday 3pm this week doesn't work"       |
| **Multiple Sessions**  | Reschedule 2 or more specific sessions | "I'm traveling next week, move both sessions" |
| **Entire Mentorship**  | Reschedule every remaining session     | "I need to change my entire schedule"         |

When "Individual Session" or "Multiple Sessions" is selected, the dialog shows a list of all sessions in the mentorship with checkboxes. Each session shows its date, time, and status. Sessions that start within 24 hours have their checkboxes **disabled** with a visual indicator explaining why (the 24-hour restriction).

The frontend component tracks the selection state:

```typescript
// EventCard.tsx state management
const [showRescheduleDialog, setShowRescheduleDialog] = useState(false);
const [rescheduleType, setRescheduleType] = useState<string | null>(null);
const [selectedSlotIds, setSelectedSlotIds] = useState<string[]>([]);
```

### Step 4: Confirmation and API Call

When the learner confirms their selection, the frontend sends:

```typescript
POST /api/appointments/{appointmentId}/reschedule?type=MENTORSHIP
Body: { slotIds: ["slot_abc", "slot_def", "slot_ghi"] }
```

For non-mentorship types or entire mentorship reschedules, `slotIds` is omitted.

### Step 5: After the Reschedule Request

On success, the page updates to reflect the pending state. The learner sees:

- The booking status changes to "Pending Reschedule" (or equivalent visual indicator).
- The learner is told to wait for the expert to assign new times.
- The affected sessions show as "awaiting new time" rather than showing their old times.

The learner cannot select new times themselves. The expert must re-allocate slots using the allocation system. This is by design: the expert controls their own calendar.

### Where an open move is listed

A pending move is filed by who must answer it next, not by the booking's status. While a move is open the booking is `PENDING`, so before this rule every move landed where a request does: under "Waiting on expert" for the learner and in Requests for the expert, whoever had proposed it. `deriveBucket` (`lib/appointments/bucket.ts`) now reads the open move first. The side that proposed it files the row under Waiting (the learner's "Waiting on expert" tab, the expert's "Waiting on client" tab), and the other side files it under Needs you with the reason `ANSWER_MOVE`, which the row reads as "Answer the new time". The rule covers only a move that puts the whole booking back to `PENDING`, which is a consultation move or a whole-plan mentorship release. A per-session move on a mentorship leaves the plan `APPROVED` or `SCHEDULED`, because only the released sessions change, so a 24-session plan with one session moving stays under Upcoming for both sides, and the open move shows on the row's status chip instead.

Whose move it is comes from `listStatusFacts` (`lib/appointments/list-status-facts.ts`), which both list mappers call with their side and the signed-in user. It compares the proposal's `initiatedById` with the user, the rule the detail page's `openReschedule` (`lib/appointments/presentation-input.ts`) and the learner's Home "Needs you" strip already use. Until the session has loaded it falls back to the list's own side. The expert's Home badge reads the same open move through `expertHomeStatus` (`lib/appointments/map-expert.ts`), so it says "Being moved" too.

A worked example: Hannah, an expert, proposes moving Charlotte's Thursday call to Friday at 10:00. Hannah's Appointments list shows the call under "Waiting on client". Charlotte's shows it under "Needs you" with "Answer the new time", and her Home strip lists it under the proposals waiting on her. Had Charlotte proposed the move instead, the two lists would swap.

### Learner Journey: Sequence of Events

```mermaid
sequenceDiagram
    participant Learner as Learner (Browser)
    participant UI as EventCard Component
    participant Dialog as Reschedule Dialog
    participant API as POST /reschedule
    participant Toast as Toast Notification

    Learner->>UI: Clicks "Reschedule" button
    UI->>UI: Check event type

    alt Mentorship with multiple sessions
        UI->>Dialog: Open reschedule options dialog
        Dialog->>Learner: Show 3 options
        Learner->>Dialog: Select "Multiple Sessions"
        Dialog->>Learner: Show session list with checkboxes
        Learner->>Dialog: Check 3 sessions, click Confirm
        Dialog->>API: POST with slotIds array
    else Consultation / Webinar / Class
        UI->>API: POST with no slotIds
    end

    alt Success (200)
        API-->>UI: (success, rescheduleType, slotsAffected)
        UI->>Toast: 3 sessions marked for rescheduling
        UI->>UI: Update card to show pending state
    else Error (400)
        API-->>UI: (error - slot starts in 18 hours)
        UI->>Toast: Show error message
    end
```

---

## The Expert Journey

After the learner initiates a reschedule, the request appears on the expert's side. Here is what the expert sees and does.

### How Rescheduled Requests Appear

The expert's dashboard includes a **Requests** inbox (`components/dashboard/shared/requests/RequestsInbox.tsx` over `lib/data/requests-inbox.ts`). Its read returns consultations and mentorships in `PENDING` and `APPROVED_PENDING_PAYMENT` as well as paid `APPROVED` consultations and mentorships that still need occurrences placed (including bookings parked in `APPROVED` after a declined, withdrawn, or expired whole-booking reschedule could not restore its original slot). A paid consultation parked that way is not left there: if no new time is placed within 7 days of the park, or by 48 hours after the released session's original start, `cancelAgedParkedConsultations` (`lib/booking/parked-consultation-sweep.ts`, run by `expire-stale-requests`) cancels it with a full refund, records a strike when the expert started the move, and tells both parties. When a request is a reschedule (as opposed to a fresh booking), the system detects this by examining the slots with the canonical `isReleasedForReschedule` predicate (`utils/scheduling-engine/types.ts`): a row counts as released only when it is tentative **and** `completionStatus === "RESCHEDULED"` **and** live (`deletedAt == null`).

- Bare tentativeness is NOT the signal: every fresh request already carries tentative holds (request-for-approval and unpaid checkout create them that way), and tombstoned/stale duplicates linger. Counting bare `isTentative` over-counted reschedules (e.g. demanded 12 slots for a 4-session plan, #1739).
- The ratio of **released** to total sessions determines the badge type.

### Reschedule-write contract (allocator)

All three allocate paths (`autoAllocate` in `lib/booking/allocation/modes/auto.ts`, `manualAllocate` in `modes/manual.ts`, and `deleteExistingAppointments` in `commit/release-tentative.ts`) obey the same three rules:

1. **Count releases, not tentatives.** `isReschedule` and the required-slot total derive from `releasedSessionCountOf` (live releases × `slotsPerCall`). The #1012 stale-tab guard (`assertExpectedTentativeSlotCount`) still compares tentative ROWS, because the page's `expectedTentativeSlotCount` is measured in rows.
2. **Delete releases, not tentatives.** The `onlyTentative` branch frees only rows matching the canonical predicate (`isTentative + RESCHEDULED + live` in the delete's WHERE clause); coexisting fresh holds and crud-with-plan placeholders survive.
3. **Keep wrappers with survivors.** The appointment wrapper is deleted only when no occurrences remain after the release removal (payment guard still rides in the delete WHERE, B-P1-05); a surviving fresh hold keeps the wrapper and the 1:1 REUSE pointer with it.

### Badge Indicators

The expert sees color-coded badges on rescheduled requests:

| Badge                  | Color | Condition                            | Meaning                            |
| ---------------------- | ----- | ------------------------------------ | ---------------------------------- |
| **Full Reschedule**    | Blue  | All slots are tentative              | The entire booking needs new times |
| **Individual Session** | Amber | Exactly 1 slot is tentative          | One session needs a new time       |
| **Multiple Sessions**  | Amber | 2+ slots are tentative (but not all) | Several sessions need new times    |
| _(No badge)_           | --    | No tentative slots                   | Fresh booking, not a reschedule    |

### Slot Display

Within the request detail, each slot is displayed with a visual indicator:

- **Warning icon** (triangle) for tentative slots -- these need new times.
- **Green check** for confirmed slots -- these are fine and should not be changed.

This makes it immediately clear which sessions are affected by the reschedule.

### The Expert's Two Options

The expert has two buttons for handling any pending request:

| Button                  | Action                                                   | When to use                                                                   |
| ----------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **Use Requested Times** | Accept the times the learner proposed on a FIRST request | Learner submitted preferred times and they work                               |
| **Allocate Slots**      | Run the auto-allocation algorithm to find new times      | Need the system to find optimal times, and the only option after a reschedule |

#### Option A: "Use Requested Times" (useRequestedSlots)

This path is used when the learner has already proposed specific times on
their original request. It is **not** available once a reschedule has been
requested. A reschedule releases slots by flipping `isTentative` and
`completionStatus` on the existing rows; it never writes a new `startsAt`.
Those rows therefore still hold the very times the learner is trying to move
away from, and `fetchEventData` derives `requestedSlots` from them, so reusing
them would silently re-confirm the original booking. The service rejects that
case and the button is hidden whenever any slot is `RESCHEDULED`.

The flow:

1. Take the expert allocation lock, then the learner booking lock, in that
   order. This path used to hold no lock at all, which let an approval run
   alongside an auto or manual allocation of the same event. The learner lock
   matters separately: the overlap exclusion constraint is keyed by expert,
   so it cannot see the same person being booked with two different experts
   at once.
2. Inside the transaction, apply the initial-allocation guard under an advisory
   lock. It is always armed here, because approving stored times is only ever
   valid for an event that has not been allocated yet. A retry carrying the same
   idempotency key replays the winner's batch; a different key gets a 409.
3. Fetch the event data including all requested slots.
4. Verify appointments actually exist (prevents approving empty requests).
5. Reject if any slot is `RESCHEDULED` — the stored times are stale by definition.
6. Verify the slot count matches (requested slots = appointment slots).
7. Run validation on the requested slots (availability, conflicts, etc.).
8. Update the event status to `APPROVED`.
9. Clear all `isTentative` flags (`isTentative: false` on all slots).
10. Stamp the idempotency key on the first appointment.
11. Return success with the existing appointments.

#### Option B: "Allocate Slots" (autoAllocate)

This path runs the full auto-allocation algorithm. It is reschedule-aware -- see [Reschedule Detection in Auto-Allocation](#reschedule-detection-in-auto-allocation) for details. The algorithm:

1. Detects tentative slots exist (indicating a reschedule).
2. Preserves the original total slot count.
3. Finds new available time slots.
4. Replaces the tentative slots with new confirmed slots.
5. Leaves non-tentative slots unchanged.

### Expert Flow: Sequence Diagram

```mermaid
sequenceDiagram
    participant Con as Expert (Browser)
    participant Tab as RequestsInbox
    participant API_List as GET /api/bookings/inbox
    participant API_Alloc as POST /api/allocate
    participant DB as Database
    participant Service as allocate (lib/booking/allocation)

    Con->>Tab: Opens the Requests inbox
    Tab->>API_List: Fetch the tab's cohort
    API_List->>DB: readRequestsInbox: consultations/mentorships<br/>where status in (PENDING, APPROVED_PENDING_PAYMENT)
    DB-->>API_List: Return rows with live occurrences
    API_List-->>Tab: Rows with released/tentative counts and a deadline bucket

    Tab->>Tab: Derive each row's words
    Note over Tab: deriveBookingPresentation names the state,<br/>rescheduledSlotCount gates "Approve"

    Tab->>Con: Display requests with badges

    Con->>Con: Reviews request, sees tentative slots

    alt Expert clicks "Use Requested Times"
        Con->>API_Alloc: useRequestedSlots(eventType, eventId)
        API_Alloc->>Service: useRequestedSlots()
        Service->>DB: Verify appointments exist
        Service->>DB: Verify slot count matches
        Service->>Service: Validate requested slots
        Service->>DB: Update event status to APPROVED
        Service->>DB: Set isTentative = false on ALL slots
        DB-->>Service: Success
        Service-->>API_Alloc: (success, appointments)
        API_Alloc-->>Con: Allocation complete
    else Expert clicks "Allocate Slots"
        Con->>API_Alloc: autoAllocate(eventType, eventId)
        API_Alloc->>Service: autoAllocate()
        Service->>DB: Fetch existing slots
        Service->>Service: Detect reschedule via tentative count
        Service->>Service: Calculate requiredSlots<br/>(nonTentative + tentative = original total)
        Service->>Service: Find available time slots
        Service->>DB: Create/update slots
        Service->>DB: Update event status to APPROVED
        DB-->>Service: Success
        Service-->>API_Alloc: (success, appointments)
        API_Alloc-->>Con: Allocation complete
    end
```

---

## End-to-End Sequence: The Full Picture

This diagram shows the complete lifecycle of a reschedule from the moment the learner decides to reschedule to the moment both parties have confirmed new times.

```mermaid
sequenceDiagram
    participant Learner
    participant Frontend as Learner Frontend
    participant RescheduleAPI as POST /reschedule
    participant DB as Database (Prisma)
    participant ExpertUI as Expert Frontend
    participant AllocateAPI as POST /allocate
    participant SlotService as allocate (lib/booking/allocation)

    Note over Learner,SlotService: PHASE 1: Learner Initiates Reschedule

    Learner->>Frontend: Clicks "Reschedule" on booking
    Frontend->>Frontend: Determine event type, show dialog if mentorship

    Frontend->>RescheduleAPI: POST /appointments/id/reschedule?type=MENTORSHIP with slotIds

    RescheduleAPI->>DB: BEGIN TRANSACTION (ends by 16 s into the request)
    RescheduleAPI->>DB: Fetch appointment with includes
    DB-->>RescheduleAPI: Appointment + slots + mentorship data

    RescheduleAPI->>DB: Fetch ALL appointments for mentorship
    DB-->>RescheduleAPI: All appointments with all slots

    RescheduleAPI->>RescheduleAPI: Filter slots to requested slotIds
    RescheduleAPI->>RescheduleAPI: Validate 24-hour window for each slot

    RescheduleAPI->>DB: UPDATE slots SET isTentative = true, completionStatus = RESCHEDULED<br/>WHERE id IN (s1, s2, s3)
    Note over RescheduleAPI,DB: Partial reschedule (slotIds): mentorship status left unchanged.<br/>Only a full reschedule (no slotIds) sets status = PENDING.
    RescheduleAPI->>DB: COMMIT TRANSACTION

    RescheduleAPI-->>Frontend: success, rescheduleType = multiple_sessions,<br/>slotsAffected = 3
    Frontend->>Learner: 3 sessions marked for rescheduling

    Note over Learner,SlotService: PHASE 2: Expert Reviews and Re-Allocates

    ExpertUI->>DB: Fetch PENDING requests
    DB-->>ExpertUI: Mentorship with status = PENDING

    ExpertUI->>ExpertUI: Count tentative slots, show "Multiple Sessions" badge

    ExpertUI->>AllocateAPI: POST /allocate (autoAllocate or useRequestedSlots)
    AllocateAPI->>SlotService: allocate(eventType, eventId)

    SlotService->>DB: Fetch existing appointments + slots
    SlotService->>SlotService: Detect reschedule: tentativeSlotCount > 0
    SlotService->>SlotService: requiredSlots = nonTentative + tentative

    SlotService->>DB: Create/update slots with new times
    SlotService->>DB: Set isTentative = false on all slots
    SlotService->>DB: Update mentorship status to APPROVED

    SlotService-->>AllocateAPI: (success)
    AllocateAPI-->>ExpertUI: Allocation complete

    Note over Learner,SlotService: PHASE 3: Both Parties See Updated Schedule

    ExpertUI->>ExpertUI: Request removed from pending list
    Frontend->>Frontend: Booking shows new confirmed times
```

---

## Reschedule Types

Reschedules are categorized into three types based on how many slots are affected:

| Type               | `rescheduleType` value | When used                                     | Example                                                                            |
| ------------------ | ---------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| Entire booking     | `entire_booking`       | No `slotIds` provided, or non-mentorship type | User reschedules a consultation (always entire) or an entire 18-session mentorship |
| Individual session | `individual_session`   | `slotIds` contains exactly 1 slot             | User picks 1 session out of 18 to move to a different day                          |
| Multiple sessions  | `multiple_sessions`    | `slotIds` contains 2+ slots                   | User picks 5 sessions out of 18 to reschedule                                      |

The type is determined by the API based on the `slotIds` array length:

```typescript
// route.ts L218-230
const getRescheduleType = () => {
  if (appointmentType !== "MENTORSHIP" || !slotIds || slotIds.length === 0) {
    return "entire_booking";
  }
  if (slotIds.length === 1) {
    return "individual_session";
  }
  return "multiple_sessions";
};
```

**Important:** `individual_session` and `multiple_sessions` are only possible for the `MENTORSHIP` type. All other event types (consultation, webinar, class) always produce `entire_booking` because they have a single appointment with no partial selection concept.

---

## Multi-Appointment Complexity (Mentorships)

This section is critical for understanding why mentorship rescheduling requires special handling. If you are new to the codebase, read this carefully.

### The Data Model

A mentorship is not a single appointment. It is a container for many appointments, each with their own slots:

```mermaid
graph TD
    SUB["Mentorship<br/>(e.g., 6-month plan, 2 calls/week)"]

    SUB --> APT1["Appointment 1<br/>(Week 1, Session 1)"]
    SUB --> APT2["Appointment 2<br/>(Week 1, Session 2)"]
    SUB --> APT3["Appointment 3<br/>(Week 2, Session 1)"]
    SUB --> APTDOTS["..."]
    SUB --> APT48["Appointment 48<br/>(Week 24, Session 2)"]

    APT1 --> S1A["Slot 1a<br/>Mon 10:00-10:30"]
    APT1 --> S1B["Slot 1b<br/>Mon 10:30-11:00"]

    APT2 --> S2A["Slot 2a<br/>Thu 14:00-14:30"]
    APT2 --> S2B["Slot 2b<br/>Thu 14:30-15:00"]

    APT3 --> S3A["Slot 3a<br/>Mon 10:00-10:30"]
    APT3 --> S3B["Slot 3b<br/>Mon 10:30-11:00"]

    APT48 --> S48A["Slot 48a<br/>Fri 16:00-16:30"]
    APT48 --> S48B["Slot 48b<br/>Fri 16:30-17:00"]

    style SUB fill:#e1f5fe
    style APT1 fill:#fff3e0
    style APT2 fill:#fff3e0
    style APT3 fill:#fff3e0
    style APT48 fill:#fff3e0
    style APTDOTS fill:#fff3e0
```

Key relationships:

- **Mentorship** 1 ---> N **Appointments** (one per session)
- **Appointment** 1 ---> N **AppointmentOccurrence** (time blocks within that session; typically 2 per 1-hour session since slots are 30 minutes each)

### The Problem

The frontend shows all sessions from a mentorship in a single list. The learner selects checkboxes for the sessions they want to reschedule. But the API URL only accepts a single `appointmentId`:

```
POST /api/appointments/{appointmentId}/reschedule?type=MENTORSHIP
```

The selected sessions might belong to **different** appointments. If the user selects Session 1 (from Appointment 1), Session 5 (from Appointment 3), and Session 12 (from Appointment 6), the API needs to find and update slots across three different appointment records -- despite receiving only one `appointmentId` in the URL.

### How the API Solves This

The API uses the single `appointmentId` as an entry point to discover the full mentorship:

```mermaid
flowchart TD
    A["Receive appointmentId from URL"] --> B["Fetch appointment from DB"]
    B --> C["Extract mentorship.id from appointment"]
    C --> D["Fetch ALL appointments<br/>WHERE mentorshipId = mentorship.id"]
    D --> E["Flatten all slots from all appointments<br/>into allMentorshipSlots array"]
    E --> F{"Were slotIds provided<br/>in request body?"}

    F -->|Yes| G["Filter allMentorshipSlots<br/>to only requested slotIds"]
    G --> H["Validate: all requested IDs<br/>found in allMentorshipSlots?"]
    H -->|All found| I["slotsToReschedule = filtered slots"]
    H -->|Some missing| J["Throw AppointmentNotFoundError<br/>with missing slot IDs"]

    F -->|No| K["slotsToReschedule = ALL slots<br/>in ALL appointments"]

    I --> L["Continue to 24-hour validation"]
    K --> L
```

The code that performs this flattening (route.ts L101-114):

```typescript
// For MENTORSHIP type, we need to get ALL slots across ALL appointments
// because the UI collects slots from all appointments but only passes one appointmentId
let allMentorshipSlots: typeof appointment.appointmentOccurrences = [];

if (appointmentType === "MENTORSHIP" && appointment.mentorship) {
  const allAppointments = await tx.appointment.findMany({
    where: { mentorshipId: appointment.mentorship.id },
    include: { appointmentOccurrences: { orderBy: { startsAt: "asc" } } },
  });
  allMentorshipSlots = allAppointments.flatMap(
    (apt) => apt.appointmentOccurrences,
  );
}
```

### Concrete Example: Partial Mentorship Reschedule

Suppose a learner has a 6-month mentorship with 2 calls per week, each call being 1 hour long (= 2 slots of 30 minutes each). That is:

- 48 sessions total
- 48 appointments
- 96 slots (2 per appointment)

The learner wants to reschedule 3 sessions (Sessions 5, 12, and 20) because they have a vacation conflict.

**Step 1: Frontend collects the slot IDs.**

The checkboxes correspond to appointments, but the frontend collects the underlying slot IDs for those appointments:

```
Session 5  -> Appointment 5  -> Slot IDs: ["slot_5a", "slot_5b"]
Session 12 -> Appointment 12 -> Slot IDs: ["slot_12a", "slot_12b"]
Session 20 -> Appointment 20 -> Slot IDs: ["slot_20a", "slot_20b"]
```

The frontend sends: `slotIds: ["slot_5a", "slot_5b", "slot_12a", "slot_12b", "slot_20a", "slot_20b"]`

**Step 2: API receives the request.**

```
POST /api/appointments/appointment_5/reschedule?type=MENTORSHIP
Body: { slotIds: ["slot_5a", "slot_5b", "slot_12a", "slot_12b", "slot_20a", "slot_20b"] }
```

Note: `appointment_5` is just the entry point. The API will look beyond it.

**Step 3: API flattens the mentorship.**

The API discovers that `appointment_5` belongs to mentorship `sub_xyz`. It fetches all 48 appointments and flattens their 96 slots into a single array `allMentorshipSlots`.

**Step 4: API filters to the requested slots.**

From the 96 slots, it filters to the 6 matching the provided `slotIds`. It verifies all 6 exist.

**Step 5: 24-hour validation.**

Each of the 6 slots is checked. If `slot_5a` starts in 18 hours, the entire request is rejected (all 6 slots, not just that one).

**Step 6: Mark as tentative.**

Only the 6 requested slots have `isTentative` set to `true`. The other 90 slots remain `isTentative: false`.

**Step 7: Mentorship status is left untouched.**

A partial reschedule of specific sessions no longer flips the whole mentorship back to `PENDING`. The mentorship keeps its existing status (for example `APPROVED`), and only the rescheduled slots are re-tentatived; session-level state is tracked on the slots via their `completionStatus` (`RESCHEDULED`). Only an entire-subscription reschedule (no `slotIds`) genuinely re-enters `PENDING`.

**Step 8: Response.**

```json
{
  "success": true,
  "rescheduleType": "multiple_sessions",
  "slotsAffected": 6,
  "message": "6 session(s) marked for rescheduling. Please select new time(s)."
}
```

Note: The API returns `slotsAffected: 6` (slot count), not `sessionsAffected: 3` (session count). This is another known issue -- the frontend displays this as "6 sessions" which is confusing.

---

## Reschedule Detection in Auto-Allocation

When the expert clicks "Allocate Slots" after a reschedule request, the `autoAllocate()` function (`lib/booking/allocation/modes/auto.ts`) runs. This method must be reschedule-aware. Here is why and how.

### The Problem Without Detection

Imagine this scenario without reschedule detection:

1. A learner books a mentorship: 48 sessions, 96 slots.
2. The expert approves and allocates 96 slots.
3. The learner reschedules 3 sessions (6 slots marked tentative).
4. The expert clicks "Allocate Slots".

If the algorithm did not detect the reschedule, it would call `calculateRequiredSlots()` which reads the mentorship configuration (48 sessions x 2 slots = 96 slots). But there are already 90 confirmed slots. The algorithm might try to allocate 96 **new** slots, resulting in 186 total slots -- completely wrong.

### How Detection Works

The algorithm inspects existing slot data before deciding how many slots to create (`autoAllocate`):

```typescript
// Count existing slots by tentative status
const existingNonTentativeSlotCount = existingAppointments.reduce(
  (count, app) =>
    count + app.appointmentOccurrences.filter((s) => !s.isTentative).length,
  0,
);

const tentativeSlotCount = existingAppointments.reduce(
  (count, app) =>
    count + app.appointmentOccurrences.filter((s) => s.isTentative).length,
  0,
);

const isReschedule = tentativeSlotCount > 0;

let requiredSlots: number;
if (isReschedule) {
  // RESCHEDULE: allocate only the sessions being rescheduled, not the whole
  // booking. One appointment is one session, so the count is the number of
  // appointments carrying a tentative slot, times the slots each session needs.
  // (#898 — a partial reschedule of 2 of 10 sessions needs 2 sessions' worth of
  // new slots, not all 10; the earlier `existingNonTentative + tentative`
  // formula over-allocated partial reschedules.)
  const rescheduleSessions = existingAppointments.filter((a) =>
    a.appointmentOccurrences.some((s) => s.isTentative),
  ).length;
  requiredSlots = rescheduleSessions * slotsPerCall;
} else {
  // INITIAL ALLOCATION: Calculate from config
  requiredSlots = ScheduleCalculationService.calculateRequiredSlots(
    eventType,
    config,
  );
}
```

### The Math

Using our example (3 sessions rescheduled, each a 1-hour call = 2 slots):

| Count                           | Value  | Explanation                                             |
| ------------------------------- | ------ | ------------------------------------------------------- |
| `existingNonTentativeSlotCount` | 90     | Slots that are confirmed and not being rescheduled      |
| `tentativeSlotCount`            | 6      | Slots marked for rescheduling                           |
| `isReschedule`                  | `true` | Because `tentativeSlotCount > 0`                        |
| `rescheduleSessions`            | 3      | Appointments carrying at least one tentative slot       |
| `requiredSlots`                 | 6      | `3 sessions x 2 slots = 6` (only the rescheduled slots) |

The algorithm now knows: "I need to find 6 new slots -- one replacement per tentative slot, across the 3 rescheduled sessions." It allocates 6 new confirmed slots, leaving the 90 confirmed ones untouched. (#898 made `requiredSlots` the count of slots being rescheduled; previously it was the booking's full total, which silently over-allocated partial reschedules.)

### What Would Go Wrong Without This

```mermaid
flowchart LR
    subgraph Without_Detection["WITHOUT Reschedule Detection"]
        A1["96 original slots"] --> B1["6 marked tentative"]
        B1 --> C1["calculateRequiredSlots() = 96"]
        C1 --> D1["Algorithm allocates 96 NEW slots"]
        D1 --> E1["Total: 90 confirmed + 96 new = 186 slots"]
        E1 --> F1["WRONG: Mentorship now has<br/>93 sessions instead of 48"]
    end

    subgraph With_Detection["WITH Reschedule Detection"]
        A2["96 original slots"] --> B2["6 marked tentative"]
        B2 --> C2["requiredSlots = 3 sessions × 2 = 6"]
        C2 --> D2["Algorithm allocates 6 replacement slots"]
        D2 --> E2["Total: 90 confirmed + 6 new = 96 slots"]
        E2 --> F2["CORRECT: Mentorship still has<br/>48 sessions"]
    end

    style F1 fill:#ffcdd2
    style F2 fill:#c8e6c9
```

### The Booking Row Outlives Every Re-Plan

A re-plan frees an event's replaceable sessions and writes the new ones on the same `Appointment` row. The row is never deleted, so the booking keeps one id for its whole life: a detail link, an inbox row or a bookmark opened before the re-plan still resolves after it. This holds whether or not anything protects the row. An unpaid request the expert answers with different times, a draft class re-planned from Manage timings and an unsold webinar given a new time all keep their row, their seat rows and their status history, exactly as a booking with a `Payment` does (`Payment.appointment` is `onDelete: Restrict`, so that one could never be deleted anyway).

`deleteExistingAppointments` (`lib/booking/allocation/commit/release-tentative.ts`) strips only the replaceable sessions in its full re-plan branch: a session with a `Meeting`, a completed or past confirmed session and a cancelled or tombstoned row all stay, and the replacements inherit the freed ordinals. `createAppointments` then attaches the new sessions to the kept row; a consultation or webinar is handed the row's id explicitly, because `consultationId` and `webinarId` are unique. The request's own seat rows stay on the row. When the approval lands with nothing left to pay (a free plan, or a payment that already succeeded), `updateEventStatus` (`lib/booking/allocation/event-data.ts`) confirms the `HELD` seats in the same transaction, whichever mode approved it; a priced request awaiting payment keeps them `HELD` until its capture confirms them.

A row that keeps nothing of the replaced plan (no payment, no held session, no history row) drops that plan's `allocationIdempotencyKey`, so the re-plan's batch stamps its own key and a double submit of it replays instead of running twice.

A reschedule keeps the row the same way, paid or free. When the move released its only session, the new time is written on the same booking, so links from before the move still open it and its `RescheduleRequest` history stays.

### Per-Day Session Cap

Auto-allocation also enforces a per-day session cap -- one call per day for mentorships and two for classes -- so a week's sessions are spread across days rather than stacked onto one. The cap buckets candidate slots by local day, matching the expert's manual-allocation guard so that automatic and manual allocation agree at timezone boundaries (#898).

---

## API Reference

### Endpoint

```
POST /api/appointments/{appointmentId}/reschedule?type={APPOINTMENT_TYPE}
```

### Authentication

Requires an active session. Returns `401 Unauthorized` if not authenticated.

The caller must be a party: the expert or a host-org operator, the learner, or an admin of the funding organization. A STAFF or ADMIN who is not a party is refused with 403 `PLATFORM_RESCHEDULE_DOOR_REQUIRED`; they reschedule through `POST /api/staff/appointments/{appointmentId}/reschedule` (surface `appointments.manage`, step-up, a typed reason, the booking maintenance gate and one `OpsActionLog` row with the sessions before and the release after). That door runs this route under a one-request grant (`lib/booking/platform-reschedule.ts`), so the lock, the CAS transitions, the 24-hour window and the notices are the same. An operator is neither party, so the release counts against neither side's cap; it opens a request with the role `OPERATOR`, which the expert answers and whose expiry puts the original time back. The participant surfaces (the learner and expert appointment menus, the org appointment detail and both reschedule pages) hide Reschedule and Cancel from such an operator and link to the booking's Ops panel instead (`operatorOpsHref` in `lib/backoffice/booking-href.ts`).

### Query Parameters

| Parameter | Required | Values                                           | Description                                                                                                     |
| --------- | -------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `type`    | Yes      | `CONSULTATION`, `MENTORSHIP`, `WEBINAR`, `CLASS` | Determines event-type-specific behavior (which related entity to update, whether partial reschedule is allowed) |

### Request Body

```json
{
  "slotIds": ["slot_abc", "slot_def"]
}
```

| Field     | Type       | Required | Description                                                                                                 |
| --------- | ---------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| `slotIds` | `string[]` | No       | Specific slot IDs to reschedule. Only meaningful for `MENTORSHIP` type. Omit for entire booking reschedule. |
| `slotId`  | `string`   | No       | Legacy single-slot format. Converted to `[slotId]` array internally. Exists for backward compatibility.     |

If the body is empty or carries no slot fields, the system treats it as "reschedule everything" (no specific slot selection). A body that is not JSON answers 400, and a `slotIds` or `slotId` of the wrong shape answers 400 `INVALID_SLOT_IDS` (`RescheduleSlotIdsSchema` in `schemas/appointments.ts`), so a malformed session list never widens into a whole-booking release.

### Idempotency-Key

The route runs inside `withIdempotency` (`lib/api/idempotency.ts`), scoped to `booking.reschedule:<appointmentId>` and the caller. A request that repeats an `Idempotency-Key` with the same body gets the committed 2xx answer replayed (header `Idempotent-Replay: true`) and releases nothing again; one that arrives while the first is still running answers 409 `IDEMPOTENCY_IN_FLIGHT`; the same key with a different body answers 422 `IDEMPOTENCY_KEY_REUSED`. A refusal (any non-2xx) frees the key, so the user can retry after fixing the cause. A claim is completed or freed only by the request that holds it (the write repeats the claim's creation instant), and an expired claim is taken over by one conditional write that repeats the expiry it read, so of two retries only one runs. A claim whose handler died before settling is taken over by a retry after 44 s. That run finds the request the first one opened (it carries the operation's id), releases nothing, and finishes what is left: the auto-confirm, and the bell and email not yet staged. If the request has been answered since, it says so with 409 `PROPOSAL_NOT_OPEN`. ([Lock order and failure posture](./12-concurrency-and-locking.md#lock-order-and-failure-posture-adr-b13)). Every reschedule submit sends one: the time picker (`TimePicker`, through `createSubmissionKeys` in `lib/api/submission-key.ts`) reuses the key while the submission is unchanged and mints a new one when the picks change, ignores a submit while one is in flight, and passes it through `handleReschedule` in `useEventActions` and `useExpertEventActions`; the org detail page's reason-only reschedule does the same. A request without the header behaves as before.

### Response (200)

```json
{
  "success": true,
  "rescheduleType": "individual_session",
  "slotsAffected": 4,
  "message": "4 session(s) marked for rescheduling. Please select new time(s)."
}
```

| Field            | Type      | Description                                                        |
| ---------------- | --------- | ------------------------------------------------------------------ |
| `success`        | `boolean` | Always `true` on 200                                               |
| `rescheduleType` | `string`  | One of `entire_booking`, `individual_session`, `multiple_sessions` |
| `slotsAffected`  | `number`  | Count of individual slots (not sessions) marked tentative          |
| `message`        | `string`  | Human-readable status message                                      |

### Error Responses

| Status | Condition                                                                  | Error Class                | Example Message                                                                              |
| ------ | -------------------------------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------- |
| 401    | Not authenticated                                                          | --                         | `Unauthorized`                                                                               |
| 403    | STAFF/ADMIN non-party without the door                                     | --                         | `PLATFORM_RESCHEDULE_DOOR_REQUIRED`                                                          |
| 400    | Invalid request body or missing `type`                                     | --                         | Varies                                                                                       |
| 409    | Session inside 24 hours, no times named                                    | --                         | `RESCHEDULE_WINDOW`: "This session starts within 24 hours. To move it, propose new times; …" |
| 409    | Trial, operator or started session inside 24 hours                         | `ReschedulePolicyError`    | `RESCHEDULE_WINDOW`                                                                          |
| 400    | A proposed time sooner than 15 minutes (24 hours for a trial or operator)  | --                         | `PROPOSAL_TOO_SOON`                                                                          |
| 404    | Appointment not found                                                      | `AppointmentNotFoundError` | `appointment not found: apt_123`                                                             |
| 404    | Slot ID not found in mentorship                                            | `AppointmentNotFoundError` | `slot not found: slot_xyz, slot_abc`                                                         |
| 423    | The appointment lock is held, or the release ran out of its request budget | --                         | `APPOINTMENT_BUSY`: nothing was changed                                                      |
| 500    | Transaction failure or unexpected error                                    | --                         | `Failed to request reschedule`                                                               |

### Transaction Details

The release runs inside one transaction (`bookingTransaction`) whose limits are cut from the request budget: 22 s from the instant the request started, of which the release must commit by 16 s ([Request budgets](./12-concurrency-and-locking.md#request-budgets)). This means:

- All database writes are atomic -- either everything succeeds or nothing changes.
- A release that cannot start or finish in time rolls back and answers 423 `APPOINTMENT_BUSY`, "We couldn't finish this in time, so nothing was changed. Please try again in a moment."; a refusal frees the `Idempotency-Key`, so the same submission can be sent again.
- Once the release has committed, nothing fails for time: past 22 s no auto-confirm is started, the proposal stays open for the other side, and the route answers 200 with `autoConfirmReason: "APPOINTMENT_BUSY"`.

---

## Event-Type-Specific Behavior

### Comparison Table

| Event Type       | Partial reschedule? | Status field updated              | New status value | Notes                                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------- | --------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Consultation** | No (always entire)  | `status`                          | `PENDING`        | Single session, single appointment. All slots marked tentative.                                                                                                                                                                                                                                 |
| **Mentorship**   | Yes (via `slotIds`) | `status` (entire reschedule only) | `PENDING`        | Supports all three reschedule types. Only an entire reschedule (no `slotIds`) reverts `status` to `PENDING`; a partial reschedule of specific sessions leaves the mentorship status unchanged and re-tentatives only the selected slots.                                                        |
| **Webinar**      | Never rescheduled   | —                                 | —                | The reschedule route refuses it. The host re-times it (`retimeWebinar`, 24 h out, free leave until `retimeDeadlineAt`; the button is "Move"). The moved session gets one `BookingStatusHistory` row (`SCHEDULED` to `SCHEDULED`, reason "Moved to a new time", with the actor).                 |
| **Class**        | Never rescheduled   | —                                 | —                | The reschedule route refuses it. The host moves every session 24 h or more away as a series (`retimeClassSeries`), moves chosen sessions once each (`moveClassSessions`), or cancels one session and schedules a make-up. A series move writes one history row per moved session, the same way. |

**Moving one session of a sold class.** `POST /api/appointments/[appointmentId]/move-sessions` (`moveClassSessions`, `lib/booking/class-session-move.ts`) moves the listed sessions in place, each at least 24 hours away and to a time at least 24 hours away. It shares its commit with the series move (`commitClassMove`, `lib/booking/class-move.ts`): the same locks in the same order, the same free and co-host hours checks, the two-a-day cap and one notice per seat holder. It differs in three ways: each session moves once, no free leave opens, and `movedAt` is not stamped. The move is the session's history row (`sessionMoveReason` in `lib/booking/session-move-record.ts`), which carries the old start; `movedFromReason` is its one reader. A learner who bought before that row may take the session's share back until it starts ([cancellation flow](08-cancellation-flow.md)). The notice promises it only where the page and the door would give it: the payment still holds money, no bank dispute is open on it and the session has not been returned (`openSharePaise`, `lib/booking/moved-session-share.ts`). When the moved sessions can't be read, the page says so with a retry, and the host's move stays off until they are. See [the decision](../decisions/2026-12-22-a-host-can-move-one-session-of-a-sold-class.md).

**How often a whole event moves.** A webinar or class series on which a learner holds a confirmed seat moves twice; the third move answers 409 `MOVE_LIMIT_REACHED` and the screens say to cancel instead (`claimEventMove`, `lib/booking/event-move-limit.ts`). The count is the number of different instants on the booking's history rows with `SOLD_MOVE_REASON`. `GET …/retime` and `GET …/retime-series` answer `movesLeft`. In all three moves the host's own published hours only warn on the screen; a co-host's block. See [the decision](../decisions/2026-12-23-how-often-a-host-may-move-an-event.md).

### Why a missed webinar gets one new date

When a host doesn't join their webinar and that absence is confirmed, they get 3 days to set one new date (owner decision, 24 December 2026). Buyers paid for the webinar, so most would rather have it than a refund; those who wouldn't can leave at once.

- **The door.** The same `POST …/retime`, with the same actors, locks, host and co-host checks, half-hour lattice and 24 hours' notice. `retimeWebinar` takes this path when the webinar has no session ahead and has an open absence (`readMissedWebinar`, `lib/booking/webinar-new-date.ts`). The start may be up to 14 days after the confirmation (`newDateWindow`, `lib/booking/misses.ts`). The host's menu reads "Set a new date", and their home page lists the webinar until the 3 days end.
- **Who has the button.** The expert, and an operator of the organisation that owns the plan on its own booking page (`OrgEventMoveSection`). Both read the same window (`openNewDateWindow`). The organisation's picker offers only the expert's published hours.
- **The rows.** `placeNewDate` moves the missed session from `VOIDED` to `CANCELLED`, keeping its `HOST_ABSENT` outcome, and adds a session with the same number at the new time. A `CANCELLED` row is dead to every reader, so new buyers may buy the new date while places are free, and the earnings wait for the new session only. `RESCHEDULED` was not used: the earnings release and the cancel window read it as a session still owed.
- **Not a move.** The history rows carry `NEW_DATE_REASON`, so the two moves of a sold webinar stay unspent. Moving the new date later does count.
- **Buyers.** Who bought before may leave with a full refund until the new webinar starts, with no 7-day limit. Who buys after gets the ordinary terms.
- **No new date, or missed again.** Everyone is refunded: see [the cancellation flow](08-cancellation-flow.md).

Only a confirmed host absence opens this. A webinar cut short or lost to an outage keeps its refund after 14 days.

**Who the host of a webinar or class is.** The webinar re-time (`POST /api/appointments/[appointmentId]/retime`) and the class moves (`/retime-series`, `/move-sessions`) admit the plan's expert or an operator of the plan's host organisation, resolved by `resolveEventHostActor` (`lib/auth-helpers.ts`). On an organisation's plan the named expert is the host only while an `ACTIVE` member of that organisation with the `EXPERT` persona (`orgPlanEditRefusal` in `lib/enterprise/membership-guards.ts`, the test the event edit gate applies). A removed or suspended expert gets the door's ordinary not-the-host answer, 404 `RETIME_HOST_ONLY` on the re-time and 403 on the series move, unless they are separately an operator of the host organisation. An independent expert's own plan reads no membership.

**Who the expert side of a 1:1 or mentorship move is.** The reschedule, respond and withdraw routes take the plan's expert or an operator of the plan's host organisation as the expert side. On an organisation's plan the named expert is that side only while an `ACTIVE` member of that organisation with the `EXPERT` persona: `isNamedExpertOfPlan` (`lib/enterprise/membership-guards.ts`) is asked by the reschedule route inside its transaction, and by `resolveEventHostActor` behind `actsForRescheduleSide` (`lib/booking/reschedule-side.ts`) for respond and withdraw. A removed or suspended expert gets each door's ordinary not-a-party answer (403 on the reschedule route, 404 on respond, 403 `NO_LONGER_A_PARTY` on withdrawing a move they opened earlier) and is never taken for the learner side. The booking stays movable without them: the learner still asks for a move, a proposal inside the expert's published hours still auto-confirms, an operator of the host organisation answers or opens a move as the expert side, and an unanswered move is restored by the expiry sweep. A trial's expert is `Trial.expertProfileId`, held to the same rule through its plan's organisation (`trialPlanOf`), and an independent expert's plan reads no membership.

### Why Different Status Fields?

Consultations and mentorships use `status` because they follow a request/approval workflow. The learner requests, the expert approves. Setting `status` back to `PENDING` puts the booking back into the approval queue.

Webinars and classes use `status` because they do not have the same request/approval model. Setting `status` to `SCHEDULED` indicates the event needs new time allocation without implying a request/approval step.

### Mentorship Slot Marking: Three Branches

The API has three distinct code paths for marking slots as tentative. Understanding which branch executes is important for debugging:

```mermaid
flowchart TD
    A{"Is it MENTORSHIP type<br/>AND slotIds provided?"}

    A -->|"Yes: Specific slots"| B["Branch 1: Individual/Multiple Session"]
    B --> B1["Filter allMentorshipSlots to slotIds"]
    B1 --> B2["UPDATE appointmentOccurrence<br/>SET isTentative = true<br/>WHERE id IN (validated slot IDs)"]

    A -->|"MENTORSHIP but no slotIds"| C["Branch 2: Entire Mentorship"]
    C --> C1["Fetch ALL appointment IDs<br/>for this mentorship"]
    C1 --> C2["UPDATE appointmentOccurrence<br/>SET isTentative = true<br/>WHERE appointmentId IN (all appointment IDs)"]

    A -->|"Not MENTORSHIP"| D["Branch 3: Non-Mentorship"]
    D --> D1["UPDATE appointmentOccurrence<br/>SET isTentative = true<br/>WHERE appointmentId = {appointmentId}"]

    style B fill:#e3f2fd
    style C fill:#fff3e0
    style D fill:#e8f5e9
```

**Branch 1** (route.ts L155-169): Uses the validated `slotIds` directly. Only those specific slots are marked.

**Branch 2** (route.ts L170-185): Performs an additional query to get all appointment IDs, then marks all their slots. This is more expensive than Branch 1 because it hits the database an extra time to resolve appointment IDs.

**Branch 3** (route.ts L186-192): The simplest path. Just marks all slots in the single appointment referenced by the URL.

---

## Slot Lifecycle During Reschedule

### State Diagram

```mermaid
stateDiagram-v2
    [*] --> Allocated: Expert allocates initial slots
    Allocated: isTentative = false
    Allocated: startsAt / endsAt set
    Allocated: appointmentId linked

    Allocated --> Tentative: Learner requests reschedule
    Tentative: isTentative = true
    Tentative: Original startsAt/endsAt preserved
    Tentative: Slot is NOT deleted

    Tentative --> ReAllocated: Expert runs allocation
    ReAllocated: isTentative = false
    ReAllocated: New startsAt/endsAt assigned
    ReAllocated: Same slot record, updated times

    Tentative --> Abandoned: No action taken (24+ hours)
    Abandoned: isTentative still true
    Abandoned: Stale after 24+ hours

    Abandoned --> CleanedUp: Cron job removes (24h)
    CleanedUp: Slot deleted from DB
    CleanedUp: Event may need manual review

    ReAllocated --> Tentative: Learner reschedules again
```

### State Transition Table

| From State            | To State                 | Trigger                        | Database Change                                      |
| --------------------- | ------------------------ | ------------------------------ | ---------------------------------------------------- |
| Allocated (confirmed) | Tentative                | Learner calls POST /reschedule | `isTentative` = `true`                               |
| Tentative             | Re-allocated (confirmed) | Expert approves/allocates      | `isTentative` = `false`, `startsAt`/`endsAt` updated |
| Tentative             | Abandoned                | No action for 24+ hours        | No change (still `isTentative` = `true`)             |
| Abandoned             | Cleaned up               | Cron job fires                 | Slot record deleted                                  |
| Re-allocated          | Tentative                | Learner reschedules again      | `isTentative` = `true`                               |

### What "Tentative" Means in Practice

A tentative slot is a slot that:

- Still exists in the database (not deleted).
- Still has its old `startsAt` and `endsAt` values (the times it was originally scheduled for).
- Is flagged with `isTentative: true` so the system knows it needs new times.
- Is **not** counted as a "real" upcoming session for the learner.
- **Is** counted by the auto-allocation algorithm to preserve the original slot count.

Think of it as a placeholder. The slot is saying: "I represent a session that needs to happen, but my current time is no longer valid. Please give me a new time."

---

## Reschedule vs Cancellation: A Comparison

Understanding the difference between rescheduling and cancellation is important because they are often confused, but they have fundamentally different implications for payments, slots, and user experience.

### Side-by-Side Comparison

| Aspect                   | Reschedule                                          | Cancellation                                                |
| ------------------------ | --------------------------------------------------- | ----------------------------------------------------------- |
| **Intent**               | Change the time, keep the booking                   | End the booking entirely                                    |
| **Payment**              | No payment operation. Original payment reused.      | Refund may be issued (full or partial depending on policy). |
| **Slots**                | Marked `isTentative: true`, awaiting new times      | Deleted or marked cancelled                                 |
| **Event status**         | Reverts to `PENDING` / `SCHEDULED`                  | Changes to `CANCELLED`                                      |
| **Expert action needed** | Yes -- must re-allocate slots                       | No -- booking is done                                       |
| **Learner can undo**     | No (but can reschedule again after re-allocation)   | No (must rebook and pay again)                              |
| **Earnings impact**      | None. Expert earnings unchanged.                    | Earnings may be clawed back or adjusted.                    |
| **Time restriction**     | 24 hours before any affected slot                   | Varies by cancellation policy                               |
| **Partial support**      | Yes (for mentorships: individual/multiple sessions) | Depends on implementation                                   |

### Flow Comparison Diagram

```mermaid
flowchart LR
    subgraph Reschedule["Reschedule Flow"]
        R1["Learner initiates"] --> R2["Slots marked tentative"]
        R2 --> R3["Event status: PENDING"]
        R3 --> R4["Expert re-allocates"]
        R4 --> R5["Slots confirmed with new times"]
        R5 --> R6["Booking continues<br/>No payment change"]
    end

    subgraph Cancel["Cancellation Flow"]
        C1["Learner initiates"] --> C2["Slots removed/cancelled"]
        C2 --> C3["Event status: CANCELLED"]
        C3 --> C4["Refund calculated"]
        C4 --> C5["Refund issued to learner"]
        C5 --> C6["Booking ends<br/>Earnings adjusted"]
    end

    style R6 fill:#c8e6c9
    style C6 fill:#ffcdd2
```

### When Should a User Reschedule vs Cancel?

| Situation                                 | Recommended Action             | Why                                                               |
| ----------------------------------------- | ------------------------------ | ----------------------------------------------------------------- |
| "I can't make Tuesday but Thursday works" | Reschedule                     | Same service, different time. No payment friction.                |
| "I no longer need this service"           | Cancel                         | The booking serves no purpose.                                    |
| "The expert isn't a good fit"             | Cancel                         | Rescheduling won't fix a fit problem.                             |
| "I'm traveling for 2 weeks"               | Reschedule (specific sessions) | Only move the affected sessions, keep the rest.                   |
| "I want to pause for 3 months"            | Depends on policy              | May need cancellation + rebooking, or a mentorship pause feature. |

---

## Payment Handling

Rescheduling does **not** trigger any payment operations:

| Concern         | Behavior                                                |
| --------------- | ------------------------------------------------------- |
| New charge      | None. No new payment is created.                        |
| Refund          | None. No refund is issued.                              |
| Payment record  | Stays `SUCCEEDED`, unmodified.                          |
| Expert earnings | Status unchanged (`PENDING` / `READY` / `PAID`).        |
| Hold period     | Not reset -- continues from original payment timestamp. |
| Invoice         | Unchanged. Original invoice remains valid.              |

The original payment covers the new slots once the expert re-allocates. From the payment system's perspective, a reschedule is invisible -- it only affects appointment slots and event statuses, not financial records.

**Cross-reference:** [`docs/finance/30-refunds-disputes/01-refunds.md`](../finance/30-refunds-disputes/01-refunds.md)

---

## Error Scenarios and Edge Cases

### Scenario 1: A Session Within 24 Hours

**What happens:** The learner (or the expert) wants to move a session that starts in 18 hours.

**System behavior:** The route loops through every released session. One starts inside 24 hours, so the move is an agreed one: with proposed times the request opens and waits for the other side, whose deadline is the session's start (`computeProposalExpiry`); with no times it is refused.

**Result:** With times, 200 with `outcome: "AWAITING_ANSWER"`. Without, 409 `RESCHEDULE_WINDOW`: "This session starts within 24 hours. To move it, propose new times; the other person has to accept one before the session starts." A trial, a platform operator's release and a session that has started keep the plain 24-hour refusal.

**Frontend handling:** Both reschedule pages list sessions inside 24 hours, hide "Any time works" for them, and say that the other person must accept at least 15 minutes before the session starts.

### Scenario 2: Slot ID Not Found

**What happens:** The frontend sends `slotIds` that include an ID that does not exist in the mentorship.

**System behavior:** After filtering `allMentorshipSlots` by the provided `slotIds`, the API checks if the result count matches:

```typescript
if (slotsToReschedule.length !== slotIds.length) {
  const foundIds = slotsToReschedule.map((s) => s.id);
  const missingIds = slotIds.filter((id) => !foundIds.includes(id));
  throw new AppointmentNotFoundError("slot", missingIds.join(", "));
}
```

**Result:** `404 Not Found` with message listing the missing slot IDs.

**When this happens:** Stale data in the frontend (another tab deleted the slot), race conditions, or frontend bugs sending incorrect IDs.

### Scenario 3: Abandoned Reschedule

**What happens:** A party releases a session (with or without proposed times) and nobody answers or places it.

**System behavior:** Every party release opens a `RescheduleRequest` with a stored `expiresAt`. The `expire-reschedule-proposals` sweep, every 15 minutes, expires it under the appointment lock and restores the booking as the release found it: the released sessions go back to `SCHEDULED` (an unpaid hold stays tentative) and the parent goes back to its origin status. Both parties are told. If the original time was booked meanwhile, the sweep expires the request without the restore and counts it as `proposalsExpiredUnrestored`; the parent is parked and the parked-consultation sweep refunds a consultation nobody places within 7 days.

**Example:** Priya releases Thursday 18:00 on Monday 10:00 with "Any time works". Hannah does not place it. The request expires on Wednesday 18:00 (24 hours before the session), and Thursday 18:00 is confirmed again.

### Scenario 4: Concurrent Reschedule Attempts

**What happens:** Two tabs or two users (if somehow both have access) try to reschedule the same appointment simultaneously.

**System behavior:** The appointment lock serialises the two requests, and the transaction provides further protection. Prisma transactions use database-level isolation, so:

- The first transaction to commit wins.
- The second transaction may see stale data (slots already marked tentative) and could:
  - Mark already-tentative slots as tentative again (no-op, idempotent).
  - Update the status to PENDING when it is already PENDING (no-op).
  - In most cases, both succeed without conflict since `SET isTentative = true` is idempotent.

**Risk:** The real risk is not data corruption but user confusion. Both tabs show success, but only one set of slot selections is meaningful. The expert sees the combined effect (all slots from both requests marked tentative).

### Scenario 5: Appointment Not Found

**What happens:** The `appointmentId` in the URL does not match any record.

**System behavior:** The `findUnique` call returns `null`, and the API throws:

```typescript
if (!appointment) {
  throw new AppointmentNotFoundError("appointment", appointmentId);
}
```

**Result:** `404 Not Found` with message: "appointment not found: {appointmentId}".

**When this happens:** Stale links, deleted appointments, or incorrect URL construction.

### Scenario 6: Transaction Timeout

**What happens:** The release cannot commit by 16 s into the request: the lock wait or the reads ran long, the pool gave no connection, or the transaction passed its limit.

**System behavior:** The write is not started, or Prisma rolls it back at its timeout. Nothing changes.

**Result:** `423 APPOINTMENT_BUSY` with message: "We couldn't finish this in time, so nothing was changed. Please try again in a moment."

**When this happens:** Very large mentorships (hundreds of appointments), database performance issues, or lock contention from concurrent operations.

---

## Known Issues

Five issues have been validated against the codebase. All are legitimate and tracked for resolution.

### Issue 1: slotIds vs Session-Based Selection

**Priority:** HIGH | **Status:** Partially addressed ([#448](https://github.com/Practitionist/familiarise_web/issues/448)) — the API responses and `rescheduleType` are now session-based, so the user-facing semantics no longer mislead. The request contract still accepts `slotIds[]`, so migrating the request itself to `appointmentIds[]` remains the Phase 3 work.

**The problem:** The API accepts `slotIds[]` (individual 30-minute time blocks) instead of `appointmentIds[]` (logical sessions). There is no session-level abstraction in the API contract.

**Why this matters:** A "session" from the user's perspective is a 1-hour call, but in the database it is represented as 2 slots of 30 minutes each. The frontend must maintain the mapping between sessions and their underlying slots. This mapping is fragile because:

- If the slot duration changes (e.g., 15-minute slots for shorter sessions), the frontend code breaks.
- The frontend must group slots by appointment to display them as "sessions," adding complexity.
- Slot IDs are database-generated UUIDs with no inherent session grouping.

**Example of the fragility:** The learner sees "Session 5 - Monday 10:00 AM" but the frontend must know that this is `["slot_5a", "slot_5b"]` and send both IDs. If it only sends `"slot_5a"`, the API marks half a session as tentative and half as confirmed -- an invalid state.

**Planned fix:** Migrate to `appointmentIds[]` in a new endpoint version. The API would resolve appointment IDs to their constituent slots internally, removing the burden from the frontend.

### Issue 2: Status Always Set to PENDING

**Priority:** HIGH | **Status:** FIXED — a partial reschedule no longer flips the whole mentorship to `PENDING`.

**The former problem:** A mentorship reschedule used to set the mentorship's `status` to `PENDING` unconditionally, regardless of whether it was a partial or full reschedule.

**Why this mattered:** Consider a 48-session mentorship where the learner reschedules 1 session. Setting the entire mentorship to `PENDING` implied the whole mentorship needed re-approval, which:

- Removed it from the "active" list and placed it in the "pending" queue.
- Could confuse the expert into thinking the entire mentorship needed attention.
- The other 47 sessions were fully confirmed and should not have appeared to need action.

**The fix:** For partial reschedules (`individual_session` or `multiple_sessions`), the mentorship keeps its existing status (for example `APPROVED`) and only the rescheduled slots are re-tentatived and stamped `completionStatus = RESCHEDULED`. Only an entire (`entire_booking`) reschedule re-enters `PENDING`.

### Issue 3: No Partial Reschedule Tracking Field

**Priority:** MEDIUM | **Status:** Planned (Phase 2)

**The problem:** The Mentorship model has no `sessionsAwaitingReschedule` counter or similar field. The only way to determine which sessions need rescheduling is to query all slots and check individual `isTentative` flags.

**Why this matters:** The expert's dashboard must load all slots for every pending mentorship to compute reschedule badges and counts. For large mentorships (48+ sessions, 96+ slots), this is:

- Expensive in terms of database queries.
- Slow to render on the frontend.
- Error-prone because the count must be computed at display time rather than read from a field.

**Planned fix:** Add a `sessionsAwaitingReschedule` integer field to the Mentorship model. The reschedule API would increment it, and the allocation service would decrement it upon re-allocation.

### Issue 4: 24-Hour Validation on Individual Slots

**Priority:** LOW | **Status:** Works, not optimal

**The problem:** Each 30-minute slot is validated independently against the 24-hour window. The validation is not session-aware.

**Why this matters in theory:** A session spanning midnight (e.g., 23:30-00:30) has two slots: one before midnight (23:30-00:00) and one after (00:00-00:30). If the current time is 00:15 on the session day:

- Slot 1 (23:30-00:00): Already in the past (negative hours) -- would be rejected.
- Slot 2 (00:00-00:30): Only 0.25 hours away -- would also be rejected.

In practice, this edge case is unlikely because sessions rarely span midnight. But the principle is wrong: we should validate at the session (appointment) level, not the individual slot level.

**Planned fix:** Validate based on the earliest `startsAt` of the appointment (session), not each slot independently.

### Issue 5: Toast Shows Slot Count, Not Session Count

**Priority:** HIGH | **Status:** FIXED ([#448](https://github.com/Practitionist/familiarise_web/issues/448) follow-up) — the reschedule API now returns `sessionsAffected` (the count of distinct appointments) alongside `slotsAffected`, derives `rescheduleType` from sessions, and the learner toast displays the session count. A one-hour (two-slot) session now correctly reports one session rather than "2 sessions".

**The problem:** The API returns `slotsAffected` (e.g., 72 slots for 18 four-slot sessions), and the frontend displays this as a session count. The user sees "72 sessions marked for rescheduling" when it should say "18 sessions."

**Why this matters:** This is a direct user-facing confusion. If a learner reschedules 3 sessions (6 slots), they see "6 sessions marked for rescheduling" and may think the system malfunctioned, rescheduling more than they intended.

**Example:**

- Mentorship: 18 sessions, each 2 hours (4 slots of 30 minutes each).
- Learner reschedules 5 sessions.
- API returns `slotsAffected: 20` (5 sessions x 4 slots).
- Frontend displays: "20 session(s) marked for rescheduling."
- Learner panics: "I only picked 5!"

**Planned fix:** Add a `sessionsAffected` field to the API response that counts unique appointments affected, not individual slots. The frontend should display `sessionsAffected` to the user and keep `slotsAffected` for debugging.

### Fix Roadmap

| Phase   | Scope                       | Issues Fixed                                           | Breaking Change? |
| ------- | --------------------------- | ------------------------------------------------------ | ---------------- |
| Phase 1 | API response + status logic | #2 (PENDING status, fixed), #5 (slot vs session count) | No               |
| Phase 2 | Schema migration            | #3 (tracking field)                                    | No (additive)    |
| Phase 3 | New endpoint                | #1 (slotIds to appointmentIds)                         | Yes              |
| Phase 4 | Optimization                | #4 (session-aware validation)                          | No               |

---

## Related Documents

- [Architecture](./01-architecture.md) -- Slot services (calculation, validation, allocation)
- [API Reference](./04-api-reference.md) -- Validate and allocate endpoints (used after reschedule)
- [Rescheduling Payment Flow](../finance/30-refunds-disputes/01-refunds.md) -- Payment reuse details
- [Cancellation Payment Flow](../finance/30-refunds-disputes/01-refunds.md) -- When user cancels instead of rescheduling

## The response loop (2026-08-14, #1163 / #1169 PR 4)

A proposal can now be answered by the other side. `POST /api/appointments/[appointmentId]/reschedule/respond` with `{ "action": "accept" }` re-validates the proposed times through the full allocator (manual mode under the expert-wide lock — the same machinery auto-confirm uses, so nothing is written unless validation commits) and finalizes the request to `ACCEPTED`; `{ "action": "decline" }` is a guarded transition to `DECLINED` that restores the released sessions to their original times (`restoreRescheduledBooking`), answered as `DECLINED`; when an original time was booked while the proposal was open, the decline still commits and those sessions stay released in the expert's allocate queue, answered as `RELEASED`. The initiator's own exit remains `withdraw`, which restores the booking. Authorization is the counterparty alone, with the withdraw route's anti-oracle 404 discipline. Both routes judge a side with one helper, `actsForRescheduleSide` in `lib/booking/reschedule-side.ts`: respond asks it about the side that did not open the request, and withdraw asks it about the side that did, so an initiator who has since lost authority over the booking (an operator who left the host organization, for example) gets 403 `NO_LONGER_A_PARTY` instead of a withdrawal. The learner's event reads now carry the live proposal (`rescheduleRequests` with `proposedSlots`), so an expert-initiated reschedule finally renders on the learner side instead of an indefinite "Awaiting schedule confirmation". Admins of the organization funding a booking may cancel and reschedule it, acting on the payer side of the policy tiers; their proposals carry the learner role, so the same auto-confirm consent rules apply.

Two refusals guard the accept path specifically, because accept is the action that moves the booking's slots to new times. A proposal that has passed its `expiresAt` is refused with `PROPOSAL_EXPIRED` before the allocator is asked for anything. The deadline is also part of the final write: the `ACCEPTED` transition carries `expiresAt > now` in its `WHERE`, so an acceptance that passed the preflight but reaches its commit after the deadline moves nothing and answers the same `PROPOSAL_EXPIRED`. A trial's confirmation (`confirmTrialProposal` in `lib/booking/trial-reschedule.ts`, for `ACCEPTED` and `AUTO_ACCEPTED`) carries the same deadline in its write. The deadline cannot be inferred from the status alone: `expireRescheduleProposals` runs every 15 minutes, so a lapsed proposal remains `PENDING_REVIEW` for up to 15 minutes after it stops being answerable. The deadline is `min(now + 72h, earliest released session − 24h)`, or the session's start for a proposal opened inside 24 hours, so a late acceptance never moves a session after it was due to start. The race between that check and the final transition needs no lock of its own, since `EXPIRED` is not an allowed from-state for `ACCEPTED` and a cron that wins the race therefore makes the transition fail rather than accept. A booking carrying a live payment dispute is refused with `DISPUTE_ACTIVE`, matching the freeze that the cancel and reschedule routes already apply: while a dispute is contested the booking's state is evidence and must not move. That guard sits deliberately after the counterparty check rather than before it, because answering `409` to an unauthorized caller would turn the endpoint into the dispute oracle that the surrounding 404 discipline exists to prevent. Decline is exempt from both refusals, as it moves nothing.

## Confirming a proposal without declining it (2026-09-05, #1340)

Both confirmation paths — the learner-initiated auto-confirm in `lib/booking/reschedule-auto-confirm.ts` and the explicit accept in `lib/booking/reschedule-respond.ts` — are one atomic transaction. They call `allocate` (`lib/booking/allocation`) in manual mode under the expert-wide lock, so the full availability, cap and conflict validation happens before anything is written, and they pass an `inTx(tx)` hook. The allocator runs the hook inside its own transaction after the status compare-and-swap, and the hook closes the proposal from `PENDING_REVIEW` to `AUTO_ACCEPTED` or `ACCEPTED` (`closeConfirmedProposal` in `lib/booking/reschedule-confirm.ts`). If the proposal is no longer open, because it expired, was withdrawn or was declined in the meantime, the hook throws 409 `RESCHEDULE_NO_LONGER_OPEN` and the entire move rolls back. The booking therefore never moves while its proposal says something else. Earlier versions committed the move first and closed the proposal in a second transaction, which could leave a moved booking with a refusal in its audit trail.

The allocator's final act inside that transaction is `resolveConsumedPreferenceRequests`, which closes every open reschedule proposal whose released slots the newly placed times replace. That sweep exists because placing times on the calendar is itself an answer: a competing proposal must not keep holding its `openForAppointmentId` reservation once the session has been moved. A request that named no times ("Any time works", with or without a stated preference) asked for any new time, so placing one fulfils it and it closes `ACCEPTED`; a request that named times and got different ones closes `DECLINED`. Until #1340 the sweep had no way to tell a competing proposal from the one it was serving, so a confirmation superseded itself. The proposal was marked `DECLINED` inside the allocator's transaction, the caller's compare-and-swap then matched zero rows and threw `IllegalTransitionError`, and the booking moved while its audit trail recorded a refusal. Auto-confirm swallowed the error and answered `autoConfirmed: false` to a learner whose session had already been rescheduled, and the explicit accept rethrew it as a `409` and never sent the MOVED notification.

Both callers therefore pass `excludeRescheduleRequestId` on the allocation request, and the sweep adds `id: { not: … }` to its supersede query. The exclusion is opt-in and deliberately narrow: an allocation that is not confirming a specific proposal — an expert placing different times by hand, or any ordinary re-plan — still supersedes every open proposal on those slots exactly as before.

Accept now also runs inside `withAppointmentLock`, the same per-appointment atom the cancel and reschedule routes take. Accept is a lifecycle mutation that moves this appointment's slots, and the allocator's own locks are keyed by expert and by learner rather than by appointment, so an accept and a concurrent cancellation of the same booking never contended for anything. The lock order is unchanged, because the appointment atom is the coarsest key and is taken before the allocator acquires its own. A caller that arrives while another mutation holds the appointment receives `423 APPOINTMENT_BUSY`, and a caller that arrives while the locking service is unreachable receives `503 BOOKING_LOCK_UNAVAILABLE`, both matching the reschedule route's answers. An accept whose allocation met a held allocator lock, or ran out of the request budget before its write committed, answers 409 `LOCK_CONTENTION` with "We couldn't confirm these times just now, so nothing was changed. Please try again in a moment."; the proposal stays open.

## Expiry restores the booking, and withdraw can meet a taken time (2026-09-28, #1846)

A proposal that nobody answers normally leaves the booking as it was before the reschedule (#1527 decision 9); the exception, an original time that was taken in the meantime, is described below. The restore moved into `lib/booking/reschedule-restore.ts`, and the initiator's withdrawal and the expiry sweep both call its `restoreRescheduledBooking`. A move opened by an organisation actor can also be withdrawn by anyone acting for that same side: the learner for a sponsor admin's move, the plan's expert for a host-organisation operator's (`rescheduleWithdrawAuthority` in `lib/booking/reschedule-withdraw.ts`). The booking detail read stamps `viewerMayWithdraw` from the same rule, and the proposal card then reads "Your organisation asked to move this booking" with the button "Keep my time". The sweep expires each lapsed proposal under the appointment lock and restores the booking in the same transaction, so an answer or a cancel cannot interleave with the restore. Decline takes the same restore, and leaves the slots released for the expert's allocate queue only when an original time was taken.

A restore flips the released rows back to confirmed, and that can meet the `occurrence_no_confirmed_overlap` constraint (SQLSTATE 23P01) when the expert's original time was booked while the proposal was open. The two callers answer that differently. Withdraw rolls back whole and answers 409 `ORIGINAL_TIME_TAKEN` instead of a raw 500, and the proposal stays open so that the parties can agree a new time. The sweep reports the miss, expires the proposal without the restore, leaves the slots released, and counts the row in its result as `proposalsExpiredUnrestored`.

When a restore brings at least one slot back, both parties hear that the original time stands through the `EXPIRED` outcome of the existing `appointment-rescheduled` Novu family and its email, sent by `notifyRescheduleRestored` in `lib/booking/reschedule-outcome-notice.ts`. The withdraw notice uses the same helper. The lifecycle view of this change is in [06-booking-lifecycle.md](./06-booking-lifecycle.md), and the job itself is documented in [13-cron-jobs-and-background-tasks.md](./13-cron-jobs-and-background-tasks.md).

## Unknown origin is refused, not guessed

When a withdrawn or expired proposal is restored, `restoreRescheduledBooking` reads the origin status from the `BookingStatusHistory` row the reschedule wrote. If that row is missing or its `fromStatus` is the unknown marker, the consultation arm now writes nothing, as the mentorship arm always did, and reports once to Sentry as an expected event. It no longer restores to `APPROVED`, because that could confirm a booking whose payment was never made. Parking such a booking in a visible state instead is a separate state-machine decision that has not been taken.

## Reschedule caps, per session on both sides

Each side may move each session (its ordinal) at most twice: the learner (`MAX_LEARNER_RESCHEDULES`) and the expert (`MAX_EXPERT_RESCHEDULES`), both in `lib/booking/reschedule-caps.ts`. The count comes from the `RescheduleRequest` rows that really moved sessions (`countedReleases` in `lib/booking/released-sessions.ts`): a withdrawn request, one whose ending restored the booking (`restoredAt`) and one a payment dispute's freeze closed cost nothing. `priorReschedules` counts, per ordinal, the requests of one side that released it, and the route refuses a release that names an ordinal already moved twice by that side (`learnerCapReached`, `expertCapReached`, both over `sessionCapReached`).

- A learner over the cap gets 422 `MAX_RESCHEDULES_EXCEEDED`: "You can move each session at most 2 times."
- An expert over the cap gets 409 `EXPERT_RESCHEDULE_CAP` (`expertRescheduleCapMessage`). On a plan it reads "You've already moved this session 2 times. If its time no longer works, use "I can't make this session" on it: the session goes back to the learner's plan." (the expert's drop, `docs/booking/08-cancellation-flow.md`); on a consultation it names cancelling and the reliability record. The toast title is "No moves left for this session".
- A trial is one session: each side may move it once (`MAX_TRIAL_RESCHEDULES_PER_SIDE`, `trialCapReached`).

Example: on a 24-session plan an expert who moved sessions 3 and 7 can still move session 12, and can move session 3 once more; a third move of session 3 is refused. A single-session consultation is unchanged in effect: its one session may be moved twice by each side.

## Deprecated & Superseded Approaches

1. **Closing the proposal after the move in a second transaction.** Replaced by the in-transaction hook.
2. **Restoring an unknown origin to `APPROVED`.** Replaced by refusing to write.
3. **Leaving released slots released when a proposal expires.** Expiry now normally restores the booking as it was. The exception is an original time that was booked while the proposal was open: the restore then fails on the overlap constraint, and the slots stay released.
4. **Re-planning a sold webinar or class with Manage timings.** It replaced live sessions with no notice and no free leave. The allocator now refuses it with 409 `USE_RETIME`; a webinar is re-timed and a class moves as a series.
5. **A webinar or class row in the reschedule table that marked slots tentative.** Group events never went through the reschedule route in practice; the table now names the re-time and series-move doors.
6. **Filing every pending move by status.** Every open move read as a request: "Waiting on expert" for the learner and Requests for the expert, whichever side had proposed it, so an expert's proposal sat in the learner's waiting tab. The list now files it by who answers next.
7. **A preference-only move with no stated preference closed `DECLINED`.** Placing the new time now closes it `ACCEPTED`.
8. **Withdraw for the initiator only.** A learner whose sponsor admin opened a move, or an expert whose host-organisation operator did, could not take it back. Anyone acting for the side that opened it now can.
9. **A webinar re-time and a class series move that wrote no session history.** Each moved session now gets one row with the actor.
10. **An expert cap of two reschedules per booking in total.** A long plan let its expert move two sessions in its whole life, then left only cancelling the plan or not showing up. The expert's cap now counts per session, the learner's rule.
11. **A webinar or class host judged by the plan alone.** The re-time and the series move admitted the expert named on the plan without reading their membership, so an expert removed from or suspended in the organisation that owns the plan could still move its sessions. The host check now applies the active-expert rule.
12. **A timings URL that answered Not found for a consultation or mentorship with a confirmed session.** An old link or bookmark gave the expert no way on. It now shows the allocate page's own pointer to Reschedule.
13. **Deleting the booking row on a re-plan when nothing protected it.** An unpaid request answered with different times, a draft class and an unsold webinar came back under a new id, and every link to the old one answered "not found". The row is now kept and only its replaceable sessions are freed.
14. **A free request approved from the learner's own times kept its seats `HELD`.** No capture ever confirmed them, so the learner got no "host is live" bell and the seat never became `ATTENDED`. Every approval with nothing left to pay now confirms the held seats.
15. **A 1:1 or mentorship expert side judged by the plan alone.** The reschedule, respond and withdraw routes took the expert named on an organisation's consultation or mentorship plan without reading their membership, so a removed or suspended expert could still move the booking. Each now applies the active-expert rule.
16. **Only two ways to change a sold class's dates.** A host moved every upcoming session, or cancelled one and owed a make-up that counted as a miss. One session with 24 hours' notice now moves on its own.
17. **Deleting an unpaid booking a move had emptied.** The free 1:1 came back under a new id, so older links answered Not found and its move history started empty. The row is now kept and reused.
18. **A crashed reschedule that blocked its key for a day.** A second run could not tell that the first had released the booking, so the door never let one start. The request now carries the operation's id.
19. **A staff release with no way back.** It opened no request, so if the expert never placed a new time the booking stayed released until someone cancelled it by hand.
