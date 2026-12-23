# Booking Lifecycle

> **Start here.** This is the most important document for understanding how a booking moves from initial request through payment to completion. If you are a new developer, read this document end to end before touching any checkout or webhook code. It covers the full lifecycle, explains the design decisions behind each pattern, and links to the exact source code locations.

---

## Table of Contents

1. [Overview](#1-overview)
2. [Booking Lifecycle Stages](#2-booking-lifecycle-stages)
3. [Entity-Relationship Model](#3-entity-relationship-model)
4. [Which Checkout Handler Runs?](#4-which-checkout-handler-runs)
5. [Per-Event-Type Flows](#5-per-event-type-flows)
   - [Consultation](#5a-consultation)
   - [Subscription](#5b-subscription)
   - [Webinar](#5c-webinar)
   - [Class](#5d-class)
   - [Trial](#5e-trial)
6. [The Two-Phase Commit Pattern](#6-the-two-phase-commit-pattern)
7. [Approval Flow vs Direct Checkout](#7-approval-flow-vs-direct-checkout)
8. [Status Transitions](#8-status-transitions)
9. [Edge Cases and Failure Modes](#9-edge-cases-and-failure-modes)
10. [Notification Triggers](#10-notification-triggers)
11. [System Automation](#11-system-automation)
12. [Timeline: Life of a Booking](#12-timeline-life-of-a-booking)
13. [Cross-References](#13-cross-references)

---

## 1. Overview

The booking system connects **consultees** (learners or clients) with **consultants** (service providers) through five distinct event types. Each event type has its own checkout handler, database record structure, and lifecycle -- but they all share a common pattern of tentative-first booking, payment confirmation via webhook, and automated completion via cron.

The reason the system is organized this way is to solve a fundamental distributed systems problem: you cannot atomically charge a user's credit card AND reserve a database slot in the same transaction. The two operations happen in different systems (payment gateway vs your database), so the system uses a "tentative slot" pattern to bridge them safely.

### Actors

| Actor               | Role                                                                         | Where They Interact                          |
| ------------------- | ---------------------------------------------------------------------------- | -------------------------------------------- |
| **Consultee**       | Browses plans, submits requests, pays, attends sessions                      | Frontend checkout pages, dashboard           |
| **Consultant**      | Creates plans, approves/rejects requests, allocates slots, conducts sessions | Requests tab, slot allocation UI             |
| **Payment Gateway** | Processes charges, sends webhook confirmations                               | Razorpay / Stripe APIs                       |
| **System (cron)**   | Auto-completes sessions, cleans up stale data, expires old requests          | GitHub Actions scheduled jobs, API endpoints |

### Event Types at a Glance

| Type             | Model             | Who Attends                 | Sessions   | Appointment Structure                                                            | Payment Required |
| ---------------- | ----------------- | --------------------------- | ---------- | -------------------------------------------------------------------------------- | ---------------- |
| **Consultation** | 1:1, one-time     | 1 consultee + 1 consultant  | 1          | 1 Appointment with 1 AppointmentOccurrence                                       | Yes              |
| **Subscription** | 1:1, recurring    | 1 consultee + 1 consultant  | M sessions | 1 placeholder Appointment, occurrences added by allocation                       | Yes              |
| **Webinar**      | 1:many, one-time  | N consultees + 1 consultant | 1          | 1 shared Appointment with 1 AppointmentOccurrence                                | Yes              |
| **Class**        | 1:many, recurring | N consultees + 1 consultant | M sessions | 1 shared Appointment wrapper with M AppointmentOccurrence rows (one per session) | Yes              |
| **Trial**        | 1:1, one-time     | 1 consultee + 1 consultant  | 1          | 1 Appointment with 1 AppointmentOccurrence                                       | No (free)        |

A common mistake is thinking that "Appointment" means "a single meeting." In this system, an Appointment is a database record that acts as a container for held calls. Each AppointmentOccurrence is one row per held call -- there are no 30-minute atom rows to stitch together. Webinars and classes share a single Appointment wrapper across every enrollee; the occurrence rows are the sessions, not per-user copies. Who is seated on an Appointment is answered by AppointmentParticipant alone: it is the only participant list, and it lives on the Appointment, not on the occurrence. This matters because it determines how the webhook handler knows which participant's payment to confirm.

---

## 2. Booking Lifecycle Stages

Every booking, regardless of event type, follows this universal lifecycle. The specifics vary (consultations create slots at checkout; subscriptions create a placeholder), but the high-level stages remain the same.

```mermaid
flowchart LR
    A[Browse Plans] --> B[Select / Request]
    B --> C{Approval\nNeeded?}
    C -->|Yes| D[Consultant\nApproves]
    C -->|No| E[Checkout]
    D --> E
    E --> F[Payment\nProcessing]
    F --> G[Webhook\nConfirms]
    G --> H[Session\nTakes Place]
    H --> I[Auto-Complete\nvia Cron]

    style A fill:#e8f4fd
    style E fill:#fff3cd
    style F fill:#fff3cd
    style G fill:#d4edda
    style I fill:#f0e6ff
```

### What Happens at Each Stage

| Stage                    | What Happens                                                                                                                                                                                                                 | Database Changes                                                                                                                   | Key Source File                                      |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| **Browse**               | Consultee views consultant profiles and available plans. No database writes occur.                                                                                                                                           | None                                                                                                                               | Frontend routes                                      |
| **Select/Request**       | Consultee clicks "Book" or "Enroll." The checkout handler creates the event-specific record (Consultation, Subscription, etc.) and a tentative Appointment.                                                                  | Creates: event record (PENDING status), Appointment, tentative AppointmentOccurrence(s)                                            | `lib/payments/checkout/`                             |
| **Approval** (if needed) | Consultant reviews and approves. For consultations: sets APPROVED_PENDING_PAYMENT. For subscriptions (always paid at checkout): places the first cycle. Trials have no approval step: the learner picks the time at request. | Updates: event record status                                                                                                       | Requests tab API routes                              |
| **Checkout**             | System validates slot availability, acquires a distributed lock to prevent double-booking, creates a payment intent with the gateway, and returns a client secret for the frontend.                                          | Creates: Payment record (PENDING)                                                                                                  | `lib/payments/checkout/`                             |
| **Payment**              | Consultee completes payment in the gateway's UI (Razorpay modal or Stripe form). This happens entirely on the client side.                                                                                                   | None (gateway-side only)                                                                                                           | Payment gateway client-side SDK                      |
| **Webhook Confirms**     | Gateway sends a webhook. The handler runs in two phases: Phase 1 (transaction) marks payment SUCCEEDED and confirms slots; Phase 2 (post-transaction) creates earnings, invoice, and sends notifications.                    | Updates: Payment status to SUCCEEDED, AppointmentOccurrence.isTentative to false, event record status. Creates: Earnings, Invoice. | `lib/payments/webhooks/handlers.ts`                  |
| **Session**              | Consultant and consultee meet for the scheduled session(s).                                                                                                                                                                  | None (managed by video/meeting integration)                                                                                        | External integrations                                |
| **Auto-Complete**        | Runs every 30 minutes on the ticker. Marks sessions as COMPLETED one hour after their end time. For trials, also sets completedAt.                                                                                           | Updates: event record status to COMPLETED                                                                                          | `scripts/appointments/auto-complete-appointments.ts` |

---

## 3. Entity-Relationship Model

Understanding how the database records relate to each other is essential before reading the checkout code. This diagram shows the core models and their relationships.

```mermaid
erDiagram
    ConsultationPlan ||--o{ Consultation : "has many"
    SubscriptionPlan ||--o{ Subscription : "has many"
    SubscriptionPlan ||--o{ Trial : "has many"
    WebinarPlan ||--|| Webinar : "has one"
    ClassPlan ||--o{ ClassBatch : "has many"

    Consultation ||--o| Appointment : "has one"
    Subscription ||--o{ Appointment : "has many (1 placeholder + M sessions)"
    Webinar ||--o| Appointment : "has one (shared)"
    ClassBatch ||--o| Appointment : "has one (shared)"
    Trial ||--o| Appointment : "has one"

    Appointment ||--o{ AppointmentOccurrence : "has many"
    Appointment ||--o{ AppointmentParticipant : "has many (the only roster)"
    AppointmentParticipant }o--|| User : "belongs to"

    Payment }o--o| Appointment : "links to"
    Payment }o--|| User : "belongs to"

    Consultation }o--|| LearnerProfile : "requested by"
    Subscription }o--|| LearnerProfile : "requested by"
    Trial }o--|| LearnerProfile : "requested by"
    Trial }o--o| Subscription : "converts to"


    Appointment ||--o{ Earnings : "generates"
    Payment ||--o| Invoice : "generates"
```

### Key Relationships to Understand

**Consultation and Subscription** use a 1:1 model. Each has its own dedicated Appointment(s) with the consultee as the sole participant. The reason for this is straightforward: these are private sessions.

**Webinar** uses a shared-appointment model. There is ONE Appointment record for the entire webinar, and it holds exactly ONE AppointmentOccurrence, the call itself. Enrolling does not create a new occurrence; it seats the enrollee as an AppointmentParticipant row on the shared Appointment. This matters because when the webhook confirms a payment, it must only flip THAT user's participant row to CONFIRMED, not seat or unseat anyone else.

**Class** extends the webinar pattern across multiple sessions. There is still ONE Appointment wrapper for the whole class, but it holds M AppointmentOccurrence rows, one per session. When a user enrolls, checkout adds a single AppointmentParticipant row on the wrapper; that one row covers every session, because the roster lives on the Appointment, not per occurrence. When the webhook confirms, it flips that one participant row, which is why the class's sessions all become bookable for that user at once rather than needing a per-session confirmation.

**Subscription placeholder**: When a consultee checks out a subscription, the system creates a placeholder Appointment with NO slots. The reason is that the consultant has not allocated session times yet. The consultant does this later via the Requests tab. This placeholder exists so the webhook handler can use the "new flow" (confirm existing appointment) rather than falling back to the legacy flow.

**Trial-to-Subscription conversion**: A Trial has an optional `convertedToMentorshipId` field. When a consultee who previously completed a trial purchases a subscription from the same consultant, the system automatically links them by setting the trial's status to CONVERTED.

---

## 4. Which Checkout Handler Runs?

When a consultee initiates a checkout, the system must determine which handler to invoke based on the `appointmentType` field in the checkout input. This decision tree shows the routing logic.

```mermaid
flowchart TD
    START[Checkout Request Arrives] --> CHECK_TYPE{appointmentType?}

    CHECK_TYPE -->|CONSULTATION| CONSULT[handleConsultationCheckout]
    CHECK_TYPE -->|MENTORSHIP| SUB[handleSubscriptionCheckout]
    CHECK_TYPE -->|WEBINAR| WEB[handleWebinarCheckout]
    CHECK_TYPE -->|CLASS| CLS[handleClassCheckout]
    CHECK_TYPE -->|TRIAL| TRIAL[Trial Flow - No Checkout Handler]
    CHECK_TYPE -->|Other| ERR[Throw: Invalid appointment type]

    CONSULT --> CONSULT_DB["Creates:<br/>1 Consultation record<br/>1 Appointment<br/>1 AppointmentOccurrence (tentative)"]
    SUB --> SUB_DB["Creates:<br/>1 Subscription record<br/>1 placeholder Appointment (no occurrences)<br/>Links trial if exists"]
    WEB --> WEB_DB["Seats:<br/>1 AppointmentParticipant row (HELD)<br/>on the shared Appointment's existing occurrence"]
    CLS --> CLS_DB["Seats:<br/>1 AppointmentParticipant row (HELD)<br/>on the class wrapper, covering all its occurrences"]
    TRIAL --> TRIAL_DB["No checkout handler.<br/>Consultant approves directly.<br/>No payment involved."]

    style START fill:#e8f4fd
    style ERR fill:#ffcccc
    style TRIAL fill:#f0e6ff
```

**Source**: `handleCheckout()` (`lib/payments/checkout/orchestrate.ts`) prices and locks, then `commitCheckout()` (`lib/payments/checkout/commit/index.ts`) routes by appointment type to one handler in `lib/payments/checkout/handlers/`.

A common mistake is thinking that trials go through the same checkout pipeline. They do not. Trials are free, so the consultant approves them directly through the Requests tab, which creates the Appointment and slots without any payment processing.

---

## 5. Per-Event-Type Flows

Each event type has unique checkout logic, database record creation, webhook confirmation behavior, and auto-completion criteria. This section provides a detailed mini-guide for each.

### 5a. Consultation

A consultation is a one-time, 1:1 session between a consultee and consultant. It is the simplest event type and the best one to understand first.

#### Two Entry Paths

Consultations support two entry paths:

1. **Direct checkout** -- The consultee selects a slot on the consultant's profile and proceeds directly to payment. The consultation record is created with status PENDING, and the slot is marked as tentative.
2. **Approval flow** -- The consultee submits a request. The consultant reviews it, approves it (setting status to APPROVED_PENDING_PAYMENT), and sends a payment link. The consultee then pays.

The reason two paths exist is flexibility. Some consultants want to screen clients before accepting bookings; others want frictionless direct booking.

#### Allocation is the approval, and the money decides where it lands (#1775 B-9)

Every approval of a REQUEST-mode consultation or subscription from the UI — "Use requested times" on the Requests page, Approve on the detail page and the allocate page — goes through the allocate handler and `updateEventStatus` (`lib/booking/allocation/event-data.ts`), not through the detail PATCH route with `status: APPROVED`. Until 2026-09-20 that path CASed the request straight to `APPROVED` with no payment predicate and no pay order, so a priced request became "Confirmed · Nothing was charged" and the buyer was never asked to pay; the same from-set also let a re-allocation flip an awaiting-payment row to `APPROVED` while its pay order was still live. The service now makes two CAS attempts with the money predicate in each WHERE (`lib/booking/approve-request.ts`): first to `APPROVED` from `ALLOCATION_APPROVABLE_FROM` when the wrapper carries a SUCCEEDED, non-deleted payment or the request is free at the price frozen when it was made (`SETTLED_*`; a row created before the freeze reads the plan's price), then to `APPROVED_PENDING_PAYMENT` from `PENDING` or from itself when no succeeded payment exists (`UNPAID_*`, the same arm the lapse core uses); both missing rolls the allocation back as before. On the awaiting-payment landing the placed sessions stay tentative (the requested path leaves its request-time holds as they are; the manual and auto paths mark the sessions they created tentative): they are the hold the pay order is for, the capture webhook confirms them, and a lapse or a withdraw releases them by status. The handler reads the outcome and, on `awaiting_payment`, runs `mintApprovalPaymentAfterCommit` before answering: the detail PATCH's post-commit block, now shared, which mints under the mint lock (a live PENDING intent is reused, so a retry or a re-allocation never mints a parallel order and a row that already carries a link mints nothing), CASes the link onto the row, tombstones an orphaned order and mails only a live link. A failed mint leaves the request awaiting payment with no link — the state the PATCH route leaves too — and is recorded as a PAYMENT system error; re-approving reuses the same intent. The response carries `awaitingPayment: true`, so the consultant's toast says the client has 24 hours to pay rather than "Confirmed".

#### While the approval waits for payment (#1775)

An approved request that nobody has paid for gives the consultant two actions on its detail page. **Remind** re-sends the approval's own pay-link email with the existing `pendingPaymentUrl` and the open order's amount and expiry; nothing is minted, and the route (`POST /api/bookings/consultations/[id]/remind`; only a 1:1 awaits payment after approval) is limited to one call per 24 hours per appointment, measured from the last manual reminder's own outbox row (the Upstash window reports its reset on the UTC day bucket, so it is only the same-second burst guard underneath), answering `429 REMIND_RATE_LIMITED` with `nextAllowedAt` = the last send plus 24 hours when the window has not passed and `409 NOT_AWAITING_PAYMENT` ("There is no open payment link to remind about. It may have expired or already been paid.") when the request fails the inbox's reminder predicate, `liveReminderPayment`: no link, no appointment, no consultee email, or no newest PENDING order whose `expiresAt` is still ahead. The remind read and the detail page count only live rows: a soft-deleted appointment or Payment has nothing to remind about, as the abandoned-payment sweep reads it. The detail page applies the same predicate before it offers Remind: `readAppointmentDetail` (`lib/data/appointment-detail.ts`) ships only the open order's expiry as `reminderExpiresAt` and drops the payer's email before the payload is built, because the consultee reads that payload too. The callout shows Remind only until that instant and re-renders there, so an expired link, a missing link or a missing email hides the button; Withdraw approval stays in every case. The manual reminder's outbox row carries its own email type (`PAYMENT_LINK_MANUAL_REMINDER`), so the sweep's automatic half-window reminder (`PAYMENT_LINK_REMINDER`) and a manual one never dedupe each other in either direction. **Withdraw approval** (`POST …/[id]/withdraw-approval`) runs the shared lapse core (`lib/booking/lapse-approved-request.ts`, the same per-row body the 7-day sweep uses) under the appointment lock in one Serializable transaction: the request moves `APPROVED_PENDING_PAYMENT → CANCELLED` by a CAS whose WHERE also carries the money predicate, the open PENDING order is tombstoned to `EXPIRED` by status (a Razorpay order cannot be voided, so the row is the tombstone), the tentative holds are released by status, and the consultee is told after the commit. Both race orders are safe. A capture that wins first has already flipped the request through the single writer, so the withdraw's CAS matches zero rows and the route answers `409 REQUEST_CHANGED_ELSEWHERE` with nothing written. A capture that lands after the withdraw meets the `EXPIRED` Payment row and takes the webhook handler's `captured_after_release` arm, which claims the row as `SUCCEEDED` and refunds through the booking front door, so the late payment refunds itself. Separately, both detail PATCH routes now refuse an approval status from a user who is both the consultant and the consultee of the same request (`403 SELF_APPROVAL`) unless privileged; the participant check alone let a dual-profile user approve their own booking.

#### When the time someone wants is held (#1778)

Two learners can want the same 1:1 window, and the one who loses the race is refused with `SLOT_TAKEN` or `LOCK_CONTENTION`. That learner can now ask to be told if the time frees ("Notify me if this time opens"), which writes a `WindowBackupInterest` row; a learner may wait on at most three windows at once. This is notify-only on purpose. Nothing is reserved, the lock and CAS machinery is unchanged, and when the window frees every waiting learner is told at once and the first to book gets it. Parallel requests with auto-decline and authorise-then-capture were considered and deferred to #1778.

The notices are staged by the paths that free a held window, each inside its own transaction through `stageNoticesForAppointmentHolds` in `lib/booking/backup-interest.ts`: a consultation or subscription decline, the cancel route, the lapse core behind the 7-day sweep and the consultant's Withdraw, checkout's superseded holds, and the abandoned-payment release of a dead hold. Each waiting row moves `WAITING → NOTIFIED` with the status in the WHERE and stages one `window-opened` bell and email keyed on the row and the 12-hour bucket (`window-opened:<rowId>:<bucket>`). A second release inside the same bucket stages nothing; a release after `INTEREST_RENOTIFY_COOLDOWN_MS` (12 hours) notifies the row again while its window has not started. A capture that confirms a 1:1 booking marks the buyer's own overlapping rows `BOOKED`, and the stale-request sweep marks rows whose window has passed `EXPIRED`.

The learner sees both notify-only lists in one "My alerts" section (`components/appointments/consultee/MyAlerts.tsx`) on the appointments page and the Home tab. It lists the learner's open appointment-waitlist rows from `GET /api/scheduling/event-waitlist`, with "Seat open — book now" once a row is `NOTIFIED` and `seatAvailable` is true and "Leave" to withdraw, and the open slot backup interest rows from `GET /api/scheduling/backup-interest`, with "Book now" once notified and "Stop notifying me" to withdraw. The section is hidden when both lists are empty. Hosts see only counts: an "N waiting" badge on the webinar and class cards, a hint beside the capacity field that raising capacity notifies them, and a confirmation before turning the waitlist off while anyone is waiting. Both Notify buttons share one presentational base, `components/booking/NotifyToggleButton.tsx`.

#### Paying an approval from any surface (#1775 P-1)

For Razorpay the stored pay link on an approval is the order id, not a URL, so no "Pay" button could open it until 2026-09-25. Every surface now resolves its target through `payLinkHref` in `lib/payments/pay-link-href.ts`, which turns an order id into our own pay page at `/checkout/pay/[paymentId]` and leaves a hosted https link alone. The page is a server component that only the payer can open: a paid order redirects to the booking, a live order opens in the Razorpay sheet through `RazorpayCheckout`'s existing-order mode (which never calls `POST /api/checkout`), and an expired or failed order is re-minted through the request's own path before it opens. The pay-link email carries the same page as an absolute URL.

#### Sequence Diagram

```mermaid
sequenceDiagram
    participant CE as Consultee
    participant FE as Frontend
    participant API as Checkout API
    participant DB as Database
    participant GW as Payment Gateway
    participant WH as Webhook Handler
    participant CT as Consultant

    CE->>FE: Browse consultant, select time slot
    FE->>API: POST /checkout (type=CONSULTATION, planId, slotStart, slotEnd)

    rect rgb(255, 249, 220)
        Note over API,DB: handleConsultationCheckout (handlers/consultation.ts)
        API->>DB: Fetch consultationPlan + consultantProfile
        API->>DB: validateSlotAvailability(consulteeId, consultantUserId)
        API->>DB: CREATE Consultation (status=PENDING, bookingSource=DIRECT_CHECKOUT)
        API->>DB: CREATE Appointment (type=CONSULTATION, consultationId)
        API->>DB: CREATE AppointmentOccurrence (startsAt, endsAt, isTentative=true)
    end

    API->>GW: Create payment intent (amount from plan.pricePaise)
    API-->>FE: Return clientSecret + appointmentId
    FE->>GW: Display payment form, consultee completes payment
    GW-->>FE: Payment success (client-side)
    GW->>WH: Webhook: payment.captured / payment_intent.succeeded

    rect rgb(212, 237, 218)
        Note over WH,DB: handlePaymentSuccess Phase 1 (handlers.ts L114)
        WH->>DB: Find payment by paymentIntent
        WH->>DB: Idempotency check (already SUCCEEDED? skip)
        WH->>DB: Validate metadata via Zod
        WH->>DB: UPDATE Payment status = SUCCEEDED
        WH->>DB: Find existing Appointment by payment.appointmentId
        WH->>DB: confirmExistingAppointment (L924)
        Note over WH,DB: For CONSULTATION: updateMany AppointmentOccurrence SET isTentative=false WHERE appointmentId
        WH->>DB: confirmApprovalStatus (L855)
        Note over WH,DB: Consultation: PENDING or APPROVED_PENDING_PAYMENT -> APPROVED. A zero-row match on an APPROVED or COMPLETED booking is already confirmed, and any other status is surfaced for refund
    end

    rect rgb(230, 230, 255)
        Note over WH,DB: handlePaymentSuccess Phase 2 (handlers.ts L271)
        WH->>DB: createEarningsFromPayment
        WH->>DB: createInvoiceFromPayment
        WH->>CE: Novu: payment-success
        WH->>CE: Novu: appointment-booked
        WH->>CT: Novu: appointment-booked
    end

    Note over CE,CT: Session takes place at scheduled time

    rect rgb(240, 230, 255)
        Note over DB: Auto-complete pass (every 30 minutes)
        DB->>DB: Find APPROVED consultations<br/>where all slots ended > 1 hour ago
        DB->>DB: UPDATE Consultation status = COMPLETED
    end
```

#### Database Records Created at Checkout

| Record                  | Key Fields                                                                                                   | Notes                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `Consultation`          | `status=PENDING` (or `APPROVED` for mock), `bookingSource=DIRECT_CHECKOUT`, `requestedById=learnerProfileId` | The source record for the event                                |
| `Appointment`           | `appointmentType=CONSULTATION`, `consultationId`                                                             | Container for time slots                                       |
| `AppointmentOccurrence` | `startsAt`, `endsAt`, `isTentative=true` (or `false` for mock)                                               | The actual time reservation. Tentative until payment confirmed |

#### Status Transitions

```
PENDING --> APPROVED_PENDING_PAYMENT  (consultant approves, sends payment link)
PENDING --> APPROVED                  (direct checkout + webhook confirms)
APPROVED_PENDING_PAYMENT --> APPROVED (webhook confirms payment)
APPROVED --> COMPLETED                (auto-complete cron, 1hr after session ends)
```

The capture webhook moves a consultation to `APPROVED` only from `PENDING` or `APPROVED_PENDING_PAYMENT`; the allowed-from set rides inside the `updateMany` WHERE clause (#825 CAS doctrine), so a capture that lands after a cancellation matches zero rows and is surfaced for refund instead of resurrecting the booking. There is no catch-all.

**The words people see.** The stored statuses above stay as they are. One function, `bookingStatus` (`lib/appointments/booking-status.ts`), turns a booking into one of ten words for the buyer, expert, organisation and back-office surfaces: Requested, Awaiting payment, Confirmed (Registered for a group seat), Being moved, Waiting on a decision, Completed, Missed, Cancelled, Refunded or Partly refunded. "Partly refunded" means less than the paid amount has come back, as Billing words it. A consultation, trial or webinar whose session was voided reads "Missed" to every viewer, with what voided it on the reason line; its session row says the same (`voidedSessionLabel`). A plan's header counts the sessions that hold a place, so a voided one is not counted beside its replacement, and it names the plan total only once the plan is sold; a class counts by session number, so a voided session and its make-up are one. "Approved" appears only in a timeline when an expert actually approved. A booking reads "Waiting on a decision" while one of its past sessions is parked for ops (`AWAITING_HUMAN` in `lib/booking/misses.ts`), even when it is stored `COMPLETED`; a parked session is not counted as held, and auto-complete's completing writes refuse a booking with one. See [the booking follow-up train](../decisions/2026-11-12-booking-follow-up-train.md) and [parked sessions hold the booking status](../decisions/2026-11-24-parked-sessions-hold-the-booking-status.md).

#### Source References

- `handleConsultationCheckout()`: `lib/payments/checkout/handlers/consultation.ts`
- `confirmExistingAppointment()`: `lib/payments/webhooks/handlers.ts`
- `confirmApprovalStatus()`: `lib/payments/webhooks/handlers.ts`
- `completeConsultations()`: `scripts/appointments/auto-complete-appointments.ts`

---

### 5b. Subscription

A subscription is a recurring 1:1 arrangement with multiple sessions over a scheduling period. The critical difference from a consultation is that **the consultant allocates session slots after purchase**, not during checkout. This is the most complex 1:1 flow.

#### Plans are paid at purchase (#1775)

A subscription plan is always paid at checkout; the consultant's booking mode applies to consultations only, and the expert page shows its request badge only on the consultations tab. The consultant must allocate the first cycle within 48 hours of the capture (`Payment.capturedAt`, falling back to `createdAt` for rows written before the column existed), or the buyer is refunded in full. The only request-then-pay leg a plan ever had is closed: the detail PATCH answers `409 SUBSCRIPTION_UNPAID` for a plan with no settled payment, and the allocate path refuses the same plan instead of parking it in `APPROVED_PENDING_PAYMENT`. The expiry sweep's `expireUnallocatedPaidSubscriptions` arm moves a paid `PENDING` plan with no live session and no live proposal to `EXPIRED` with reason `UNALLOCATED_48H`, repeating the whole cohort predicate in the CAS WHERE, refunds it through `refundBookingPayment`, and stages the `subscription-unallocated-refunded` bell to both parties inside the same transaction. Before that deadline the consultant is nudged at 12, 24 and 36 hours after the capture, and the consultant's next action on the booking is "Schedule cycle 1" with the deadline shown. Once a cycle is delivered with entitlement left, the next action becomes "Schedule the next N" without a deadline.

#### Why the Consultant Allocates Later

The reason the system does not let the consultee pick all session slots at checkout is practical: a subscription might span months with 12+ sessions. Having the consultee pick every slot upfront would be a terrible user experience. Instead, the consultee picks a scheduling period (e.g., "March to May"), pays, and the consultant then allocates individual session times using the Requests tab -- either manually or via the auto-allocation algorithm.

#### Sequence Diagram

```mermaid
sequenceDiagram
    participant CE as Consultee
    participant FE as Frontend
    participant API as Checkout API
    participant DB as Database
    participant GW as Payment Gateway
    participant WH as Webhook Handler
    participant CT as Consultant

    CE->>FE: Browse subscription plans, select scheduling period
    FE->>API: POST /checkout (type=MENTORSHIP, planId, schedulingPeriodStart, schedulingPeriodEnd)

    rect rgb(255, 249, 220)
        Note over API,DB: handleSubscriptionCheckout (handlers/subscription.ts)
        API->>DB: Fetch subscriptionPlan + consultantProfile
        API->>DB: Determine if scheduling period request (has dates, no slots)
        API->>DB: Check for duplicate subscriptions (same plan, same consultee, overlapping period)
        API->>DB: CREATE Subscription (status=PENDING, bookingSource=DIRECT_CHECKOUT)
        API->>DB: Check for completed trial from same consultee for same consultant
        opt Completed trial found
            API->>DB: UPDATE Trial status=CONVERTED, link convertedToMentorshipId
        end
        API->>DB: CREATE placeholder Appointment (type=MENTORSHIP, NO slots)
    end

    API->>GW: Create payment intent (amount from plan.pricePaise)
    API-->>FE: Return clientSecret + appointmentId
    FE->>GW: Display payment form, consultee completes payment
    GW->>WH: Webhook: payment.captured

    rect rgb(212, 237, 218)
        Note over WH,DB: handlePaymentSuccess Phase 1
        WH->>DB: Mark payment SUCCEEDED
        WH->>DB: Find placeholder Appointment
        WH->>DB: confirmExistingAppointment (no slots to update for placeholder)
        WH->>DB: confirmApprovalStatus for subscription
        Note over WH,DB: CRITICAL: Subscription stays PENDING! Only APPROVED_PENDING_PAYMENT -> APPROVED is allowed.
    end

    rect rgb(230, 230, 255)
        Note over WH,DB: handlePaymentSuccess Phase 2
        WH->>DB: Create earnings + invoice
        WH->>CE: Novu: payment-success
        WH->>CT: Novu: new-booking-request
    end

    Note over CT: Consultant sees new subscription request in Requests tab

    CT->>API: Allocate session slots (auto or manual)
    API->>DB: CREATE M Appointments with N AppointmentOccurrence each
    API->>DB: UPDATE Subscription status = APPROVED (via allocate)
    API->>CE: Novu: appointment-booked

    Note over CE,CT: Recurring sessions take place over weeks/months

    rect rgb(240, 230, 255)
        Note over DB: Auto-complete pass (every 30 minutes)
        DB->>DB: Find APPROVED subscriptions<br/>where ALL appointments' ALL slots ended > 1hr ago<br/>and no session of the entitlement remains
        DB->>DB: UPDATE Subscription status = COMPLETED
    end
```

#### Database Records Created at Checkout

| Record                       | Key Fields                                                                                              | Notes                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `Subscription`               | `status=PENDING`, `bookingSource=DIRECT_CHECKOUT`, `schedulingPeriodStartsAt`, `schedulingPeriodEndsAt` | Always PENDING regardless of skipPayment flag. Stays PENDING until consultant allocates.       |
| `Appointment` (placeholder)  | `appointmentType=MENTORSHIP`, `subscriptionId`, NO `appointmentOccurrences`                             | A placeholder so the webhook can use the NEW flow. Consultant creates real appointments later. |
| `Trial` (updated, if exists) | `status=CONVERTED`, `convertedToMentorshipId=subscription.id`                                           | Only if a completed trial exists for the same consultee+consultant pair.                       |

#### Subscription-Specific Status Behavior

This is a critical subtlety. When the webhook calls `confirmApprovalStatus` for a subscription:

- `APPROVED_PENDING_PAYMENT` --> `APPROVED` (this is the approval flow path)
- `PENDING` --> **stays PENDING** (this is the direct checkout path)

The reason `PENDING` does not transition to `APPROVED` in the webhook is that payment alone does not mean the subscription is ready. The consultant must still allocate session slots. The `allocate()` function (`lib/booking/allocation/allocate.ts`) is what ultimately sets the status to `APPROVED`.

A common mistake is assuming that after payment, the subscription is "active." It is not. It is paid but awaiting slot allocation. The consultee's dashboard will show "Awaiting scheduling" until the consultant allocates.

#### Trial Conversion Logic

At checkout, the system looks for a completed trial from the same consultee for the same consultant:

```
WHERE learnerProfileId = current consultee
  AND expertProfileId = plan's consultant
  AND status = COMPLETED
  AND convertedToSubscriptionId IS NULL
```

If found, it marks that trial as `CONVERTED` and links it to the new subscription. This enables analytics tracking of the trial-to-paid conversion funnel.

#### Source References

- `handleSubscriptionCheckout()`: `lib/payments/checkout/handlers/subscription.ts`, which also holds the placeholder appointment creation; the duplicate-subscription refusal is `assertPlanNotHeldWithSessionsLeft` in `lib/payments/checkout/subscription-demand.ts`
- Trial conversion: `linkCompletedTrialToSubscription()` in `lib/payments/checkout/handlers/subscription.ts`
- `confirmApprovalStatus()` subscription branch: `lib/payments/webhooks/handlers.ts`
- Slot allocation: `lib/booking/allocation/`

---

### 5c. Webinar

A webinar is a one-time, 1:many event. The consultant creates and schedules it; consultees enroll by paying. The key architectural decision is that all participants share a single Appointment record and a single AppointmentOccurrence, the call itself; enrollment adds a row to the roster, not a new occurrence.

#### Why One Shared Appointment and One Occurrence?

The reason webinars use a shared appointment is that all participants attend the same call at the same time, so there is exactly one held call to represent. Creating a separate occurrence per participant would misrepresent a single call as many, and would make counting attendees a matter of counting occurrence rows instead of counting the roster. Instead, "how many people are in this webinar?" is answered by counting live AppointmentParticipant rows on the shared appointment, excluding the consultant.

#### Sequence Diagram

```mermaid
sequenceDiagram
    participant CT as Consultant
    participant SYS as System
    participant CE as Consultee
    participant DB as Database
    participant GW as Payment Gateway
    participant WH as Webhook Handler

    CT->>SYS: Create webinar plan + schedule time
    SYS->>DB: CREATE Webinar + Appointment + master AppointmentOccurrence

    CE->>SYS: Browse webinar listing, click "Enroll"

    rect rgb(255, 249, 220)
        Note over SYS,DB: handleWebinarCheckout (handlers/webinar.ts)
        SYS->>DB: Fetch webinar with plan, appointment occurrence, and live participants
        SYS->>DB: Count participants excluding consultant (countWebinarParticipants)

        alt Capacity reached (currentParticipants >= maxParticipants)
            alt Mock payment (skipPayment=true)
                SYS-->>CE: Webinar is full (sold out)
            else Real payment
                SYS-->>CE: Webinar is full
            end
        end

        SYS->>SYS: Validate webinar has a scheduled occurrence
        SYS->>SYS: Validate status is not COMPLETED or CANCELLED
        SYS->>SYS: Validate the occurrence's end time has not passed
        SYS->>SYS: Validate user is not already registered

        SYS->>DB: Get or create shared Appointment (reuse existing)
        SYS->>DB: Seat user as AppointmentParticipant (role=LEARNER, status=HELD)
    end

    SYS->>GW: Create payment intent
    SYS-->>CE: Return clientSecret
    CE->>GW: Complete payment
    GW->>WH: Webhook: payment.captured

    rect rgb(212, 237, 218)
        Note over WH,DB: handlePaymentSuccess Phase 1
        WH->>DB: Mark payment SUCCEEDED
        WH->>DB: confirmExistingAppointment
        Note over WH,DB: For WEBINAR: transitionParticipant<br/>WHERE appointmentId AND userId AND status=HELD<br/>role stays, status flips HELD -> CONFIRMED
        Note over WH,DB: Only THIS user's participant row is confirmed, not others'
        WH->>DB: UPDATE Webinar status = SCHEDULED
    end

    rect rgb(230, 230, 255)
        Note over WH,DB: handlePaymentSuccess Phase 2
        WH->>DB: Create earnings + invoice
        WH->>CE: Novu: payment-success, appointment-booked
    end

    Note over CT,CE: Webinar session takes place

    rect rgb(240, 230, 255)
        Note over DB: Auto-complete pass (every 30 minutes)
        DB->>DB: Find SCHEDULED webinars<br/>where ALL slots ended > 1hr ago
        DB->>DB: UPDATE Webinar status = COMPLETED
    end
```

#### Database Record Created at Checkout (Per Participant)

The following table describes the single row checkout adds for each enrollee.

| Record                   | Key Fields                                                        | Notes                                                                  |
| ------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `AppointmentParticipant` | `appointmentId` (shared), `userId`, `role=LEARNER`, `status=HELD` | One per enrollee. The occurrence itself is never duplicated or copied. |

The webinar itself, its Appointment, and its single AppointmentOccurrence already exist, created by the consultant during scheduling. The checkout handler only adds a new AppointmentParticipant row for the enrolling user; it never creates another occurrence.

#### Capacity Check Details

The `countWebinarParticipants()` function counts live AppointmentParticipant rows on the webinar's shared appointment, excluding the consultant's user ID. This matters because the consultant is also seated on the appointment but should not count toward the participant cap.

#### Webinar-Specific Confirmation Behavior

When `confirmExistingAppointment` runs for a webinar, it flips one participant row using this filter:

```sql
WHERE appointmentId = ? AND userId = ? AND status = 'HELD'
```

This ensures only the paying user's seat is confirmed. Without this filter, confirming one participant's payment would accidentally confirm every participant seated on the shared appointment, including those who have not paid yet.

#### Source References

- `handleWebinarCheckout()`: `lib/payments/checkout/handlers/webinar.ts`
- Capacity check: `countWebinarParticipants()` in `lib/payments/utils/participants.ts`
- Webinar-specific confirmation: `lib/payments/webhooks/handlers.ts`
- `completeWebinars()`: `scripts/appointments/auto-complete-appointments.ts`

---

### 5d. Class

A class is a recurring, 1:many event with multiple sessions. It combines the multi-session nature of subscriptions with the multi-participant nature of webinars. It is the most complex event type.

#### Key Difference from Webinars

A class has M sessions, but there is still only ONE Appointment record for the whole class -- the wrapper. Each session is one AppointmentOccurrence row under that wrapper, not a separate Appointment. When a user enrolls, checkout adds a single AppointmentParticipant row on the wrapper; that one row is the enrollee's seat for every session, because the roster is scoped to the Appointment, not to an individual occurrence.

The reason this matters at the database level is the webhook confirmation. Since the seat lives on the wrapper and not on each session, confirming a class enrollment only ever flips one participant row (filtered by `classId` and `userId`), and that single flip makes every one of the class's occurrences bookable for that user.

#### Capacity: Unique Participant Counting

A user enrolled in a class with 8 sessions still counts as 1 participant, because there is exactly one AppointmentParticipant row for them regardless of how many occurrences the wrapper has. The `countUniqueParticipants()` function counts live participant rows on the wrapper's roster, so it cannot overcount a multi-session enrollment the way counting occurrence rows would.

#### Sequence Diagram

```mermaid
sequenceDiagram
    participant CT as Consultant
    participant SYS as System
    participant CE as Consultee
    participant DB as Database
    participant GW as Payment Gateway
    participant WH as Webhook Handler

    CT->>SYS: Create class plan + schedule M sessions
    SYS->>DB: CREATE Class + 1 Appointment wrapper + M AppointmentOccurrence rows (the sessions)

    CE->>SYS: Browse class listing, click "Enroll"

    rect rgb(255, 249, 220)
        Note over SYS,DB: handleClassCheckout (handlers/class.ts)
        SYS->>DB: Fetch class with plan, the wrapper's occurrences, and live participants
        SYS->>DB: countUniqueParticipants across the wrapper's roster

        alt Capacity reached
            alt Mock payment
                SYS-->>CE: Class is full (sold out)
            else Real payment
                SYS-->>CE: Class is full
            end
        end

        SYS->>SYS: Validate class has not ended (check last session's endsAt)
        SYS->>SYS: Validate user not already enrolled (isUserEnrolled)
        SYS->>SYS: Validate every expected session is already scheduled

        SYS->>DB: Seat user as AppointmentParticipant on the wrapper (role=LEARNER, status=HELD)
    end

    SYS->>GW: Create payment intent
    SYS-->>CE: Return clientSecret
    CE->>GW: Complete payment
    GW->>WH: Webhook: payment.captured

    rect rgb(212, 237, 218)
        Note over WH,DB: handlePaymentSuccess Phase 1
        WH->>DB: Mark payment SUCCEEDED
        WH->>DB: confirmExistingAppointment
        Note over WH,DB: For CLASS: transitionParticipant<br/>WHERE classId AND userId AND status=HELD<br/>flips to CONFIRMED once, covering every session
        WH->>DB: UPDATE Class status = SCHEDULED
    end

    rect rgb(230, 230, 255)
        Note over WH,DB: handlePaymentSuccess Phase 2
        WH->>DB: Create earnings + invoice
        WH->>CE: Novu: payment-success, appointment-booked
    end

    Note over CT,CE: M recurring sessions take place

    rect rgb(240, 230, 255)
        Note over DB: Auto-complete pass (every 30 minutes)
        DB->>DB: Find SCHEDULED classes<br/>where EVERY occurrence on the wrapper ended > 1hr ago
        DB->>DB: UPDATE Class status = COMPLETED
    end
```

#### Why Enrollment Only Ever Writes a Participant Row

Class enrollment does not touch the occurrence rows at all. The consultant already created the wrapper's M occurrences when scheduling the sessions, so checkout's only job is to seat the enrollee once:

```typescript
await recordParticipants(tx, wrapper.id, [{ userId, role: "LEARNER" }], {
  status: skipPayment ? "CONFIRMED" : "HELD",
});
```

Because AppointmentParticipant is the only participant list and it is scoped to the Appointment, one row grants the seat across every session on the wrapper. There is no per-session participant record to create or update, and no foreign-key ordering concern of the kind an occurrence-plus-user write would have.

#### Class-Specific Confirmation Behavior

```typescript
// confirmExistingAppointment for CLASS:
await transitionParticipant(
  tx,
  { appointment: { classId }, userId, status: "HELD" },
  "CONFIRMED",
);
```

This scopes by `classId` (not a single `appointmentId`) because the class's wrapper is looked up by its class relation, and it flips exactly one participant row rather than any occurrence. This matters because the Payment record links to the wrapper Appointment, and that one Appointment already carries every session as an occurrence.

Every participant status write goes through `transitionParticipant` in `lib/booking/participants.ts`, which replaced the old `setParticipantStatus` in #1846. The helper looks up the allowed from-statuses for the target in `PARTICIPANT_ALLOWED_FROM` and ANDs that set with the caller's WHERE rather than merging it in, so a caller that already narrows (as the capture does with `status: "HELD"`) keeps its narrower set, and a caller that forgot to narrow still cannot make an illegal move. REFUNDED is terminal under that map, so a later cancel sweep can no longer rewrite a refunded seat back to CANCELLED. A zero-row match is a normal answer, so the helper returns the count and never throws, and a learner seat on a webinar or class writes a `SEAT` history row in the same transaction when its caller passes a reason, while a 1:1 seat writes none ([the free seat rejoin record](../decisions/2026-11-18-free-seat-rejoin.md)). The map itself is quoted in [18-state-machines.md](./18-state-machines.md).

#### Source References

- `handleClassCheckout()`: `lib/payments/checkout/handlers/class.ts`
- Participant seating: the `recordParticipants()` call in `lib/payments/checkout/handlers/class.ts`
- Unique participant counting: `countUniqueParticipants()` in `lib/payments/utils/participants.ts`
- Class-specific confirmation: `lib/payments/webhooks/handlers.ts`
- `completeClasses()`: `scripts/appointments/auto-complete-appointments.ts`

---

### 5e. Trial

A trial is a 1:1 session tied to a subscription plan, either free or priced by the plan's `trialPricePaise`. The purpose is to let a consultee "try before they buy" -- experience a session with the consultant before committing to a subscription.

#### The learner picks the time; the expert is not asked

The learner picks a start from the expert's open windows when requesting (`POST /api/trials`), and `bookTrialInTx` (`lib/trials/book-trial.ts`) writes the trial, its appointment and its one session in the same transaction. The row is created in its final state with one creation history row. A free trial is `SCHEDULED` at once with a confirmed session, and both parties get the `trial-session-scheduled` notice from the same commit. A paid trial is `AWAITING_PAYMENT`, holding a tentative session, with `paymentDueAt` set to 15 minutes before the start at the latest (`payWindowEnd`); after the commit the route mints the order against that appointment and hands the buyer the branded trial checkout, which re-mints if that first mint failed. The capture webhook moves it `AWAITING_PAYMENT → SCHEDULED` and confirms the session. If the pay window closes unpaid, the `expire-unpaid-trials` sweep cancels the trial and tombstones its held call, and no money moves. The trial's earning is written undelivered (`holdUntilAt` null) and completion starts the hold.

#### How Trials Differ

A free trial bypasses the checkout and payment pipeline entirely, and a paid trial is confirmed by its capture. The steps are these:

1. The consultee picks a time and requests the trial (`SCHEDULED` for a free trial, `AWAITING_PAYMENT` for a paid one)
2. A paid trial is paid before its pay window closes (`AWAITING_PAYMENT → SCHEDULED`), or is cancelled unpaid
3. The session takes place
4. The auto-complete pass completes it (`SCHEDULED → COMPLETED`, sets `completedAt`)
5. Optionally, the consultee later purchases a subscription, and the trial is marked CONVERTED

#### Sequence Diagram

```mermaid
sequenceDiagram
    participant CE as Consultee
    participant SYS as System
    participant DB as Database
    participant CT as Consultant
    participant CRON as Auto-Complete Pass

    CE->>SYS: Request a trial at a picked time
    SYS->>DB: CREATE Appointment (type=TRIAL) + one occurrence
    alt Free trial
        SYS->>DB: CREATE Trial (status=SCHEDULED), session confirmed
        SYS->>CE: Novu: trial-session-scheduled
        SYS->>CT: Novu: trial-session-scheduled
    else Paid trial
        SYS->>DB: CREATE Trial (status=AWAITING_PAYMENT, paymentDueAt), session tentative
        SYS->>CE: Branded trial checkout
        CE->>SYS: Pay before the window closes
        SYS->>DB: UPDATE Trial status = SCHEDULED (capture webhook)
    end

    Note over CE,CT: Trial session takes place

    CRON->>DB: Find SCHEDULED trials where the session ended over 1 hour ago
    CRON->>DB: UPDATE Trial status = COMPLETED, completedAt = now()

    opt Consultee decides to subscribe later
        CE->>SYS: Purchase subscription from same consultant
        Note over SYS,DB: Inside handleSubscriptionCheckout
        SYS->>DB: Find completed trial (same consultee + consultant, not yet converted)
        SYS->>DB: UPDATE Trial status = CONVERTED, convertedToMentorshipId = new subscription ID
    end
```

#### Trial Auto-Completion Details

The `completeTrials()` function in the auto-complete cron does more than other event types:

1. Finds SCHEDULED trials where all slots ended > 1 hour ago
2. Updates status to COMPLETED
3. Sets `completedAt` timestamp (used for analytics -- how long ago did the trial complete?)

Trials get this treatment because the conversion funnel tracking depends on knowing exactly when the trial completed. The `ActivityLog` model and its writers, which once fed a per-consultant activity feed, are removed from the code because nothing read them, and the table is dropped once that release is on production ([retention decision](../decisions/2026-11-01-data-retention-windows.md)); the booking's transitions are recorded in `BookingStatusHistory`.

#### Source References

- `completeTrials()`: `scripts/appointments/auto-complete-appointments.ts`
- Trial conversion in subscription checkout: `linkCompletedTrialToSubscription()` in `lib/payments/checkout/handlers/subscription.ts`

---

## 6. The Two-Phase Commit Pattern

This is arguably the most important architectural pattern in the booking system. If you do not understand it, you will be confused by why slots start as tentative, why the webhook handler has two phases, and why various edge cases are handled the way they are.

### The Problem

When a consultee clicks "Pay," two things must happen:

1. **Reserve the time slot** in the database so no one else books it
2. **Charge the consultee** via the payment gateway

These two operations cannot happen atomically because they involve different systems. This creates several dangerous scenarios:

- If you charge first and then reserve: What if the slot was taken between payment and reservation? The user paid but cannot be booked.
- If you reserve first and then charge: What if the payment fails? The slot is blocked and no one can use it.
- If you do neither first: Race conditions everywhere.

### The Solution: Tentative-First Booking

```mermaid
flowchart TD
    subgraph "Phase 0: Checkout"
        A[Consultee clicks Pay] --> B[Create tentative slot<br/>isTentative = true]
        B --> C[Create payment intent<br/>with appointment metadata]
        C --> D[Return clientSecret to frontend]
    end

    subgraph "Phase 1: Webhook Transaction"
        E[Gateway sends webhook] --> F{Payment already<br/>SUCCEEDED?}
        F -->|Yes| G[Return null - skip<br/>Idempotency protection]
        F -->|No| H{Metadata validates<br/>via Zod?}
        H -->|No| I[Mark REQUIRES_MANUAL_RECOVERY<br/>Log P1 CRITICAL alert]
        H -->|Yes| J[Mark payment SUCCEEDED]
        J --> K[Find tentative appointment]
        K --> L[Set isTentative = false]
        L --> M[Update event status]
        M --> N[Send payment success email]
    end

    subgraph "Phase 2: Post-Transaction"
        O[Create earnings record] --> P[Create invoice]
        Q --> R[Send Novu notifications]
    end

    D -.->|"Consultee pays<br/>(client-side)"| E
    N --> O

    style B fill:#fff3cd
    style L fill:#d4edda
    style I fill:#ffcccc
    style G fill:#e8e8e8
```

### Why Tentative-First?

The system creates the slot BEFORE payment with `isTentative = true`. This means:

1. **The slot is visible to validation queries** -- Other users attempting to book the same time will see it is taken (tentative slots are included in availability checks). This prevents double-booking.
2. **The slot can be cleaned up** -- If payment never completes, the hold lapses at the payment's own deadline (30 minutes for a 1:1 checkout) and the `abandoned-payments` sweep, which runs every 15 minutes on the ticker, expires the payment and cancels the slot with a tombstone. The backstop sweep `tentative-occurrences` does the same for a hold still unpaid 24 hours after its last write, unless one of [its exclusions](./13-cron-jobs-and-background-tasks.md#b-cleanup-tentative-slots) applies. Users can also release their own hold immediately via `DELETE /api/checkout/pending/[paymentId]`. The slot is not permanently blocked.
3. **The payment metadata includes the appointmentId** -- When the webhook arrives, it knows exactly which appointment to confirm. No guessing, no race conditions.

### Why Two Phases in the Webhook Handler?

The webhook handler (`handlePaymentSuccess`) deliberately splits work into two phases:

**Phase 1 (Inside `prisma.$transaction`)**: Only critical operations that MUST succeed or fail together:

- Mark payment as SUCCEEDED
- Find the tentative appointment
- Confirm slots (set `isTentative = false`)
- Update event status (e.g., APPROVED_PENDING_PAYMENT to APPROVED)
- Send payment success email

**Phase 2 (Outside transaction)**: Non-critical operations that should not block or roll back the payment:

- Create earnings record
- Create invoice
- Send Novu push/in-app notifications

The reason for this split is transaction timeout. Prisma transactions have a default timeout of 5 seconds. If earnings creation involves complex queries or the Novu API is slow, including them in the transaction could cause it to time out, which would roll back the payment confirmation -- a catastrophic outcome (the user was charged but the system thinks it failed).

Phase 2 failures are logged but do NOT roll back Phase 1. Background jobs like `sync-payment-earnings` serve as safety nets to catch and fix any Phase 2 failures.

### What Happens If the Webhook Never Arrives?

This is a real-world failure mode. The payment gateway charged the user but the webhook did not reach the system (network issues, server downtime, etc.).

1. The payment record stays `PENDING` in the database
2. The slot stays `isTentative = true`
3. When the hold lapses, the `abandoned-payments` sweep asks the gateway about the order before it expires anything. A payment the gateway already holds is left `PENDING` and the slot stays, so `reconcile-payment-status` can confirm it. If the gateway has no payment, the sweep expires the row and cancels the slot with a tombstone (`CANCELLED` with `deletedAt` set).
4. A capture that reaches an order already closed is refunded automatically: `reconcile-payment-status` re-reads orders closed in the last 72 hours, and `retry-auto-refunds` drives the owed refund.

The gateway's own webhook retries cover most cases before any of this runs.

### What Happens If the Webhook Arrives Twice?

This is common. Payment gateways often retry webhooks if they do not receive a 200 response quickly enough.

The idempotency check at the top of `handlePaymentSuccess` prevents duplicate processing:

```typescript
if (payment.paymentStatus === PaymentStatus.SUCCEEDED) {
  console.log(`Payment ${paymentIntentId} has already been processed.`);
  return null; // Signal: skip Phase 2 entirely
}
```

The second webhook sees the payment is already `SUCCEEDED` and returns `null`, which causes Phase 2 to be skipped entirely. No duplicate earnings, no duplicate notifications, no errors.

---

## 7. Approval Flow vs Direct Checkout

There are two distinct paths a booking can take through the system. Understanding the difference is critical for debugging status-related issues.

```mermaid
flowchart TD
    subgraph "Direct Checkout (Consultee-Initiated)"
        DC1[Consultee selects slot] --> DC2[Checkout handler creates<br/>tentative Appointment + event record]
        DC2 --> DC3[Payment intent created]
        DC3 --> DC4[Consultee pays]
        DC4 --> DC5[Webhook confirms]
        DC5 --> DC6["Status: PENDING -> APPROVED<br/>(consultation)<br/>Status: stays PENDING<br/>(subscription)"]
    end

    subgraph "Approval Flow (Consultant-Initiated)"
        AF1[Consultee submits request] --> AF2[Event record created: PENDING]
        AF2 --> AF3[Consultant reviews in Requests tab]
        AF3 --> AF4[Consultant approves]
        AF4 --> AF5["Status: APPROVED_PENDING_PAYMENT"]
        AF5 --> AF6[Payment link sent to consultee]
        AF6 --> AF7[Consultee pays via link]
        AF7 --> AF8[Webhook confirms]
        AF8 --> AF9["Status: APPROVED_PENDING_PAYMENT -> APPROVED"]
    end

    style DC6 fill:#d4edda
    style AF9 fill:#d4edda
```

### The consultant's Requests inbox

The surface where the approval flow is answered is the consultant's Requests inbox, mounted at `/dashboard/consultant/[consultantId]/requests` and, for organisation-funded work, at `/dashboard/organization/[orgId]/requests` (PR-A of the 2026-09-20 booking-money train, #1775). It replaced the older Requests tab, which kept its own status-to-label switch, fetched only `PENDING` rows and showed one flat table. The inbox is one server read, `readRequestsInbox` in `lib/data/requests-inbox.ts`, that the page seeds react-query with on the server and `/api/bookings/inbox` answers on every refetch with `Cache-Control: no-store`, so the first paint and every refresh carry the same rows.

The inbox has three type tabs (Consultations, Subscriptions, Trials), a chip row that narrows a tab server-side (Answer today, Awaiting payment, Next cycle, Declined), a sort control (priority, deadline, money, newest, oldest) and, inside a tab, deadline buckets. "Answer today" holds a request whose hold has under a day left or has already run out, "This week" holds one with under seven days, "Later" holds the rest of what the consultant must answer (a subscription hold runs thirty days), and "Waiting on them" holds every row whose next step belongs to the other side: an approved request waiting on its pay link, or an approved subscription whose live cycle has finished and whose entitlement has sessions left. The tabs, chips, sort and page live in the URL, so a link to `?type=subscription&chip=next-cycle` opens the inbox exactly there.

Every word a row shows about a booking comes from `deriveBookingPresentation` in `lib/dashboard/money-state.ts`: the state badge, the money line and the next action are the derivation's, and the inbox carries no status switch of its own. The only label the derivation cannot supply is the badge for a finished cycle with sessions left, which the inbox's label map names "Next cycle open". A subscription row reads its entitlement words ("Schedule the next 2 · 4 of 24 booked"), never a bare slot count.

Each row has one primary action, mirroring the detail page's needs-you callout. A requested row offers Approve, which opens the existing requested-times dialog when the consultee's held times cover what the plan needs (or answers an open consultee proposal through the respond endpoint) and otherwise links to the allocate page; Decline sits in the row's secondary menu behind a confirmation. Rows whose approval needs no dialog can be selected and batch-approved: the bar approves them one after another through the same allocate PATCH a single approval uses, because each call takes its own lock and mints its own pay order, and a 409 is reported and never retried. An awaiting-payment row offers Remind as its primary action only while there is a live pay order to resend, and Withdraw approval as its secondary one in every case. The inbox read and the remind route share one predicate, `liveReminderPayment` (`lib/booking/payment-reminder-eligibility.ts`): the request is `APPROVED_PENDING_PAYMENT`, carries a `pendingPaymentUrl`, has an appointment and a consultee email, and its newest PENDING payment has an `expiresAt` still in the future. An older live order never stands in for an expired newest one. The read ships only that order's expiry (`reminderExpiresAt`), never the link or the email, and the row re-renders at that instant so Remind leaves an inbox that stays open; a reminder attempt refetches the inbox whatever its answer. Both actions call routes that the sibling PR-B ships under a fixed contract (`POST /api/bookings/{consultations|subscriptions}/[id]/remind` answering `200 { nextAllowedAt }` or `429 { code: "REMIND_RATE_LIMITED", nextAllowedAt }`, and `POST …/[id]/withdraw-approval` answering `200 { status: "EXPIRED" }` or `409 { code: "REQUEST_CHANGED_ELSEWHERE" }`), and the row renders "Remind sent · next in N h" from `nextAllowedAt`. A next-cycle row offers Allocate, linking to the allocate page. A 409 from any write keeps the row, shows "This request changed elsewhere — refreshed" and refetches in place.

Trials fold into the inbox as a type tab with one chip, "awaiting payment": a trial never waits on the expert, so the only trial listed is a paid one awaiting payment, and it shows only its countdown, because no reminder route exists for trials yet. Scheduled trials stay on the Appointments page, where the former Trial requests tab now points at the inbox. Home's "Pending requests" card is the first five rows of the same read, and Home's pending, awaiting-payment and next-cycle counts read the same `needs-you.ts` predicates the inbox reads, so the two surfaces cannot disagree about a number.

### Comparison Table

| Aspect                               | Direct Checkout                                                    | Approval Flow                                  |
| ------------------------------------ | ------------------------------------------------------------------ | ---------------------------------------------- |
| **Who initiates?**                   | Consultee                                                          | Consultee submits request, consultant approves |
| **When is the Appointment created?** | During checkout (tentative)                                        | After consultant approves                      |
| **Initial status**                   | PENDING                                                            | PENDING, then APPROVED_PENDING_PAYMENT         |
| **Payment trigger**                  | Immediate (checkout page)                                          | Payment link sent by consultant                |
| **Webhook status transition**        | PENDING to APPROVED (consultation) or stays PENDING (subscription) | APPROVED_PENDING_PAYMENT to APPROVED           |
| **`bookingSource` field**            | `DIRECT_CHECKOUT`                                                  | Not set (or set by approval route)             |
| **Slot created by**                  | Checkout handler                                                   | Consultant during approval                     |

### When Does Each Path Apply?

The switch is `ConsultantProfile.bookingMode` (#1703, ADR 34), which the consultant sets under Settings → Booking requests. It has two values, and the explore page's booking dialog (`app/explore/experts/[consultantId]/components/ConsultationPricingToggle.tsx`) reads it from the profile payload it already loads.

- **Consultations under `INSTANT` (the default)**: the dialog sends a consultee to direct checkout when the chosen slot is clean, and to `POST /api/scheduling/request-for-approval` when the slot is contended, which the availability grid reports as `isAllocated` (the 30-minute atom already overlaps another booking's occurrence, tentative or confirmed). A contended slot cannot be sold outright because the consultant has to decide who gets it, so the request holds tentative occurrences and waits in the Requests tab; the 48-hour expiry above is what releases that hold if nobody decides, and the consultee is told when it does.
- **Consultations under `REQUEST`**: every slot goes through `request-for-approval`, clean or contended, and the button says "Request this time — the expert confirms before you pay". Approval mints a pay-link that stays open for 24 hours (`APPROVAL_PAYMENT_EXPIRATION_HOURS`), with one reminder email when 12 hours are left; an unpaid link moves the request to `EXPIRED` and tells the consultee. The checkout server enforces the mode: `calculateAmountAndValidate` (`lib/payments/checkout/pricing.ts`) refuses a direct consultation checkout for a `REQUEST` expert with `409 REQUEST_APPROVAL_REQUIRED` before any gateway order, on every rail (card, zero-amount and organisation-funded), so a hand-built checkout cannot skip the review. The approved request's own pay link is priced by `createApprovalPaymentIntent` and never passes through checkout pricing.
- **The expert's notices**: the bell and the email for a new request are read and rendered before the request's transaction (`prepareNewRequestNotices` in `lib/booking/request-notices.ts`), staged inside it keyed by the request (`booking-request:<id>` for the bell, `request:<id>` for the email), and sent after the commit; the outbox relay delivers whatever the request did not send. A request that exists therefore always has its notices, and a replayed `Idempotency-Key` stages and sends nothing.
- **The consultant's gate**: the same route refuses with `409 CONSULTANT_PAUSED` while `isAcceptingRequests` is false, and with `409 CONSULTANT_AT_CAPACITY` when `maxOpenRequests` is set and the consultant already holds that many open `PENDING` requests (consultations and subscriptions together). Both refusals name the consultee's recourse: pick another expert, or try later. The pause is answered early, before any lock, and decided again inside the write transaction: the request and trial doors read `isAcceptingRequests`, the booking mode and `maxOpenRequests` from the expert's row under the share lock (`readExpertStandingForShare` in `lib/booking/expert-standing.ts`) and decide on those, so a pause or a lowered cap committed while a request waited for its locks refuses it. The count itself is serialised twice: by the Redis `request-cap` lease around the whole attempt, and inside the write transaction by a waiting advisory lock on the expert (`lockRequestCapInTx` in `lib/booking/request-caps.ts`), taken right after the host-time try-locks. Example: an expert with a cap of 1 and no open request gets two requests at once while Redis has dropped the lease; the second request's transaction waits for the first to commit, counts 1 and answers 409 `CONSULTANT_AT_CAPACITY`.
- **Subscriptions**: A plan is always paid at checkout, whatever the consultant's booking mode, and the paid plan stays `PENDING` until the consultant allocates the first cycle within 48 hours of the capture (see "Plans are paid at purchase" above).

**Requesting validates every arm (2026-09-19, #1583 B-P1-06/E-P1-01/E-P1-03/E-P1-05).** `request-for-approval` now passes both `consulteeUserId` and `consultantProfileId` into `ScheduleValidationService.checkSlotAvailability`, so a consultee's overlap with a different consultant and the co-host arm are checked, not just the target consultant's own calendar. The Zod edge on both the RFA slots schema and the checkout slot-times schema refuses a start that is not on the `:00`/`:30` grid (`400 SLOT_NOT_ON_GRID`, "Times start on the hour or half hour") or that sits inside the checkout lead time (`400 SLOT_TOO_SOON`), or, for a 1:1, that starts more than 90 days ahead (`400 SLOT_TOO_FAR`); `ScheduleValidationService`'s own 5-second `BUFFER_MS` stays as the allocator's re-validation of a server-picked slot, which is a narrower, later check than the Zod edge's lead-time refusal.

**A request is priced at request, and checked against published hours only at the request door.** Three rules sit on `request-for-approval`, and the approval path reads them back.

1. _The price is agreed at request, and the length is the booked session's._ The request row is created with `Consultation.agreedPricePaise` (the plan price in paise). The checkout consultation handler stamps it the same way; the legacy webhook creator, which builds a booking for a payment that was captured with none, stamps the price the order was placed at (`Payment.originalAmountPaise`), not today's plan price. Every later price reader goes through `agreedConsultationPricePaise` (`lib/booking/sold-terms.ts`): the approval pay-link price (`calculateAmount` in `lib/payments/operations/approval-payment.ts`) and the free-request test `SETTLED_CONSULTATION` (`lib/booking/approve-request.ts`). The length is not stored. A request holds its time from creation, so the held session already records it, and the allocator's consultation config (`fetchEventData` in `lib/booking/allocation/event-data.ts`), the validate route, the allocate page, the requests inbox and the reschedule pickers read it through `bookedSessionMinutes` (`lib/appointments/occurrences.ts`: the live session, else the latest session row, and the plan's length only for a booking with no session row). A row whose price is null predates the column and reads the plan. For such a row the guarantee starts at the next plan edit, not at the request: if the plan was edited between the request and the day the column arrived, the price that gets frozen is the plan's price at that later edit, so an investigation of an old request must not assume the original price was kept. If the expert changes the plan's price while such a request is open, the plan edit route calls `freezeConsultationPrice` in the same transaction before the plan row changes. For example, Priya Anderson requests Hannah Anderson's ₹500 (50,000 paise) 60-minute 1:1, and Hannah then edits the plan to ₹2,000 and 30 minutes. On approval Priya's link is ₹500 plus 18 % GST (₹590), and the booking stays 60 minutes for every later move, because her held session is 60 minutes long.
2. _Published hours are checked once._ Inside its transaction the door calls `assertSlotsStillPublished` (`lib/booking/allocation/coverage.ts`) for the requested times. A time outside the expert's published hours is refused with 400 `OUTSIDE_AVAILABILITY`, which is the trial door's code and copy (`TRIAL_WINDOW_REFUSAL_COPY` in `lib/trials/slot-check.ts`).
3. _A held request keeps its time._ If the expert later shrinks their hours, the request still holds the time it asked for, for every approver. The manual allocator checks only new times against the published hours: `heldIntervalStartsOf` (`lib/booking/allocation/counts.ts`) lists what the booking already holds and `ScheduleValidationService` receives it as `heldSlotStarts`. "Use requested times" (`useRequestedSlots`) treats every requested time as held. So a host-organisation operator gets the same answer as the expert.

The paid approval on the detail PATCH routes (`app/api/bookings/consultations/[consultationId]/route.ts` and the subscription twin) flips only live sessions from tentative to confirmed: the `updateMany` carries `deletedAt: null`, so a tombstoned session is never revived. When the approval lock cannot be taken, both approval routes answer through `approvalLockRefusal` (`lib/booking/request-route-guards.ts`): a lock-service outage answers the typed 503 (`BookingLockUnavailableError`) and only contention with another approval answers 409.

**The pay-link persist is a compare-and-swap, on all three request kinds.** A freshly minted approval pay-link (consultation, subscription, or trial) is written onto the request with a conditional `updateMany` — the request must still be in its payable status (`APPROVED_PENDING_PAYMENT` for consultations/subscriptions, `AWAITING_PAYMENT` for trials) and must not already carry a link. A CAS that matches zero rows means the request moved between the mint and the write (the sweep cancelled it, it was paid, or a concurrent mint won); the freshly minted gateway order cannot be voided, so it is tombstoned instead — its PENDING `Payment` flips to `EXPIRED` with `expiresAt` set to now, through `lib/booking/pay-link-persist.ts`'s `reconcileOrphanedPayLink`. No sweep re-drives an `EXPIRED` payment, no checkout resumes it, and a late capture on it is refunded rather than honoured; the orphan mails nothing, because the request it was minted for is no longer the one the consultee is looking at.

**A lapsed subscription pay-link now expires on the same path as a consultation's (#1732, fixed 2026-09-19).** Before this fix, `cleanupAbandonedPayments` only matched appointments with a tentative occurrence — which a subscription's placeholder appointment has none of before allocation — and `cleanupExpiredApprovalPendingPayments` read consultations only, so a lapsed subscription pay-link was caught only by the 7-day `updatedAt` fallback in `expirePaymentPendingRequests`, with no consultee notice. Both cohorts now route through the shared `expireLapsedPayLink` helper (doctrine rule 5), so a subscription's pay-link lapses on the same 24-hour window a consultation's does, with the same `PAY_LINK_LAPSED_REASON` notice.

- **Webinars and Classes**: Always direct checkout. The consultant creates the event; consultees enroll directly.
- **Trials**: Neither. The learner picks the time at request and the expert is never asked; a paid trial is paid through its own branded trial checkout (see 5e).

### The `bookingSource` Field

The `bookingSource` field on Consultation and Subscription records is set to `"DIRECT_CHECKOUT"` when created through the checkout pipeline. This is used for analytics to track which bookings came from direct checkout vs the approval flow.

---

## 8. Status Transitions

### 8a. AppointmentStatus (Consultations and Subscriptions)

Used by `Consultation.status` and `Subscription.status`. This is the most complex status enum because it covers both approval and direct checkout paths. The enforcers are two maps keyed by target state in `lib/booking/transitions.ts`: `REQUEST_ALLOWED_FROM` for a consultation and `SUBSCRIPTION_ALLOWED_FROM` for a plan. The diagram below is the consultation. A plan uses only the subset listed after it.

```mermaid
stateDiagram-v2
    [*] --> PENDING: Created at checkout or request submission

    PENDING --> APPROVED: Consultation capture, or a plan's first cycle placed
    PENDING --> APPROVED_PENDING_PAYMENT: Consultation request approved, pay link sent
    PENDING --> REJECTED: Consultant declines the request
    PENDING --> EXPIRED: 48 hours unanswered (consultation) or a plan unplaced 48 hours after capture
    PENDING --> CANCELLED: Consultee cancels their request

    APPROVED_PENDING_PAYMENT --> APPROVED: Webhook confirms payment (consultation only)
    APPROVED_PENDING_PAYMENT --> PENDING: A reschedule is opened and the request re-enters the queue
    APPROVED_PENDING_PAYMENT --> REJECTED: Consultant declines before payment
    APPROVED_PENDING_PAYMENT --> EXPIRED: Pay link lapsed
    APPROVED_PENDING_PAYMENT --> CANCELLED: Consultant withdraws the approval

    APPROVED --> APPROVED_PENDING_PAYMENT: Approval of a request that has no settled payment
    APPROVED --> PENDING: A reschedule is opened and the booking re-enters the queue
    APPROVED --> EXPIRED: A paid plan the consultant never scheduled for 30 days (refunded)
    APPROVED --> COMPLETED: Auto-complete after every session ended + 1 hour
    APPROVED --> CANCELLED: Either party cancels

    COMPLETED --> APPROVED: Incident rebook reopens a voided consultation

    COMPLETED --> [*]
    REJECTED --> [*]
    EXPIRED --> [*]
    CANCELLED --> [*]
```

**What the diagram adds to the older picture.** Five edges were missing from earlier versions of this page, and each is legal in the code:

- `APPROVED_PENDING_PAYMENT` to `PENDING` and `APPROVED` to `PENDING`. The reschedule route (`app/api/appointments/[appointmentId]/reschedule/route.ts`) widens the guard with `fromIn` to the booking's current status so a reschedule re-enters the consultant's queue. A restore undoes it back to the recorded origin status (`lib/booking/reschedule-restore.ts`). `REQUEST_ALLOWED_FROM.PENDING` itself lists only `APPROVED_PENDING_PAYMENT`, so the reschedule edge from `APPROVED` is a caller's widening, not a map entry.
- `APPROVED` to `APPROVED_PENDING_PAYMENT`. `REQUEST_ALLOWED_FROM.APPROVED_PENDING_PAYMENT` lists `PENDING` and `APPROVED`. The consultation detail `PATCH` (`app/api/bookings/consultations/[consultationId]/route.ts`) uses that default when an approval finds no payment, so an approved row with no payment can go back to awaiting payment. The allocator's `approveByMoney` (`lib/booking/allocation/event-data.ts`) is narrower and takes the edge only from `PENDING` or `APPROVED_PENDING_PAYMENT`.
- `APPROVED_PENDING_PAYMENT` to `REJECTED`. The decline door can refuse an approval that is still unpaid.
- `APPROVED` to `EXPIRED`. Both maps allow it. The writer is the plan sweep: a paid plan that nobody scheduled for 30 days expires with a refund (`PENDING_EXPIRATION_DAYS` in `scripts/appointments/expire-stale-requests.ts`), and the sweep passes `fromIn: [APPROVED]` so it touches only that shape.
- `COMPLETED` to `APPROVED`, the incident rebook, below.

**A plan (subscription) uses fewer edges.** `SUBSCRIPTION_ALLOWED_FROM` allows `PENDING` to `APPROVED`, `REJECTED`, `CANCELLED` and `EXPIRED`, and `APPROVED` to `COMPLETED`, `CANCELLED` and `EXPIRED`. It allows nothing into `APPROVED_PENDING_PAYMENT`, because a plan is paid at checkout. A whole-plan reschedule re-enters `PENDING` the same way a consultation does, through `fromIn`.

**Enum values** (from `prisma/schema.prisma`): `PENDING`, `APPROVED`, `APPROVED_PENDING_PAYMENT`, `COMPLETED`, `REJECTED`, `CANCELLED`, `EXPIRED`. Neither a consultation nor a plan has a `SCHEDULED` status: a confirmed booking is `APPROVED` until it completes.

**Important nuance for subscriptions**: a plan is paid at checkout and stays `PENDING` after the capture; the capture moves no plan status. The move to `APPROVED` happens when the consultant places the first cycle (`allocate()`).

**The incident rebook.** When a declared platform incident voided the only session of a booking that then auto-completed, `reopenBooking` (`lib/booking/incident-rebook.ts`) moves a `COMPLETED` consultation back to `APPROVED` with `fromIn: ["COMPLETED"]`, so the rebooked session completes and cancels like any other. The shared map does not allow it, which is why the edge is stated in the caller and drawn here.

### 8b. TrialStatus

Used by `Trial.status`.

```mermaid
stateDiagram-v2
    [*] --> SCHEDULED: Free trial requested at a picked time
    [*] --> AWAITING_PAYMENT: Paid trial requested at a picked time

    AWAITING_PAYMENT --> SCHEDULED: Capture webhook confirms payment
    AWAITING_PAYMENT --> CANCELLED: Cancelled, or the pay window closed unpaid

    SCHEDULED --> COMPLETED: Auto-complete after the session ended + 1 hour (sets completedAt)
    SCHEDULED --> CANCELLED: Either party cancels before the session

    COMPLETED --> CONVERTED: Consultee purchases subscription from same consultant
    COMPLETED --> SCHEDULED: Incident rebook reopens a trial whose only session was voided

    CONVERTED --> [*]
    COMPLETED --> [*]
    CANCELLED --> [*]
```

**Enum values**: `AWAITING_PAYMENT`, `SCHEDULED`, `COMPLETED`, `CONVERTED`, `CANCELLED`.

The map is `TRIAL_ALLOWED_FROM` in `lib/booking/transitions.ts`. The `COMPLETED` to `SCHEDULED` edge is not in it: `reopenBooking` (`lib/booking/incident-rebook.ts`) passes `fromIn: ["COMPLETED"]` and clears `completedAt`, so a trial whose session a declared platform incident voided can be rebooked and complete again. For a paid trial it also clears the earnings hold that the first completion started, so the rebooked session starts it again.

**Important**: `COMPLETED` to `CONVERTED` is not triggered by the cron job. It happens inside `handleSubscriptionCheckout()` when the system finds a completed trial from the same consultee for the same consultant and links it to the new subscription.

### 8c. ScheduledEventStatus

Used by `Webinar.status` and `Class.status`: one enum, one transition map.

```mermaid
stateDiagram-v2
    [*] --> DRAFT: Consultant saves a draft
    [*] --> SCHEDULED: Consultant creates and publishes the event
    DRAFT --> SCHEDULED: Consultant publishes
    DRAFT --> CANCELLED: Consultant cancels a draft with placed sessions

    SCHEDULED --> COMPLETED: Auto-complete after every session ended + 1 hour
    SCHEDULED --> CANCELLED: Consultant cancels the event

    COMPLETED --> [*]
    CANCELLED --> [*]
```

**Enum values**: `DRAFT`, `SCHEDULED`, `COMPLETED`, `CANCELLED`. A published event stays `SCHEDULED` while its sessions run.

**Note**: The webhook handler for webinars and classes sets status to `SCHEDULED` when confirming a participant's enrollment. This is idempotent -- setting SCHEDULED on an already-SCHEDULED event is a no-op.

### 8d. PaymentStatus

Used by `Payment.paymentStatus`. A payment is not terminal after `EXPIRED` or `FAILED`: a capture can still arrive for a payment whose hold was already released, and a buyer can re-buy. The glossary draws the same machine with its enum block ([money status reference](../finance/00-overview/02-glossary-and-status-reference.md#21-paymentstatus)).

```mermaid
stateDiagram-v2
    [*] --> PENDING: Checkout commits the row with its hold deadline
    [*] --> SUCCEEDED: Wallet, invoice, licence, free and mock rails

    PENDING --> SUCCEEDED: Capture confirmed by handlePaymentSuccess
    PENDING --> EXPIRED: Hold lapses (abandoned-payments sweep) or the buyer cancels
    PENDING --> FAILED: payment.failed arrives after the hold has lapsed

    EXPIRED --> SUCCEEDED: Late capture, stamped for automatic refund
    FAILED --> SUCCEEDED: Late capture, stamped for automatic refund
    EXPIRED --> PENDING: Pay link re-minted, or a webinar/class seat re-bought
    FAILED --> PENDING: A webinar/class seat re-bought

    SUCCEEDED --> [*]

    note right of SUCCEEDED: A second webhook returns null; a later payment.failed is ignored
```

**How long the hold is.** `Payment.expiresAt` is set at checkout. A 1:1 consultation or plan checkout holds for 30 minutes (`DIRECT_CHECKOUT_HOLD_MS`). A webinar or class seat holds for 15 minutes: a 12-minute gateway window plus a 3-minute capture grace (`SEAT_CHECKOUT_HOLD_MS`). An approved request's pay link holds for up to 24 hours but never past 15 minutes before the first session (`payWindowEnd`). All three are in `lib/payments/constants.ts` and `lib/payments/operations/approval-payment.ts`.

**Important guards**, each a compare-and-set `updateMany` with the expected prior status in its `WHERE` (inline in `lib/payments/webhooks/handlers.ts`, `lib/payments/checkout/commit/payment-row.ts` and `lib/payments/checkout/order-reuse.ts`):

- A capture on a `PENDING` payment moves it to `SUCCEEDED` only if it is still `PENDING`. A second webhook finds `SUCCEEDED` and returns `null`.
- `payment.failed` marks the payment `FAILED` only when the hold deadline has lapsed. Inside the hold it only logs, because the buyer may retry on the same order. A late failure never overrides `SUCCEEDED` or `EXPIRED`.
- A capture that finds the payment `EXPIRED` or `FAILED` stamps it `SUCCEEDED` with a description saying the booking was not confirmed, parks the capture and refunds it in full (the `captured_after_release` outcome). The booking is never revived.
- A re-bought seat or a re-minted pay link rewrites the old row back to `PENDING` with a new order, and only from `EXPIRED` or `FAILED`.

### 8e. AppointmentOccurrence.isTentative

This field only governs consultation, subscription, and trial occurrences, the exclusive event types where one occurrence is one buyer's held call. Webinar and class checkouts never create a tentative occurrence; the consultant's occurrence is confirmed at scheduling time, and a pending seat is instead expressed as an `AppointmentParticipant.status` of `HELD`, promoted to `CONFIRMED` by the webhook. For the exclusive types, `isTentative` is a boolean field, not an enum, but it follows a clear lifecycle:

```mermaid
stateDiagram-v2
    [*] --> tentative_true: Created during checkout (real payment)
    [*] --> tentative_false: Created during checkout (mock/free) or by consultant

    tentative_true --> tentative_false: Webhook confirms payment inside the hold
    tentative_true --> tentative_false: Capture after the deadline but before release, if no one took the slot
    tentative_true --> released: Hold lapses and the abandoned-payments sweep releases it
    tentative_true --> released: Payment failure handler, or the buyer releases it
    tentative_true --> released: Backstop sweep, 24 hours since the last write with no payment, unless excluded

    tentative_false --> [*]: Slot is confirmed and permanent

    note right of released: The occurrence becomes CANCELLED with deletedAt set. The row survives as a tombstone.
```

**How long a hold lasts.** The slot stops counting as occupied when the payment's own deadline passes, which is 30 minutes after checkout for a 1:1 or a plan, and up to 24 hours for an approved request's pay link. The sweeps only tidy the row afterwards. The 24 hours in the diagram is the age threshold of the backstop sweep `cleanup-tentative-occurrences` (`TENTATIVE_EXPIRATION_HOURS`), which measures from the row's last write and exists for holds the faster path missed. The earlier claim that the whole hold is 24 hours, or that it is "typically 30 min" for every type, mixed these three clocks up.

**What a released hold becomes.** Nothing is deleted. The occurrence moves to `CANCELLED` through `transitionOccurrenceCompletion` and gets `deletedAt` set, the `HELD` seats move to `CANCELLED`, and for a request that never had a confirmed slot the wrapper `Appointment` is tombstoned with `deletedAt` too. A `Payment` row points at the appointment, so the row must survive: the database refuses to delete an appointment a payment references. The full sequence, with the late-capture case, is in [the tentative hold sequence](./13-cron-jobs-and-background-tasks.md#the-tentative-hold-and-its-expiry-sweep).

---

## 9. Edge Cases and Failure Modes

This section covers what happens when things go wrong. Understanding these scenarios is essential for debugging production issues.

### 9a. Payment Fails After Tentative Slot Created

**Scenario**: The checkout handler created a tentative AppointmentOccurrence (consultation, subscription, or trial), but the payment fails (card declined, insufficient funds, etc.). Webinar and class checkouts hold the seat as an `AppointmentParticipant` row instead, so this scenario is specific to the exclusive event types.

**What happens**:

1. The payment gateway sends a `payment.failed` webhook
2. `handlePaymentFailure()` finds the payment record
3. Idempotency check: if already FAILED, skip. If already SUCCEEDED, skip (late failure guard).
4. Marks payment as `FAILED` by CAS, and in the same transaction gives back what checkout consumed: the referral credits, the discount-code use and the organisation's metered engagement (`reverseCreditsForPayment`, `returnDiscountUse`, `reverseBookingUtilization`)
5. Calls `cleanupFailedPaymentAppointment()`, which cancels the tentative slots with a tombstone (`CANCELLED` with `deletedAt` set)
6. Sends failure notification to consultee

**Safety net**: Even if the failure webhook is missed, the `cleanup-tentative-occurrences` sweep runs every 15 minutes on the ticker and cancels, with a tombstone, tentative slots with no successful payment 24 hours after their last write (`TENTATIVE_EXPIRATION_HOURS = 24`), unless one of [its exclusions](./13-cron-jobs-and-background-tasks.md#b-cleanup-tentative-slots) applies.

**Source**: `handlePaymentFailure()` at `lib/payments/webhooks/handlers.ts`.

**Every unpaid exit gives back the same things.** A payment that ends without being paid (the buyer's cancel, a superseded open order, the abandoned-payments sweep, a payment failure, the payment-status reconcile, or an expert declining a request) returns the credits, the code use and the engagement together with the hold. An approved request that lapses or is withdrawn before it is paid (`lapseApprovedRequest`) returns all three through `expirePendingPaymentsInTx`, and an approval that re-mints a checkout order returns the credit and the code use that order held at once and drops the code from it, because the new order charges the full price (`docs/decisions/2026-11-20-unpaid-approval-orders-return-what-checkout-consumed.md`). A decline of a direct-checkout request goes through `releaseDeclinedRequestHold` (`lib/booking/request-route-guards.ts`), which now calls `expirePendingPaymentsInTx` (`lib/booking/pending-payment-expiry.ts`) instead of flipping the payment itself. Before that, declining a request whose hold had already lapsed lost the buyer's referral credits and the discount-code use. A capture that lands on the declined request's expired payment is parked and refunded, as for any expired payment. Example: Charlotte Brown reserves a Wed 18 Nov 2026 14:00 IST consultation with ₹200.00 (20,000 paise) of referral credit applied, and does not pay. The expert declines at 15:00 IST on 19 Nov, after the hold lapsed; the ₹200.00 is back in her credit balance.

**"Request again" closes the old order first.** A booking whose pay window has closed while its order is still `PENDING` can still be confirmed by a late capture, so "Book again" on the learner's booking page does not simply link to the expert. The shared control (`RequestAgainButton`) decides at the click, from the caller's own payment rows, whether an order is still `PENDING` past its window. If one is, it warns "Your earlier payment link will be closed, and a payment that reaches it after this is refunded automatically. If it was already paid, that booking is kept and no new request starts." and calls `POST /api/bookings/[bookingId]/request-again`. `closeOrderForRequestAgain` (`lib/booking/request-again.ts`) reads ownership before the lock, so a stranger gets `404` whether or not the booking is locked. Under the appointment lock it first asks the gateway about each order, as the abandoned-payment sweep does: a payment the gateway already holds answers `409 PAYMENT_IN_PROGRESS` and leaves the order `PENDING` for payment reconciliation to confirm or refund, and an unanswered ask answers `503 GATEWAY_UNCHECKED`. Then, in one Serializable transaction, it expires the caller's own `PENDING` orders through `expirePendingPaymentsInTx`, which returns their credit, code use and engagement. It then ends the booking through its own sweep's writer: `lapseApprovedRequest` (reason `REQUESTED_AGAIN`, so `EXPIRED`) for an approved request, the abandoned-payment pass's shape for a pay-first hold (`PENDING` with `DIRECT_CHECKOUT` only), `CANCELLED` for a paid trial with its released time announced to anyone waiting on it, and the caller's `HELD` seat for a webinar or class. A booking with an open move answers `409 NOT_CLOSABLE` and nothing moves. A capture that committed first makes the booking's compare-and-swap miss, the whole transaction rolls back, and the route answers `409 ALREADY_PAID` with nothing closed, so the page stays on the confirmed booking. After the commit each closed order is read from the gateway once more, and a capture that landed in between goes through `handlePaymentSuccess` and is refunded. Only `{ closed }` lets the control open the expert's page; a later capture on the `EXPIRED` order is refunded. See `docs/decisions/2026-11-20-request-again-closes-the-old-order.md`.

### 9b. Webinar Fills Up During Checkout

**Scenario**: Two users start checkout for the last webinar spot simultaneously.

**What happens**:

1. User A's checkout handler runs, checks capacity (say 9/10), seats an AppointmentParticipant row with status HELD (now 10/10)
2. User B's checkout handler runs, checks capacity (10/10), gets "Webinar is full" error
3. User A's payment may or may not succeed -- but the seat was reserved as HELD

The reason this works is that HELD seats ARE counted in capacity checks. The `countWebinarParticipants()` function counts every live AppointmentParticipant row on the shared appointment, including HELD ones, not just CONFIRMED ones. Additionally, a distributed lock is acquired during checkout to serialize concurrent requests.

If User A's payment fails, the abandoned-checkout cleanup removes their participant row and the seat is free again.

### 9c. Duplicate Checkout Attempt

**Scenario**: A user clicks "Pay" twice rapidly, or refreshes the checkout page.

**What happens by event type**:

- **Consultation**: The `validateSlotAvailability()` check will detect the tentative slot from the first attempt and block the second.
- **Subscription**: The duplicate subscription check queries for overlapping date ranges with the same plan and consultee. Throws "You already have a pending or active subscription."
- **Webinar**: The `isAlreadyRegistered` check finds the user's existing AppointmentParticipant row. Throws "You are already registered for this webinar."
- **Class**: The `isUserEnrolled()` check finds the user's existing AppointmentParticipant row on the class wrapper. Throws "You are already enrolled in this class."

### 9d. Webhook Arrives Twice (Idempotency)

**Scenario**: The payment gateway sends the same webhook twice (common with retries).

**What happens**:

1. First webhook: processes normally through Phase 1 and Phase 2
2. Second webhook: `handlePaymentSuccess` finds `payment.paymentStatus === SUCCEEDED`
3. Returns `null` immediately, skipping all processing
4. Phase 2 is also skipped because `txResult` is null

This is safe because:

- No duplicate earnings records
- No duplicate notifications
- No duplicate status transitions
- The function returns cleanly without errors

### 9e. Metadata Validation Fails in Webhook

**Scenario**: The payment webhook arrives, but the metadata is malformed or missing required fields (e.g., `appointmentType` is missing).

**What happens**:

1. `validateWebhookMetadata()` (Zod schema) throws a validation error
2. The payment is marked as `SUCCEEDED` (the charge went through -- the money was taken)
3. The description is set to `REQUIRES_MANUAL_RECOVERY: Metadata validation failed: ...`
4. One `PAYMENT` `SystemEvent` (severity `ERROR`, `correlationId` `parked-capture:<paymentId>`) is written in the same transaction as the stamp, only by the delivery whose stamp won, so a redelivery writes none
5. A `P1 CRITICAL_PAYMENT_WITHOUT_APPOINTMENT` structured log is emitted (`CRITICAL_PAYMENT_BOOKING_UNCONFIRMED` when the payment already has a booking, which a TRIAL booking with no trial row reaches)
6. The function returns `null`, skipping all appointment confirmation

The payment is listed on the Backlog tab of the back office's System health page ("Captures parked for manual recovery") until a refund is owed, pending or paid on it, or a dispute is open or lost. The orphaned-payment alert does not raise it: its cohort excludes the marker.

This is the worst-case scenario in the payment system. The user has been charged, but no appointment was created or confirmed. An admin must manually create the appointment or issue a full refund.

The reason the system marks the payment as SUCCEEDED (not FAILED) is truthfulness: the payment DID succeed at the gateway level. Marking it as FAILED would be a lie and could cause the gateway's reconciliation to disagree with the database.

### 9f. Class Session Added After Enrollment

**Scenario**: A consultant wants to add a new session to a class after users have already enrolled.

**What happens**: Checkout refuses to seat a new enrollee until every session the plan promises (`classPlan.totalSessions`) already exists as an occurrence on the wrapper, so a class does not normally reach "enrolled" and "partially scheduled" at the same time. If a consultant adds an occurrence to an already-enrolled class's wrapper regardless, every existing AppointmentParticipant row picks it up immediately, because the roster is scoped to the Appointment, not to an individual occurrence -- there is no separate "sync enrollment" step required or possible.

### 9g. Late Failure Webhook After Success

**Scenario**: A success webhook arrives and is processed, then a late failure webhook arrives for the same payment.

**What happens**: The failure handler checks `if (payment.paymentStatus === PaymentStatus.SUCCEEDED)` and skips processing entirely. The log says: "Payment already SUCCEEDED. Ignoring late failure webhook." This guard prevents a catastrophic scenario where a confirmed booking is erroneously rolled back.

**Source**: `handlePaymentFailure()` at `lib/payments/webhooks/handlers.ts`, the M7 FIX guard.

---

## 10. Notification Triggers

Notifications are sent via Novu workflows. All workflow IDs are defined in `lib/novu/workflows.ts`. Trigger functions are in `lib/novu/service.ts`.

### Payment and Booking Notifications

| Lifecycle Event         | Novu Workflow ID          | Recipients             | Trigger Point                                             | Source              |
| ----------------------- | ------------------------- | ---------------------- | --------------------------------------------------------- | ------------------- |
| Payment succeeds        | `payment-success`         | Consultee              | Webhook handler Phase 2 (`handlePaymentSuccess`)          | `handlers.ts` L452  |
| Payment fails           | `payment-failed`          | Consultee              | `handlePaymentFailure()`                                  | `handlers.ts` L573  |
| Appointment booked      | `appointment-booked`      | Consultee + Consultant | Webhook handler Phase 2, post-payment                     | `handlers.ts` L467  |
| Appointment cancelled   | `appointment-cancelled`   | Consultee + Consultant | Cancellation API route                                    | Cancellation routes |
| Appointment rescheduled | `appointment-rescheduled` | Consultee + Consultant | Reschedule API route                                      | Reschedule routes   |
| Appointment completed   | `appointment-completed`   | Consultee + Consultant | Auto-complete cron (planned)                              | Cron scripts        |
| Appointment reminder    | `appointment-reminder`    | Consultee + Consultant | Scheduled reminder cron (24h, 1h, 15m; paid seats only)   | Reminder scripts    |
| Host is live            | `session-host-live`       | Paid seats             | Host's first successful call join (lobby ping)            | `host-live.ts`      |
| New booking request     | `new-booking-request`     | Consultant             | Request submission API / Webhook Phase 2 for subscription | Request API routes  |

### Trial Notifications

| Lifecycle Event | Novu Workflow ID          | Recipients             | Trigger Point             | Source                          |
| --------------- | ------------------------- | ---------------------- | ------------------------- | ------------------------------- |
| Trial scheduled | `trial-session-scheduled` | Consultee + Consultant | A free trial is requested | `POST /api/trials`              |
| Trial completed | `trial-session-completed` | Consultee + Consultant | Auto-complete cron        | `auto-complete-appointments.ts` |
| Trial cancelled | `trial-session-cancelled` | Consultee + Consultant | Cancellation API          | Cancellation routes             |

### Subscription Notifications

| Lifecycle Event         | Novu Workflow ID         | Recipients             | Trigger Point                                                                  | Source                                                                                   |
| ----------------------- | ------------------------ | ---------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Subscription started    | `subscription-started`   | Consultee              | The plan's first approval (allocator or detail approve), in its transaction    | `lib/booking/subscription-started.ts`                                                    |
| Subscription cancelled  | `subscription-cancelled` | Consultee + Consultant | Cancellation API                                                               | Cancellation routes                                                                      |
| Subscription cycle done | `subscription-renewed`   | Consultee              | The outcome sweep's verdict leaves nothing scheduled and a next batch bookable | `lib/booking/subscription-cycle.ts` from the outcome sweep's verdict, in its transaction |

The cycle notice (bell and `SUBSCRIPTION_RENEWED` email) goes once per plan week, claimed in the verdict's transaction under `sub:<subscriptionId>:cycle:<week>`. No cycle notice is sent when the allocate page would place nothing now (`placeableNow` is zero: the plan's scheduling window has ended, or a released session still waits for its new time); after a window's end the plan-end settlement's refund notice follows. The week is the one the plan's last decided session sits in, voided sessions included. The ops outcome door runs the same settle in its transaction whenever staff move a plan session, in either direction: ruled delivered, voided, or a void undone. So a void that leaves a session owed and none scheduled tells the learner, and a week that already claimed its notice (by the parking verdict, or by the void that is now undone) sends nothing more. A released session needs no notice when it is placed again: it is then scheduled, and its own verdict settles the cycle. Example: Asha's four sessions are all delivered and her plan's window is still open. Staff void session 4 for an outage, and she is told once that a session can be scheduled. If staff undo the void the next day, she hears nothing more.

### Financial Notifications

| Lifecycle Event  | Novu Workflow ID   | Recipients             | Trigger Point                                          | Source         |
| ---------------- | ------------------ | ---------------------- | ------------------------------------------------------ | -------------- |
| Refund processed | `refund-processed` | Consultee              | Refund API                                             | Refund routes  |
| Refund requested | `refund-requested` | Admin users            | Refund request API                                     | Refund routes  |
| Payout processed | `payout-processed` | Consultant             | Payout processing                                      | Payout scripts |
| Payout failed    | `payout-failed`    | Consultant             | Payout rejection / gateway FAILED or CANCELLED webhook | Payout service |
| Dispute created  | `dispute-created`  | Consultee + Consultant | Dispute creation API                                   | Dispute routes |
| Dispute resolved | `dispute-resolved` | Consultee + Consultant | Dispute resolution API                                 | Dispute routes |

### Other Notifications

| Lifecycle Event     | Novu Workflow ID      | Recipients             | Trigger Point    | Source           |
| ------------------- | --------------------- | ---------------------- | ---------------- | ---------------- |
| Recording available | `recording-available` | Consultee + Consultant | Recording upload | Recording routes |

**Important**: All Novu notifications in the webhook handler are sent as fire-and-forget (`void notifyPaymentSuccess(...)`) with try-catch wrappers. Notification failures are logged but never roll back the payment transaction. The reason for this design is that a failed push notification should never cause a successful payment to appear as failed.

Cross-reference: [Notifications: Workflows and API](../notifications/02-workflows-and-api.md)

---

## 11. System Automation

Background jobs run on the five-minute ticker, each at its own interval (`TARGET_EVERY_MINUTES` in `lib/cron/schedule.ts`), and are also exposed as API endpoints for manual triggering. These are the "janitors" of the booking system -- they clean up stale state and advance the lifecycle.

### Scheduled Jobs

| Action                         | Schedule         | What It Does                                                                                                                                                                                                                                                                                          | Criteria                                                                                                                                  | Source                                                  |
| ------------------------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **Auto-complete appointments** | Every 30 minutes | Marks events as COMPLETED when all sessions have ended                                                                                                                                                                                                                                                | All AppointmentOccurrence.endsAt < (now - 1 hour)                                                                                         | `scripts/appointments/auto-complete-appointments.ts`    |
| **Cleanup tentative slots**    | Every 15 minutes | Cancels `isTentative=true` slots with no successful payment, with a tombstone                                                                                                                                                                                                                         | Tentative slot last written (`updatedAt`) > 24 hours ago, payment not SUCCEEDED, no exclusion applies (`TENTATIVE_EXPIRATION_HOURS = 24`) | `scripts/appointments/cleanup-tentative-occurrences.ts` |
| **Expire stale requests**      | Every 15 minutes | Sets PENDING consultation requests to EXPIRED after 48 hours, expires an unpaid PENDING plan after 30 days and refunds a paid plan its expert never placed 48 hours after the capture, and sets an unpaid APPROVED_PENDING_PAYMENT consultation to EXPIRED after 7 days (a plan never awaits payment) | No activity within threshold                                                                                                              | `scripts/appointments/expire-stale-requests.ts`         |
| **Sync payment earnings**      | Periodic         | Safety net: finds payments with SUCCEEDED status but no earnings record, creates missing earnings                                                                                                                                                                                                     | Payment.status=SUCCEEDED AND no Earnings linked                                                                                           | `scripts/earnings/sync-payment-earnings.ts`             |

### Auto-Complete Details by Event Type

The auto-complete cron (`autoCompleteAppointments()`) runs five separate queries, one for each event type:

| Function                  | Finds                                                                        | Transition          | Extra Actions      |
| ------------------------- | ---------------------------------------------------------------------------- | ------------------- | ------------------ |
| `completeWebinars()`      | SCHEDULED webinars where every slot's endsAt < bufferTime                    | Status -> COMPLETED | None               |
| `completeClasses()`       | SCHEDULED classes where every appointment's every slot's endsAt < bufferTime | Status -> COMPLETED | None               |
| `completeConsultations()` | APPROVED consultations where every slot's endsAt < bufferTime                | status -> COMPLETED | None               |
| `completeSubscriptions()` | APPROVED subscriptions whose entitlement is used up                          | status -> COMPLETED | None               |
| `completeTrials()`        | SCHEDULED trials where every slot's endsAt < bufferTime                      | status -> COMPLETED | Sets `completedAt` |

**Buffer time**: 1 hour. The reason for the buffer is to give participants time for post-session activities (filling feedback forms, downloading materials) before the system considers the session complete. The `COMPLETION_BUFFER_HOURS` constant is defined at the top of the auto-complete script.

**Why APPROVED for consultations?** A consultation is `APPROVED` once paid, and an incident rebook returns a completed one to `APPROVED`. A consultation in `PENDING` or `APPROVED_PENDING_PAYMENT` is not completed, because its session was never confirmed.

### Automation Timeline

```mermaid
gantt
    title Life of a Booking - Automation Timeline
    dateFormat X
    axisFormat %s

    section Checkout
    Tentative slot created           :a1, 0, 1
    Payment intent created           :a2, 0, 1

    section Payment Window
    Payment intent active (30 min)   :a3, 0, 30
    Payment intent expires           :milestone, 30, 30

    section Cleanup Windows
    Tentative slot exists (up to 24h) :a4, 0, 1440
    Cleanup cron removes tentative    :milestone, 1440, 1440

    section Stale Request Windows
    APPROVED_PENDING_PAYMENT (7d)     :a5, 0, 10080
    PENDING consultation (48h)        :a6, 0, 2880
    PENDING subscription (30d)        :a9, 0, 43200

    section Session
    Session takes place               :a7, 1440, 1500
    +1hr buffer                       :a8, 1500, 1560
    Auto-complete cron fires          :milestone, 1560, 1560
```

---

## 12. Timeline: Life of a Booking

This section provides a minute-by-minute and day-by-day view of what happens to a typical consultation booking from checkout to completion.

```
T+0 seconds     Consultee clicks "Pay" on checkout page
                 --> handleConsultationCheckout runs
                 --> Consultation created (PENDING)
                 --> Appointment created (CONSULTATION)
                 --> AppointmentOccurrence created (isTentative=true)
                 --> Payment intent created (PENDING)
                 --> clientSecret returned to frontend

T+10 seconds    Consultee enters card details, submits payment
                 --> Payment processed by gateway (client-side)

T+15 seconds    Gateway sends webhook to /api/webhooks/...
                 --> handlePaymentSuccess Phase 1 starts
                 --> Payment marked SUCCEEDED
                 --> Appointment found by payment.appointmentId
                 --> AppointmentOccurrence.isTentative set to false
                 --> Consultation status: PENDING -> APPROVED
                 --> Payment success email sent

T+16 seconds    handlePaymentSuccess Phase 2 starts
                 --> Earnings record created
                 --> Invoice created
                 --> Novu: payment-success to consultee
                 --> Novu: appointment-booked to consultee + consultant

T+30 minutes    (If payment had not completed) Payment intent expires at gateway
                 Gateway may send a payment_intent.expired webhook

T+24 hours      (If payment failed or was abandoned)
                 cleanup-tentative-occurrences cron deletes orphaned tentative slot

T+0 to T+weeks  Session takes place at scheduled time
                 (No database changes during the session itself)

T+session+1hr   auto-complete-appointments cron runs
                 --> Finds consultation with all slots ended > 1hr ago
                 --> Consultation status: APPROVED -> COMPLETED

T+48 hours      (If the request was never acted on)
                 expire-stale-requests cron sets PENDING -> EXPIRED and
                 releases the request-for-approval tentative slots
                 (PENDING_CONSULTATION_EXPIRATION_HOURS = 48; subscriptions
                 hold no slots at request time and keep a 30-day window)
```

---

## 13. Cross-References

| Topic                                                           | Document                                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Slot allocation architecture (services, data model, validation) | [01-architecture.md](./01-architecture.md)                                                             |
| Event type rules and validation logic                           | [02-event-types-and-validation.md](./02-event-types-and-validation.md)                                 |
| Slot math (30-min intervals, weekly distribution)               | [03-interval-math-and-calculations.md](./03-interval-math-and-calculations.md)                         |
| Allocation and validation API endpoints                         | [04-api-reference.md](./04-api-reference.md)                                                           |
| Troubleshooting and recent fixes                                | [05-troubleshooting-and-changelog.md](./05-troubleshooting-and-changelog.md)                           |
| Reschedule implementation                                       | [07-rescheduling-flow.md](./07-rescheduling-flow.md)                                                   |
| Payment system architecture                                     | [../finance/00-overview/01-money-map.md](../finance/00-overview/01-money-map.md)                       |
| Checkout flow details                                           | [../finance/10-money-in/01-checkout-and-pricing.md](../finance/10-money-in/01-checkout-and-pricing.md) |
| Webhook handling and status flows                               | [../finance/10-money-in/01-checkout-and-pricing.md](../finance/10-money-in/01-checkout-and-pricing.md) |
| Approval payments (pay-later)                                   | [../finance/10-money-in/05-approval-payments.md](../finance/10-money-in/05-approval-payments.md)       |
| Cancellation and rescheduling payments                          | [../finance/30-refunds-disputes/01-refunds.md](../finance/30-refunds-disputes/01-refunds.md)           |
| Payout processing                                               | [../finance/40-payouts/03-consultant-payouts.md](../finance/40-payouts/03-consultant-payouts.md)       |
| Notification system architecture                                | [../notifications/01-architecture.md](../notifications/01-architecture.md)                             |
| Notification workflows and API                                  | [../notifications/02-workflows-and-api.md](../notifications/02-workflows-and-api.md)                   |
| Database schema (enums, models)                                 | [../../prisma/schema.prisma](../../prisma/schema.prisma)                                               |

## Approval-path corrections (2026-08-14, #1169 PR 2)

Three behaviors of the approve flow changed together. First, the payment link is minted **after** the approval transaction commits, never inside it: a gateway round-trip inside the Serializable transaction pinned a pooled connection, could exceed the 30-second budget, and on rollback left a live payment link for an approval that never persisted. If minting fails, the request stays `APPROVED_PENDING_PAYMENT` with no link and the response says so with a 502; approving again re-mints, because while the gateway call itself failed no Payment row exists for the duplicate guard to find. That 502 is reserved for the mint itself. Once a link exists, a failure to write it to `pendingPaymentUrl` or to email it is reported to Sentry and the request still succeeds, because answering with a 502 there would invite a retry that mints a **second** live payment link for the same booking — since #1181 the duplicate guard inside `createApprovalPaymentIntent` does see approval payments (they carry the request-time `appointmentId`, so the guard's walk over appointment payments matches), and its answer to an already-minted PENDING payment is to **reuse** it — returning the same intent instead of minting a parallel order. Second, confirming a paid request's tentative slots excludes `RESCHEDULED` rows, which keep their original `startsAt` — flipping them re-confirmed exactly the time the consultee had asked to move away from. Third, a request that is paid but has no appointment row (its capture webhook has not landed) is **refused** with a 409 rather than papered over: the old fallback fabricated a confirmed slot at now+1h with no availability check, no lock, and no `consultantProfileId`, on the global client, so it even survived the transaction's rollback. The `reconcile-orphaned-confirmations` sweep (#830) settles that state, after which approval succeeds normally.

Approval links also now mint on RAZORPAY across all three request types (#1165), and org sponsorship survives the flow end-to-end (#1166): the request validates an ACTIVE membership of a `canSponsor` organization that is itself transactable (`ACTIVE` or `PENDING_VERIFICATION`, the same standing the checkout path demands), stamps `Appointment.organizationId` at creation, and the approval payment carries the org onto the `Payment` row and gateway metadata. Approval payments now also write the `CARD` funding leg that every `Payment` is required to carry; this was the one gateway path that created a payment with no leg at all, which mattered little while the rows were untagged and matters a great deal now that they carry an organization.

## 14. Every Cron That Can Touch a Booking

The timeline in section 12 shows the path a consultation is meant to take. This section adds every scheduled job that can also touch that same booking if the path breaks somewhere, verified against [`docs/jobs/01-cron-jobs-reference.md`](../jobs/01-cron-jobs-reference.md) and the `jobs/` entrypoints it inventories. None of the crons on the right is "the" path; they are the safety net under a path that is allowed to fail halfway, because a webhook can be lost, a serverless instance can die mid-request, and a consultant can simply not show up.

```
t=0        Book -> Appointment + AppointmentOccurrence isTentative=true (HOLD), Payment PENDING, Razorpay order
             never paid -> cleanup-tentative-occurrences (`38 */2 * * *`, every 2h) releases the held occurrence
                            cleanup-abandoned-payments (`6-59/15 * * * *`, ~15 min) expires the Payment, restores referral credits
t=1m       webhook payment.captured -> handlePaymentSuccess (one transaction): Payment SUCCEEDED,
             occurrence isTentative=false, ConsultantEarnings on hold, ledger posted
             after(): chat channel, invoice, email, Novu bell
             Lambda died after the money commit -> reconcile-orphaned-confirmations (`13-59/30 * * * *`, ~30 min)
                            re-runs the confirmation and, since #1356, ensures the chat channel too
             webhook failed or never arrived -> reconcile-payment-status (`18-59/30 * * * *`, ~30 min) asks Razorpay directly;
                            sweep-stuck-webhook-events (`4-59/10 * * * *`, ~10 min) re-drives a stored-but-unprocessed WebhookEvent
t=1d       Reschedule proposed -> the old occurrence is released in place: isTentative=true, completionStatus=RESCHEDULED
             (kept on the row, not deleted; re-confirmed if the proposal is accepted)
             proposal ignored -> expire-reschedule-proposals (`45 * * * *`, hourly) expires it and restores
                            the original slots and request status under the appointment lock (#1846)
t=call     Meeting on Stream -> reconcile-orphaned-sessions (`25,55 * * * *`, twice hourly) closes the Meeting record
                            against the Stream call state
             consultant never joined -> detect-consultant-no-shows (every 30 min): proposes the no-show
                            (UNVERIFIED + HOST_ABSENT); the window-close pass or ops Confirm cancels and fully
                            refunds through the owed-refund front door once it is confirmed
             nobody marked it done -> auto-complete-appointments (`7 * * * *`, hourly); the two jobs share one
                            attendance predicate (`lib/booking/attendance.ts`) so a booking in the no-show shape
                            is never completed out from under the detector
t+7d       release-earnings (`17 * * * *`, hourly) moves ConsultantEarnings/OrganizationEarnings past their hold window to READY
             create-payout-batch (Mondays from 20:00 UTC, Tuesday 01:30 IST) batches READY earnings into a ConsultantPayout
cancel     Refund row PENDING (reserves the amount) -> gateway -> refund.processed webhook
             gateway slow or the webhook is lost -> reconcile-pending-refunds (`11-59/15 * * * *`, ~15 min)
             earnings not yet clawed back -> cascade-refund-earnings (`1-59/15 * * * *`, ~15 min)
```

The Netlify scheduled ticker (`netlify/functions/cron-tick.mts`, every 5 minutes) drives the ten money-sensitive rows of this table — `sweep-stuck-webhook-events`, `cascade-refund-earnings`, `reconcile-refunds`, `abandoned-payments`, `reconcile-payment-status`, `reconcile-orphaned-confirmations`, `sweep-orphaned-topup-captures`, `drain-webhook-outbox`, `sync-payment-earnings` and `release-earnings` — as an HTTP twin under `/api/cleanup/*`, because GitHub Actions' own sub-hourly schedules deliver roughly once every hundred minutes rather than once a minute (ADR 22). Every other job in the table above still runs on its GitHub Actions schedule alone.

### Why sweeps go wrong

A sweep breaks in exactly one way in this codebase: it treats a row that is permanent as if it were merely not-yet-settled, and retries something that will never succeed. The fix each time has been a shared predicate that tells the sweep which case it is looking at, rather than a bigger retry budget. `lib/webhooks/event-log.ts` prefixes a webhook processing error with `"permanent:"` when the failure is a decode or validation error that a replay cannot fix, so `sweep-stuck-webhook-events` skips those rows instead of re-processing them forever. The refund reconciler does the same with a status rather than a string prefix: a Razorpay lookup that comes back `BAD_REQUEST_ERROR` / `input_validation_failed` means the gateway has no record of that refund id at all, so the row is moved to `FAILED` with a `failureReason` instead of being polled on every future tick. And `lib/appointments/occurrences.ts` exports `liveOccurrenceWhere` and `isDeadOccurrence` as the one Prisma-`where` definition of "this occurrence still represents a live hold" — `reconcile-orphaned-confirmations` filters on it so that a `RESCHEDULED` occurrence, which keeps `isTentative=true` on purpose, is never mistaken for an abandoned one and flipped back into the consultant's calendar.

## Times are rendered in the viewer's zone (2026-09-15)

Every absolute instant on the Appointments list (`components/appointments/AppointmentsShell.tsx`, its rows and the next-up hero) is formatted through `formatInViewerZone` from `lib/time/viewer-zone.ts` in one IANA zone that is resolved once per page: the signed-in user's saved `User.timezone`, else the appointment's scheduling zone where the caller has one, else UTC. The RSC page reads that zone from the session with `getViewerZone()` and passes it down as a prop, so the server render and the hydrating client format each time from the same value; date-fns's bare `format()` reads the runtime's local zone, and with Netlify in UTC and the browser in Asia/Kolkata the same instant produced two wall clocks and React hydration error #418 on both dashboards. A short zone label such as `IST` or `UTC` is appended only when the displayed zone is not the viewer's own, so a time shown in a fallback zone is never mistaken for theirs. Client-only surfaces that never server-render their times, such as the earnings table, take the same zone from the `useViewerZone()` hook. The pin is `__tests__/time/viewer-zone.vt.test.ts`, and the remaining bare `format()` sites are listed in `engineering-log-2026-09-15-viewer-timezone.md`.

## Walking away before paying: the abandon door (2026-09-28, #1846)

A buyer who has not paid for a booking leaves it through one door, `POST /api/bookings/[bookingId]/abandon`, where `bookingId` is the Appointment id that every booking surface already carries (#1527 decision 11). Before this door existed there were three exits with three different meanings: the cancel route handled only consultations and subscriptions, so a trial's Cancel on Home answered 403 (CE-01), the checkout-hold DELETE was keyed by payment rather than by booking, and the trial DELETE also refunded. The route only authenticates, applies the same rate limit as cancel, and answers; the dispatch lives in `lib/booking/abandon.ts`, and the Home widget's approval-pending Cancel (`PendingPaymentsWidget.tsx`) now calls it.

The door resolves the booking first and proves the caller is its buyer, and it answers `NOT_FOUND` for both a missing booking and someone else's, so it cannot be used to probe other people's bookings. It then takes the appointment lock before opening one Serializable transaction, which is the same lock order the cancel route and every other lifecycle writer use. The outcome depends on the kind of booking, as the following table shows.

| Kind                         | What the door does                                                                                                                                                                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Consultation or subscription | The request moves from `PENDING` or `APPROVED_PENDING_PAYMENT` to `CANCELLED` through its CAS helper, anyone waiting on the held times is told they are free, the live slots are cancelled and tombstoned, the participants are released, and any open reschedule proposal is declined through `declineOpenReschedules`. |
| Trial                        | The trial moves from `PENDING` or `AWAITING_PAYMENT` to `CANCELLED`, its pay link and due date are cleared, and its held session is tombstoned through `softCancelTrialAppointmentInTx`.                                                                                                                                 |
| Webinar or class             | Only the caller's own `HELD` consultee seat is released, and the event itself stays live for everyone else.                                                                                                                                                                                                              |

In every arm the caller's `PENDING` payment on that appointment moves to `EXPIRED` by compare-and-swap, so a capture that is racing the door keeps its `SUCCEEDED`. Each payment the door expires gives back the referral credits spent at checkout and the organisation engagement that checkout debited, and both give-backs are idempotent. The gateway order is cancelled only after the transaction commits and on a best-effort basis, so a gateway that refuses the cancel never un-abandons the booking, and a capture that still lands is refunded by the webhook's capture-after-release path.

The buyer decided, so the outcome is `CANCELLED`; the `paymentDueAt` sweep remains the backstop and ends in `EXPIRED` because nobody acted (doctrine rule 5). A booking whose payment has already been captured is refused with `ALREADY_PAID` (409), because money has moved and the policy-quoted cancel owns it. That refusal is not only a pre-check: the money predicate rides every CAS WHERE in the door, so a capture that commits between the read and the write makes the CAS match zero rows, and the answer becomes `ALREADY_PAID` instead of a cancelled paid booking. A booking that has already moved on, such as one that is confirmed, cancelled or expired, is refused with `NOT_ABANDONABLE` (409). Home's gateway-pending rows still use the payment-keyed `DELETE /api/checkout/pending/[paymentId]`; only approval-pending rows go through the door.

## An expired reschedule proposal restores the booking (2026-09-28, #1846)

When nobody answers a reschedule proposal, the booking now goes back to exactly what it was (#1527 decision 9). Before #1846 the expiry sweep left the released slots released, so a confirmed session disappeared because a consultant did not click. The restore now lives in `lib/booking/reschedule-restore.ts`, and the initiator's withdrawal and the expiry sweep share it. A decline is the one ending that keeps the slots released, because someone did decide: the consultee still wants to move, and the booking belongs in the consultant's allocate queue.

The sweep in `scripts/appointments/expire-reschedule-proposals.ts` expires each lapsed proposal under the appointment lock, and it moves the proposal to `EXPIRED` and restores the booking in the same transaction. The restore flips the released `RESCHEDULED` slots back to `SCHEDULED` with `isTentative: false`, and it returns a parent request that the reschedule flipped to `PENDING` to the status it held before, which it reads from the history row the reschedule route wrote when it opened the proposal. Restoring is cheap because a reschedule never rewrites `startsAt`, so the released rows still carry their original times.

If the consultant's original time was booked while the proposal was open, flipping the slots back meets the `occurrence_no_confirmed_overlap` constraint, and the whole transaction rolls back. The sweep reports the miss to Sentry, expires the proposal on its own, and leaves the slots released for the consultant to re-place, which is the pre-#1846 behaviour. It counts each such row in the job result as `proposalsExpiredUnrestored`, and `proposalsExpired` includes those rows too. A withdrawal that meets the same constraint answers 409 `ORIGINAL_TIME_TAKEN` instead of a raw 500, and the proposal stays open.

When a restore brings at least one slot back, the sweep tells both parties that their original time stands. It sends the `EXPIRED` outcome on the existing `appointment-rescheduled` Novu family and the matching email through `notifyRescheduleRestored` in `lib/booking/reschedule-outcome-notice.ts`, which the withdraw notice also uses. The notice runs after the transaction commits, it awaits both triggers, and it never throws, so a notification failure cannot undo the expiry or abort the sweep.

## Deprecated & Superseded Approaches

- **A pending request priced and sized from the live plan.** Approval read the plan's current price and a live pay link was re-minted when the plan changed. Superseded by `Consultation.agreedPricePaise` and the booked session's length.
- **Published hours re-checked at approval, and the request door unchecked.** Superseded by one check at the request door (400 `OUTSIDE_AVAILABILITY`) and a held request keeping its time for every approver.
- **Every approval-lock failure answered 409.** A lock-service outage now answers the typed 503.
- **Seven status words, and a parked session counted as held.** A stored `COMPLETED` booking read Completed whatever its sessions said, and a session parked for ops counted as held. Superseded by the eighth word, "Waiting on a decision", and auto-complete's per-write `AWAITING_HUMAN` guard.
