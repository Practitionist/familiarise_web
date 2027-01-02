---
title: Where organisation identity is stored
type: reference
band: 40-compliance-and-data
audience: engineers adding a feature that an organisation may see, pay for or filter by
status: live
last-reviewed: 2026-12-24
---

# Where organisation identity is stored

Which rows carry an organisation's id, and which parts of the platform deliberately do not? Check here before adding a feature that an organisation may see, pay for or filter by. Who may read it is a second question, answered by [roles and permissions](../00-foundations/04-roles-and-permissions.md#what-an-organisation-may-reach).

A **tag** is an organisation id stored on a row. The **rail** is how a booking was paid: the member's own card (`PERSONAL`), or the organisation's wallet, invoice or licence.

## 1. The four booking rows

Look for which tag means "this organisation paid" and which means "this organisation delivers".

```mermaid
erDiagram
  accTitle: Organisation columns on the booking rows
  accDescr: An organisation can be the payer or the host of a payment, and can be tagged on an appointment, a meeting and a recording. An appointment has payments and, through its occurrences, meetings, and a meeting has recordings.
  Organization |o--o{ Payment : "organizationId (payer)"
  Organization |o--o{ Payment : "hostOrganizationId"
  Organization |o--o{ Appointment : "organizationId"
  Organization |o--o{ Meeting : "organizationId"
  Organization |o--o{ Recording : "organizationId"
  Appointment ||--o{ Payment : "paid by"
  Appointment ||--o{ Meeting : "through occurrences"
  Meeting ||--o{ Recording : "records"
```

| Column                                               | What it holds                                                                                                                                                      | Written by                                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `Payment.organizationId`                             | The organisation the buyer booked under, on any rail, the card rail included                                                                                       | `writeCheckoutPayment()`                                                           |
| `Payment.hostOrganizationId`                         | The hosting organisation that delivers: the expert's active membership in the plan's owner, else their oldest hosting one. Always empty without `ENABLE_HOST_ORGS` | `writeCheckoutPayment()`                                                           |
| `Appointment.organizationId`, a 1:1 sold at checkout | The payer, only when the organisation's money funds it. A card-paid booking stays empty, so it stays in the member's personal dashboard                            | the consultation and mentorship checkout handlers                                  |
| `Appointment.organizationId`, a webinar or class     | The organisation that owns the plan, never a buyer's. One appointment seats several buyers                                                                         | the webinar and class writers                                                      |
| `Meeting.organizationId`                             | The plan's owner first, else the appointment's tag                                                                                                                 | `resolveAppointmentOrgId()` (`lib/meetings/call-provisioning.ts`) at room creation |
| `Recording.organizationId`                           | A copy of the appointment's tag, never the plan's                                                                                                                  | the Stream recording handlers and the upload path                                  |

A seat in a group event names its own payer on `AppointmentParticipant.organizationId` (`seatPayerOrganizationId`). A trial tags `Trial`, its participants and its history, and leaves its `Appointment` empty.

`Payment` refuses the deletion of an organisation it names. `Appointment`, `Meeting` and `Recording` clear their tag instead.

**`Meeting` and `Recording` use different rules, so they can disagree.** A licence-funded session on a hosting organisation's plan tags the meeting to the host and the recording to the sponsor. The organisation's call list reads the meeting's tag. Per-organisation recording retention (`Organization.streamRecordingRetentionDays`) reads both the recording's tag and the plan's owner, and the shorter limit counts ([recording storage](../../stream/30-recordings/02-storage-and-retention.md)).

### Worked example

Priya Anderson is a learner at Wipro, which sponsors on a licence. Hannah Anderson is an expert on a plan that LearnPro Academy owns and hosts, and host organisations are on. On 18 January 2027 at 10:00 IST Priya books a one-hour session on her licensed seat.

| Row         | `organizationId` | `hostOrganizationId` |
| ----------- | ---------------- | -------------------- |
| Payment     | Wipro            | LearnPro Academy     |
| Appointment | Wipro            | no such column       |
| Meeting     | LearnPro Academy | no such column       |
| Recording   | Wipro            | no such column       |

If Wipro's billing account were on `PERSONAL` funding, Priya would pay ₹1,180.00 (118,000 paise) on her own card. The payment would still say Wipro, and the appointment and recording would be empty.

## 2. A tag is not ownership

A tag alone gives an organisation nothing. `orgOwnedAppointmentWhere()` (`lib/api/scope/list-appointments.ts`) is the one predicate for "this organisation's booking", and its appointment, document and recording reads use it.

```mermaid
flowchart TD
  accTitle: When a booking belongs to an organisation
  accDescr: A booking belongs to an organisation when it is delivered on a plan the organisation owns, or when it is tagged to the organisation and is either unpaid or paid from the organisation's money.
  B["A booking"] --> H{"On a plan the<br/>organisation owns?"}
  H -->|yes| Y["The organisation's"]
  H -->|no| T{"Appointment tagged<br/>to it?"}
  T -->|no| N["Not the organisation's"]
  T -->|yes| P{"Unpaid, or a wallet, invoice<br/>or licence leg of its money?"}
  P -->|yes| Y
  P -->|no| N
```

The organisation must also be readable: `PENDING_VERIFICATION`, `ACTIVE` or `SUSPENDED` (`ORG_SCOPE_READABLE_STATUSES`). A member's personal view shows untagged appointments and their own trials.

Acting on a booking is narrower. Cancel, reschedule and allocate ask whether the organisation's money paid (`isOrgFundedByOrg`, `lib/booking/org-actor.ts`), see [org-funded checkout](../../booking/17-org-funded-checkout.md).

## 3. Other places the id appears

| Place                                                                                       | What it is for                                                                                                     |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Plans and digital products (`organizationId`)                                               | The owner of a catalogue item                                                                                      |
| `CancellationPolicy`, `BookingStatusHistory`, `RescheduleRequest`, `PlanMaterial`           | Carry the booking's or plan's organisation                                                                         |
| `SupportCase`, `AppointmentFeedback`, `ModerationReport`                                    | Organisation triage and filters ([reports](../../reviews/05-moderation-and-reports.md))                            |
| `ChatChannel.organizationId`, and `organization_id` in Stream channel data                  | Channel lists for one organisation. A direct chat opened under an organisation is a separate channel (`dmo-…`)     |
| `BillingAccount`, `RateCard`, invoices, purchase orders, earnings, payouts, ledger accounts | Money owned by the organisation ([money](../../finance/README.md))                                                 |
| Razorpay order `notes.organizationId` and `notes.fundingSource` (`buildPaymentMetadata`)    | Attribution at the gateway. A wallet top-up or invoice payment is matched by `notes.organizationId`                |
| `MaintenanceWindow.organizationId`                                                          | An `OFFLINE` window skips that organisation's payout batch. Nothing in the app writes such a row, so it is by hand |
| `SystemEvent.organizationId` and the Better Stack `organization_id` field                   | Engineering events ([system events](../50-operations/04-system-events.md))                                         |

`GET /api/organizations/[orgId]/stream/calls` lists `Meeting` rows by their tag, and `/stream/channels` asks Stream for channels by `organization_id`. Both need `messaging.read` (`OWNER`, `MAINTAINER`, `MANAGER`), return no media or message text, and write an audit row per request (`STREAM_CALLS_EXPORTED`, `STREAM_CHANNELS_EXPORTED`).

## 4. What carries no organisation id

| Part                       | State                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| Disputes                   | No column. Found through `Dispute.paymentId` to `Payment.organizationId`                             |
| Discount codes             | No column. All codes are platform-wide                                                               |
| Referrals                  | `Referral.organizationId` exists, and nothing writes it                                              |
| Expert and product reviews | No column                                                                                            |
| Availability calendars     | No organisation calendar. An organisation sees its members' time through their appointments          |
| HR system provisioning     | Not built: no model and no flag. Customers subscribe to [outbound webhooks](04-outbound-webhooks.md) |

### Why these carry no organisation id

**Enforced by** the schema: there is no column to read, apart from the unwritten referral one. Each tag costs a migration, a write at every door and a scope rule on every read, and no organisation screen asks for these records today. A review and a referral are also a person's own acts, not purchases by the organisation.

| Considered          | Why not                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| Tag every model now | Each unused column still needs a scope rule on every read, and a wrong one leaks across tenants |

**Example.** A dispute on Priya's card payment under Wipro needs no new column: the payment row already says Wipro.

**Look again when** an organisation asks to see or own one of these.

## 5. Adding a feature

1. Decide whether the organisation pays, delivers or neither, and reuse the matching column or join through `Payment` or `Appointment`.
2. Read bookings through `orgOwnedAppointmentWhere()`. A bare `organizationId` filter can show a card-paid booking to an organisation that did not pay.
3. Gate the route with `requireOrgAccess` and a permission key ([API reference](../50-operations/01-api-reference.md)).

## Where in code

- Tags at checkout: `lib/payments/checkout/org-funding.ts`, `lib/payments/checkout/commit/index.ts`, `lib/payments/checkout/commit/payment-row.ts`, `lib/payments/checkout/schema.ts`, `lib/payments/checkout/handlers/`.
- Reads: `lib/api/scope/list-appointments.ts`, `lib/api/scope/list-documents.ts`, `lib/api/scope/list-recordings.ts`, `lib/data/org-sponsored-seats.ts`, `lib/booking/org-actor.ts`.
- Meetings, recordings and channels: `lib/meetings/call-provisioning.ts`, `lib/stream/recording-service.ts`, `lib/stream/recording-upload.ts`, `lib/stream-utils.ts`, `lib/stream/channel-administration.ts`.

## Deprecated & Superseded Approaches

- Direct chats were once left untagged on purpose. A chat opened under an organisation now has its own channel.
- The dashboard routes `/invitations`, `/experts`, `/learners`, `/integrations`, `/domain-claims`, `/trials` and `/waitlist` were folded into members, settings and appointments or retired.
