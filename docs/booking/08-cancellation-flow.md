# Cancellation Flow

This document is the definitive reference for how appointment cancellation works in the Familiarise booking system. It is written for developers who are new to the codebase and need to understand not just _what_ the code does, but _why_ it is structured the way it is. Every design decision documented here was made to solve a specific production problem, and this guide will walk you through each one.

**Source file**: `app/api/appointments/[appointmentId]/cancel/route.ts`

**Endpoint**: `POST /api/appointments/{appointmentId}/cancel`

---

## Table of Contents

1. [High-Level Overview](#high-level-overview)
2. [Who Can Cancel](#who-can-cancel)
3. [Request and Response Contract](#request-and-response-contract)
4. [The Pre-Transaction Pattern](#the-pre-transaction-pattern)
5. [Step-by-Step Walkthrough: A Concrete Example](#step-by-step-walkthrough-a-concrete-example)
6. [Cancellation by Event Type](#cancellation-by-event-type)
7. [What Happens to Each Record](#what-happens-to-each-record)
8. [The Transaction: Atomic Database Operations](#the-transaction-atomic-database-operations)
9. [Post-Cancellation Cascade](#post-cancellation-cascade)
10. [Error Handling](#error-handling)
11. [Cancellation vs Reschedule Comparison](#cancellation-vs-reschedule-comparison)
12. [Refund Quote Binding and Durability](#refund-quote-binding-and-durability)
13. [Related Documents](#related-documents)

---

## High-Level Overview

Cancellation is one of the most architecturally nuanced flows in the booking system. On the surface it seems simple -- "delete the appointment" -- but in practice it must coordinate across four concerns: database integrity, notification delivery, payment/refund tracking, and audit trail preservation. The cancellation endpoint is designed around three strict principles:

1. **The cancellation itself must never fail because of a side effect.** If a notification or a refund fails, the user still gets a successful cancellation. This is the "fire-and-forget" philosophy, and it is why the refund runs after the cancellation transaction has already committed.
2. **Nothing is deleted.** The appointment, its slots and its payment records are all preserved; the cancellation is a status change plus audit fields. `Payment.appointment` is `onDelete: Restrict`, so the database refuses to delete an appointment a payment points at; the app never tries, and the trail stays intact.
3. **Refunds are automatic and policy-driven.** The cancellation flow computes a refund from the tiers frozen onto the booking at checkout and drives it through the payment operations, without an admin in the loop.

> **Refreshed 2026-08-15 (#1013).** This chapter previously described an earlier design in which cancellation deleted the appointment, required no authentication and never touched money. All three statements were false against the route, and the walkthrough, the diagrams and the record tables below have now been rewritten against it: soft-cancel under a compare-and-set guard, participant/privileged/org-admin authorization, and automatic policy-driven refunds including the whole-event fan-out for webinars and classes (#1003). Learners leave group events via participant self-leave (#1005), not appointment cancel. The refund maths described here is per session: a plan refunds each undelivered session at its own notice tier, one unit being the price over the sessions sold (`sessionsTotal`); see "How the amount is computed" below.

Here is the complete decision tree for the cancellation endpoint, from the moment a request arrives to the final response:

```mermaid
flowchart TD
    A["POST /api/appointments/{id}/cancel"] --> B{Session exists?}
    B -->|No| C[401 Unauthorized]
    B -->|Yes| D[Extract appointmentId from URL params]
    D --> E{Request body present?}
    E -->|Yes| F[Parse JSON body]
    F --> G{CancelAppointmentSchema.safeParse}
    G -->|Fail| H[400 Validation Failed + Zod issues]
    G -->|Pass| I[Store validated reason and notes]
    E -->|No or parse error| I2[Continue without reason]
    I --> J[Fetch appointment with all relations]
    I2 --> J
    J --> K{Appointment found?}
    K -->|No| L[404 Appointment not found]
    K -->|Yes| AUTH{"Participant, privileged,\nor org admin of the funder?"}
    AUTH -->|No| KNOWS{"Named on it, holds a seat,\nor a member of its organisations?"}
    KNOWS -->|No| L
    KNOWS -->|Yes| AUTH403[403 Not authorized]
    AUTH -->|Yes| DISP{"1:1 booking with an\nactive payment dispute?"}
    DISP -->|Yes| DISP409["409 DISPUTE_ACTIVE"]
    DISP -->|No| M["Extract notification data\n(user IDs, names, plan title, dateTime)"]
    M --> CTX["resolveBookingRefundContext()\nfor consultation/mentorship\n(MUST precede the cancel)"]
    CTX --> N[Build cancellationData payload]
    N --> O["Begin $transaction\n(limits cut from the request budget:\ncommit by 16 s)"]
    O --> P{Event type?}
    P -->|Consultation| Q["CAS updateMany Consultation:\nstatus, reason, notes,\ncancelledAt, cancelledBy"]
    P -->|Mentorship| R["CAS updateMany Mentorship:\nstatus, reason, notes,\ncancelledAt, cancelledBy"]
    P -->|Webinar| S["CAS updateMany Webinar:\nstatus = CANCELLED"]
    P -->|Class| T["CAS updateMany Class:\nstatus = CANCELLED"]
    Q --> CAS{Rows matched?}
    R --> CAS
    S --> CAS
    T --> CAS
    CAS -->|0| CAS409["409 NOT_CANCELLABLE"]
    CAS -->|1| U["updateMany AppointmentOccurrence:\ncompletionStatus = CANCELLED"]
    U --> U2["Close any open RescheduleRequest\n(status = DECLINED)"]
    U2 --> W[Commit transaction]
    W --> RF{Paid 1:1 booking?}
    RF -->|Yes| RF1["Policy refund:\nprorated base x tier"]
    RF -->|No| Y
    RF1 --> Y{Webinar or Class?}
    Y -->|Yes| Z["refundWholeEventPayments()\n(webinar seats in full,\nclass seats their undelivered share)"]
    Y -->|No| X
    Z --> X["void notifyAppointmentCancelled()\n(fire-and-forget)"]
    X --> AA["Return 200\n(success, refund, eventRefund)"]

    style C fill:#f44336,color:#fff
    style H fill:#f44336,color:#fff
    style L fill:#f44336,color:#fff
    style AUTH403 fill:#f44336,color:#fff
    style DISP409 fill:#f44336,color:#fff
    style CAS409 fill:#f44336,color:#fff
    style AA fill:#4caf50,color:#fff
    style O fill:#2196f3,color:#fff
    style W fill:#2196f3,color:#fff
```

---

## Who Can Cancel

Cancellation is authorized at the API layer, not merely hidden in the UI. Here is what the route checks:

| Check                                    | Performed? | Details                                                                                                                                                                                                                                                 |
| ---------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is the user authenticated?               | Yes        | `getSession()` must return a valid session, or the route answers 401                                                                                                                                                                                    |
| Is the user a participant?               | Yes        | The plan's expert (on an organisation's plan, only while its active expert) or the learner who requested it, or the route answers 403                                                                                                                   |
| Is the user a non-party operator?        | Yes        | STAFF or ADMIN who is not a party answers 403 `PLATFORM_CANCEL_DOOR_REQUIRED` (`platformCancelDoorRefusal`) unless the request carries the grant of a back-office cancel door: the platform cancel or the ADMIN class-wide cancel (`runPlatformCancel`) |
| Is the user an admin of the funding org? | Yes        | `isOrgAdminOfAppointment()` admits an admin of the organization funding the booking (#1166)                                                                                                                                                             |
| Who may cancel a group event?            | Organiser  | The expert named on the plan (on an organisation's plan, only while its active expert) or a host-organisation operator; attendees cannot cancel the event                                                                                               |
| Is the booking in a cancellable state?   | Yes        | The allowed-from set rides the `UPDATE`'s `WHERE`, so a lost race answers 409                                                                                                                                                                           |
| Is a payment dispute open?               | Yes        | An open dispute on a 1:1 booking answers 409, because a refund now could pay the customer twice; one seat's dispute never blocks a class or webinar cancel                                                                                              |

**Expert cancellations and strikes.** An expert who cancels a confirmed booking, free or paid, records one `EXPERT_CANCEL` strike (`recordExpertStrike`) in the cancel's own transaction. The cancel route strikes when the plan's expert today themself cancels (`isExpertSideCancel`, which asks `isNamedExpertOfPlan`; an operator's or an admin's cancel strikes nobody, also when that person used to be the plan's expert) and the 1:1 booking has a paid payment or is `APPROVED` (a free request the expert approved has no payment at all), or the webinar or class has a confirmed seat or a seat held under a SUCCEEDED payment (`hasConfirmedSeat`). A strike on a session inside a declared incident is dropped when strikes are read, except one for dropping a session (`DROP_STRIKE_CAUSES`). The expert's cancel dialog says so before the click (`EXPERT_CANCEL_RELIABILITY_LINE`), and a trial's expert cancel strikes too (see [the trials doc](./09-trials.md)). Strikes are never shown on public pages: the expert reads their own on Settings → Booking (`ReliabilityCard`, through the owner-only `GET /api/user/experts/[id]/strikes`), and staff read them in `ExpertStrikesCard`. See [trials](09-trials.md), decisions 5 and 6.

**What this means in practice**: the two parties to a booking, or an admin of the organization that funds the booking, can cancel it here. A platform operator (STAFF or ADMIN) who is not a party cancels only through the back-office door at `app/api/staff/appointments/[appointmentId]/cancel/route.ts`, which adds a fresh sign-in, the staff refund limits and an operator audit row, and then runs this route under a one-request grant. An operator who is a party (they bought the booking, or they are its expert) cancels as that party. The same refusal guards the request decline routes and the trial routes; see [who can decline a request or end a trial](#who-can-decline-a-request-or-end-a-trial) below. A group event can only be cancelled by its organiser, since cancelling it ends the session for everyone enrolled.

**The expert of an organisation's plan.** The expert named on an organisation's plan, whether 1:1, mentorship, webinar or class, is a party to its bookings only while an `ACTIVE` member of that organisation with the `EXPERT` persona. `resolveCancelActor` (`lib/booking/cancel-actor.ts`) asks `isNamedExpertOfPlan` (`lib/enterprise/membership-guards.ts`) for the cancel and its preview, and `resolveEventHostActor` (`lib/auth-helpers.ts`) asks it for the per-session class cancel and make-up. A removed or suspended expert gets 403 `FORBIDDEN` from each, the answer any other non-party gets, unless they are separately an operator of the host organisation or hold the paying organisation's cancel grant; admitted that way they cancel for that organisation: the refund is still the expert's tier, never the learner's, and the cancel is not the expert's own.

**A cancel for an organisation.** When an operator of the host organisation, or a holder of the paying organisation's cancel grant, cancels a booking (`forOrganisation` on the cancel actor), nobody gets a strike. The booking's own history edge carries the reason `CANCELLED_FOR_ORGANISATION` beside the member who did it, so the booking page does not name the expert; the reason given with the click stays on the session edges and, for a 1:1, on the booking. The bell and the email name the expert only for the expert's own cancel; for an organisation they say "The platform" and "Familiarise". For the host organisation, the refund and who hears it whatever their switches say are the same as for the expert's cancel; the paying organisation's tier is described below. A trial's cancel follows the same rule ([trials](./09-trials.md#cancellation-behaviour)).

**Around the parties.** Leaving a seat of their own goes through the seat routes, which do not read this check. An independent expert's plan reads no membership. A 1:1 or mentorship booking whose expert has left stays cancellable by its learner, by an operator of the host organisation and by the paying organisation's cancel-grant holder.

### Who can decline a request or end a trial

A decline refunds a paid request in full, and a trial cancel refunds the learner, so these routes apply the same rule as the cancel route through the same helper, `platformCancelDoorRefusal` in `lib/booking/platform-cancel.ts`: a STAFF or ADMIN caller who is not the learner or the expert (or, for a trial's cancel, a catalog manager of the plan's organisation) is refused with 403 `PLATFORM_CANCEL_DOOR_REQUIRED` before anything is written, whatever status the request names. Party identity is checked first, so an expert or a learner whose account is STAFF or ADMIN keeps that party's rights.

| Route                                                                                                     | What is refused to a non-party operator                     |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `PATCH /api/bookings/consultations/[consultationId]` and `PATCH /api/bookings/mentorships/[mentorshipId]` | Every status, approval and decline alike                    |
| `PATCH /api/bookings/consultations` and `PATCH /api/bookings/mentorships` (the list routes)               | `status: "REJECTED"`, the only status they accept           |
| `PATCH /api/trials/[trialId]`                                                                             | Every status (decline, cancel, schedule, complete, convert) |
| `DELETE /api/trials/[trialId]`                                                                            | Every cancel                                                |

A paid pending 1:1 or plan request always has a tentative appointment, created with the capture, so the back-office platform cancel door ends it: its allowed-from set includes `PENDING`, and an operator's cancel is priced at the expert-side tier of the frozen policy. There is no staff door for a trial, so a platform operator cannot end a paid trial until one is built; only the learner, the expert or a `catalog.manage` holder of the organisation that owns the plan can ([trials](./09-trials.md#cancellation-behaviour)).

**Where the org admin sits in the refund maths**: an org admin acts on the **payer** side, not the expert side. That distinction is load-bearing, because an expert-initiated cancellation settles at the policy's expert-initiated percentage — one hundred per cent under the platform defaults — while a payer-initiated one falls to whatever tier the remaining notice earns. The route therefore computes `isExpertInitiated` from the expert's own user ID or from a privileged actor who is not the learner, and an org admin matches neither.

**Why the state check lives in the `WHERE` clause**: a cancellation racing the capture webhook, or a double-submitted cancel button, must resolve to exactly one winner. Re-reading the status in application code and then writing leaves a window between the two; putting the allowed-from set into the update's `WHERE` closes it, because the loser matches zero rows and is told the booking can no longer be cancelled. This is the same compare-and-set doctrine the rest of the booking lifecycle uses.

**Implications for developers**:

- Never assume the cancelling user is the learner. Compare `session.user.id` against the expert's user ID if you need to branch on role; the refund tier does exactly this, because an expert-initiated cancellation refunds in full.
- The `cancelledBy` field on the event record stores the raw user ID, and the notification system compares it against the expert's user ID to label the canceller.

---

## Request and Response Contract

### Request Body (Optional)

The request body is entirely optional. If omitted, empty, or unparseable as JSON, the cancellation proceeds without a reason. This design means a simple `POST` with no body is a valid cancellation request.

**Schema**: `CancelAppointmentSchema` (defined in `schemas/appointments.ts`)

```typescript
// schemas/appointments.ts
export const CancelAppointmentSchema = z.object({
  reason: CancellationReasonEnum.optional(),
  notes: z.string().optional(),
});
```

| Field    | Type                        | Required | Description                                 |
| -------- | --------------------------- | -------- | ------------------------------------------- |
| `reason` | `CancellationReason` (enum) | No       | Categorized reason for cancellation         |
| `notes`  | `string`                    | No       | Free-text notes explaining the cancellation |

### CancellationReason Enum

The enum values are organized by who initiates the cancellation. This categorization is used in analytics and notification templates.

Defined in `schemas/enums.ts`:

| Category         | Value                | Typical Use Case                                 |
| ---------------- | -------------------- | ------------------------------------------------ |
| User-initiated   | `SCHEDULE_CONFLICT`  | The learner has a conflicting commitment         |
| User-initiated   | `FOUND_ALTERNATIVE`  | The learner found another expert                 |
| User-initiated   | `FINANCIAL_REASONS`  | The learner can no longer afford the session     |
| User-initiated   | `PERSONAL_EMERGENCY` | Unforeseen personal circumstances                |
| User-initiated   | `NO_LONGER_NEEDED`   | The learner's problem was resolved               |
| Expert-initiated | `EXPERT_UNAVAILABLE` | The expert cannot make the scheduled time        |
| Expert-initiated | `EXPERT_EMERGENCY`   | The expert has an emergency                      |
| System-initiated | `PAYMENT_FAILED`     | An automated cancellation due to payment failure |
| System-initiated | `EXPIRED`            | An automated cancellation due to expiration      |
| Other            | `OTHER`              | None of the above; use `notes` for details       |

### Body Parsing Logic

The body parsing has a subtle but important behavior. Here is how it works line by line:

```
1. Read request body as text
2. If text is empty  --> continue without reason (no error)
3. If text is present --> try JSON.parse
4.   If JSON parse fails --> continue without reason (caught by outer try/catch)
5.   If JSON parse succeeds --> run CancelAppointmentSchema.safeParse
6.     If Zod validation fails --> return 400 with Zod issues
7.     If Zod validation passes --> use validated data
```

The key insight: **only a valid JSON body that fails Zod validation returns an error**. An empty body, a non-JSON body, or a body that fails JSON.parse will all silently proceed without a reason. This is intentional -- it makes the endpoint maximally forgiving for clients that do not need to provide a reason.

### Success Response (200)

```json
{
  "success": true,
  "cancellationReason": "SCHEDULE_CONFLICT",
  "cancelledAt": "2025-06-15T10:30:00.000Z",
  "webinarId": null,
  "classId": null,
  "refund": {
    "amountRefundedPaise": 250000,
    "refundPct": 50,
    "status": "REFUNDED"
  },
  "eventRefund": null
}
```

| Field                | Type                  | Description                                                                     |
| -------------------- | --------------------- | ------------------------------------------------------------------------------- |
| `success`            | `boolean`             | Always `true` on 200                                                            |
| `cancellationReason` | `string \| undefined` | The reason if one was provided                                                  |
| `cancelledAt`        | `string` (ISO 8601)   | Timestamp of when the cancellation was processed                                |
| `webinarId`          | `string \| null`      | The webinar ID if this was a webinar cancellation                               |
| `classId`            | `string \| null`      | The class ID if this was a class cancellation                                   |
| `refund`             | `object \| null`      | The 1:1 policy refund outcome; `null` when the booking carried no payment       |
| `eventRefund`        | `object \| null`      | The whole-event fan-out summary; `null` outside class and webinar cancellations |

The `webinarId` and `classId` fields are populated only for webinar and class cancellations. They are included in the client response so the frontend can trigger any UI updates related to the specific event.

The `refund` object never reports the money as a bare number, because `amountRefundedPaise: 0` on its own is ambiguous — it reads identically whether the policy owed nothing, the balance was already exhausted, or the gateway refused. The `status` field disambiguates all of those.

| `refund.status`      | Meaning                                                                          |
| -------------------- | -------------------------------------------------------------------------------- |
| `REFUNDED`           | Money (or credit) was returned; `amountRefundedPaise` is what actually moved     |
| `POLICY_ZERO`        | The tier for this much notice is genuinely zero, so nothing was owed             |
| `NOTHING_REFUNDABLE` | The tier was positive but the payment's refundable balance was already exhausted |
| `FAILED`             | A refund was owed and the attempt threw; the cancellation still stands           |

A credit-funded booking reports `REFUNDED` with an `amountRefundedPaise` of zero, because the restoration returns referral credit rather than gateway money. The client reads that pair as "your referral credit has been restored in full" rather than as a refund of nothing. There is no longer a `MANUAL_REVIEW` status: #1500 settled the product question that used to produce it, and the section on the credit rule below explains what replaced it.

### Error Responses

| Status | Cause                                                 | Response Body                                                      | When It Happens                                                                                                                                                                     |
| ------ | ----------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401    | No session / expired session                          | `{ "error": "Unauthorized" }`                                      | `getSession()` returns null or no user                                                                                                                                              |
| 400    | Zod validation fails on a valid JSON body             | `{ "error": "Validation failed", "details": [<ZodIssue[]>] }`      | Body is valid JSON but fails schema validation                                                                                                                                      |
| 403    | Caller is not entitled to cancel                      | `{ "error": "You are not authorized to cancel this appointment" }` | Not a participant, not privileged, not an org admin of the funder, but named on the booking, holding a seat or a member of its organisations; anyone else gets the unknown id's 404 |
| 404    | Appointment not found, or the caller has no tie to it | `{ "error": "Appointment not found", "code": "NOT_FOUND" }`        | ID does not match any appointment row, or the caller is a stranger to it (the preview answers the same)                                                                             |
| 409    | Open payment dispute                                  | `{ "error": "...", "code": "DISPUTE_ACTIVE" }`                     | A dispute is live on this consultation or plan                                                                                                                                      |
| 409    | Booking is no longer cancellable                      | `{ "error": "...", "code": "NOT_CANCELLABLE" }`                    | The CAS update matched zero rows — already cancelled, completed or expired                                                                                                          |
| 423    | Lock held, or out of the request budget               | `{ "error": "...", "code": "APPOINTMENT_BUSY" }`                   | Another writer holds the booking, or the cancel could not commit by 16 s                                                                                                            |
| 500    | Transaction failure or unexpected error               | `{ "error": "Failed to cancel appointment" }`                      | Database error or other                                                                                                                                                             |

The two 409s are told apart by their `code`, not their message, and both are terminal for that request rather than retryable. `DISPUTE_ACTIVE` is checked before the transaction opens, because refunding while a chargeback is contested would pay the customer twice. Nothing is written on either path, so a refused cancellation leaves the booking exactly as it was. The refusal covers a 1:1 booking only. A class or a webinar is one appointment carrying every seat's payment, so one seat's dispute does not stop the host or staff cancelling it (or the host re-timing a webinar): every other seat is refunded as usual and the disputed seat's owed refund is stamped and waits for its dispute ([Chargebacks](../finance/30-refunds-disputes/02-chargebacks.md), section 2).

---

## The Pre-Transaction Pattern

This is the single most important architectural pattern in the cancellation flow. If you understand this, you understand why the code is structured the way it is.

### The Problem

The cancellation endpoint needs to do three things that are in tension with each other:

1. **Fetch the appointment with deep relations** (consultation -> plan -> expert profile -> user, and similarly for learner). This is a heavy join across 5-6 tables.
2. **Terminalise the booking and its slots atomically** within a database transaction.
3. **Send notifications and settle the refund** with data gathered before the transaction ran.

The naive approach would be to do all of this inside a single transaction:

```
BEGIN TRANSACTION
  1. Fetch appointment with all relations  <-- Heavy join
  2. Update event status
  3. Mark slots CANCELLED
  4. Close open reschedule proposals
  5. Call the payment gateway to refund   <-- Network I/O inside a transaction
COMMIT
```

This approach fails in production because Prisma's interactive transactions have a default 5-second timeout. Even with the timeout increased to 30 seconds, putting a heavy multi-table join inside a transaction alongside write operations risks hitting the timeout under database contention. The transaction holds locks for the entire duration, increasing the chance of deadlocks with concurrent operations.

### The Solution: Three-Phase Architecture

The cancellation endpoint splits the work into three distinct phases:

```mermaid
flowchart LR
    subgraph Phase1["Phase 1: Pre-Transaction"]
        direction TB
        A["Fetch appointment\nwith ALL relations\n(heavy join, no locks)"] --> B["Extract notification data\n(user IDs, names, plan title,\nscheduled time)"]
        B --> B2["resolveBookingRefundContext()\n(payment, frozen policy,\nnotice, sessions consumed)"]
    end

    subgraph Phase2["Phase 2: Transaction"]
        direction TB
        C["CAS-update event status\n(0 rows -> 409)"] --> D["Mark slots CANCELLED"]
        D --> E["Close open reschedule proposals"]
    end

    subgraph Phase3["Phase 3: Post-Transaction"]
        direction TB
        F["Policy refund / whole-event fan-out"] --> G["Fire-and-forget:\nnotify every affected party"]
    end

    Phase1 --> Phase2 --> Phase3

    style Phase1 fill:#e3f2fd,stroke:#1565c0
    style Phase2 fill:#fff3e0,stroke:#e65100
    style Phase3 fill:#e8f5e9,stroke:#2e7d32
```

**Phase 1 (Pre-Transaction)**: Run the heavy query with all nested includes _outside_ the transaction. This query does not hold any locks. Extract all the data needed for notifications into local variables, and — for a consultation or mentorship — resolve the refund context here too.

That second read is not merely an optimization; it is a correctness requirement, and the reason deserves stating plainly. "Which session is still owed" is derived from the slots that are `SCHEDULED` or `RESCHEDULED`, and Phase 2 stamps every one of them `CANCELLED`. Resolved afterwards, the booking would always look as though it had no live session left, every learner-initiated cancellation would fall to the zero-per-cent tier, and the refund would be silently skipped. The resolver reads no transaction state, so hoisting it above the transaction costs nothing.

**Phase 2 (Transaction)**: The transaction contains only fast write operations — a compare-and-set `updateMany` on the event row, an `updateMany` marking the slots `CANCELLED`, and an `updateMany` closing any open reschedule proposal, all on indexed columns. No joins, no nested includes, and no network calls. This keeps the transaction fast and reduces lock contention.

**Phase 3 (Post-Transaction)**: The refund and the notifications happen after the transaction has committed, using the data gathered in Phase 1. The refund runs its own Serializable transaction, and the compare-and-set in Phase 2 is what guarantees this block runs at most once per appointment: a second cancel answers 409 before it ever gets here. Notifications are fault-tolerant and use `void` (fire-and-forget).

### What Would Happen Without This Pattern

```mermaid
sequenceDiagram
    participant App as API Handler
    participant DB as Database
    participant Lock as DB Locks

    Note over App,Lock: WITHOUT Pre-Transaction Pattern
    App->>DB: BEGIN TRANSACTION
    activate Lock
    Note over Lock: Locks acquired on appointment row
    App->>DB: Heavy JOIN query (5+ tables)
    Note over DB: 2-5 seconds under load
    App->>DB: UPDATE event (CAS)
    App->>DB: UPDATE slots -> CANCELLED
    App->>DB: UPDATE open proposals -> DECLINED
    App->>DB: COMMIT
    deactivate Lock
    Note over Lock: Locks held for entire 3-7 seconds

    Note over App,Lock: WITH Pre-Transaction Pattern
    App->>DB: Heavy JOIN query (no transaction)
    Note over DB: 2-5 seconds, NO locks
    App->>DB: BEGIN TRANSACTION
    activate Lock
    Note over Lock: Locks acquired
    App->>DB: UPDATE event (CAS, fast, indexed)
    App->>DB: UPDATE slots -> CANCELLED (fast, indexed)
    App->>DB: UPDATE open proposals -> DECLINED (fast, indexed)
    App->>DB: COMMIT
    deactivate Lock
    Note over Lock: Locks held for ~100ms
```

The difference is dramatic: locks are held for 3-7 seconds in the naive approach versus roughly 100 milliseconds with the pre-transaction pattern. Under concurrent load, this is the difference between a responsive system and cascading timeouts.

---

## Step-by-Step Walkthrough: A Concrete Example

Let us trace through a complete cancellation to see exactly what happens at each step. Consider this scenario:

> **Alice** (learner) cancels her 2-hour consultation with **Bob** (expert), which was scheduled for next Tuesday at 10:00 AM IST. The consultation uses Bob's "Career Strategy Session" plan. Alice cancels because of a schedule conflict.

### Database State Before Cancellation

```mermaid
erDiagram
    APPOINTMENT {
        string id "appt_abc123"
        string appointmentType "CONSULTATION"
        string consultationId "cons_xyz789"
        string mentorshipId "null"
        string webinarId "null"
        string classId "null"
    }

    CONSULTATION {
        string id "cons_xyz789"
        string status "APPROVED"
        string consultationPlanId "plan_456"
        string requestedById "profile_alice"
        string cancellationReason "null"
        string cancellationNotes "null"
        datetime cancelledAt "null"
        string cancelledById "null"
    }

    CONSULTATION_PLAN {
        string id "plan_456"
        string title "Career Strategy Session"
        string expertProfileId "profile_bob"
    }

    SLOT_OF_APPOINTMENT {
        string id "slot_001"
        string appointmentId "appt_abc123"
        datetime startsAt "2025-06-17T10:00:00Z"
        datetime endsAt "2025-06-17T12:00:00Z"
    }

    LEARNER_PROFILE {
        string id "profile_alice"
        string userId "user_alice"
    }

    EXPERT_PROFILE {
        string id "profile_bob"
        string userId "user_bob"
    }

    USER_ALICE {
        string id "user_alice"
        string name "Alice Johnson"
    }

    USER_BOB {
        string id "user_bob"
        string name "Bob Smith"
    }

    APPOINTMENT ||--|| CONSULTATION : "belongs to"
    APPOINTMENT ||--|{ SLOT_OF_APPOINTMENT : "has"
    CONSULTATION ||--|| CONSULTATION_PLAN : "uses"
    CONSULTATION ||--|| LEARNER_PROFILE : "requestedBy"
    CONSULTATION_PLAN ||--|| EXPERT_PROFILE : "offered by"
    LEARNER_PROFILE ||--|| USER_ALICE : "is"
    EXPERT_PROFILE ||--|| USER_BOB : "is"
```

### Step 1: Authentication

Alice's browser sends:

```http
POST /api/appointments/appt_abc123/cancel
Content-Type: application/json
Cookie: session=...

{"reason": "SCHEDULE_CONFLICT", "notes": "Have a work meeting that day"}
```

The server calls `getSession()`, which validates Alice's session cookie and returns:

```json
{ "user": { "id": "user_alice", "name": "Alice Johnson" } }
```

Session is valid. Proceed.

### Step 2: Body Parsing and Validation

1. `request.text()` returns `'{"reason": "SCHEDULE_CONFLICT", "notes": "Have a work meeting that day"}'`
2. `JSON.parse()` succeeds, producing a plain object.
3. `CancelAppointmentSchema.safeParse()` validates:
   - `reason`: `"SCHEDULE_CONFLICT"` -- valid enum value
   - `notes`: `"Have a work meeting that day"` -- valid string
4. `validatedData` is set to `{ reason: "SCHEDULE_CONFLICT", notes: "Have a work meeting that day" }`

### Step 3: Pre-Transaction Fetch

The heavy query runs outside any transaction:

```sql
-- Conceptual SQL (Prisma generates this)
SELECT appointment.*,
       consultation.*,
       consultation_plan.*,
       expert_profile.*,
       expert_user.id, expert_user.name,
       learner_profile.*,
       learner_user.id, learner_user.name,
       slots.*
FROM "Appointment" appointment
LEFT JOIN "Consultation" consultation ON ...
LEFT JOIN "ConsultationPlan" consultation_plan ON ...
LEFT JOIN "ExpertProfile" expert_profile ON ...
LEFT JOIN "User" expert_user ON ...
LEFT JOIN "LearnerProfile" learner_profile ON ...
LEFT JOIN "User" learner_user ON ...
LEFT JOIN "AppointmentOccurrence" slots ON ... LIMIT 1
WHERE appointment.id = '0193a0c0-0000-7000-8000-00000000a99d'
```

This query joins across 7 tables. It returns the full appointment tree.

### Step 4: Pre-Transaction Data Extraction

Before the transaction opens, we extract everything the later phases need for notifications:

| Variable          | Extracted Value              | Source Path                                                         |
| ----------------- | ---------------------------- | ------------------------------------------------------------------- |
| `expertUserId`    | `"user_bob"`                 | `appointment.consultation.consultationPlan.expertProfile.user.id`   |
| `learnerUserId`   | `"user_alice"`               | `appointment.consultation.requestedBy.user.id`                      |
| `expertName`      | `"Bob Smith"`                | `appointment.consultation.consultationPlan.expertProfile.user.name` |
| `learnerName`     | `"Alice Johnson"`            | `appointment.consultation.requestedBy.user.name`                    |
| `planTitle`       | `"Career Strategy Session"`  | `appointment.consultation.consultationPlan.title`                   |
| `appointmentType` | `"CONSULTATION"`             | `appointment.appointmentType`                                       |
| `dateTime`        | `"2025-06-17T10:00:00.000Z"` | `appointment.appointmentOccurrences[0].startsAt`                    |

**Why this matters**: the records survive the cancellation, so these values could in principle be re-read afterwards — but doing so would mean a second heavy join for data we already hold. The genuinely order-dependent read is the refund context that follows, which must run now because the transaction is about to terminalise the very slots it measures.

Alice's consultation is a 1:1 booking, so the route also calls `resolveBookingRefundContext()` here. For her booking it answers: the single `SUCCEEDED` payment funding it, the cancellation policy frozen onto the row she paid for, that the next undelivered session starts in about 48 hours, that no session has been delivered yet, that one session remains, and that the booking holds one slot in total.

### Step 5: Build Cancellation Payload

```typescript
const cancellationData = {
  status: "CANCELLED",
  cancellationReason: "SCHEDULE_CONFLICT", // from validatedData
  cancellationNotes: "Have a work meeting that day", // from validatedData
  cancelledAt: new Date(), // 2025-06-15T10:30:00.000Z
  cancelledById: "user_alice", // from session
};
```

### Step 6: Transaction

Three operations execute atomically inside one transaction whose limits are cut from the request budget. None of them deletes anything.

**Operation 1** -- Compare-and-set the consultation record:

```sql
UPDATE "Consultation"
SET "status" = 'CANCELLED',
    "cancellationReason" = 'SCHEDULE_CONFLICT',
    "cancellationNotes" = 'Have a work meeting that day',
    "cancelledAt" = '2025-06-15T10:30:00.000Z',
    "cancelledById" = '0193a0c0-0000-7000-8000-00000000a11c'
WHERE id = '0193a0c0-0000-7000-8000-00000000c0de'
  AND "status" IN (<CANCELLABLE_FROM>)
```

The second predicate is the whole state machine. `CANCELLABLE_FROM` (`lib/booking/transitions.ts`) deliberately excludes `COMPLETED`, `CANCELLED`, `REJECTED` and `EXPIRED`, so a double-submitted cancel or a cancel racing the capture webhook matches **zero rows**. The route checks the matched count and throws `NOT_CANCELLABLE` (409) when it is zero, which is what makes the refund in Phase 3 run at most once.

**Operation 2** -- Soft-cancel every live slot:

```sql
UPDATE "AppointmentOccurrence"
SET "completionStatus" = 'CANCELLED'
WHERE "appointmentId" = '0193a0c0-0000-7000-8000-00000000a99d'
  AND "completionStatus" IN ('SCHEDULED', 'RESCHEDULED')
```

`RESCHEDULED` is in that set on purpose. A slot released by a pending reschedule is not `SCHEDULED`, so filtering on `SCHEDULED` alone would strand those rows in a non-terminal state on a booking that no longer exists — and reschedule proposals hang off exactly those rows. For a mentorship or a class the filter widens from one appointment to the whole booking (`mentorshipId` or `classId`), because those bookings span many appointments.

**Operation 3** -- Close any live reschedule proposal:

```sql
UPDATE "RescheduleRequest"
SET "status" = 'DECLINED',
    "openForAppointmentId" = NULL,
    "resolvedAt" = now()
WHERE "appointmentId" = '0193a0c0-0000-7000-8000-00000000a99d'
  AND "status" IN (<RESCHEDULE_OPEN_STATUSES>)
```

Leaving a proposal open would keep `openForAppointmentId` reserved forever and let the expiry cron act on a booking that has already been cancelled.

If any of these three operations fails, the entire transaction rolls back. The consultation stays `APPROVED`, the slots stay `SCHEDULED`, and any open proposal stays open.

### Step 7: The Policy Refund

The transaction has committed, so the money can move. Alice paid ₹5,000 (500000 paise) by card, her booking carries the platform default snapshot, and she is cancelling roughly 48 hours before the session.

`computeRefundPct()` is asked for the tier. Alice is not the expert and is not a privileged actor, so `isExpertInitiated` is false and the tiers apply: 48 hours clears the `hoursBefore: 24` threshold, which yields **100**.

The refundable base comes next, and this is the part that changed with #1006. Her booking is a consultation, not a mentorship, so no proration applies and the base is the full captured amount:

```
proratedBasePaise = 500000            (consultation -> gross, unprorated)
refundAmount      = min(floor(500000 x 100 / 100), refundablePaise)
                  = min(500000, 500000)
                  = 500000
```

`refundBookingPayment()` then returns the money through the single front door, which picks the correct rail for the payment's intent. The result is recorded as `{ amountRefundedPaise: 500000, refundPct: 100, status: "REFUNDED" }`.

Had this been a four-session mentorship with one session already delivered, the base would have been prorated first — `floor(500000 x 3 / 4) = 375000` — and the tier applied to that. The next section works that case through in full.

### Step 8: Fire-and-Forget Notification

After the refund settles, the notification fires using the data extracted in Step 4:

```typescript
void notifyAppointmentCancelled(
  ["user_bob", "user_alice"], // Both parties receive notification
  {
    appointmentType: "CONSULTATION",
    expertName: "Bob Smith",
    learnerName: "Alice Johnson",
    planTitle: "Career Strategy Session",
    dateTime: "2025-06-17T10:00:00.000Z",
    dashboardUrl: notificationHref(null, "appointments"),
    reason: "SCHEDULE_CONFLICT",
    cancelledBy: "learner", // Because user_alice !== user_bob (expert)
  },
);
```

The `void` keyword is critical here. It means "call this function but do not await it." The API response is sent to Alice immediately without waiting for Novu to deliver the notification. If Novu is down or slow, Alice still gets her 200 OK.

The `cancelledBy` label is three-way rather than two-way. Comparing only against the expert would have meant that any platform or organization actor was reported to both parties as "the learner", so an admin cancellation read as though Alice had walked away. A group event has no learner at all, which is the other reason the third value exists: `system` is what the payload carries when the canceller is neither party.

### Step 9: Response

Alice receives:

```json
{
  "success": true,
  "cancellationReason": "SCHEDULE_CONFLICT",
  "cancelledAt": "2025-06-15T10:30:00.000Z",
  "webinarId": null,
  "classId": null,
  "refund": {
    "amountRefundedPaise": 500000,
    "refundPct": 100,
    "status": "REFUNDED"
  },
  "eventRefund": null
}
```

### Database State After Cancellation

Every row that existed before the cancellation still exists after it. Compare this against the "before" diagram: the shape is identical, and only column values have moved.

```mermaid
erDiagram
    APPOINTMENT {
        string id "appt_abc123"
        string appointmentType "CONSULTATION"
        string consultationId "cons_xyz789"
        datetime deletedAt "null (preserved)"
    }

    CONSULTATION {
        string id "cons_xyz789"
        string status "CANCELLED"
        string consultationPlanId "plan_456"
        string requestedById "profile_alice"
        string cancellationReason "SCHEDULE_CONFLICT"
        string cancellationNotes "Have a work meeting..."
        datetime cancelledAt "2025-06-15T10:30:00Z"
        string cancelledBy "user_alice"
    }

    SLOT_OF_APPOINTMENT {
        string id "slot_001"
        string appointmentId "appt_abc123"
        string completionStatus "CANCELLED"
        datetime startsAt "2025-06-17T10:00:00Z"
        datetime endsAt "2025-06-17T12:00:00Z"
    }

    PAYMENT {
        string id "pay_001"
        string appointmentId "appt_abc123"
        string paymentStatus "SUCCEEDED"
        int amount "500000"
    }

    REFUND {
        string id "ref_001"
        string paymentId "pay_001"
        int amountPaise "500000"
    }

    CONSULTATION_PLAN {
        string id "plan_456"
        string title "Career Strategy Session"
        string expertProfileId "profile_bob"
    }

    LEARNER_PROFILE {
        string id "profile_alice"
        string userId "user_alice"
    }

    EXPERT_PROFILE {
        string id "profile_bob"
        string userId "user_bob"
    }

    APPOINTMENT ||--|| CONSULTATION : "belongs to"
    APPOINTMENT ||--|{ SLOT_OF_APPOINTMENT : "has"
    APPOINTMENT ||--|{ PAYMENT : "funded by"
    PAYMENT ||--|{ REFUND : "reversed by"
    CONSULTATION ||--|| CONSULTATION_PLAN : "uses"
    CONSULTATION ||--|| LEARNER_PROFILE : "requestedBy"
    CONSULTATION_PLAN ||--|| EXPERT_PROFILE : "offered by"
```

Notice what changes:

- The `Consultation` record -- `status` moves to `CANCELLED` and the four audit columns are filled in
- The `AppointmentOccurrence` records -- `completionStatus` moves to `CANCELLED`, which releases the time without erasing that it was held

Notice what remains:

- The `Appointment` record -- **preserved**, so the payment and its refund keep a row to hang off
- The `ConsultationPlan`, profiles, and users -- **untouched**
- The `Payment` record -- preserved, now with a `Refund` row and a balanced ledger reversal beside it

**Why the appointment is never deleted**: `Payment.appointment` is declared `onDelete: Restrict`, so Postgres refuses to delete an appointment that a payment points at, and the money trail stays intact. The app never attempts it: a trial cancellation once hard-deleted the appointment under the older cascading rule and destroyed the `Payment` row with it (#1074), and the guard now rides inside the delete's `WHERE` clause. The slot is freed by status alone, which is all that "freeing" ever required.

---

## Cancellation by Event Type

The system supports four event types, and they do not all behave the same way during cancellation. The differences are significant and worth understanding.

### Branching Logic Flowchart

```mermaid
flowchart TD
    A["Appointment fetched\nwith all relations"] --> B{Which relation is non-null?}

    B -->|"appointment.consultation"| C["CONSULTATION path"]
    B -->|"appointment.mentorship"| D["MENTORSHIP path"]
    B -->|"appointment.webinar"| E["WEBINAR path"]
    B -->|"appointment.class"| F["CLASS path"]

    subgraph Consultation["Consultation / Mentorship"]
        direction TB
        C --> C1["Update with full cancellationData:\n- status = CANCELLED\n- cancellationReason\n- cancellationNotes\n- cancelledAt\n- cancelledBy"]
        D --> D1["Update with full cancellationData:\n(same 5 fields as Consultation)"]
    end

    subgraph GroupEvent["Webinar / Class"]
        direction TB
        E --> E1["Update with only:\n- status = CANCELLED"]
        F --> F1["Update with only:\n- status = CANCELLED"]
    end

    C1 --> G["Mark slots CANCELLED\n+ close open proposals"]
    D1 --> G
    E1 --> G
    F1 --> G

    G --> H{Post-transaction}
    H --> I["Notifications\n(all types)"]
    H --> J{Webinar or Class?}
    J -->|Yes| J1["refundWholeEventPayments()\nwebinar seats in full,\nclass seats their undelivered share"]
    J -->|No| J2["Policy refund\n(prorated base x tier)"]

    style Consultation fill:#e3f2fd,stroke:#1565c0
    style GroupEvent fill:#fff3e0,stroke:#e65100
```

### Comparison Table: All Four Event Types

| Aspect                           | Consultation             | Mentorship                               | Webinar                      | Class                                              |
| -------------------------------- | ------------------------ | ---------------------------------------- | ---------------------------- | -------------------------------------------------- |
| **Model updated**                | `Consultation`           | `Mentorship`                             | `Webinar`                    | `Class`                                            |
| **Status field**                 | `status`                 | `status`                                 | `status`                     | `status`                                           |
| **Audit fields stored**          | Yes (5 fields)           | Yes (5 fields)                           | No                           | No                                                 |
| **Cancellation reason on model** | Yes                      | Yes                                      | No                           | No                                                 |
| **Cancelled-by tracking**        | Yes                      | Yes                                      | No                           | No                                                 |
| **Notification sent**            | Yes                      | Yes                                      | Yes                          | Yes                                                |
| **Slots deleted**                | No — marked `CANCELLED`  | No — marked `CANCELLED`                  | No — marked `CANCELLED`      | No — marked `CANCELLED`                            |
| **Appointment deleted**          | No — preserved           | No — preserved                           | No — preserved               | No — preserved                                     |
| **Slot scope of the update**     | This appointment         | Whole `mentorshipId`                     | This appointment             | Whole `classId`                                    |
| **Refund rail**                  | Policy tier on the gross | Each undelivered session at its own tier | Whole-event fan-out, in full | Whole-event fan-out, each seat's undelivered share |

### Consultation Cancellation (Detailed)

Consultations are one-to-one sessions between an expert and a learner. They have the richest cancellation data because they involve a direct relationship between two parties where accountability matters.

**What gets written to the database**:

```typescript
const moved = (
  await tx.consultation.updateMany({
    where: {
      id: appointment.consultation.id,
      status: { in: [...CANCELLABLE_FROM] }, // the state machine, in the WHERE
    },
    data: {
      status: "CANCELLED",
      cancellationReason: validatedData.reason || null, // e.g. "SCHEDULE_CONFLICT"
      cancellationNotes: validatedData.notes || null, // e.g. "Have a work meeting"
      cancelledAt: new Date(), // Precise timestamp
      cancelledBy: session.user.id, // Who initiated
    },
  })
).count;
```

**Why `updateMany` rather than `update`**: `update` targets a row by primary key and would happily cancel a booking that had already been completed or cancelled. `updateMany` lets the allowed-from set ride the `WHERE`, so an illegal transition matches zero rows instead of corrupting state. The route reads `count` and answers 409 when it is zero. Application-level pre-checks are only friendly error text; the `WHERE` clause is the actual guard.

**Why audit fields exist**: Consultations often involve payment disputes. When a learner asks for a refund, the admin needs to know who cancelled, when they cancelled, and why. This audit trail is essential for the refund decision process.

### Mentorship Cancellation (Detailed)

Mentorships are recurring consultation sessions (e.g., "4 sessions per month with Bob"). They behave identically to consultations for cancellation purposes.

**What gets written to the database**: Exactly the same five fields as a consultation. The `Mentorship` model has the same audit columns.

**Design note**: The fact that consultation and mentorship cancellations are identical in structure is intentional. Both represent a committed agreement between two parties, so both require the same level of accountability and audit trail.

**A session that has ended is left for its verdict.** Whoever cancels a plan (the learner, the expert, an organisation operator, staff or a ban), a session that has ended with no final result, one parked for a person included, is not the cancel's to settle. The quote counts it as held (`awaitingVerdictIds` in `resolveBookingRefundContext`), so nothing is refunded for it yet. Its row stays to be judged, and the dialog says that it waits for its result. The plan's pay is held meanwhile (`CANCELLED_PLAN_AWAITS_VERDICT`). Held, the expert is paid. Not held, whoever paid gets its whole share, whatever the notice, once, under the session's `expert-absent:` key (`oweCancelledPlanVoidTx`, or `applyPlanNoShowTx` with its strike).

Example: ₹36,000 for 24 sessions, seven held, session 8 ended an hour ago, 16 ahead. The expert cancels: ₹24,000 goes back, not ₹25,500. If the expert never came to session 8, its ₹1,500 follows once that is confirmed.

### An expert who cannot make one plan session

Cancelling a plan ends all of it. The notices name the plan, never one date, and the email lists the sessions that will not take place. For one session the plan's expert uses "I can't make this session" on the session's row in their booking view (`useMentorshipDropActions` in `components/appointments/detail/MentorshipDropControls.tsx`), which posts `{ acceptsStrike }` to `POST /api/appointments/[appointmentId]/occurrences/[occurrenceId]/drop` (`dropSessionToPlan` in `lib/booking/session-drop.ts`; rules and copy in `lib/booking/session-drop-rules.ts`, shared by the route and the button).

- The session goes back to the plan: it moves to `CANCELLED` (reason `DROPPED_BY_EXPERT`), the learner's allowance counts it as remaining again, the time is free for another booking and the expert's waiters for it are told. `planEndsAt` moves 7 days later. No money moves, and the session dates no earnings tranche.
- There is no limit. `Mentorship.sessionsDroppedByExpert` counts them by compare-and-set in the write that extends the plan, so of two concurrent drops the second is judged on the first one's count.
- The plan's first two drops (`FREE_DROPS`) carry no strike with 24 hours' notice or more; less than 24 hours ahead one records an `EXPERT_SHORT_NOTICE_DROP` strike. From the third on every drop records an `EXPERT_REPEAT_DROP` strike, whatever the notice (`dropStrike`). Either counts toward the review threshold like any other, and the confirm says so; a drop whose confirm named no strike but would now record one is refused (409 `SESSION_DROP_STRIKE_UNCONFIRMED`), and the control then shows the strike warning and asks again; it never retries on its own. Once the session has started the drop is refused (409 `SESSION_DROP_STARTED`). One database clock reading taken as the release lands (`releaseToPlan`) decides both the start and the 24 hours, so a drop that crosses the 24-hour mark during its transaction carries the strike, or rolls back with `SESSION_DROP_STRIKE_UNCONFIRMED` when its confirm named none; the learner's return re-checks its 24 hours on the same reading. A malformed occurrence id answers 400 at the shared door (`planSessionDoor`).
- Refused while a reschedule is open on the plan (409 `SESSION_DROP_RESCHEDULE_OPEN`) and while a payment dispute is active (`DISPUTE_ACTIVE`), as the learner's return is.
- Both sides get a bell and an email (`PLAN_SESSION_DROPPED`); the learner's is a required notice (`CANCELLED_BY_HOST`) and never mentions the strike.

Example: on a ₹6,000 plan of 4 sessions the expert drops session 2, 30 hours ahead. The plan ends 7 days later, the learner still has 3 sessions to place, and no strike is recorded. Dropping session 3 ten hours ahead also records a strike, and dropping session 4 two days ahead records one too, because it is the third.

An expert's absence costs the same once it is confirmed (`applyPlanNoShowTx` in `lib/booking/plan-no-show.ts`): the voided session stays on the plan, a live plan whose money is still held reopens until 7 days after the later of its end and the confirmation (`planNoShowEffect`), one `EXPERT_NO_SHOW` strike is written and both sides are told (`PLAN_SESSION_MISSED`, required as `NO_SHOW_CONFIRMED`, so neither side's switches stop it). A plan that is not reopened stays closed, and its notice says why (it ended, or its payment went back). An operator can still record the absence on a session a cancelled or completed plan counted as held (parked for review, or recorded held): Set outcome voids it, and the learner is refunded that session's share once, less anything already returned for it, under the session's own `expert-absent:` key (`oweLateNoShowRefundTx`); ₹1,500 on a ₹6,000 plan of 4. Prices add up to exactly what was paid ([rounding](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#why-the-rounding-remainder-goes-on-the-highest-session-number)). The once-only guard for the strike, the extension and the notices is a `plan-no-show:<occurrenceId>` event the event purge keeps; the session's own refund key decides the money, so a refund by name still in flight is waited for, not counted, and a plan paid wholly in referral credit is queued for an operator's credit return. See [the state machines doc](./18-state-machines.md).

A webinar or a trial the expert missed also writes one `EXPERT_NO_SHOW` strike per session once the absence is confirmed, and none during a declared outage (`applyEventHostMissTx`, `lib/booking/event-host-miss.ts`). A trial ends `CANCELLED` in the same transaction, and a paid one owes its full refund there. The same transaction tells a webinar's buyers and its host what happens next. See [session outcomes](26-session-outcomes.md).

**Refunds after a missed webinar.** From the confirmation until everyone is refunded, a buyer may leave with a full refund even though the webinar's time has passed (`startCutoffRefusal`, `lib/booking/seat-leave-cutoff.ts`). The settlement job refunds every seat bought before the session started when the host set no new date within 3 days, and at its next run when the new date was missed too (`webinarAbsenceDueWhere`, `lib/booking/misses.ts`). A seat that already left holds no place, so the job pays it nothing. The host's new date is described in [the rescheduling flow](07-rescheduling-flow.md#why-a-missed-webinar-gets-one-new-date).

### Webinar Cancellation (Detailed)

Webinars are one-to-many events (one expert, many attendees). Their cancellation is simpler because the business model is different.

**What gets written to the database**:

```typescript
const moved = (
  await tx.webinar.updateMany({
    where: {
      id: appointment.webinar.id,
      status: { in: EVENT_ALLOWED_FROM.CANCELLED },
    },
    data: { status: "CANCELLED" },
  })
).count;
```

A `DRAFT` webinar or class can be cancelled too: `EVENT_ALLOWED_FROM.CANCELLED` is `DRAFT` and `SCHEDULED`, so a draft with placed sessions goes through the same cancel door and its host is never stuck with it (nothing is refunded, because a draft has no seats). The group-event allowed-from sets are written as explicit `in` lists rather than as `notIn` exclusions, so that a future addition to the status enum is refused by default instead of silently becoming cancellable (#837). Webinars and classes share one `ScheduledEventStatus` enum, so one map serves both.

**Why no audit fields**: Webinars are typically cancelled by the expert (the host). Since webinars are group events, the system does not track individual cancellation reasons on the event model. The `status` change is sufficient for the event lifecycle. If audit data is needed, it can be reconstructed from the API logs and the `cancelledBy` information in the notification payload.

### Class Cancellation (Detailed)

Classes are multi-session group events (e.g., "6-week Python bootcamp"). They behave identically to webinars for cancellation purposes.

**What gets written to the database**: Only `status: "CANCELLED"`, same as webinar.

**What the host's series cancel refunds (#1780 D-5)**: A webinar still refunds every seat in full. A class refunds each seat only the sessions it was not delivered. A class that has held some sessions is not yet delivered, for its expert, its organisation and the back office alike, while it owes one with no time (`classOwesUntimedSession` in `lib/booking/class-completion.ts`, read by `readCancelWindowState`). That is a session still to place while its scheduling period runs, or, whether the period runs or not, a missed session with no refund and no make-up; a live or held session of the same number is its make-up. The same function decides whether the class still holds its expert in the organisation. The other refusals stand: 409 `SESSION_IN_PROGRESS` from 15 minutes before a session until its room ends, the host's extension included, and 409 `CANCEL_WAITS_FOR_VERDICT` while a paid class has a void whose verdict is not confirmed. Example: a seat of ₹8,000 for eight sessions, two held and six not placed, gets ₹6,000 back, and the expert keeps the earnings of the two. Once the period is over and no miss is open, the cancel answers 409 `SESSION_ALREADY_DELIVERED`, and the class end refund settles the sessions never placed. The cancel route reads every paid seat's ledger (`classSeriesLedgers`) on its own transaction, under the event and appointment locks and before that transaction tombstones the sessions, so a session refunded, completed or left between the click and the commit is never paid twice. A session that has ended by the cancel and still waits for its attendance verdict is counted as delivered, so it is not cancelled with the others (`deliveredUnjudgedWhere` in `lib/booking/class-series.ts`, read by this route and by a ban of the host): it is judged as usual, the class's earnings wait for that verdict, and an outage found later returns its share. Each paid class seat is then sized as a seat released at the cancel's `cancelledAt` (`releasedSeatSharesTx` in `lib/payments/operations/event-refunds.ts`, every seat in a fixed number of statements, with the pure sizing every seat release uses): the price of every session not delivered (`undeliveredPaise` of the seat's ledger; each session number's price is `sessionPrices` in `lib/booking/class-series.ts`, and the prices add up to exactly what the seat paid), less everything already owed or paid for those sessions under their own keys or recorded on a hand refund, less the bank's figure, capped at the balance, keyed `event-cancel:<classId>:pay:<paymentId>`. When a session of the seat was delivered by the cancel and its payment carries a refund that does not record what it paid for, the seat is not refunded automatically: one `seat-share-unrecorded:<paymentId>` row asks a person, and the other seats are paid. With nothing delivered the seat is sent its balance whatever an earlier refund was for: an ₹8,000 seat with ₹1,000 refunded that way, cancelled before session 1, gets ₹7,000. An admin whole-event refund of the class counts against the seat's undelivered sessions: refunded ₹6,000 at 2 sessions delivered, the seat is owed ₹4,000 at 4 delivered less that ₹6,000, so the cancel sends nothing more and the learner has ₹6,000 in all (see [chargebacks](../finance/30-refunds-disputes/02-chargebacks.md), section 5). Example: an ₹8,000 seat, eight ₹1,000 sessions, two delivered, gets ₹6,000; with a recorded ₹1,000 hand refund for session 3 it gets ₹5,000, ₹6,000 in all. Cancelled after session 3 was held without that learner, it still gets ₹5,000: a held session's own refund is never taken off the others ([leaving and removal](27-leaving-removal-and-freezes.md)). The delivered share of the fee stays with the expert, because the refund cascade claws back the expert's share in proportion to the refund. A credit-funded seat that had sessions delivered is escalated to ops, because the credits rail restores all or nothing.

### Cancelling one class session (#1780 row 4)

The host can also cancel a single session of a class without touching the rest of the series. The host is the plan's expert or an operator of its host organisation (`resolveEventHostActor`, checked by `classSessionRoute` in `lib/booking/class-session-route.ts` for the cancel and the make-up). The class must have a live learner seat, the allocator's own definition of sold (`liveLearnerSeat` in `lib/booking/participants.ts`: a `LEARNER` participant that is HELD, CONFIRMED or ATTENDED): with none, `cancelClassSession` refuses inside its transaction with 409 `USE_TIMINGS` ("This class has no learners yet, so one session can't be cancelled on its own. Use Set times to change the class instead."), writes nothing, and the host re-plans the class on the timings page. The make-up door has no such check, so a session cancelled on an unsold class before this rule can still be made up. A learner may skip a scheduled make-up and take that session's unit back (`skipClassMakeUp`). A seat whose per-session amount is zero is told apart by its order's funding (`seatCarriesMoney` in `lib/booking/pending-void-gate.ts`): a credit-funded seat is recorded for a person, because the credits rail cannot return one session, and a free seat of a zero-priced class is refused with 409 `MAKEUP_NOT_SKIPPABLE`, "This seat was free, so there is nothing to refund for this session.", with no payment error recorded. The 14-day deadline is one rule for the door and the picker (`makeUpStartDeadline` and `makeUpStartsByDeadline` in `lib/booking/misses.ts`): the make-up must start on or before it and may end after it. A make-up counts toward its day like every other session of the class: `scheduleClassMakeUp` calls `assertClassDailyCap` (`lib/booking/class-daily-cap.ts`, the check the series move uses) inside its transaction, in the class's scheduling zone, and a third session on one day answers 400 `EVENT_TIME_INVALID`, "A class can meet at most 2 times a day. Pick another day for the make-up." The session is then made up within 14 days or refunded one unit per seat by a sweep, and every such cancellation counts as a miss toward the learner's exit right. The state machine is described in `18-state-machines.md`. Misses are host cancellations only today; expert no-shows and outage voiding are tracked in #1569.

**A session the host moved, given up.** When the host moved one session on its own ([rescheduling flow](07-rescheduling-flow.md)), a learner who bought before the move and holds the session may take its share back until it starts, through `POST …/occurrences/[occurrenceId]/give-up` (`giveUpMovedSession`, `lib/booking/moved-session-share.ts`). It refunds what the session still owes, at most what is left on the payment, and keeps the seat. A part a person already returned of it with **Issue refund** comes off: with ₹250 of a ₹1,000 session returned, the learner is offered ₹750 ([a part of a session](../finance/30-refunds-disputes/05-one-refund-per-obligation.md#a-part-of-one-class-session)). The dialog sends the amount it showed and a changed one is refused. It runs under the appointment lock and uses the skip's refund (`refundSeatSession`) under the same key, `occ:<session>:pay:<payment>`, so a later host cancel, make-up skip, 14-day refund, class cancel, class end or incident never returns that session number again. A seat paid in credit gets one `partial-credit:<payment>` item per session number, written by the function the 14-day job uses (`queueCreditSessionTx`). A free seat has nothing to give back. The move does not change the class's leave terms.

### A class that ends with sessions never placed

A class is not cancelled when its host leaves sessions unscheduled; it completes once every placed session has ended. The completing commit owes each live paid seat the sessions it bought that no row ever placed, at their own prices (`unplacedPaise` of the seat's ledger), under a marker keyed `class-end:<classId>:pay:<paymentId>` (`stampClassEndRefundsOwed` in `lib/payments/operations/event-refunds.ts`, called by `completeClasses` in `scripts/appointments/auto-complete-appointments.ts`). A session the host cancelled or that was voided is not unplaced: its make-up or its one-unit refund already answers for it. When the payment carries a refund that does not record what it paid for (`purposeRecorded` in `lib/payments/operations/refund-purpose.ts`), the seat is owed nothing automatically: one `WARN` row keyed `class-end-unrecorded:<classId>:pay:<paymentId>` (its own prefix, because class end releases no seat and must not take the key a later release of the same payment would write) gives a person the sessions sold and scheduled, the never-scheduled amount, every refund so far and the balance, and the Refunds needs-human list shows it with the seat-share rows, at any age, until a person decides it. An admin whole-event refund of the class counts against this sum too, whether it went out under its own key or an operator settled it by hand: a seat refunded ₹6,000 at 2 delivered owes nothing at class end for its 2 sessions never scheduled. Class end sizes each seat and decides whether to leave it to a person from one snapshot of its refunds read under the payment rows' lock (`classEndSharesTx` in `lib/payments/operations/event-refunds.ts`). A class that ended had sessions delivered, so the release rule that sends the balance when nothing was delivered never applies here. Example: eight ₹1,000 sessions sold, six held, two never scheduled: ₹2,000 is owed; with ₹2,000 already sent by hand and no record, nothing is owed and the row asks a person; a refund keyed to another obligation (a support remedy's `case-recommendation:` key) does not hold the ₹2,000 back. The `retry-auto-refunds` sweep drives the refund, and the seat's earnings stay held until it settles. One class settles per transaction: the completion flip and every seat's owed marker commit together (seat slices would need a new column, and the refund retry job pays any owed marker older than 15 minutes whatever the class's status, so a marker may never outlive an uncommitted flip). To keep that transaction short, `classSeriesLedgers` reads the whole roster's ledgers in a fixed five queries however many seats the class has, the transaction has a 6-second timeout, and no class starts after half of the run's start budget; a class not reached waits for the next run. `auto-complete-appointments` is a financial job (`FINANCIAL_JOB_NAMES`) with a fail-closed lock, so in degraded maintenance the whole job pauses, including its ordinary completions and earnings-hold stamping, and its run record reports the slot tally and the class-end stamps.

### A class its host ends early

Once at least one session was held, the host may end the class instead of cancelling it (`endClassEarly`, `lib/booking/class-end-early.ts`, `GET` and `POST /api/appointments/[appointmentId]/end-early`). Before that, cancelling is the only door.

- **Who:** the plan's named expert, or an operator of the organisation on its class. A co-host may not.
- **Money:** every live paid seat gets back what it was not given, sized as the whole-class cancel sizes it (`releasedSeatSharesTx`), under the class-end key `class-end:<classId>:pay:<paymentId>`. That includes a missed session nobody made up, so the end stamps `seatsSettledAt` on it and the 14-day job pays nothing more. None of those sessions is refunded again, and their rooms stay closed ([one refund closes one obligation](../finance/30-refunds-disputes/05-one-refund-per-obligation.md)). The host is shown the figure first and the end is bound to it (`CLASS_END_QUOTE_CHANGED`). A credit seat, and a seat with a refund that records no purpose, are left to a person, as on a cancel.
- **The class:** it moves to `COMPLETED`, not `CANCELLED`. The sessions ahead and the free extras are cancelled in the same commit, without `hostCancelledAt`, so none is a miss. Seats keep their place, recordings and reviews. A checkout still holding a place loses it.
- **Strike:** one in all, when the plan's own expert ends it and a learner holds a seat. An operator's end strikes nobody.
- **When it waits:** while a session is about to start or running, has ended without a verdict, waits for a negative verdict to be confirmed, or is parked for a person. This is stricter than the cancel, because a class never completes with an undecided session.
- **Notices:** `appointment-completed` with `endedEarlyText`, required for the learners (`CANCELLED_BY_HOST`), and its email: how many sessions ran and what comes back. The refund's own notice is required too.
- **Pay:** the earnings hold is dated from the last session held (`restoreEarningsHold`). The refund's marker holds the payment's earnings until it settles.

A class-end refund, this one or the one above for sessions never placed, ends a seat only when it returns everything the learner paid.

### The webinar refund window and class seat leaves

The host sets a free-cancellation window on a webinar plan, from 24 to 168 hours before the start (`refundWindowHours`; an unset window means 24 hours). Every webinar seat snapshots the plan's window when it is bought, so a later edit never changes the terms of a seat already sold. When a learner leaves a webinar, the rule runs inside the Serializable transaction and before the seat is released: inside the window the leave is refused with `409 REFUND_WINDOW_CLOSED` and the seat stays, and outside it the seat is released and refunded in full. A session the host moved after the purchase (`AppointmentOccurrence.movedAt`, stamped when a reschedule or a re-plan really changes its times) waives the window, so a buyer whose time was changed on them can always leave with their money.

A make-up that replaces a session lost to a platform problem is refunded in full until it starts, however close it is: `seatLedgerFrom` marks it by the outage void that holds the same session number (`replacesOutage`), and the quote prices it at 100 %. On an ₹8,000 class of eight ₹1,000 sessions with two held and that make-up an hour away, a leave refunds ₹6,000 rather than ₹5,000. The make-up of a session the host missed keeps its own notice tier.

**An attended session found not held after the learner left.** The class's make-up is only for people still in it, so a released seat gets money instead: the share of a session it had by its release whose void is final, whatever the cause. `releasedSeatsOwed` (`lib/booking/released-seat-outage.ts`) prices it for every door that makes one final: a declared incident (key `incident:<incident>:<occurrence>:<user>`), a staff ruling, a confirmation and an outage verdict (`oweReleasedSeats`, key `occ:<occurrence>:pay:<payment>`). A ban or a lapsed conduct removal prices a void nobody confirmed as attended (`openVoidsWait`), so it waits for this too. The door locks the class's payments first, and the owed-refund sweep sends the money.

- A session counts when it had started before the release and was not already missed by then. One voided before the release came back with it, and one the class made up while the learner was in it was delivered.
- Off the share comes everything already given back towards it: a refund that names the session under any occurrence of its number, and money refunded by hand after the release that records no other purpose. It never passes that session's price, what the seat is still short of its undelivered sessions, or the payment's balance.
- A seat paid in referral credit is queued for an operator, and an organisation's seat is refunded to the organisation. A seat with no recorded release time pays nothing and leaves one `incident-undated-seat:` row.
- Cancelling the class releases every seat still on it. A ban of the host leaves those seats' rows live, so they are priced as released when the class was cancelled.
- Each seat is judged on its own payment. Another learner's refund for the same session, or a session already settled for the learners who stayed, takes nothing from a seat that left.
- While another refund is still owed on the payment, [this one waits](./30-pay-for-a-session-not-held.md#a-second-refund-waits-for-the-first).

For example, an ₹8,000 seat of eight sessions, two held: leaving returns ₹6,000. Session 2 is then found ruined, and the seat gets ₹1,000 more, ₹7,000 in all, whichever door comes first and whether the class is later cancelled or not. If staff first ruled session 2 cut short and a learner who stayed took ₹1,000 instead of the make-up, the seat that left still gets its own ₹1,000 when the incident is declared. With ₹400 refunded by hand after the leave, the outage pays ₹600.

**A session of a cancelled class judged against the expert afterwards.** The cancel counts a session that has ended as delivered and leaves it for its verdict. When that verdict is `HOST_ABSENT` or `CUT_SHORT`, no make-up can come, so staff decide the session's share ([rule 12](../decisions/2026-09-25-class-series-money-rules.md)). `settleCancelledClassMissTx` (`lib/booking/cancelled-class-miss.ts`) runs in the transaction that confirms the verdict: a staff ruling, an operator's Confirm, or the window-close pass. An unconfirmed verdict asks nothing yet.

- **One row per payment** (`missed-session-undecided:<occurrence>:pay:<payment>`) in Refunds → Needs human, for each seat that had the session: seats the cancel released, seats that left earlier, and seats a ban of the host left live. The share is what an outage would owe for it (`releasedSeatsOwed`), so anything already returned for the session is off it. Nothing is stamped or sent.
- **What the row says:** when the session was, how many of its minutes the expert's side was in the room (or that no attendance is recorded), and when and by whom the class was cancelled.
- **The answer:** Refund the share, under the session's `expert-absent:<occurrence>:pay:<payment>` key, or Nothing owed. The payment's earnings are held until then.
- **A seat paid in credit** gets its `partial-credit:` item instead, once per session. A seat paid by an organisation gets the row, and a refund goes back to the organisation.
- **A later ruling:** to the other of the two verdicts, an open row is rewritten and an answered one stays answered; to held or learner absent, open rows and credit items are taken back and the hold ends.
- **An outage found later** pays what the session is still short, automatically, and closes an open row. ₹400 returned from the row and then an incident: ₹600 more, ₹1,000 in all.

For example, an ₹8,000 seat of eight sessions; session 2 ends, the host cancels the class, and ₹6,000 goes back. Attendance then shows the expert stayed 1 of 60 minutes. Staff see one row for ₹1,000 and decide.

A class seat has no window ([leaving and removal](27-leaving-removal-and-freezes.md)). A learner leaving a class, before or after its first session, is quoted per session on the platform ladder (`PLATFORM_DEFAULT_TERMS`), never the expert's or an organisation's own ladder: in full at 24 hours or more, half from 2 to 24 hours, nothing under 2 hours. The class plan's `refundWindowHours` and the seat's snapshot of it are no longer read or written for a class. For example, on an ₹8,000 class of eight ₹1,000 sessions, a leave five hours before session 1 refunds ₹7,500, thirty hours before it ₹8,000, and one hour before it ₹7,000; after two sessions with the next five hours away it refunds ₹5,500. Each seat has its own ledger (`lib/booking/class-series.ts`): the seat holds only the sessions that start after it was bought, one unit is the seat price divided by the sessions it holds with the rounding remainder on the last one sold, and the refund is every remaining session at its own notice tier plus every never-scheduled session in full, less any session already refunded on its own, at most by that session's price in this quote: a returned session that was held, is under way or is priced under its full unit takes nothing from the others ([leaving and removal](27-leaving-removal-and-freezes.md)). The same quote answers `GET /api/appointments/[id]/cancel/preview?scope=seat`, which the leave dialog shows as "Leaving now refunds ₹X for the N remaining sessions". The leave commits only the quote its dialog showed, or answers 409 with the current one ([Refund Quote Binding and Durability](#refund-quote-binding-and-durability)). Every seat refund is keyed on the seat and the payment, so a repeated click never refunds twice. An organiser removing an attendee for no fault (a mistaken enrolment) refunds the balance of a webinar seat, or of a class seat nothing has been delivered of yet. From a class already under way it refunds the seat's undelivered share through the released-seat share: every session that had not ended at the removal instant in full (a session under way counts as not delivered, and no notice tier applies), less what is recorded as owed or paid for those sessions, capped at the balance. When a refund on the payment records no purpose, nothing is sent, one `seat-share-unrecorded:` operator item is written and the seat is still released and blocked from a rejoin. For example, an ₹8,000 seat of eight ₹1,000 sessions with two delivered is refunded ₹6,000; with a recorded ₹1,000 hand settlement for session 3 already paid, ₹5,000 more. A host or co-host removing an attendee for conduct refunds nothing at once: the seat ends, a support case reviews it within 72 hours, and only an overturn or a missed deadline refunds what is still unrefunded on the seat ([leaving and removal](27-leaving-removal-and-freezes.md)).

**Leaving and coming back.** Both kinds of removal mark the seat with its remover (`AppointmentParticipant.removedByUserId`), set on the same compare-and-set that releases it, and a self-leave never does. A marked seat cannot be bought again: checkout answers `SEAT_REBUY_UNSUPPORTED` with "The organiser removed you from this event." until staff (`POST /api/staff/appointments/[appointmentId]/seats/lift`, `appointments.liftSeatRemoval`) or, for a plain removal they made themselves, the organiser (`POST /api/participants/{webinar|class}/[eventId]/allow-back`, which admits no staff bypass) lifts the block. Both read only webinar and class seats. Lifting clears the mark by compare-and-set and tells the learner; it gives no seat back and records no support decision. A learner who left a price-free seat, or whose block was lifted on one, registers again through checkout on the same ₹0 payment. Every one of these moves writes a SEAT history row (`registered`, `self_leave`, `organiser_removal`, `conduct_removal`, `block_lifted`, `rejoined`, `refunded`) in the transaction that makes it, which the staff timeline, the organiser's roster and the learner's booking page read. See [late joiners](24-late-joiners.md).

### State Transition Diagram

A webinar or class is `DRAFT` until its host publishes it, and publishing sets `SCHEDULED`; there is no `PUBLISHED` status. `CANCELLED_WC` below is only this diagram's name for the `CANCELLED` state inside the webinar and class group, because a state name must be unique in the whole diagram and the consultation group already uses `CANCELLED`. The edges follow `EVENT_ALLOWED_FROM` in `lib/booking/transitions.ts`, where `CANCELLED` is allowed from `DRAFT` and `SCHEDULED`. The full consultation machine, including the reschedule and incident-rebook edges, is in [the booking lifecycle](18-state-machines.md).

```mermaid
stateDiagram-v2
    state "Consultation / Mentorship" as CS {
        [*] --> PENDING: Created
        PENDING --> APPROVED: Approved
        PENDING --> APPROVED_PENDING_PAYMENT: Approved, awaiting payment (consultation only)
        APPROVED_PENDING_PAYMENT --> APPROVED: Payment captured (consultation only)
        APPROVED --> CANCELLED: Cancelled
        PENDING --> CANCELLED: Cancelled
        APPROVED_PENDING_PAYMENT --> CANCELLED: Cancelled (consultation only)
        PENDING --> REJECTED: Rejected

        state CANCELLED {
            state "Audit Trail" as AT
            AT: status = CANCELLED
            AT: cancellationReason = enum value
            AT: cancellationNotes = text
            AT: cancelledAt = timestamp
            AT: cancelledBy = userId
        }
    }

    state "Webinar / Class" as WC {
        [*] --> DRAFT: Created
        DRAFT --> SCHEDULED: Published
        DRAFT --> CANCELLED_WC: Cancelled
        SCHEDULED --> CANCELLED_WC: Cancelled

        state CANCELLED_WC {
            state "Minimal State" as MS
            MS: status = CANCELLED
            MS: (no audit fields)
        }
    }
```

---

## What Happens to Each Record

This section provides a comprehensive before-and-after view of every database record affected by a cancellation.

### Data Cascade Diagram

```mermaid
flowchart TD
    subgraph BEFORE["BEFORE Cancellation"]
        direction TB
        A1["Appointment\n(appt_abc123)\nExists"] --- B1["AppointmentOccurrence\n(1 or more slots)\nExists"]
        A1 --- C1["Event Record\n(Consultation/Mentorship/\nWebinar/Class)\nActive status"]
        D1["Payment Records\nExists, various statuses"] --- A1
    end

    subgraph TRANSACTION["TRANSACTION"]
        direction TB
        T1["1. UPDATE Event Record\n   set status to CANCELLED\n   (+audit fields if applicable)"]
        T2["2. UPDATE all AppointmentOccurrence\n   set completionStatus = CANCELLED"]
        T3["3. CLOSE any open RescheduleRequest"]
        T1 --> T2 --> T3
    end

    subgraph AFTER["AFTER Cancellation"]
        direction TB
        A2["Appointment\nPRESERVED"] --- B2["AppointmentOccurrence\nstatus = CANCELLED"]
        C2["Event Record\nstatus = CANCELLED\n(preserved for audit)"]
        D2["Payment Records\nPRESERVED\n(+ Refund row when due)"]
    end

    BEFORE --> TRANSACTION --> AFTER

    style A2 fill:#4caf50,color:#fff
    style B2 fill:#ff9800,color:#000
    style C2 fill:#ff9800,color:#000
    style D2 fill:#4caf50,color:#fff
    style TRANSACTION fill:#fff3e0,stroke:#e65100
```

Green marks a row that comes through untouched, amber a row whose status column moved. Nothing in the diagram is red, because nothing is removed.

### Record-by-Record Breakdown

| Record                             | Before                                             | After                                                 | Why                                                                                                                                            |
| ---------------------------------- | -------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `Appointment`                      | Exists with type and foreign keys                  | **Preserved**, untouched                              | `Payment.appointment` is `onDelete: Restrict`, so Postgres refuses to remove it while a payment exists (#1074)                                 |
| `AppointmentOccurrence` (live)     | `completionStatus` is `SCHEDULED` or `RESCHEDULED` | `completionStatus = "CANCELLED"`                      | The time is released by status; the record of it having been held survives                                                                     |
| `AppointmentOccurrence` (terminal) | Already `COMPLETED`/`CANCELLED`/`UNVERIFIED`       | Untouched                                             | A delivered session is history, and the proration denominator counts it; an `UNVERIFIED` session stays in the ops review queue for its verdict |
| `RescheduleRequest` (open)         | `PENDING_REVIEW` or similar                        | `status = "DECLINED"`, `openForAppointmentId` cleared | An open proposal would reserve the appointment forever and feed the expiry cron                                                                |
| `Consultation` (if applicable)     | `status = "APPROVED"`                              | `status = "CANCELLED"` + audit fields                 | Preserved for refund decisions and analytics                                                                                                   |
| `Mentorship` (if applicable)       | `status = "APPROVED"`                              | `status = "CANCELLED"` + audit fields                 | Same reasoning as consultation                                                                                                                 |
| `Webinar` (if applicable)          | `status = "SCHEDULED"`                             | `status = "CANCELLED"`                                | Preserved but with minimal state change                                                                                                        |
| `Class` (if applicable)            | `status = "SCHEDULED"`                             | `status = "CANCELLED"`                                | Same reasoning as webinar                                                                                                                      |
| `Payment` / `PaymentOrder`         | Various statuses                                   | Preserved; a `Refund` row is added when due           | The policy frozen at checkout decides the amount, not an admin                                                                                 |
| `Earning` / `PayoutItem`           | May exist if payment was captured                  | Refunded share incremented by the cascade             | Earnings reversal rides the same transaction as the refund                                                                                     |

### Why Nothing is Deleted

A common question from new developers: "the booking is over, so why keep any of it?"

The event record (consultation, mentorship, webinar, or class) is intentionally preserved for several reasons:

1. **Refund processing**: An operator reviewing a refund needs to see the cancelled event, when it was cancelled, by whom, and why. If the record were deleted, this information would be lost.
2. **Analytics**: Business intelligence queries count cancellation rates, reasons, and patterns. Deleted records cannot be counted.
3. **Dispute resolution**: If a learner disputes a charge, the cancelled event record is evidence of what happened.
4. **Expert dashboards**: Experts may want to see their cancellation history.

The appointment record is preserved for a harder reason than any of those, and it is worth being blunt about it. `Payment` declares `onDelete: Restrict` against `Appointment`, so the database refuses to delete an appointment that has payments, and the refunds and disputes hanging off them stay readable. A trial cancellation once deleted the appointment under the older cascading rule and destroyed a real `Payment` row (#1074). A cancelled or payment-bearing appointment is therefore never a candidate for deletion, whatever its status (the allocator alone removes an empty appointment that has no occurrences left and no payment): the slot is freed by `completionStatus` alone, and reads of live availability filter dead rows rather than expecting them to be gone.

The same reasoning extends to the slots. `Meeting` and `Recording` rows from Stream hang off slots, so deleting a slot would orphan or cascade into the session artefacts that prove a session took place. This is why reschedule flips replaced slots to `RESCHEDULED` and re-confirms them in place rather than deleting and re-creating them.

---

## The Transaction: Atomic Database Operations

### Transaction Configuration

```typescript
const committed = await bookingTransaction(
  async (tx) => {
    /* ... */
  },
  {
    // Each attempt's maxWait and timeout are cut from what is left before the commit deadline.
    budget: { deadline: commitBy, stage: "the cancel" },
    beforeAttempt: async () => {
      await renewEventLock();
      await renewAppointmentLock(lock);
    },
  },
);
```

The request has one budget, 22 s from the instant it started (`requestDeadline()` in `lib/api/request-budget.ts`), and the cancel must commit by 16 s (`commitBy`), which keeps 6 s for the refund drive and the notices. `writeTxOptions` sizes each attempt:

| Parameter | Value                                         | Why                                                                                                   |
| --------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `maxWait` | what is left less 4 s, between 500 ms and 2 s | A saturated pool is waited for only while the run after it can still finish.                          |
| `timeout` | what is left after the connection wait        | The transaction never runs past the commit deadline, so the host never cuts it and strands its locks. |

An attempt left under 2 s (3 s for a deadlock replay) is not started. Out of time before the commit, the route answers 423 `APPOINTMENT_BUSY`, "We couldn't finish this in time, so nothing was changed. Please try again in a moment." On any 423 the learner's page reloads the booking, closes the dialog and asks them to check it first, because an expert approving it by hand may have just set a time. After the commit nothing fails for time: each durable step stops at 22 s and is left to its sweep ([Request budgets](./12-concurrency-and-locking.md#request-budgets)).

### Operation Order Within the Transaction

The three operations inside the transaction execute in a specific order that matters:

```mermaid
sequenceDiagram
    participant TX as Transaction
    participant EventTable as Event Table<br/>(Consultation/Mentorship/Webinar/Class)
    participant SlotTable as AppointmentOccurrence Table
    participant RRTable as RescheduleRequest Table

    TX->>EventTable: 1. CAS updateMany status to CANCELLED<br/>WHERE status IN (allowed-from)
    Note over EventTable: 0 rows matched -> throw 409<br/>NOT_CANCELLABLE

    TX->>SlotTable: 2. updateMany completionStatus = CANCELLED<br/>WHERE status IN (SCHEDULED, RESCHEDULED)
    Note over SlotTable: Soft-cancel, never DELETE

    TX->>RRTable: 3. updateMany status = DECLINED<br/>WHERE status IN (open statuses)
    Note over RRTable: Releases openForAppointmentId
```

**Why the event row moves first**: it is the compare-and-set gate for everything after it. If the booking is already cancelled or completed, the `updateMany` matches zero rows and the route throws before a single slot has been touched — so a losing racer never half-applies a cancellation. Doing the slots first would mean a rejected cancel had already terminalised the calendar.

**Why the slots move before the proposals**: both are consequences of the event row, but a reschedule proposal points at slots, so closing the proposals last leaves no window in which a proposal references rows whose status is mid-flight inside the same transaction.

**Why the appointment is not in this list at all**: it is never written. See [Why Nothing is Deleted](#why-nothing-is-deleted).

### Atomicity Guarantee

If any of the three operations fails:

- The event record reverts to its previous status
- The slots revert to `SCHEDULED` or `RESCHEDULED`
- Any open reschedule proposal is still open

The user receives a 500 error, and the system state is as if the cancellation never happened. Crucially, no refund has been attempted at this point either: the refund deliberately runs after the commit, so a rolled-back transaction can never leave money returned against a booking that is still live.

---

## Post-Cancellation Cascade

After the transaction commits successfully, three post-transaction effects fire: the refund, the notification fan-out, and the activity log. None of them can cause the cancellation to "fail" from the user's perspective, because the transaction has already committed — a refund that throws is reported and recorded, not rolled back into the booking.

### Notification Delivery

```mermaid
sequenceDiagram
    participant API as Cancel API
    participant Novu as Novu Service
    participant Bob as Bob (Expert)
    participant Alice as Alice (Learner)

    Note over API: Transaction committed successfully

    API--)Novu: void notifyAppointmentCancelled()<br/>(fire-and-forget, not awaited)
    Note over API: API continues immediately<br/>to build response

    API-->>Alice: 200 OK (success: true)
    Note over API: Response sent BEFORE<br/>notification is delivered

    Novu->>Bob: Cancellation notification<br/>(email/in-app/push)
    Novu->>Alice: Cancellation notification<br/>(email/in-app/push)
```

**Mechanism**: Novu (`lib/novu/service.ts` -> `notifyAppointmentCancelled`)

**Who receives notifications**: Both the expert and the learner. The user IDs are collected into an array and filtered to remove any `undefined` values (which can happen if relations are broken or missing):

```typescript
const userIds = [
  notificationMeta.expertUserId,
  notificationMeta.learnerUserId,
].filter((id): id is string => !!id);
```

For webinars and classes the organiser is read off the plan and every paid attendee is gathered after the refund fan-out, so the `userIds` array carries the organiser plus the attendees. It was empty for group events before #1003, which is why cancelling a class used to tell nobody at all.

**Notification payload**:

| Field             | Value                                                       | Source                                                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appointmentType` | `"CONSULTATION"`, `"MENTORSHIP"`, `"WEBINAR"`, or `"CLASS"` | `appointment.appointmentType`                                                                                                                                                                                                 |
| `expertName`      | e.g., `"Bob Smith"` or `"Expert"` (fallback)                | Extracted in Phase 1, with fallback                                                                                                                                                                                           |
| `learnerName`     | e.g., `"Alice Johnson"` or `"Learner"` (fallback)           | Extracted in Phase 1, with fallback                                                                                                                                                                                           |
| `planTitle`       | e.g., `"Career Strategy Session"` or `"N/A"` (fallback)     | From consultation/mentorship plan                                                                                                                                                                                             |
| `dateTime`        | ISO 8601 string or `undefined`                              | `appointmentOccurrences[0].startsAt`                                                                                                                                                                                          |
| `dashboardUrl`    | The appointments list href; the bell opens the booking      | `notificationHref(appointment.organizationId, "appointments")`; `toWire` replaces the bell's link with `appointmentItemHref(appointmentId)`, which the parties' email carries too (an event's ended seats keep the list link) |
| `reason`          | e.g., `"SCHEDULE_CONFLICT"` or `undefined`                  | From validated body                                                                                                                                                                                                           |
| `cancelledBy`     | `"expert"`, `"learner"`, or `"system"`                      | Three-way: the expert's user ID, then the learner's, then `system` for a platform or org actor and for group events, which have no learner                                                                                    |

**Why fire-and-forget**: The notification is a courtesy, not a critical operation. If Novu is down for 5 minutes, the cancellation should still succeed. The user can always check their dashboard. Making the notification blocking would mean a Novu outage causes cancellation failures, which would be unacceptable.

### Refund and Earnings

**Refunds are automatic.** The judgement that used to be left to an admin is now encoded in the cancellation policy the booking was sold under, so an organisation or the platform editing its terms later never changes a buyer's deal retroactively. Since #1499 those terms are a typed, versioned row rather than a Json snapshot: the booking points at the exact `CancellationPolicy` version that governed the sale, and publishing an edit creates a new version instead of rewriting the one that bookings already cite.

When a paid consultation or mentorship is cancelled, `resolveBookingRefundContext()` (`lib/booking/cancellation-scope.ts`) resolves the refund facts for the **whole booking** rather than for the single appointment the route was handed, because a mentorship is one slot-less placeholder that carries the money plus one appointment per allocated session. It answers six questions: which payment funds the booking, which policy version governs the row the buyer paid for, how many hours remain until the earliest undelivered session, how many sessions have already been delivered, how many are still owed, and how many slots the booking holds in total regardless of status. The policy question is answered as terms rather than as a nullable row: a booking that points at no version is governed by the platform ladder, so `resolveBookingRefundContext` resolves that fallback once and no caller downstream has to remember it.

The last three exist because of the proration described below; of them the cancel route reads `sessionsRemaining` and `slotsTotal`, while `sessionsCompleted` is exposed for other callers and for diagnostics. `slotsTotal` is deliberately a count of slots of **any** status rather than of the completed and live ones summed. Summing those two would drop every terminal-but-not-completed session out of the plan and measure the undelivered share against a plan that had shrunk: a mentorship with three `UNVERIFIED` past sessions and seven live ones would score seven-sevenths and refund the whole price for a plan that was already thirty per cent consumed.

A cancellation the expert initiates always settles at the policy's expert-initiated percentage — one hundred per cent under the platform defaults — because the buyer did nothing wrong. "Not the buyer's choice" is the real question that tier asks, so a platform admin cancelling on the buyer's behalf counts as expert-initiated too; requiring the actor to literally _be_ the expert once meant an admin cancelling in the final hours settled an unwilling buyer at zero per cent.

A consultation whose session was voided and is not yet settled refunds in full whoever cancels, because the session was not delivered and that was not the learner's doing. `resolveBookingRefundContext` names those sessions in `unsettledVoidIds`: a `VOIDED` row with no `seatsSettledAt`, whose negative verdict (if it carries one) is confirmed, and with no make-up placed on its ordinal. `quoteBookingRefund` prices the booking at 100 % when the list is not empty (`unsettledVoid`), whatever the ladder says, and the cancel stamps each of those sessions `seatsSettledAt` in its own transaction, so the day-14 sweep (whose cohort requires the stamp null) and the ops outcome door pay nothing more for it; if another door settled the session meanwhile the cancel answers 409 `BOOKING_CHANGED` with nothing committed. For example, Priya Anderson's ₹1,000 consultation was cut short and voided, and the verdict was confirmed; she cancels the booking two days later and ₹1,000 is owed back in one refund, where the notice ladder alone would have answered 0 % because the hour had passed. A void whose negative verdict is still unconfirmed is not in the list, and a paid consultation cannot be cancelled while it carries one: the cancel and its preview answer 409 `CANCEL_WAITS_FOR_VERDICT` to the learner, the expert and staff alike, with nothing committed (`pendingVoidRefusal` in `lib/booking/pending-void-gate.ts`, the gate a class's doors use, with the consultation's own sentence, `cancelBooking` in `lib/booking/pending-void-verdict.ts`). The sentence names the session, says the booking can be cancelled once the verdict is confirmed with the session then refunded in full, and gives the close of the 48-hour report window, after which our team decides a verdict that needs a review. Once the verdict is confirmed the session is in the list and the cancel pays it in full; if it is overturned to held, the session was delivered and the cancel answers `SESSION_ALREADY_DELIVERED`. A consultation that cost nothing is not refused, because no refund waits on the verdict. A paid plan waits on the same gate: while one of its voided sessions carries an unconfirmed negative verdict, the plan's cancel and its preview answer 409 `CANCEL_WAITS_FOR_VERDICT` for every canceller, with the plan's own sentence (`cancelPlan`), because the unused-session quote would otherwise refund that session's unit as never placed before anyone has confirmed it was not held. Once the verdict is confirmed the cancel prices the session as an unused one; if it is overturned to held it is a delivered session and is not refunded. A plan that cost nothing is not refused. A moderation ban's cancel of a plan does not read this gate. A plan's voided session is not in the list either: it is an unused session of the plan and is priced by `quoteUnusedSessions` at infinite notice, or in full when a platform problem voided it. A class prices a voided session through the seat ledger, and its doors wait while a void's verdict is unconfirmed.

#### Where the tiers come from

The ladder is two tables. `CancellationPolicy` is one published version of a policy, and `CancellationPolicyTier` holds its rungs. A version carries the scope it belongs to, its version number, its status, and the percentage that an expert-initiated cancellation always settles at; a rung carries the notice threshold and the refund percentage for it. Both percentages are stored as basis points, following the repo convention that money and splits are integers, and the API and the UI speak whole percent.

| Scope        | Which row                                                                                                                                                                                                        | Who may publish it                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Platform     | The single row whose `organizationId` is null, at a fixed id. The seed creates it, and `ensurePlatformCancellationPolicy` creates it idempotently on first use so a database nobody seeded still quotes refunds. | Nobody through the product; it is changed in the seed and in code.      |
| Organisation | The organisation's newest `ACTIVE` version. An organisation that has never published has no row, and its bookings use the platform ladder.                                                                       | An OWNER, through `PUT /api/organizations/{orgId}/cancellation-policy`. |

The platform default remains one hundred per cent a day out, fifty per cent inside the day, and nothing inside two hours, with expert-initiated cancellations always settling in full.

A published version is immutable. Editing an organisation's ladder does not update the row; it archives the current `ACTIVE` version and inserts a new one at the next version number, inside a Serializable transaction so two concurrent publishes cannot both claim the same number. That is what makes the guarantee in the paragraph above structural rather than conventional: `Appointment.cancellationPolicyId` points at the exact row that governed the sale, and nothing in the product can rewrite that row afterwards. There is deliberately no endpoint to edit or delete a version, and "stop using our own policy" means publishing the platform ladder as your own.

Checkout resolves the version once, inside the booking transaction, and stamps it on the appointment. An organisation's ladder governs the bookings that **organisation funds**, because on a refund it is the organisation's money that moves; a personal booking that merely carries an organisation tag keeps the platform ladder. Sessions that an expert allocates later against a mentorship inherit the version from the row checkout created, rather than resolving a fresh one, since resolving again would hand the buyer whatever ladder was published since they paid.

Webinar and class seats are the documented exception. One shared `Appointment` row serves every registrant of an event, so it cannot carry one buyer's terms; its policy pointer stays null and the platform ladder applies, which is what whole-event refunds already assumed. Organisation tiers therefore do not reach event seats. If they ever need to, the seat rather than the event has to become the row that carries the terms.

#### How the amount is computed

A plan sold with a known `sessionsTotal` is quoted per session by `quoteUnusedSessions` (`lib/payments/operations/cancellation-policy.ts`): one unit is the price divided by `sessionsTotal`, every undelivered session still on the calendar comes back at its own notice tier, every never-scheduled one at infinite notice (100 %), and a delivered or support-refunded session not at all. The floor is taken once per tier over the sessions in it. A 12-session ₹12,000 plan with 4 delivered, 2 sessions more than 24 hours out and 6 never scheduled refunds 8 × ₹1,000 = ₹8,000 on a learner cancel; if one of the two scheduled sessions were 5 hours out it would come back at 50 %, for ₹7,500.

**A session the platform ruined, or the expert missed, comes back in full, whatever the terms.** A plan session voided as `PLATFORM_OUTAGE` goes back into the plan. When the plan is cancelled before it has been made up, that session is refunded at its full share of the price and the other sessions follow the terms. The one rule for "made up": the plan makes an outage up last, so the ruined sessions still owed are the last ones the plan has not delivered, `min(outage voids not refunded by name, sessions sold − taken off the plan − held)` (`outageOwed` in `quoteUnusedSessions`, from `outageVoids` in `resolveBookingRefundContext`). A ruined session is refunded by name when an incident paid it in cash, or when support took a session off the plan on a case that names it (`SupportCase.appointmentOccurrenceId`, `takenOffByName` in `lib/booking/plan-refund.ts`). A removal whose case names another session, or none, was for another session, so the ruined one is still owed: on a no-refund plan of four ₹1,500 sessions with one held, one ruined and one taken off for ₹1,500, the cancel pays ₹1,500 more, and ₹0 when the case names the ruined session. It cannot pay twice, because it only re-prices sessions the quote already counts as undelivered and never adds one; what the payment already got back for single sessions comes off as before, and the balance still caps it. An unplaced session is re-priced first, then the placed one that really runs last, whatever notice the learner moved it with (`startsAt` beside `noticeAt` in `scheduledStarts`); every other session keeps its own notice, so a replacement booked but not held is still owed and a held one is not. For example, a 4-session ₹4,000 plan sold with no refund and one session ruined refunds ₹1,000 when the learner cancels, and nothing for the other three. The preview carries `outageSessions` and `outageRefundPaise`, the dialog names them, and the refund's reason carries the count and the whole amount, from which the cancellation email, the bell and the receipt say the same (`outageRefundNote` in `lib/payments/operations/refund-cause.ts`). They say it only of a payment of that whole amount: a hand refund in parts, or one that a smaller balance or a dispute cut, does not claim the session came back in full. An expert's, operator's or ban's cancel and the plan end already return every undelivered session in full. Credit has no fraction, so on a plan paid wholly in referral credit whose terms return nothing the ruined session is queued for an operator. Why: [the decision](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#why-a-ruined-plan-session-is-refunded-in-full).

A session released for a move is still on the calendar for this quote. It is priced at its original start, and when the learner released it, the notice they gave at that moment caps its tier, before and after it gets a new time (`scheduledStarts` in `resolveBookingRefundContext`, `lib/booking/cancellation-scope.ts`). A session the expert released, or an expert's proposal nobody has answered, changes nothing: the session is priced at its original start. One exception: a released session whose original time has passed with no new time was never given one, so it counts as full notice and refunds in full (`NEVER_REPLACED_NOTICE_HOURS`), unless the learner released it, in which case their release notice still caps it. For example, Priya Anderson's plan session is on Thu 3 Dec 2026 at 18:00 IST and one unit is ₹1,000. At 17:00 she proposes a new time, which releases the session with one hour of notice, and at 17:01 she cancels the plan. That session is inside 2 hours, so it refunds ₹0; her other sessions are quoted at their own tiers. An expert's cancel still refunds every undelivered session in full.

The formula below is the fallback for a row whose sold `sessionsTotal` is unknown, and for a consultation: the **base** is narrowed to what the buyer has not yet received, and the **policy tier** then applies to that base.

```
proratedBasePaise = mentorship && slotsTotal > 0
                      ? floor(amountPaise x sessionsRemaining / slotsTotal)
                      : amountPaise
refundAmount      = min(floor(proratedBasePaise x refundPct / 100), refundablePaise)
```

Three details in that formula carry weight.

**Proration is a mentorship-only narrowing.** A consultation and a webinar are single-session bookings — there is no "half-delivered" state to prorate — so their base stays the full captured amount. Only a mentorship divides.

**`slotsTotal === 0` keeps the full gross on purpose.** That is the never-scheduled plan, which the tier logic already treats as having infinite notice and therefore refunds at one hundred per cent. Zeroing the base there would refund nothing for a plan the buyer paid for and never received a minute of.

**The result is clamped to `refundablePaise`, not to the gross.** Against a payment that already carries an earlier partial refund, a percentage of the gross overshoots the remaining balance, the refund operation rejects the whole request with `AMOUNT_EXCEEDS_REFUNDABLE`, and the buyer loses the remainder they were owed rather than receiving it.

**A figure that earlier refunds lowered shows no percentage.** When an earlier refund or a dispute lowers the refund (part of what was owed, a session support took off the plan, or goodwill or a chargeback that left less in the payment), the quote sets `lessEarlierRefunds`. The dialogs, the cancel toast and the operator doors then say "after taking off earlier refunds and disputes on this payment" instead of a percentage (`refundRailLine` and `refundTermsNote` in `lib/appointments/payment-display.ts`), and never that the money was returned, because an earlier refund may still be on its way. `refundPct` is not the policy's rung there: on a plan it is taken after the money already refunded and before the cap, and the refund's reason keeps it; `tierRefundPct` is the rung. For example, on a ₹6,000 plan of four sessions with two held, ₹500 given as part of what was owed makes the cancel ₹2,500, and ₹4,000 of goodwill caps it at ₹2,000; neither is called 83 % or 100 %. A removed class or webinar seat reports the share of the seat it really got back.

Worked example: a four-session mentorship bought for ₹5,000 (500000 paise), one session delivered, three still live, cancelled by the buyer 30 hours before the next one. The base narrows to `floor(500000 x 3 / 4) = 375000`. Thirty hours clears the 24-hour tier, so the percentage is 100, and the refund is `min(375000, 375000) = 375000` — three-quarters of the price, for the three-quarters of the plan never delivered. Cancel the same booking three hours out instead and the tier drops to 50, giving `floor(375000 x 50 / 100) = 187500`.

Cancelling a whole webinar refunds every attendee in full instead, and a whole class every session not held, since the attendees did not choose to leave. Removing a single attendee as the **organiser** refunds that seat at the expert-initiated percentage (same reasoning). A learner **self-leave** (`DELETE` on the participant route with their own user id — #1005) instead uses the attendee notice tiers: `refundRemovedAttendeeSeat({ initiatedBy: "attendee" })` resolves `hoursUntilStart` from the next future live slot (`startsAt >= now`). Webinar self-leave is refused once the first live atom has started; class self-leave is refused only after the last live session has started, so mid-program leaves between sessions still work, each priced on the class ladder above.

The refund runs after the cancellation transaction commits, and a failure to refund never rolls the cancellation back. The outcome is returned on the `refund` field of the response and surfaced to the buyer in the cancellation toast, so a refund that did not happen reads differently from one that did. A failure is not merely logged: Sentry alone is not a queue, and this is money owed on a booking that is already cancelled, so the route also records a durable `SystemEvent` in the `PAYMENT` category naming the payment, the percentage owed and the amount attempted, on the same operations surface the credit-restoration escalation uses.

**A partially-consumed mentorship no longer escalates.** Earlier revisions of this route had no agreed proration rule, so a mentorship that had already delivered sessions was not refunded automatically at all: the response carried `requiresManualReview`, the buyer was told their refund was under review, and a durable `SystemEvent` was recorded for an operator to settle by hand. That escalation is gone. #1006 is **closed**, and the linear per-session proration above replaced it — a partly-consumed plan now settles by formula like any other.

**A credit-funded booking no longer escalates either.** A booking paid entirely with referral or free credit — `Payment.amountPaise` of zero against a `free_` intent — has no amount to tier, because its refund _is_ the restoration of the credits, and the credits rail restores the whole credit or none of it. `refundBookingPayment` refuses an `amountPaise` on that rail for exactly this reason, so a partial tier had nothing it could pay. Earlier revisions escalated that case to an operator; #1500 replaced the escalation with a rule.

The rule has two halves, and the second half is the one that keeps it fair. **Any tier above zero per cent restores the credit in full**, because rounding a partial tier up to a whole credit is the only settlement the rail can express and the buyer gave notice the ladder rewards. **A zero-per-cent tier restores nothing**, which is the same answer a card buyer gets for the same notice — a late cancel bites a credit buyer exactly as it bites everyone else, and treating "the rail cannot pay a fraction" as "therefore pay everything" would have made free credit strictly better than money.

Both halves live in `quoteBookingRefund`, in one predicate: `isFreeCreditFunded && refundPct > 0`. The quote reports the tier the ladder actually answered on `tierRefundPct` and the settlement on `refundPct`, so the refund reason can name the real tier while the buyer is told they were made whole. The zero case falls through to the ordinary `POLICY_ZERO` arm, so nothing about it is special-cased. The predicate requires both a `free_` intent and a zero amount, because a `free_` intent carrying a non-zero amount is a mixed payment that settles on the money arm; that combination is out of scope here and is refused with `INVALID_AMOUNT` as it always was.

**A genuinely free cancel writes no refund record.** A booking whose payment carries a `free_` intent, a zero amount and a zero list price (`isPriceFreePayment` in `lib/payments/funding-rail.ts`) spent neither money nor credit, so its cancel owes nothing: the 1:1 cancel (`cancelRefundOwed` is skipped), the whole-event cancel (`planEventSeats` settles the seat), a seat leave (`seatRefundOwed`) and an organiser removal (`refundRemovedAttendeeSeat`) stamp no marker, write no `Refund` row and send no refund bell or email, and the cancellation email carries no refund line. The 1:1 answer is `NOTHING_REFUNDABLE` (`POLICY_ZERO` at a 0 % tier). A credit-funded booking keeps the zero-rupee record described above, and so does a booking discounted to zero, whose refund door nets the earnings recorded on its list price. Example: Charlotte Brown's free 30-minute consultation with Hannah Anderson is cancelled by Hannah; Hannah takes a strike, and Charlotte gets the cancellation email with no refund sentence and no ₹0.00 refund email. See [trials](09-trials.md), decision 7.

A booking with no session scheduled at all is a different matter and does refund in full. There is no start time, so there are no hours of notice, and treating that as negative notice made cancelling before allocation score worse than cancelling after it — which no tier table can mean. The condition is keyed on the booking having no slot rows whatsoever, deliberately: a booking whose slots are merely all cancelled is not the same claim.

**An outage found only after the learner's cancel pays what the cancel left short.** A session void for another reason can be named an outage once the plan is already cancelled. A cancel on the plan's own terms therefore stores the inputs of its quote in its own transaction (`recordPlanCancelQuote`, one `plan-cancel-quote:<appointment>` event). When a declared incident covers such a session, or an operator rules the void a `PLATFORM_OUTAGE` or `HOST_ABSENT`, `lateOutageShortfall` (`lib/booking/late-outage.ts`) asks the same quote again with that known, takes off everything the payment gave back towards it, and stamps what is left, under the incident's key or `occ:<occurrence>:pay:<payment>`. It re-prices sessions the cancel counted as undelivered and never adds one. What comes off is read at that moment, not from the stored quote: the cancel's own refund, what earlier late outages paid, a refund that names the session by its key or its record (`refundPaidForPaise`), and every money-only refund on the plan, before or after the cancel, which is an advance on what the plan owes unless the person who sent it marked it as goodwill ([the choice](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#a-hand-refund-settles-the-owed-refund)). A failed or cancelled refund never counts, and a support removal that names the session leaves nothing. So with ₹500 given by hand after the cancel and two ruined ₹1,500 sessions, the first outage pays ₹1,000 and the second ₹1,500. The same rule takes money given back after a plan closed off a session it had held, whoever closed it. For example, a ₹6,000 plan of four sessions sold with no refund, session 1 cut short and session 2 held: the cancel pays ₹0, and the outage declared the next day pays ₹1,500. On the platform ladder the cancel already paid ₹4,500 for the three sessions not held, so it pays nothing more. A cancel by the expert, the platform or a ban, and a plan end, returned every undelivered session in full and store no quote.

**A moderation ban prices a 1:1 booking with the expert-side quote.** When a suspended or banned user's bookings are ended (`cancelFutureEngagementsForUser` in `lib/moderation/cancel-user-engagements.ts`; the operator typed CANCEL, beside a count read from the same list by `readCancelImpact`), a consultation or a plan is quoted by `quoteBookingRefund` with `isExpertInitiated: true`, from `resolveBookingRefundContext` read on the cancel's own transaction before the sessions are released. Every undelivered session refunds in full whatever the notice, a delivered session keeps its earnings, and a session support already refunded is not paid again. The rule is the same whether the expert or the learner was banned, because neither ban is the learner's choice of timing. The amount is stamped under `moderation:<appointmentId>:<paymentId>`, and the plan's kept tranches start their hold once the refund settles (`stampTranchesOnCancel`), or in the cancel's commit when nothing is owed. A plan is collected while its status is in `CANCELLABLE_FROM`, whether or not a session is placed ahead. One whose sessions are all held with none owed (`cancelWindowState` answers `DELIVERED`) is left to the plan-end settlement, and a session under way is released with the plan and refunds as undelivered. A consultation is a single session, so one not yet held refunds in full. Example: Meera Nair's plan of 24 sessions cost ₹36,000 (₹1,500 a session) and 8 were delivered when her expert was banned. She gets ₹24,000 back and the expert keeps the earnings for the 8 delivered. Anything more is an operator's hand refund. A class the banned expert hosts sizes each paid seat the same way, as a seat released when the ban releases the sessions; a webinar seat keeps its refundable balance. A class or webinar seat a banned learner holds is released and refunded the same way (`removeAttendee`, through `releasedSeatOwedTx` in `lib/payments/operations/event-refunds.ts`): the seat's amount less one unit for each session that had ended by the ban, less any session refunded on its own, capped at the balance. A session under way at the ban is not delivered. A seat paid entirely in credits is restored whole when nothing was delivered and is queued for a person (`partial-credit:<paymentId>`) otherwise, because the credits rail cannot split; a seat that was free to begin with (`isPriceFreePayment`) owes nothing. A seat is collected while its event has a session that has not ended, so a webinar seat is refunded in full until the webinar ends and is left alone after it. Example: banned after 3 sessions of an 8-session, ₹8,000 class, a learner is refunded ₹5,000.

**What the cascade reverses**: the refund is not just a gateway call. `applyRefundCascade` reverses the funding legs at their source, returns program engagements to the organisation's cap, increments the expert's and the organisation's refunded share, claws back an already-completed payout, mints a GST credit note for any invoiced portion, reverses the withheld TDS, restores referral credits, and posts a balanced double-entry reversal. Org-funded bookings carry a synthetic payment intent that no gateway can resolve, so they reverse purely in-ledger through the reversal engine instead of calling out.

**Cross-reference**: [Cancellation Payment Flow](../finance/30-refunds-disputes/01-refunds.md)

---

## Error Handling

The cancellation endpoint has seven distinct failure points, each handled differently. Understanding these is essential for debugging production issues.

```mermaid
flowchart TD
    A[Request arrives] --> B{"getSession()"}
    B -->|null / no user| E1["401 Unauthorized\n\nSession cookie missing,\nexpired, or invalid"]
    B -->|valid session| C{"Body parsing"}

    C -->|Valid JSON + Zod fails| E2["400 Validation Failed\n+ Zod issues array\n\nBody was valid JSON but\nfailed schema validation"]
    C -->|Empty / invalid JSON / Zod passes| D[findUnique]

    D -->|null| E3["404 Appointment not found\n\nID does not match any\nappointment in database"]
    D -->|found| F["$transaction()"]

    F -->|throws| E4["500 Failed to cancel\n\nDatabase error, timeout,\ndeadlock, or connection\npool exhaustion"]
    F -->|commits| G[Post-transaction effects]

    G --> H["Notification failure?\nLogged, NOT blocking\nResponse already 200"]

    F -->|commits| J["200 OK\n(success: true)"]

    style E1 fill:#f44336,color:#fff
    style E2 fill:#f44336,color:#fff
    style E3 fill:#f44336,color:#fff
    style E4 fill:#f44336,color:#fff
    style J fill:#4caf50,color:#fff
    style H fill:#ff9800,color:#000
    style I fill:#ff9800,color:#000
```

### Error Details

#### 401 Unauthorized

**When**: `getSession()` returns `null` or a session without a `user` property.

**Common causes**: Expired session cookie, missing auth header, server-side session store is down.

**Response**:

```json
{ "error": "Unauthorized" }
```

**Developer notes**: This is the very first check. No database queries run before this, so a 401 has minimal server impact.

#### 400 Validation Failed

**When**: The request body is valid JSON that fails `CancelAppointmentSchema.safeParse()`.

**Common causes**: Invalid enum value for `reason` (e.g., `"BORED"`), wrong field types.

**Response**:

```json
{
  "error": "Validation failed",
  "details": [
    {
      "code": "invalid_enum_value",
      "message": "Invalid enum value. Expected 'SCHEDULE_CONFLICT' | 'FOUND_ALTERNATIVE' | ...",
      "path": ["reason"]
    }
  ]
}
```

**Important subtlety**: An empty body or a non-JSON body does NOT trigger a 400. Only a valid JSON body that fails Zod validation returns 400. This is because the body is optional, and the try/catch around `JSON.parse()` silently catches parse failures.

#### 404 Appointment Not Found

**When**: `prisma.appointment.findUnique()` returns `null`.

**Common causes**: the appointment ID is wrong, or there is a typo in the URL. Note what is _not_ a cause: an already-cancelled booking still has its row, so it answers 409 `NOT_CANCELLABLE` rather than 404.

**Response**:

```json
{ "error": "Appointment not found" }
```

**Developer notes**: A second cancellation of the same appointment does not reach this branch. The appointment is preserved rather than deleted, so the row is still found and the compare-and-set guard on the status transition is what refuses the repeat, answering 409.

#### 500 Failed to Cancel Appointment

**When**: The `$transaction()` throws an error, or any other unexpected error occurs.

**Common causes**: Database connection timeout, deadlock with another concurrent operation, Prisma client error.

**Response**:

```json
{ "error": "Failed to cancel appointment" }
```

**Developer notes**: When this happens, the transaction has rolled back. The appointment and all its data are still intact. The user can safely retry.

#### Post-Transaction Failures (Non-Blocking)

**Notification failure**: If `notifyAppointmentCancelled` throws, the error is silently swallowed because of the `void` prefix. The function runs as an unhandled promise, but since it uses Novu's client (which has its own error handling), unhandled rejections are rare. The cancellation response has already been sent.

## Cancellation vs Reschedule Comparison

Developers frequently ask: "What is the difference between cancelling and rescheduling?" The two flows share some code but differ in fundamental ways.

### Side-by-Side Comparison

| Aspect                           | Cancellation                       | Reschedule                                                               |
| -------------------------------- | ---------------------------------- | ------------------------------------------------------------------------ |
| **Intent**                       | End the booking entirely           | Move the booking to a different time                                     |
| **Appointment record**           | Preserved (money rows hang off it) | Preserved (slots are swapped)                                            |
| **Event record**                 | Status set to `CANCELLED`          | Status unchanged (remains `APPROVED`)                                    |
| **Slot records**                 | Marked `CANCELLED`                 | Replaced slots flipped to `RESCHEDULED`, new times re-confirmed in place |
| **Payment**                      | Preserved; refunded per policy     | Untouched (no additional charge)                                         |
| **Refund triggered**             | Yes, automatically per policy      | No                                                                       |
| **Notifications**                | "Your appointment was cancelled"   | "Your appointment was rescheduled"                                       |
| **Audit fields written**         | Yes (consultation/mentorship)      | Different fields (rescheduled timestamp)                                 |
| **Can happen after event start** | Allowed; the tier simply pays zero | Refused — the deadline is `min(now + 72h, earliest session − 24h)`       |
| **Reversible**                   | No (must rebook from scratch)      | Yes (can reschedule again)                                               |

### Decision Guide: When to Cancel vs Reschedule

```mermaid
flowchart TD
    A["User wants to change\ntheir booking"] --> B{"Do they still want\nto have the session?"}
    B -->|"No, done entirely"| C["CANCEL"]
    B -->|"Yes, just different time"| D{"Is there a suitable\nalternative slot?"}
    D -->|Yes| E["RESCHEDULE"]
    D -->|"No available slots"| F{"Will slots open up\nin the future?"}
    F -->|"Maybe / Yes"| G["CANCEL + rebook later"]
    F -->|"No, expert is\nfully booked"| H["CANCEL"]

    style C fill:#f44336,color:#fff
    style H fill:#f44336,color:#fff
    style G fill:#ff9800,color:#000
    style E fill:#4caf50,color:#fff
```

### What Happens to Slots in Each Case

```mermaid
flowchart LR
    subgraph Cancel["Cancellation"]
        direction TB
        CA["Slot: Tue 10:00-12:00\ncompletionStatus: SCHEDULED"] -->|"Soft-cancelled"| CB["Slot: Tue 10:00-12:00\ncompletionStatus: CANCELLED\n(row survives)"]
    end

    subgraph Reschedule["Reschedule"]
        direction TB
        RA["Slot: Tue 10:00-12:00"] -->|"Flipped to RESCHEDULED"| RB["Slot: Thu 14:00-16:00"]
        RB -.->|"Re-confirmed in place"| RC["New time takes its place"]
    end

    style CB fill:#f44336,color:#fff
    style RB fill:#4caf50,color:#fff
```

---

## End-to-End Sequence Diagram

This diagram shows every actor and every interaction in a complete cancellation flow, including the post-transaction effects.

```mermaid
sequenceDiagram
    actor User as Cancelling User
    participant Client as Browser / App
    participant API as POST /cancel
    participant Auth as Auth Session
    participant Zod as Zod Validator
    participant DB as Prisma / PostgreSQL
    participant Pay as Payment Operations
    participant Novu as Novu Notifications
    participant Email as Email Service

    User->>Client: Click "Cancel Appointment"
    Client->>API: POST /api/appointments/id/cancel with reason and notes

    rect rgb(240, 248, 255)
        Note over API,Auth: Phase 0: Authentication
        API->>Auth: getSession()
        Auth-->>API: (user: id, name)
    end

    rect rgb(240, 248, 255)
        Note over API,Zod: Phase 0: Validation
        API->>Zod: CancelAppointmentSchema.safeParse(body)
        Zod-->>API: success: true, data: (reason, notes)
    end

    rect rgb(227, 242, 253)
        Note over API,DB: Phase 1: Pre-Transaction Fetch
        API->>DB: findUnique(appointmentId) with all relations
        DB-->>API: Full appointment tree
        Note over API: Extract into local variables:<br/>expertUserId, learnerUserId,<br/>expertName, learnerName,<br/>planTitle, appointmentType, dateTime
        API->>DB: hasActiveDisputeForAppointment() (1:1 bookings only)
        DB-->>API: false (a true here answers 409 DISPUTE_ACTIVE)
        API->>DB: resolveBookingRefundContext()
        DB-->>API: payment, frozen policy, notice,<br/>sessionsRemaining, slotsTotal
        Note over API: MUST run before the transaction:<br/>it measures the very slots<br/>Phase 2 is about to cancel
    end

    rect rgb(255, 243, 224)
        Note over API,DB: Phase 2: Transaction (commits by 16 s)
        API->>DB: BEGIN TRANSACTION
        API->>DB: updateMany consultation/mentorship/webinar/class<br/>SET status = CANCELLED (+ audit fields)<br/>WHERE status IN (allowed-from)
        Note over API,DB: 0 rows matched -> throw 409 NOT_CANCELLABLE<br/>(rolls back, no refund attempted)
        API->>DB: UPDATE AppointmentOccurrence SET completionStatus = CANCELLED<br/>WHERE appointmentId = ? AND status IN (SCHEDULED, RESCHEDULED)
        API->>DB: UPDATE RescheduleRequest SET status = DECLINED<br/>WHERE appointmentId = ? AND status IN (open)
        Note over API,DB: Webinar or class: stampWholeEventRefundsOwed owns every seat's marker,<br/>or throws 409 REFUND_IN_PROGRESS / REFUND_NEEDS_SUPPORT (rolls back)
        DB-->>API: COMMIT<br/>(success, cancellationReason,<br/>cancelledAt, webinarId, classId)
    end

    rect rgb(232, 245, 233)
        Note over API,Email: Phase 3: Post-Transaction Effects

        opt Paid consultation or mentorship
            API->>Pay: refundBookingPayment(prorated base x tier)
            Pay-->>API: amountRefundedPaise, status
        end

        opt Webinar or Class cancellation
            API->>Pay: refundWholeEventPayments (webinar seats in full, class seats their undelivered share)
            Pay-->>API: WholeEventRefundSummary
            API->>DB: findMany paid attendee payments
            DB-->>API: attendee user IDs
        end

        API--)Novu: void notifyAppointmentCancelled<br/>(both parties + any attendees)
        Note over API: Not awaited (void prefix)
        Novu->>Email: Deliver to every recipient
        Email-->>Novu: Delivered

        API->>DB: logConsultationCancelled / logMentorshipCancelled
        Note over API,DB: Awaited — a dropped activity write<br/>is lost in serverless
    end

    API-->>Client: 200 OK (success, refund, eventRefund)
    Client-->>User: "Appointment cancelled successfully"
```

---

## Additional Technical Notes

### Structured Logging

The route logs little of its own. A refund that throws, and a credit-funded booking that lands in a partial-refund window, both write a `SystemEvent` in the `PAYMENT` category as well as reporting to Sentry under the `appointments` or `bookings` subsystem tag. Everything else — the CAS refusals, the dispute refusal — is carried by the HTTP status and its `code`, which is what the client branches on.

### Activity Logging

Consultation and mentorship cancellations write an expert-dashboard activity row (`logConsultationCancelled` / `logMentorshipCancelled`). This write is **awaited**, as a floating promise can be killed when the response returns. The actor label is the notification's own: expert, learner or system.

## Refund Quote Binding and Durability

**Current.** The refund percentage comes from `quoteBookingRefund` in `lib/payments/operations/cancellation-policy.ts`, the same function the cancel preview calls. The ladder is 100% at 24 hours or more of notice, 50% from 2 to under 24 hours, and 0% under 2 hours; an expert, admin or platform cancel and an expert no-show are 100%, and so is any cancel of a consultation whose voided session is not yet settled. A mentorship is tiered per undelivered session. The route computes the quote inside the cancel transaction and, checks the request's `expectedRefundPaise` against it before the status compare-and-swap (`assertQuoteMatchesClick`). A different server quote answers 409 `REFUND_QUOTE_CHANGED` with the current quote, and a request with no figure on a paid booking answers 409 `REFUND_QUOTE_REQUIRED` with the same body, "Check the refund for this booking, then confirm again." Paid means any payment that carries money or credit, even when this notice returns ₹0; an unpaid booking and a free one (`isPriceFreePayment`) cancel without a figure, and a webinar or class cancel has none to bind. The dialog keeps its cancel button unavailable while the figure has not loaded and offers "Try again". For example, a learner whose ₹1,500 consultation is five days away and whose dialog could not load the refund cannot confirm; a request sent without the figure changes nothing and names ₹1,500 to confirm. The cancel dialogs send the displayed quote through `shownQuoteBody()` in `lib/appointments/cancel-requote.ts` (callers: `useEventActions.tsx`, `useExpertEventActions.ts`, `OrgActorDetail.tsx` and the back office's `PlatformCancelDoor.tsx`), and on a 409 they re-quote with `readRefundQuoteChanged()` and `applyRefundRequote()`; the platform cancel door, whose refusal carries only the code, refetches the preview instead. The same transaction stamps the per-payment refund-owed marker with `stampRefundOwed()`, the door is called under `dedupeKey: "cancel:<appointmentId>:<paymentId>"`, and `retry-auto-refunds` re-drives and clears the marker. The platform absorbs the gateway fee on any refund, so the buyer receives exactly the quoted percentage. Trial cancellation enforces the same check in `lib/trials/cancellation.ts` (`assertTrialQuoteConfirmed`), including the `expectedPaid` binding: a trial click that sends `expectedPaid: false` is refused whenever the trial is paid, even when the quote is ₹0, and a click with no confirmation at all is refused with `REFUND_QUOTE_REQUIRED`. Only a click that confirms an amount but omits `expectedPaid` (a client from before the binding) is checked on the amount alone, so it can still cancel a paid trial when both quotes are ₹0; it is logged as unbound.

What each refund door's click confirms, where the commit checks it, and what a paid booking with no confirmation gets. The two member fields are what a member paid for sessions past a sponsor organisation's limit and gets back, or no longer owes; a click that omits them confirms ₹0.

| Door                                                     | What the click confirms                                                                                                                                                                                | Where the commit checks it                                                                                                                                                                                                                   | Paid click with no confirmation                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Booking cancel (a 1:1 consultation or plan)              | `expectedRefundPaise`, `expectedMemberRefundPaise`, `expectedMemberCancelledPaise`, `expectedCreditRestoresInFull`, `expectedPaid` from `shownQuoteBody()`                                             | `assertQuoteMatchesClick` in the cancel route, inside the cancel transaction and before the status compare-and-swap                                                                                                                          | Refused with `REFUND_QUOTE_REQUIRED`; a free booking cancels                                     |
| Trial cancel                                             | `confirmedRefundPaise` and `expectedPaid` from `trialCancelRequest()` (`schemas/trials.ts`)                                                                                                            | `assertTrialQuoteConfirmed` in `lib/trials/cancellation.ts`, under the trial's lock                                                                                                                                                          | Refused with `REFUND_QUOTE_REQUIRED`                                                             |
| Seat leave (a learner leaving a webinar or class seat)   | The seat quote from `GET …/cancel/preview?scope=seat`: the same fields and `expectedSupportDecides`, sent as a JSON body on the participant `DELETE` by `seatLeaveRequest()` (`schemas/seat-leave.ts`) | `assertSeatQuoteConfirmed` in `lib/booking/seat-leave-quote.ts`, called by `leaveEventSeat` inside its locked Serializable transaction, on the terms `sizeSeatLeaveTx` gives at the priced instant, after the seat row and before the commit | Refused with `REFUND_QUOTE_REQUIRED` and the current quote. A free or unpaid seat needs no quote |
| Class exit (the exit right, `mode=exit`)                 | The exit quote from `GET …/cancel/preview?scope=seat&mode=exit`, in the same fields                                                                                                                    | The same check, on the exit plan (`planSeriesExit`)                                                                                                                                                                                          | Refused with `REFUND_QUOTE_REQUIRED` and the current quote                                       |
| Whole-event cancel (the host cancels a webinar or class) | Nothing. The dialog shows the roster's total as an estimate                                                                                                                                            | Not bound. `refundWholeEventPayments` refunds each attendee what they are owed                                                                                                                                                               | Not applicable                                                                                   |

**The seat leave and the class exit.** One function, `sizeSeatLeaveTx` in `lib/booking/seat-leave-quote.ts`, gives the preview (`quoteSeatLeave`) and the commit (`leaveEventSeat`) their terms, at one instant each. Every paid seat is sized by the released-seat share, `releasedSeatShareTx` in `lib/payments/operations/event-refunds.ts` for the commit and `previewReleasedSeatShare` (the same facts and sizing, with no row locked and nothing written) for the preview. With nothing delivered the share is the balance, so a webinar and a class with nothing delivered refund what is left of the payment. A learner's own leave and exit count a session under way as delivered (the learner forfeits it) and pass that count to the share, so the share's nothing-delivered and credit checks agree with the leave's price; every other door counts only sessions that have ended. Otherwise the share counts the sessions not delivered: a learner's own leave passes its own price of them (`undeliveredPaise`: each remaining one at its notice tier, or every one in full for the exit right, a voided one among them), and an organiser's removal lets the share count every session not ended at the removal instant at its unit, a session under way included. The share then takes off what is already owed or paid for those sessions (their own keys, `admin-event-refund:` among them, and a hand refund by the key its record says it settled), what an incident already returned for one of them, and the bank's figure (a session's own refund only up to what this door prices that session at, `sessionReturnsBeyondSharePaise`; the leave passes its short-notice prices as `sessionPrices`), and caps the result at the owed balance. For example, an ₹8,000 seat with two sessions delivered whose ₹6,000 admin event refund was paid by hand, recorded as settling that marker, is quoted ₹0 more on a leave and sent ₹0 more on a removal, ₹6,000 in all; a hand refund recorded against an unrelated obligation does not reduce the leave. The credits rail returns only referral credit the seat spent and has not had back, for sessions it has not had (`creditSeatOwesNothing` in `lib/booking/seat-leave-quote.ts`, which reads `ReferralCreditUsage` on the transaction): a `free_` seat that spent no credit (a 100 % discount code) was not paid for and is told so, and a credit seat whose every held session was delivered owes nothing; neither queues an item for a person. A credit seat that has had any session delivered is returned by a person as well, because the credits rail cannot split, and so is one an operator already returned in part, because the rail restores a seat whole only once: `creditSeatState` in `lib/payments/operations/event-refunds.ts` says whether the payment already carries a live refund, and the refund door's credit branch, the leave's preview and its commit all read it. For example, a ₹8,000 credit class seat with ₹1,000 of its credit already given back is quoted "support decides" before any session is delivered, and the leave writes one `partial-credit:<paymentId>` item in its commit instead of calling the refund door; an organiser's removal answers which of the two it is (`supportReason`: `UNRECORDED_REFUND` or `PARTIAL_CREDIT`) and the roster says so. When a refund on the payment does not record what it paid for (`purposeRecorded`), nothing is sent automatically: the preview says the support team works out the refund (`supportDecides`), the click confirms that, and the commit releases the seat and writes one `seat-share-unrecorded:<paymentId>` operator item. The terms are the refund, whether a credit-funded seat gets its credits back whole, whether a payment carrying money or credit funds the seat (`seatCarriesMoney`), and whether support decides. The commit locks the event, re-reads the seat and its payment, then holds the seat row and then the payment row `FOR UPDATE` (`lockSeatThenPaymentTx` in `lib/booking/seat-leave.ts`; the share then does not lock the payment again), and only after those waits reads the one instant (`pricedAt`) it judges its start cutoff at, prices the plan at, compares the click at and decides the waitlist's "a seat opened" notice at (`stageSeatOpenedNotices`), so an organiser's removal that waited across a webinar's start tells no waiter a seat opened in a webinar that has started. A leave that waited on a row another writer held across a session start is therefore refused or re-quoted, never priced from before the wait. A learner leaves a webinar until its first session starts and a class until its last one starts (`startCutoffRefusal` in `lib/booking/seat-leave-cutoff.ts`, 409 `EVENT_STARTED`). The route reads the same rule early only as a fast refusal. Any difference throws `SeatRefundQuoteError`: a different amount, a different credit answer, or a seat that was shown unpaid and is now paid because a capture landed between the preview and the click. The transaction rolls back, so nothing is written: the seat keeps its status, and the refund-owed marker, the seat's history row, the seat access intent and the waitlist notice are not written. The route answers 409 with `{ error, code, refundPaise, refundPct, creditRestoresInFull, paid, supportDecides }`, which `readRefundQuoteChanged()` reads. The leave dialog and the exit confirm stay open on the new figure and a second click confirms it. A click made on an unpaid seat whose payment has since landed closes the dialog with "Your payment just went through", and the reopened dialog shows the paid quote. A leave that went through is told what the DELETE answered: `seatReleaseSentence` in `lib/events/removal-result.ts` words that answer (parsed by `SeatReleaseAnswerSchema`) for the learner's leave and exit toasts and for the organiser's roster toast alike, naming the refund that started, why support sizes it, or that there is nothing to refund, so a class exit that support sizes never says the refund is on its way.

For example, take an 8-session ₹8,000 class with one session held. The dialog shows "Leaving now refunds ₹7,000 for the 7 remaining sessions". The learner clicks twelve hours before the next session, which now falls in the 50 % tier, so the commit would refund ₹6,500. The `DELETE` answers 409 `REFUND_QUOTE_CHANGED` with `refundPaise: 650000` and the seat stays. The dialog now shows ₹6,500, and the second click releases the seat with exactly ₹6,500 owed. A webinar seat is refunded in full or refused inside its refund window (`REFUND_WINDOW_CLOSED`). The clock therefore never changes its amount: only a refund another door made, or a capture that landed, does. The same seat with two sessions held, session 3 already refunded ₹1,000 under its own key (or by a hand refund recorded as settling it), is quoted ₹5,000 when the other five sessions are more than a day out, ₹6,000 in all. If instead the operator had sent a plain ₹2,000 refund with no record, the dialog says the support team will work out the refund, the leave releases the seat, nothing is sent automatically, and one operator item is written. If instead session 2 had been voided by a platform incident and refunded ₹1,000, a leave with full notice before session 3 refunds ₹6,000, ₹7,000 in all.

Only the learner's own leave and exit are bound (`isSelfLeave`). An organiser's removal through the same `DELETE`, a conduct removal (`removeAttendeeForConduct`), a moderation ban's removal (`removeAttendee`) and the whole-event cancel keep their own rules. None of them shows the learner a quote.

```mermaid
sequenceDiagram
    autonumber
    actor L as Learner
    participant D as Leave dialog
    participant P as Seat preview
    participant R as Participant DELETE
    participant T as leaveEventSeat
    L->>D: Open Leave
    D->>P: GET cancel/preview?scope=seat
    P-->>D: refund, credit answer, paid, who decides
    L->>D: Confirm the terms shown
    D->>R: DELETE with the shown terms
    R->>T: Leave with the expected terms
    T->>T: Lock the event, re-read seat and payment, one instant
    alt The event started at that instant
        T-->>R: EVENT_STARTED, nothing written
        R-->>D: 409, the dialog refetches and shows the refusal
    else Terms changed, or a paid seat confirmed none
        T->>T: Release the seat row, size the share on the payment row
        T-->>R: SeatRefundQuoteError, transaction rolled back
        R-->>D: 409 with the current quote, nothing changed
        D-->>L: Same dialog on the new figure
    else Terms match
        T->>T: Release seat, size the share, stamp refund owed, stage access and waitlist notice
        T-->>R: Committed
        R-->>D: 200, seat released
    end
```

See [the money HLD](../start-here/02-money-system-hld.md#10-refunds) and worked example 6 in [the machinery guide](../start-here/03-booking-and-money-machinery.md#example-6--cancelling-at-23-hours-after-seeing-a-full-refund).

---

## Related Documents

- [Architecture](./01-architecture.md) -- Booking system overview and data model
- [Event Types and Validation](./02-event-types-and-validation.md) -- Differences between event models
- [API Reference](./04-api-reference.md) -- All booking endpoints including validate and allocate
- [Rescheduling Flow](./07-rescheduling-flow.md) -- How rescheduling works (contrast with this doc)
- [Cancellation Payment Flow](../finance/30-refunds-disputes/01-refunds.md) -- Refund processing and earnings reversal
- [Rescheduling Payment Flow](../finance/30-refunds-disputes/01-refunds.md) -- How payment is handled during reschedule

## Free extra sessions

The host may cancel an extra session of a class or mentorship until it starts (`cancelExtraSession`, `lib/booking/extra-session-doors.ts`). Its place in the allowance comes back. It is not a host miss: `hostCancelledAt` stays empty, so no strike, make-up or refund follows. Every confirmed learner gets the required bell and email, which say the class or plan itself goes ahead.

Cancelling the class, a ban of its host and a maintenance freeze all go through `transitionClassEvent`, and ending a mentorship early through `transitionMentorshipRequest`. Each cancels the extras still ahead in the same transaction. They add nothing to the refund. When it had extras ahead, the booking's own cancel notice says after the reason that its extra sessions are cancelled too (`reasonWithExtras`, `lib/booking/extra-session-seats.ts`).

A ban of the class's host also cancels the extras still ahead of a class whose sold sessions are already over, one by one, with the ordinary cancel notice (`collectExpertWork`, `lib/moderation/cancel-user-engagements.ts`). A co-host's ban leaves them alone. A ban of the expert or the learner does the same for a mentorship that is over.

A mentorship's extras still ahead are cancelled once its payment went back: a refund that ends the learner's place, or a bank dispute that was lost, also when the plan is already over. The learner gets the required bell and email and the expert a bell, staged with the refund or the verdict (`endExtrasOfPaidBackPlan`, `lib/booking/extra-session-end.ts`). While the dispute is open they stay, and nobody can add one.

## Deprecated & Superseded Approaches

1. **Computing the quote after the commit with no durable marker.** Replaced by the in-transaction quote and the refund-owed marker.
2. **Cancelling an event by `PUT` with `status: "CANCELLED"`.** That path wrote no refunds or history and is refused with `USE_CANCEL_ROUTE`; cancel through this route.
3. **Class ledgers read before the locks.** The cancel route once read every seat's class-series ledger on the global client before it took the event and appointment locks, so a session refunded, completed or left in between was refunded again by the series cancel. The ledgers are read on the cancel's transaction now.
4. **A zero-rupee "credit restoration" for a booking that spent no credit, and strikes only for paid bookings.** A free booking was read as credit-funded, so its cancel wrote a ₹0 `Refund` and sent a ₹0.00 refund email, and an expert's cancel of a free request with no payment recorded no strike. Both replaced by the rules above.
5. **A released plan session refunded as never scheduled.** A plan cancel left a session released for a move out of the on-the-calendar list, so it came back at 100 % whatever notice the learner gave. It is now priced at its original start, capped by the learner's release notice. A released session whose time passed with no new one refunds in full, unless the learner released it.
6. **A cancel that moved an `UNVERIFIED` session to `CANCELLED`.** A plan or event cancel used to cancel a session that was waiting for an ops verdict. It now leaves it in the review queue.
7. **The host's refund window on a class seat.** Leaving a class before its first session followed the plan's own window. Every class leave now uses the platform ladder; the window applies to webinars only.
8. **A host judged by the plan alone.** Every cancel, its preview and the class make-up admitted the expert named on an organisation's plan without reading their membership, so a removed or suspended expert could still cancel and refund. Each now applies the active-expert rule.
9. **A per-session cancel on a class nobody had bought.** `cancelClassSession` needed only a confirmed, upcoming session and the host, so an unsold class could carry an owed make-up for 14 days and a host miss with no learner behind either. It now refuses with 409 `USE_TIMINGS`; the class is re-planned instead.
10. **A make-up placed without the daily cap.** `scheduleClassMakeUp` checked the host's and co-hosts' time and the 14-day window but not `MAX_CLASS_SESSIONS_PER_DAY`, which only the allocator and the series move enforced, so make-ups could put three sessions of a class on one day. It now runs the series move's check.
11. **A skipped make-up on a free seat answered as a credit seat.** `skipClassMakeUp` treated every zero amount as credit-funded and recorded a payment error. A price-free seat is now refused and records nothing.
12. **A paid cancel with no figure.** A request without `expectedRefundPaise` was refunded at the server's own quote, so a person could cancel without seeing what it returned. It is now refused with `REFUND_QUOTE_REQUIRED`; do not add a path that skips the figure.
13. **A returned session's refund taken off the other sessions.** On an ₹8,000 seat with sessions 1 to 3 held and session 3 already refunded, every door sent ₹4,000 where ₹5,000 was due. Each session's refund now nets only against its own price.
14. **A skipped make-up that queued a new credit item per click.** On a credit seat `skipClassMakeUp` recorded a payment error with no key, and the 14-day job added its own item, so a person could return one session's credit twice. All three doors now queue one `partial-credit:<payment>` item per session number (`queueCreditSessionTx`).
15. **A class between batches read as delivered.** The cancel window looked only at the sessions on the calendar, so a class with one session held and others not placed yet answered 409 `SESSION_ALREADY_DELIVERED` to everyone, while it still held its expert in the organisation. The window now asks `classOwesUntimedSession` too.
16. **A missed webinar refunded only after 14 days.** Nobody could leave or be offered a new date meanwhile. The host now has 3 days to set one, and buyers may take the refund at once.
17. **Stopping a class part way only by cancelling it.** The refund was right, but the class then read Cancelled and its learners lost it with its recordings. The host can now end it early.
18. **A class-end refund that ended the seat.** The refund of sessions never placed was sent like any full refund and stamped the seat `REFUNDED`, so the learner lost the recordings of the sessions they had. It keeps the seat now while anything of the payment stays.
