---
title: Money remedies
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-29
---

# Money remedies

This page answers one question: how does a support case get money back to a customer, or freeze an expert's pay?

A case never moves money by itself. Staff write a **refund recommendation**: a payment, an amount in paise, a reason, and whether to release the seat. An operator then reviews it through an audited door, and the money goes back through the same refund service a cancellation uses. A **payout hold** works the same way: the case asks, and finance's shared `EarningsHold` freezes the unpaid earnings.

The decision that describes the money is on [decisions](03-decisions-appeals-and-supersede.md). What finance does with a refund or a hold is on [service complaints and remedies](../finance/30-refunds-disputes/03-service-complaints-and-remedies.md).

## The doors

A **door** is an operator entry point built with `withOpsAction()`: it checks the permission, asks for a sign-in confirmed in the last 15 minutes, needs a reason, and writes one `OpsActionLog` row. All case actions arrive at `POST /api/support/cases/[caseId]/actions`, which hands the four money and hold actions to their doors.

| Action                | Ops-log action                    | Who                              | Extra checks                                                                   |
| --------------------- | --------------------------------- | -------------------------------- | ------------------------------------------------------------------------------ |
| `RECOMMEND_REFUND`    | none, it moves nothing            | `STAFF`, `ADMIN`                 | The case has not changed since it was read                                     |
| `REVIEW_REFUND`       | `support.refund.review`           | `STAFF` within the caps, `ADMIN` | 10 money actions a minute, money doors open, the previewed balance             |
| `VOID_RECOMMENDATION` | `support.recommendation.void`     | `ADMIN`                          | The refund failed, was cancelled or never started within 15 minutes            |
| `APPLY_HOLD`          | `support.hold.apply`              | `STAFF`, `ADMIN`                 | Money doors open, no unpaid pay in a payout that went to the bank, or may have |
| `RELEASE_HOLD`        | `support.hold.release`            | `STAFF`, `ADMIN`                 | Money doors open                                                               |
| Platform cancel       | `appointment.cancel.platform`     | `STAFF` within the caps, `ADMIN` | As a refund review, plus the word `CANCEL`. On the booking's Ops panel         |
| Platform reschedule   | `appointment.reschedule.platform` | `STAFF`, `ADMIN`                 | Booking doors open. No money moves                                             |

"Money doors open" means maintenance is off and its phase could be read (`assertMoneyDoorsOpen()`); otherwise the door answers 503 `MAINTENANCE` or `MAINTENANCE_UNKNOWN`. Declining a recommendation, intake and correspondence stay possible.

**The two booking doors** run the participant's own cancel or reschedule route under a grant for one request, so its locks, transitions and notices are unchanged. An operator who is not a party gets 403 `PLATFORM_CANCEL_DOOR_REQUIRED` from the participant cancel, from declining a request and from a trial's decline or cancel, because each of those refunds the buyer; a reschedule answers `PLATFORM_RESCHEDULE_DOOR_REQUIRED`. Instead of the participant's cancel and reschedule buttons, the booking shows them a link to its Ops panel.

## Recommendation to refund

Look for the only state money leaves from, and the two ways out when it does not arrive.

```mermaid
stateDiagram-v2
  accTitle: States of a refund recommendation
  accDescr: A recommendation is declined or approved. An approval sends a refund that goes live or fails. A failed one is retried by the person who approved it or voided by an admin.
  state "Refund live" as Live
  state "Refund failed or unsent" as Failed
  [*] --> Open: RECOMMEND_REFUND
  Open --> Declined: review, declined
  Open --> Approved: review, claimed on decidedAt
  Approved --> Live: PENDING or SUCCEEDED
  Approved --> Failed: refused or never created
  Live --> Failed: bank refuses it later
  Failed --> Approved: decider retries
  Failed --> Voided: admin voids
  Declined --> [*]
  Live --> [*]
  Voided --> [*]
```

### Recommending

The payment must be linked to the case: its `PAYMENT` subject, or a payment on its booking. It must also sit in the case's scope (`financialPaymentScope()`): the requester's own for a personal case, one billed to the organisation for `ORG_BILLING`, and one billed to, hosted by or earned by it for `ORG_OPERATIONS`. The panel offers the subject, else the booking's captured payment. A class or webinar holds one payment per person, so there the case offers only the requester's own, and none when the requester is the expert or an operator. The workspace shows the payment only to a viewer with `payments.read`.

| Refused when                                                                 | Answer                                                                      |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| The payment is not linked, or not in scope                                   | 404 `PAYMENT_NOT_LINKED`                                                    |
| It is not captured, fully refunded, or was for a seat that never had a price | 409 `PAYMENT_NOT_SUCCEEDED`, `ALREADY_FULLY_REFUNDED`, `PRICE_FREE_PAYMENT` |
| A chargeback on it is live, on any rail                                      | 409 `REFUND_BLOCKED_BY_DISPUTE`. Wait for its outcome                       |
| Another recommendation on it awaits review                                   | 409 `RECOMMENDATION_OPEN`                                                   |
| It was paid with credit and the seat is not released                         | 400 `SEAT_RELEASE_REQUIRED`: credit always returns the whole booking        |
| The amount is not above zero (or, for credit, not exactly zero)              | 400 `INVALID_AMOUNT`                                                        |
| It carries an order bought after the conduct removal the case reviews        | 409 `PAYMENT_AFTER_REMOVAL`                                                 |

A booking made free by a discount code can be ended at ₹0: no money returns, but the expert's earnings are reversed, and the preview says so.

**A mentorship refunded by sessions.** For a plan, staff may enter a number of sessions, and the amount is fixed: price × sessions ÷ sessions sold, rounded down, and never above the refundable balance. On a ₹15,600.00 plan of 78 sessions, 9 sessions return ₹1,800.00 and 69 stay.

- Any other amount answers 409 `PREVIEW_CHANGED`, and more sessions than are still neither booked nor delivered 409 `SESSIONS_EXCEED_PLAN`. A plan that is cancelled, ended, settling or paid with credit takes no session count (400 `INVALID_SESSIONS`); refund by amount what is still owed.
- The approval takes the sessions off the plan in its own commit (`removePlanSessions()`, a compare-and-set on `Mentorship.sessionsRefunded`), so the expert never delivers a session whose pay was reversed. A void puts them back; a retry leaves them off.
- Staff may tick which sessions the refund covers: voided ones of this plan, each once, no more than the count, and none an earlier refund named (`assertSessionsLost()`, else 400 `INVALID_SESSIONS`). The approval checks again, so a session given back as held meanwhile stops it. With none ticked, the session the case is about counts. A session named this way is not refunded again by a later cancel or incident, and cannot be given back as held (409 `OUTCOME_SETTLED`). A removal that names no session leaves a ruined one owed.
- The plan's end refund waits while such a refund is failed or unsent. Once the plan has settled without those sessions their refund is still owed: a void answers 409 `NOT_VOIDABLE`, and a retry pays it once. A void that loses a race on the plan's count answers 409 `CONFLICT` and changes nothing.
- A later cancel or plan end leaves these sessions out, so none is paid twice.

**A mentorship refunded by amount** must say what the money is for, with nothing preselected (400 `REFUND_PURPOSE_REQUIRED`): part of what the learner is owed, or goodwill on top. If a ₹6,000.00 plan of four sessions had one held, and support gave ₹500.00, a later cancel at full terms pays ₹4,000.00 when it was part of what was owed and ₹4,500.00 when it was goodwill. Any other refund refuses the choice (400 `INVALID_BODY`). The learner's notices never mention it. The rules are finance's: [what the money is for](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#what-the-money-is-for).

### Reviewing and sending

The reviewer first reads a preview that changes nothing (`quoteCaseRefund()`): the refundable balance less other approved remedies not yet sent, what is committed on the payment, the rail, any blocker, and what a staff member may still refund today. Look for the commit in the middle: the approval is stored before any money moves.

```mermaid
sequenceDiagram
  accTitle: Reviewing a refund recommendation
  accDescr: The door checks the recommendation before any audit row, reserves a staff amount under two locks, claims the decision and commits, then sends the refund under one key. A failed send is retried by the decider or voided by an admin.
  autonumber
  participant R as Reviewer
  participant D as Review door
  participant DB as Postgres
  participant F as Refund service
  R->>D: approve, previewed balance, reason
  D->>DB: precheck: open, not blocked, caps, typed word
  alt refused
    D-->>R: code, no audit row
  else allowed
    D->>D: rate limit, maintenance, staff locks
    D->>DB: STAFF: audit row REQUESTED, amount reserved
    D->>DB: check again, claim decidedAt, commit
    D->>F: send, key case-recommendation:id
    alt live
      F-->>D: PENDING or SUCCEEDED
      D->>DB: audit row final, movedPaise
    else failed or unknown
      R->>D: retry, same person and checks
      Note over R,F: or an ADMIN voids it
    end
  end
```

- **The claim** is a compare-and-set on the recommendation's own `decidedAt`, with the previewed balance checked in the same Serializable transaction. It does not depend on the case's version, so a new message on the case never blocks an approval.
- **A cash refund of ₹10,000.00 (1,000,000 paise) or more** needs the word `REFUND`, checked before the audit row and again at the claim.
- **A decided case takes no new approval** (409 `CASE_ALREADY_DECIDED`): what is still open can only be declined. The one exception is a retry of a failed refund under `REFUND_APPROVED`.
- **A repeated click** on a live refund only gets that refund's answer, and its audit row records `movedPaise` 0. If it fails in between, the answer is 409 `REFUND_REPLAY_EXPIRED` and nothing is sent.
- **An admin may approve a remedy they recommended,** and no refund waits for a second admin ([one admin decides](../finance/70-operations/02-admin-money-doors.md#one-admin-decides)).

`refundBookingPayment()` returns the money the way it came: the gateway for a card or UPI, the internal ledger for an organisation-funded booking, credit for a credit-funded one. The gateway is sent only "Support remedy" and the case reference as the reason, because Razorpay refuses a note over 512 characters. The support refund also settles what the payment already owes, unless it is goodwill ([one refund per obligation](../finance/30-refunds-disputes/05-one-refund-per-obligation.md)).

### Retry and void

| Way out | Who                             | When                                                            | What happens                                                                                                                  |
| ------- | ------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Retry   | Only the person who approved it | The refund is `FAILED`, `CANCELLED` or was never created        | Every check runs again; a `RECOMMENDATION_DECIDED` event with note `RETRIED`; the same key, so the remedy has one live refund |
| Void    | An `ADMIN`                      | The same, and with no refund only 15 minutes after the approval | `isApproved` false, `voidedAt`, `voidedById`, `RECOMMENDATION_VOIDED`; a session count goes back on the plan                  |

A void is refused with 409 `NOT_VOIDABLE` while a refund under the key is live, or a retry began in the last 15 minutes. Both writes lock the same row, so one of them always sees the other. What to do is in the [runbook](12-runbooks.md#stuck-or-failed-support-refund).

### The seat

What happens to the buyer's place is decided once, when the refund settles as `SUCCEEDED` (`settleRefundSeatTx()`). A lost place reads `REFUNDED`: they lose the sessions, recordings and documents, and a class or webinar place opens to others.

| The refund                                                                                                           | Their place                                          | The booking                                                           |
| -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------- |
| Leaves money on the payment                                                                                          | Kept, unless "Also take away their place" was ticked | Not cancelled. Staff use **Cancel booking** on the Ops panel for that |
| Brings what went back to the whole price, counting earlier refunds and lost chargebacks. A credit refund always does | Ends, ticked or not                                  | A 1:1, mentorship or trial with sessions still to come is cancelled   |

The approval passes the choice as `keepSeatIfPartial`, and the review dialog says when a refund gives back everything left. When the booking ends, the refund notice says so. What the cancel does to the sessions and the expert's pay is in [a full refund ends a 1:1 booking](../booking/06-booking-lifecycle.md#a-full-refund-ends-a-11-booking).

### What the customer sees

The case page lists each approved refund that exists (`readOwnSupportCase()`): on its way with its amount while `PENDING`, and once `SUCCEEDED` returned to the account that paid, to the paying organisation, or as credit with no amount, each with a date. A refund not sent, failed or voided shows nothing more, and someone who sees only a summary of the case sees no refunds.

## Staff caps across every refund door

`assertBoundedRefund()` holds a `STAFF` member to two limits. Above them an `ADMIN` takes over.

| Limit                             | Value                        | Above it                | Counts                                                                                |
| --------------------------------- | ---------------------------- | ----------------------- | ------------------------------------------------------------------------------------- |
| Per payment                       | ₹5,000.00 (500,000 paise)    | 403 `ADMIN_REQUIRED`    | Everything committed on the payment, whoever sent it, sent or not                     |
| Per staff member, in any 24 hours | ₹30,000.00 (3,000,000 paise) | 403 `STAFF_DAILY_LIMIT` | Their own ops-log rows of every action in `BOUNDED_REFUND_ACTIONS`, moved or reserved |

The second limit covers every staff action that refunds: support refunds, platform cancels, removing an attendee, and decisions on a session. A credit refund counts at the credit it restores, not at ₹0.

Two Redis locks keep parallel refunds from passing a limit together: `staff-refund:<userId>` and `staff-refund-booking:<appointmentId>`, each for 120 seconds. A taken lock refuses at once (409 `STAFF_REFUND_IN_PROGRESS` or `BOOKING_REFUND_IN_PROGRESS`). When the outcome of a send is unknown, the locks and the reserved amount stay, so it still counts. How each door is priced and what "committed" holds is on [staff refund limits](../finance/70-operations/08-staff-refund-limits.md). An admin lists these refunds with the Activity log's "Refunds by staff" preset.

**Example.** An admin's cancel already returned ₹590.00 of Priya Anderson's ₹1,180.00 payment. Maria Brown (staff) approves ₹400.00 of goodwill: the payment stands at ₹990.00, under ₹5,000.00. But Maria has refunded ₹29,800.00 since yesterday, and ₹30,200.00 is over the daily limit, so she gets 403 `STAFF_DAILY_LIMIT` and Olivia Brown (admin) sends it.

## Payout holds

A hold freezes the **unpaid** expert, collaborator and organisation earnings of one payment while the case is worked. It is a set of `EarningsHold` rows with reason `SUPPORT_CASE` and the case id as `sourceRef`. The case timeline owns the intent: the latest `HOLD_APPLIED` or `HOLD_RELEASED` event for a payment says whether the case still holds it.

```mermaid
stateDiagram-v2
  accTitle: States of a support payout hold
  accDescr: A payment is held by staff or by a conduct removal, new earnings on it start frozen, and it is released by staff or when the case resolves or closes, after which it may be held again.
  [*] --> Held: APPLY_HOLD or a conduct removal
  Held --> Held: new earnings start frozen
  Held --> Released: RELEASE_HOLD
  Held --> Released: case resolved or closed
  Released --> Held: APPLY_HOLD again
  Released --> [*]
```

- **Applying** (`holdPaymentForCase()`) refuses with 409 `PAYOUT_IN_FLIGHT` when the unpaid earnings are in a payout that went to the bank, or may have: a hold cannot recall money. Otherwise it cancels each payout holding them whose request to the bank has not started, prepared or not ([the rule](../finance/30-refunds-disputes/05-one-refund-per-obligation.md#money-owed-back-stops-a-payout-not-yet-sent)), and freezes every earning not yet paid. An earning that keeps changing answers 409 `EARNING_CHANGED`. Applying twice changes nothing.
- **It blocks the payout** because a payout batch takes only `READY` earnings and these are `HELD`. The audit row records `heldPaise`, the payee money frozen, less refunds.
- **New earnings** on a held payment start frozen while the case is in work (`applyCaseHoldsToNewEarnings()`).
- **Releasing** gives back only the case's own holds. A chargeback's hold on the same earning stays, because holds are matched by reason and source.
- **Resolving or closing** the case releases all of them, writes a `HOLD_RELEASED` event per payment and one `support.case.release-holds` audit row. A person cannot do that while the case holds a payment unless the checks below pass.
- **A close by the system** has no person to confirm it. It still waits for open money doors and no open recommendation (`systemCloseHoldRefusalTx()`). A hold may be placed on a resolved case; the [28-day auto-close](07-sla-sweep.md#2-auto-close) then releases it.

| Order | `holdReleaseRefusalTx()` refuses when          | Answer                                     |
| ----- | ---------------------------------------------- | ------------------------------------------ |
| 1     | A recommendation on the case awaits review     | 409 `RECOMMENDATION_OPEN`                  |
| 2     | The sign-in is not fresh                       | 403 `REAUTH_REQUIRED`                      |
| 3     | Maintenance is on, or its phase cannot be read | 503 `MAINTENANCE` or `MAINTENANCE_UNKNOWN` |

Resolving a problem runs checks 2 and 3 for the holds of its open incidents too, because the [cascade](07-sla-sweep.md#3-problem-to-incident-cascade) releases them later. The unique indexes and the event check make a repeat safe.

## Rules and what enforces them

The full list, with the migration each guard is in, is on [schema and invariants](11-schema-and-invariants.md#rules-and-what-enforces-them).

| Rule                                                      | Enforcer                                                                                       | Test                                               |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| One undecided recommendation per payment; one refund each | Database: `support_recommendation_one_open_per_payment`, unique `refundId`, `Refund.dedupeKey` | `__tests__/support/case-money-hardening.test.ts`   |
| One reviewer claims it                                    | App: compare-and-set on `decidedAt`                                                            | `__tests__/db/support/refund-claim.db.test.ts`     |
| Money moves only against the balance the reviewer saw     | App: `assertRefundExecutable()`                                                                | `__tests__/support/case-money-hardening.test.ts`   |
| Staff caps                                                | App: `assertBoundedRefund()` under `lockStaffRefunds()`                                        | `__tests__/backoffice/support-money-doors.test.ts` |
| Refunded sessions stay between 0 and the plan's total     | Database: `mentorship_sessions_refunded_range`, `support_recommendation_sessions_removed_min`  | `__tests__/db/booking/train-b-schema.db.test.ts`   |
| One active hold per earning, reason and source            | Database: `earnings_hold_active_expert_key`, `earnings_hold_active_org_key`                    | `__tests__/support/case-holds.test.ts`             |
| A case releases no hold without the checks above          | App: `holdReleaseRefusalTx()`, `systemCloseHoldRefusalTx()`                                    | `__tests__/support/case-hold-lifecycle.test.ts`    |

The database also keeps a recommendation's shape: `support_recommendation_shape` (a decided row has a decider, a time and a verdict, and a voided one is no longer approved) and `support_recommendation_purpose` (ticked sessions within the count, no purpose beside a count).

## When a door refuses

| Answer                                      | Cause                                                                            | What to do                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 409 `PREVIEW_CHANGED`                       | Another refund or remedy moved the balance                                       | Reload the preview and approve again                                     |
| 409 `ALREADY_DECIDED` or `CONFLICT`         | Someone else reviewed it first                                                   | Reload the case                                                          |
| 403 `ADMIN_REQUIRED` or `STAFF_DAILY_LIMIT` | A staff cap                                                                      | An admin reviews it                                                      |
| 502 `GATEWAY_REFUND_FAILED`                 | The gateway refused, and nothing is pending                                      | Retry or void ([runbook](12-runbooks.md#stuck-or-failed-support-refund)) |
| 409 `PAYOUT_IN_FLIGHT`                      | The payment's unpaid earnings are in a payout that went to the bank, or may have | Review it in the payouts console                                         |

## Why it works this way

### Why a case never moves money itself

**Enforced by** the doors above: a case action changes another domain only through that domain's own functions.

The first support tools reached their effects in three different ways, and some skipped limits, maintenance checks and audit rows that the admin money doors already had. With one kind of door, support gets every guard of the domain that owns the money, and one ops log answers who did what. Anything without a door of its own is done with the normal booking tools.

### Why staff refund within caps

**Decided** 4 November 2026 by the owner. **Enforced by** `assertBoundedRefund()` in `lib/support/money-policy.ts`.

When only an admin could refund, every small goodwill refund waited in a queue. Now most need no admin. The caps count what every door committed, not each recommendation alone, so a large refund cannot be split into small ones. The amount is reserved on the audit row before money can move, so a send whose result was lost still counts.

### Why a support hold is an earnings hold

**Enforced by** `lib/support/case-holds.ts`, which writes only through `lib/payments/payouts/earnings-holds.ts`, the one writer of the `HELD` status.

Payout batching already skips held earnings, so it needs no support-specific code, and each owner of a hold releases only its own.

| Considered                        | Why not                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| A separate table of support holds | It was used first. It had no audit row and no release, so payouts stayed stuck while dashboards showed the money as ready |

## Where in code

- `lib/support/case-actions.ts`: `recommendRefundTx()`, `quoteCaseRefund()`, `reviewRefundTx()`, `claimRefundRetry()`, `voidRecommendationTx()`, `executeApprovedRefund()`.
- `lib/support/refund-door.ts`, `case-doors.ts`, `money-policy.ts`, `staff-refund-limits.ts`, `case-holds.ts`, `case-payment.ts`, `system-case-close.ts`.
- `lib/booking/plan-refund.ts`, `platform-cancel.ts`, `platform-reschedule.ts`, `paid-back-booking-end.ts`; `lib/payments/operations/booking-refund.ts`, `refund-seat.ts`; `lib/backoffice/ops-action-log.ts`, `maintenance-gate.ts`.
- `components/support/resolution/FinancialPanel.tsx`.

## Deprecated & Superseded Approaches

- `SupportPaymentHold` was the separate hold table.
- A partial refund ended the buyer's seat, under the label "Also cancel the service".
- A refund of the whole price left the place and the booking standing unless staff ticked the box.
- An approval replayed the case's version, so any message left it stuck, and a failed one had no retry or void.
- Only admins sent support refunds; then refunds above ₹25,000 waited for a second admin, and an author could not approve their own remedy.
- The staff day was ₹50,000, and the dialog let staff confirm a refund the approval then refused.
- Staff refunded through the participant cancel, a request decline or a trial cancel, and money doors stayed open during maintenance.
- Every refund by amount on a plan counted as an advance, and left the plan's sessions in place.
- The customer saw nothing of a refund until the money arrived.
- An organisation "handover" action (`HANDOVER`) is rejected.
