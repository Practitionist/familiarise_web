---
title: Booking troubleshooting
type: how-to
audience: engineers and operators looking at a booking that looks wrong
status: live
last-reviewed: 2026-12-24
---

# Booking troubleshooting

A booking looks wrong: what do I check? Start from the symptom, confirm it with a read, then follow the fix. Every fix goes through a door or a job, never a hand-written row, so the status history stays true.

```mermaid
flowchart TD
  accTitle: From symptom to check
  accDescr: A busy time points to holds and requests, a refused time to the refusal code, a paid but unconfirmed booking to the payment sweeps, a failed allocation to its error code, and a session with no outcome to the ops list.
  S{"What looks wrong?"}
  S -->|"time busy,<br/>nothing booked"| A["Section 2"]
  S -->|"time refused"| B["Section 3"]
  S -->|"paid, not confirmed"| C["Section 4"]
  S -->|"allocate fails"| D["Section 5"]
  S -->|"session has no verdict"| E["Section 6"]
  S -->|"jobs seem idle"| F["Jobs docs"]
```

## 1. Read the trail first

The booking page in the staff or admin console shows the timeline of a booking: every status change with its actor and reason, and every reschedule proposal (`getBookingTimeline` in `lib/data/booking-history.ts`, behind `GET /api/staff/appointments/[appointmentId]/timeline`). Only ADMIN and STAFF can read it. A gap with `UNKNOWN` as the old status means two writers raced and only the audit row is stale.

## 2. A time shows busy but nothing is booked

Confirm which row holds it. Replace the profile id and the window.

```sql
SELECT o."appointmentId", o."startsAt", o."isTentative", o."completionStatus", o."deletedAt"
FROM "AppointmentOccurrence" o
WHERE o."expertProfileId" = '<expert-profile-id>'
  AND o."startsAt" < '<window-end>' AND o."endsAt" > '<window-start>';
```

| What you find                                      | Why it holds                                                                                                                                                                       | What to do                                                                                  |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Tentative, its appointment has a `PENDING` payment | A checkout hold (30 minutes for a 1:1 or plan, 15 for a seat), or an approved unpaid pay link or paid trial: up to 24 hours, ending 15 minutes before the start (`payWindowEnd()`) | Wait. The buyer can release a checkout hold with `DELETE /api/checkout/pending/[paymentId]` |
| Tentative, every payment failed or expired         | A dead hold, already ignored by occupancy                                                                                                                                          | If the grid still paints it, reload. The sweep tidies the row                               |
| Tentative, request `PENDING`                       | An unanswered request, held 48 hours for a 1:1 and 30 days for a plan                                                                                                              | Past that time it no longer counts, even before `expire-stale-requests` runs                |
| Tentative, `RESCHEDULED`                           | A session being moved keeps its original time until the move ends                                                                                                                  | Answer or withdraw the proposal                                                             |
| Confirmed, under a `DRAFT` webinar or class        | A draft holds its confirmed sessions                                                                                                                                               | Publish it, re-plan it or cancel the draft                                                  |
| Nothing for this expert                            | A co-host seat, or an expert's own booking as a client, also occupies them                                                                                                         | Look at the appointments on the same window where the expert is a participant               |

**Do not** delete the row. A released hold is `CANCELLED` with `deletedAt` set, and a payment may point at its appointment.

## 3. A time was offered but refused

The answer carries a code.

| Code                                          | Meaning                                                                  | Fix                                          |
| --------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------- |
| `TOO_SOON`, `REQUEST_TOO_SOON`                | Inside the lead for that purpose, 15 minutes, 2 hours or 24 hours        | Pick a later time                            |
| `SLOT_TOO_FAR`                                | A 1:1 more than 90 days ahead                                            | Pick an earlier time                         |
| `OUTSIDE_AVAILABILITY`                        | Not inside published hours, or the hours changed                         | Check the expert's weekly or custom rows     |
| `AVAILABILITY_CHANGED`                        | The hours changed while the write was running                            | Reload and pick again                        |
| `WINDOW_DURATION_MISMATCH`                    | The window is not the plan's length                                      | Pick a window of the plan's length           |
| `COHOST_OUTSIDE_HOURS`                        | Outside an accepted co-host's hours, which no override waives            | The co-host adds hours, or pick another time |
| `SLOT_TAKEN`, `TIMES_TAKEN`                   | Booked. An expert setting times reads which of their own bookings has it | Pick another time                            |
| `LOCK_CONTENTION`, `ALLOCATION_RACE`          | Another writer is on the same time or booking right now                  | Retry                                        |
| `BOOKING_LOCK_UNAVAILABLE`, any 503 on a lock | Redis did not answer, so the door refused rather than write unlocked     | Check Redis, then retry                      |

A day or week limit that looks wrong near midnight is a time zone question: limits bucket in the event's `schedulingTimezone`, not the viewer's ([time zones](./19-dst-and-timezone-posture.md)). The calendar polls every 60 seconds, so a cell can lag a new booking by that long.

## 4. A buyer paid and the booking is not confirmed

Confirm it with the payment row.

```sql
SELECT p."id", p."paymentStatus", p."expiresAt", p."appointmentId",
       p."refundOwedKey", p."refundOwedPaise", p."description"
FROM "Payment" p
WHERE p."paymentIntent" = '<razorpay-order-id>';
```

| Found                                                                                                                               | Repaired by                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `PENDING`, but Razorpay says paid                                                                                                   | `reconcile-payment-status`                                                    |
| `SUCCEEDED`, occurrences still tentative                                                                                            | `reconcile-orphaned-confirmations`                                            |
| `SUCCEEDED`, no `appointmentId`                                                                                                     | `reconcile-orphaned-payments`. `alert-orphaned-payments` only raises an alert |
| `SUCCEEDED`, a refund owed: `refundOwedKey` and `refundOwedPaise` set by a door, or a `description` starting "Auto-refund pending:" | `retry-auto-refunds`, or a person after 3 failed tries                        |

`SUCCEEDED` means the money was captured, not that the booking was confirmed. The full runbooks are [money runbooks](../finance/70-operations/05-money-runbooks.md) and [webhook recovery](../finance/70-operations/04-webhook-recovery.md). If an approved request has no pay link (`PAYMENT_LINK_FAILED`), approve it again: it reuses the same intent ([approval payments](../finance/10-money-in/05-approval-payments.md)).

## 5. An allocation fails

| Code                       | Check                                                                      |
| -------------------------- | -------------------------------------------------------------------------- |
| `SLOT_SHORTAGE`            | Open hours are fewer than the sessions owed. Place what fits, or add hours |
| `SEARCH_TIMEOUT`           | The search stopped at its budget. Retry, or pick by hand                   |
| `ALREADY_ALLOCATED`        | Another tab or person placed it. Move it through reschedule                |
| `NO_AVAILABILITY`          | The expert has published no hours. Add weekly or custom hours              |
| `COLLABORATOR_UNAVAILABLE` | 409. An accepted co-host is busy then. Pick another time                   |
| `RESCHEDULE_STATE_CHANGED` | The tentative rows changed under you. Reload                               |
| `PROPOSAL_AWAITING_CLIENT` | The expert's proposed times wait on the client. Wait, or withdraw them     |
| `PROPOSE_TIMES_REQUIRED`   | The expert released a paid session without naming times. Propose new ones  |
| `NEEDS_ACCEPTANCE`         | A released session inside 24 hours needs the other side to accept          |
| `USE_RETIME`               | A sold webinar or class is moved, not re-planned                           |
| `EXPERT_APPROVAL_REQUIRED` | The organisation allocates only after the expert approves                  |
| `DISPUTE_ACTIVE`           | A payment dispute freezes the booking                                      |
| `ILLEGAL_TRANSITION`       | The request was cancelled or expired meanwhile. Reload                     |
| `IDEMPOTENCY_KEY_REUSE`    | One key was sent with two different sets of times                          |

The paths are in [detailed design](./01-architecture.md). A run that exceeds the 22 s request budget writes nothing and says so.

## 6. A past session has no outcome

```sql
SELECT "id", "appointmentId", "startsAt", "completionStatus", "outcome"
FROM "AppointmentOccurrence"
WHERE "completionStatus" = 'UNVERIFIED' AND "deletedAt" IS NULL
ORDER BY "startsAt";
```

A session Stream could not answer for, one that nobody joined on a paid booking, or one cut by maintenance waits for a person in the back office. Its booking neither completes nor releases earnings until then. After seven days it heads the ops list. Confirm the verdict there, never in SQL ([rules after the sale](25-rules-after-the-sale.md)).

## 7. Jobs seem idle

Every booking job runs on the one ticker and leaves a `SystemJobExecution` row. Read [how we know a job did not run](../start-here/08-how-we-know-a-job-did-not-run.md) and [booking sweeps](./13-cron-jobs-and-background-tasks.md). A job's success row does not prove that any booking moved: read the booking again.

```sql
SELECT "jobName", "status", "outcome", "startedAt", "itemsProcessed", "errorCount"
FROM "SystemJobExecution"
WHERE "jobName" = 'cleanup-tentative-occurrences'
ORDER BY "startedAt" DESC LIMIT 5;
```

## Where in code

- `lib/booking/allocation/classify.ts`, `refusal-copy.ts`, `lib/booking/booking-rule-error.ts`, `lib/scheduling/allocationMessages.ts`
- `lib/data/booking-history.ts`, `utils/scheduling-engine/occupancyPolicy.ts`

## Deprecated & Superseded Approaches

- The dated booking changelog that lived here. Git holds the history.
- Error strings such as "Slots must be consecutive" or "Weekly limit exceeded" as lookup keys. Clients branch on codes.
- `/api/events/*` routes and `POST /api/scheduling/appointments`.
- Hard-deleting tentative holds or appointments.
