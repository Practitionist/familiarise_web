---
title: The scheduling glossary
type: reference
band: 00-foundations
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# The scheduling glossary

What each scheduling word means in code. In copy that customers read, "session" means one occurrence of a call. In code, that thing is an `AppointmentOccurrence`, and the only `Session` model belongs to sign-in.

## From offered hours to a call

Look for where rows start to exist: nothing before checkout is stored except the offered hours.

```mermaid
flowchart LR
  accTitle: From an availability window to a meeting
  accDescr: An expert's availability window is cut into bookable intervals that are only computed. Checkout writes an appointment with its occurrences. An occurrence gets a meeting when its call is first started, and a programme meter counts engagements.
  W["Availability window"] -->|"computed, not stored"| I["Bookable interval"]
  I -->|"checkout"| A["Appointment"]
  A -->|"one or more"| O["Appointment<br/>occurrence"]
  O -->|"first call start"| M["Meeting"]
  A -->|"if sponsored"| E["Engagements on<br/>the member's seat"]
```

## The terms

| Term                   | In code                                                | What it is                                                                                                                      |
| ---------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Availability window    | `AvailabilityWindowWeekly`, `AvailabilityWindowCustom` | Hours an expert offers, weekly or one-off. Never booked directly: experts edit them, and the scheduling engine only reads them. |
| Bookable interval      | `TIntervalTiming`, cut from `AvailabilityInterval`     | A plan-length cut of availability shown in the picker. It is computed on request and never stored.                              |
| Appointment            | `Appointment`, typed by `AppointmentsType`             | The booking that owns calls: one per consultation or mentorship, one per webinar or class for all its seats.                    |
| Appointment occurrence | `AppointmentOccurrence`                                | One held call, the unit that is scheduled, attended and rated.                                                                  |
| Engagement             | `ProgramAssignment.engagementsUsed`                    | One unit on a programme's meter, so here the word means money.                                                                  |
| Meeting                | `Meeting`                                              | The Stream.io video call record of one occurrence.                                                                              |
| Trial                  | `Trial`, `TrialStatus`                                 | A first call on a mentorship plan, free or paid by the learner.                                                                 |
| Extra session          | an `Appointment` of type `EXTRA_SESSION`               | A free call an expert adds to a sold class or mentorship.                                                                       |
| Auth session           | Better Auth's `Session`, `useSession`                  | A signed-in browser. Nothing to do with scheduling.                                                                             |

## Rules that go with the terms

| Rule                                                                                                                                                             | Enforced by                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| A weekly window is a local wall-clock time in an IANA time zone, so a 09:00 New York window stays at 09:00 through daylight-saving changes.                      | `utils/schedule/weekly-projection.ts`            |
| Adjacent windows are offered as one interval, which keeps the ids of every window covering it (`availabilityWindowIds`).                                         | `utils/scheduling-engine/intervals.ts`           |
| Each appointment type has exactly its own parent link: one of the four booking ids, none for a trial, and the parent appointment for an extra session.           | constraint `appointment_parent_matches_type`     |
| One expert never holds two confirmed occurrences at the same time.                                                                                               | constraint `occurrence_no_confirmed_overlap`     |
| `ordinal` is the call's position in its appointment. A replacement after a reschedule keeps it, and it is unique among live rows.                                | index `appointment_occurrence_live_ordinal_key`  |
| `isTentative` is true while a hold waits for payment. It turns false when the capture is confirmed, or at checkout when nothing is left to collect.              | `handlePaymentSuccess` and the checkout handlers |
| `completionStatus` is `SCHEDULED`, `COMPLETED`, `UNVERIFIED` (past, with no record), `CANCELLED`, `RESCHEDULED` or `VOIDED` (the host side lost too much of it). | the `OccurrenceCompletionStatus` enum            |
| `AppointmentParticipant` is the only list of who is on a booking.                                                                                                | unique `appointmentId` and `userId`              |
| A meeting row is created when the call is first started, not at confirmation, so a confirmed occurrence without one is normal.                                   | `lib/meetings/occurrence-meeting.ts`             |
| The Stream call id is `occurrence-<id>`, or `occurrence-<id>-r<suffix>` after a rebuild.                                                                         | `actions/stream/meetings/meeting.action.ts`      |
| Attendance is Stream's settled record, stored as `MeetingPresence` rows once `Meeting.attendanceSettledAt` is set.                                               | `lib/meetings/settle-attendance.ts`              |

An appointment and its occurrences are written at checkout, stay tentative until the money is confirmed, and are moved to a finished status after the call (`auto-complete-appointments` and the outcome sweep).

**Engagements.** A consultation and a webinar count one at checkout, a class one for each session bought, and a mentorship one for each session when it is scheduled. Trials and extra sessions count nothing. [Funding and programmes](03-funding-and-programs.md#what-is-metered-and-when) has the money side.

**Trials.** A trial can carry an `organizationId`, which needs the learner to be an active member with the learner persona. It is attribution for conversion figures only: a paid trial charges the learner, never the organisation.

**Extra sessions.** A class or mentorship may have one for every four sold sessions, rounded up, up to 14 days after the last sold session or the end of the plan.

## Words that are not identifiers

- `sessionDurationInHours`, `totalSessions` and `sessionsPerWeek` on a plan count **occurrences per plan**. They are not video calls or sign-in sessions, and nothing else may be named `Session`.
- "Enterprise referrals" is not a feature. The phrase has meant three unrelated things: trial attribution (`Trial.organizationId`), the rule that personal referral credits cannot be spent on organisation-funded bookings, and consumer referral qualification. An acquisition incentive for organisations, if one is ever wanted, would be a new subsystem.

## Where in code

`prisma/schema.prisma` for the models; `prisma/migrations/0_baseline_04_booking_guards/migration.sql` for the overlap and ordinal guards; `utils/scheduling-engine/` for intervals and conflicts; `lib/booking/` for allocation and extra sessions. The booking domain starts at [the booking pages](../../booking/README.md).

## Deprecated & Superseded Approaches

Older issues and notes use the retired names below. Read them through this table; nothing in CI refuses them, so review has to.

| Retired                                                              | Current                                                                           |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `SlotOfAvailabilityWeekly`, `SlotOfAvailabilityCustom`               | `AvailabilityWindowWeekly`, `AvailabilityWindowCustom`                            |
| `SlotOfAppointment` (one row per 30 minutes), `SlotCompletionStatus` | `AppointmentOccurrence` (one row per call), `OccurrenceCompletionStatus`          |
| `RescheduleProposedSlot`, `releasedSlotIds`, `ratedSessionAt`        | `RescheduleProposedTime`, `releasedOccurrenceIds`, `ratedOccurrenceAt`            |
| `MeetingSession`, `MeetingRecordingConsent`                          | `Meeting`, `RecordingConsent`                                                     |
| `TrialSession`, `SessionType`, `Feedback`                            | `Trial`, `OfferingFormat`, `PlatformFeedback`                                     |
| `slotOfAppointmentId` on feedback                                    | `appointmentOccurrenceId` (empty means the whole booking)                         |
| The four `Collaborator` permission flags                             | `Collaborator.tier`                                                               |
| `SlotAllocationService`, `SessionVM`, `/api/slots/*`, `slot-<id>`    | `lib/booking/allocation/`, `OccurrenceVM`, `/api/scheduling/*`, `occurrence-<id>` |

The implicit slot-to-user join is now `AppointmentParticipant`. Renaming `Class` to `Cohort` was considered and reversed, so the code and the copy both say class. `sessionsPerWeek` replaced `callsPerWeek` and `meetingsPerWeek`, and the old list of sibling purchases on one mentorship or class is gone.
