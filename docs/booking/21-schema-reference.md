---
title: Booking schema reference
type: reference
audience: engineers reading or changing the booking tables
status: live
last-reviewed: 2026-12-24
---

# Booking schema reference

What are the booking tables and what guards them? `prisma/schema.prisma` is the source for columns and indexes; this page says why the unusual ones exist. Constraints and triggers live only in `prisma/migrations/`. The words are in [the overview](./00-architecture-decisions.md) and [the scheduling glossary](../enterprise/00-foundations/06-scheduling-glossary.md).

## 1. The tables

Look for the one wrapper: a purchase has one `Appointment`, its sessions are occurrences and its people are participants.

```mermaid
erDiagram
  accTitle: Booking tables
  accDescr: A plan has events, each with one appointment. An appointment has occurrences, participants, payments, reschedule requests and history. An occurrence may have a meeting. An expert profile has availability windows.
  Plan ||--o{ Event : "sold as"
  Event ||--o| Appointment : "one wrapper"
  Appointment ||--o{ AppointmentOccurrence : "sessions"
  Appointment ||--o{ AppointmentParticipant : "roster"
  Appointment ||--o{ Payment : "paid by"
  Appointment ||--o{ RescheduleRequest : "moves"
  Appointment ||--o{ BookingStatusHistory : "trail"
  Appointment ||--o{ Appointment : "extra sessions"
  Appointment ||--o| Trial : "trial"
  RescheduleRequest ||--o{ RescheduleProposedTime : "offers"
  AppointmentOccurrence ||--o| Meeting : "room"
  ExpertProfile ||--o{ AvailabilityWindowWeekly : "weekly hours"
  ExpertProfile ||--o{ AvailabilityWindowCustom : "one-off hours"
```

The four kinds of event are `Consultation`, `Mentorship`, `Webinar` and `Class`, each with its own plan table. An appointment names exactly one of them through a unique foreign key, or none for a trial or an extra session.

## 2. Guards the database enforces

All are in `prisma/migrations/`. The first set is in `0_baseline_04_booking_guards`; later migrations add the rest and rename some.

| Guard                                                                               | What it refuses                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `occurrence_no_confirmed_overlap`                                                   | Two confirmed, live occurrences of one expert overlapping. Tentative, deleted, `CANCELLED` and `RESCHEDULED` rows are exempt. Ranges are half open, so back-to-back is fine. A violation is SQL error `23P01` |
| `occurrence_confirmed_requires_expert_chk`                                          | A confirmed live occurrence without `expertProfileId`, which would escape the guard above                                                                                                                     |
| `occurrence_time_order`                                                             | `endsAt` not after `startsAt`                                                                                                                                                                                 |
| `appointment_occurrence_live_ordinal_key`                                           | Two live rows with one `ordinal` on one appointment. `CANCELLED`, `RESCHEDULED`, `VOIDED` and deleted rows are not live, so each releases its number                                                          |
| `appointment_parent_matches_type`                                                   | An appointment whose kind id does not match its type; a parent on anything but an `EXTRA_SESSION`                                                                                                             |
| `booking_status_history_immutable` (trigger)                                        | An edit of an audit column, or a delete of a history row younger than three years                                                                                                                             |
| `trial_one_blocking_per_pair_key`                                                   | A second trial that holds a learner and expert pair (`TRIAL_REQUEST_BLOCKING_STATUSES`)                                                                                                                       |
| `consultation_agreed_price_valid`, `trial_agreed_price_valid`                       | A negative agreed price                                                                                                                                                                                       |
| `mentorship_sessions_returned_range`, `mentorship_sessions_dropped_by_expert_range` | More than 2 returns on a plan; a negative count of expert drops                                                                                                                                               |
| `mentorship_sessions_refunded_range`                                                | Refunded sessions below 0 or above the total                                                                                                                                                                  |
| `mentorship_frozen_terms_positive`                                                  | A frozen weekly cap or session length below 1                                                                                                                                                                 |
| `mentorship_plan_weeks_range`                                                       | A plan in weeks outside 1 to 52                                                                                                                                                                               |
| `participant_sessions_sold_match_count`                                             | A class seat whose list of sold sessions does not match its count                                                                                                                                             |
| `availability_window_weekly_ranges`, `availability_window_custom_time_order`        | Minutes outside 0 to 1439, an offset outside -720 to 840, or an end before a start                                                                                                                            |
| `reschedule_proposed_time_order`                                                    | A proposed time that ends before it starts                                                                                                                                                                    |
| `expert_profile_max_active_plan_clients_min`                                        | A plan-client limit below 1                                                                                                                                                                                   |
| `appointment_waitlist_notified_at_chk`, `appointment_waitlist_booked_at_chk`        | A notified or booked waitlist row without its time                                                                                                                                                            |

## 3. `AppointmentOccurrence`

One row per session. The non-obvious columns:

| Column                                                     | Why it exists                                                                                                                                            |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ordinal`                                                  | The session's number in its purchase. A replacement after a move, and a make-up, inherits it, which is why uniqueness is a partial index over live rows  |
| `isTentative`                                              | A hold before payment or a session being moved. Two tentative holds for one expert may coexist until one wins                                            |
| `completionStatus`                                         | The session's own state, apart from the booking's status                                                                                                 |
| `expertProfileId`                                          | Copied onto the row for the overlap guard                                                                                                                |
| `outcome`, `outcomeAt`                                     | The session verdict and when it was written. `outcomeAt` starts the 48-hour window of a negative verdict and orders the needs-human list                 |
| `outcomeConfirmedAt`                                       | Null while a negative verdict is only proposed; set once, by compare-and-set, by the window pass or by ops. Earnings release and void settlement read it |
| `movedAt`, `hostCancelledAt`, `voidedAt`, `seatsSettledAt` | A host move (which frees a seat to leave), a miss, a void, and the miss settled                                                                          |
| `deletedAt`                                                | A soft delete. A released hold is `CANCELLED` with this set                                                                                              |

Indexes serve the parent lookup, the overlap recheck on `(expertProfileId, startsAt, endsAt)`, the tentative-hold sweep on `(isTentative, …)`, the outcome and completion detectors on `(completionStatus, endsAt)`, time-range scans and the soft-delete filter.

## 4. `Appointment` and extra sessions

`Appointment` carries the one kind id, `allocationIdempotencyKey` (unique, so a double submit replays), `cancellationPolicyId` (the policy version the sale was made under), `organizationId` and `deletedAt`. `Payment.appointment` is `onDelete: Restrict`, so a booking a payment points at cannot be deleted.

A free extra session is its own `Appointment` of type `EXTRA_SESSION` with `extraOfAppointmentId` pointing at its class or mentorship and no kind id. The foreign key is `Restrict`. The database cannot say the parent is a class or a mentorship; the door that creates it does. The number in "Extra 2" is the `ordinal` of its single session.

## 5. `AppointmentParticipant`

One row per person on an appointment, unique on `(appointmentId, userId)`. `userId` is `Restrict`, so deleting a user never removes the record that they held a seat.

| Column                                 | Why it exists                                                                                                                                                                                                                                             |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role`, `status`                       | `EXPERT`, `LEARNER`, `COLLABORATOR`; `HELD`, `CONFIRMED`, `ATTENDED`, `CANCELLED`, `REFUNDED`                                                                                                                                                             |
| `paymentId`                            | Which payment funded the seat. `SetNull`, so removing a payment leaves the participation                                                                                                                                                                  |
| `organizationId`                       | The sponsor of an organisation-funded seat                                                                                                                                                                                                                |
| `holdStartedAt`                        | When the hold the seat is paid under began. It alone dates the seat for "did this seat hold that session" (`seatJoinedAt`). A seat first held at 09:30 that lapses at 09:45 and is bought again at 10:20 is dated 10:20, so a 10:00 session is not theirs |
| `sessionsPurchased`, `sessionsSold`    | The class session numbers the seat paid for, written at checkout. Every refund and holding reader reads them                                                                                                                                              |
| `cancellationPolicyId`                 | The refund ladder a class seat was sold under, written at checkout. Every class leave is priced on it, so a later ladder never changes a seat already sold. Null on a webinar or 1:1 seat                                                                 |
| `refundWindowHours`, `removedByUserId` | The plan's refund window as it stood when the seat was made, and who removed it; a removed seat is never revived until the block is lifted                                                                                                                |

## 6. Availability windows

`AvailabilityWindowWeekly` carries a local wall-clock window: `timezone`, `localStartDay`, `localEndDay`, `localStartMinutes` and `localEndMinutes`, the columns every reader projects from. `startDay`, `endDay`, `startTimeUtc`, `endTimeUtc` and `utcOffsetMinutes` are writer columns kept for the overlap SQL and order checks; no reader projects through them ([time zones](./19-dst-and-timezone-posture.md)). `AvailabilityWindowCustom` is an absolute `startsAt` to `endsAt` range. Neither has a soft delete: a row can only add hours, never black them out.

## 7. `RescheduleRequest` and `RescheduleProposedTime`

A request belongs to one appointment. `openForAppointmentId` is unique and cleared when the request ends, so one appointment has at most one open request. `releasedSessions` records what was released (number and start) and is what the move caps and the refund notice floor read. `originStatus` lets a withdrawal restore the booking exactly, and `restoredAt` marks a restore, which costs no reschedule. `releasedOccurrenceIds` names the rows. A proposed time has a range, a `round` (always 1) and its author.

## 8. `Meeting`, `MeetingPresence` and `RecordingConsent`

These belong to video, and [the video docs](../stream/README.md) explain them. For booking: a session has at most one `Meeting` (unique `appointmentOccurrenceId`), its call id is `occurrence-<occurrenceId>`, and a host's extension is at most one 900-second step (`extendedSeconds`, `extensionsUsed`) that never moves the booked `endsAt`. `attendanceSettledAt` is set once, when Stream's settled stays are written as `MeetingPresence` rows (one per device stay); a reader trusts those rows only when it is set. Settling also needs Stream's statistics to list `lastStreamSessionId`, a non-deliberate end older than `lastJoinedAt` never stamps, and a session accepted without Stream's ready notice (`attendanceCorroboratedSessionIds`) makes a negative verdict's evidence weak. `RecordingConsent` holds one standing decision per person per meeting.

## 9. `Trial`

One blocking trial per learner and expert. The learner picks the time, so the row carries `appointmentId` from creation; `agreedPricePaise` is the price at request (null for older rows, which read the plan); `paymentDueAt` is the paid trial's deadline, the earlier of 24 hours and 15 minutes before the start; `paymentId` is the money truth and `pendingPaymentUrl` only the checkout hand-off; `convertedToMentorshipId` links a conversion; `organizationId` is attribution only, because the organisation pays nothing.

## 10. `ExpertProfile` booking columns

| Column                 | What it does                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `bookingMode`          | `INSTANT` or `REQUEST`. It applies to 1:1s only; plans are always paid first                    |
| `isAcceptingRequests`  | A pause on new 1:1s, plans and trials, without touching open ones                               |
| `maxOpenRequests`      | An optional cap on open submitted requests, checked at the request and trial doors; null is off |
| `maxActivePlanClients` | An optional cap on distinct plan clients; null is off and the number is private                 |

The first three are read by primary key, so there is no index.

## 11. Plan terms and agreed prices

| Column                                                          | Why it exists                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MentorshipPlan.durationInWeeks`                                | A plan sold in weeks (the editor offers 4, 8, 12, 26 and 52), sessions being weeks times `sessionsPerWeek`. Null is a plan sold in months, which keeps the months-times-four count                                                                                                                                                                                                                                            |
| `Mentorship.sessionsPerWeek`, `sessionMinutes`, `sessionsTotal` | The terms frozen at purchase. Readers use `soldTermsOf()`, and a plan edit stamps older rows in its transaction before it changes the plan; a sold plan cannot switch between months and weeks (409 `PLAN_LENGTH_UNIT_LOCKED`)                                                                                                                                                                                                |
| `Mentorship.sessionsRefunded`, `planEndsAt`                     | Sessions a support or incident refund removed (the schedulable total is total less refunded), and the fixed plan end, indexed with status for plan-end settlement                                                                                                                                                                                                                                                             |
| `Consultation.agreedPricePaise`, `Trial.agreedPricePaise`       | The price asked at, before tax. A consultation price or trial price edit first stamps the rows still null, in the same transaction, before the plan changes (`freezeConsultationPrice`, `freezeTrialPrice`). Read only through `agreedConsultationPricePaise` and `agreedTrialPricePaise`. No length is stored: the held session records it (`bookedSessionMinutes`); a plan's sessions are placed later, so it keeps its own |
| `Consultation.requestFingerprint`                               | A hash of what the learner sent with an `Idempotency-Key`, so a retry replays only the identical request                                                                                                                                                                                                                                                                                                                      |

The money columns that record what an incident or a support remedy returned (`Refund.purpose`, `Payment.goodwillCoveredPaise`) are described with [released seats and owed refunds](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md) and [support money remedies](../support/05-money-remedies.md).

## 12. Ratings

`AppointmentFeedback.appointmentOccurrenceId` is null for a rating of the whole purchase and set for one session. The unique index `appointment_feedback_level_key` is `NULLS NOT DISTINCT`, so one person gets exactly one whole-purchase rating and one per session; without that clause Postgres would allow unlimited null rows.

## Where in code

- `prisma/schema.prisma`, `prisma/migrations/0_baseline_04_booking_guards/migration.sql`
- `lib/booking/participants.ts`, `lib/booking/sold-terms.ts`, `lib/trials/eligibility.ts`

## Deprecated & Superseded Approaches

- A sold mentorship read its cap and length from the live plan. It now keeps them frozen.
- A 1:1 request and a trial read price and length from the live plan; a `pricePaise` and `sessionMinutes` pair on them was also dropped.
- Participation as a join between occurrences and users, and attendee rows without an expert.
- A unique key on `(learnerProfileId, expertProfileId)` for trials. The partial index replaced it.
- Constraints kept in a `prisma/sql/` sidecar. That folder is frozen.
