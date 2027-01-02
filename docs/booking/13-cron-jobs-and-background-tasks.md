---
title: Booking sweeps
type: reference
audience: engineers changing a job that reads or writes bookings
status: live
last-reviewed: 2026-12-24
---

# Booking sweeps

What does each booking sweep change, and what may it never touch? A **sweep** is a scheduled job that finishes or cleans up what a request did not: a webhook can be lost, a function can die mid-request and a person can simply not answer. Every job is one function in `lib/cron/cleanup-registry.ts`, started by the ticker through `/api/cleanup/<job>` with the `CRON_SECRET` bearer, or by hand through the admin Run door. Schedules and limits are in the generated [job inventory](../jobs/01-cron-jobs-reference.md), and how each job finds unfinished work again is [worker recovery](../jobs/04-worker-recovery.md). A job's success does not prove that any booking moved.

## 1. Which sweeps can touch a booking

Look for the point in a booking's life where each one acts, and how long it waits. The letters are the headings below.

```mermaid
flowchart TB
  accTitle: Sweeps over a booking
  accDescr: Holds and requests are released or expired, paid but unconfirmed bookings are finished, live bookings are reminded and moved, and ended sessions are judged, settled and paid back.
  H["unpaid hold<br/>or request"]
  C["paid, not yet<br/>confirmed"]
  L["booked, before<br/>the session"]
  E["after the<br/>session end"]
  H -->|"hold window, 48 h or 30 days"| H1["release and expiry:<br/>a to d"]
  C -->|"15 minutes on"| C1["finish: j"]
  L -->|"24 h to 5 min ahead,<br/>proposal expiry"| L1["proposals and<br/>reminders: e, f"]
  E -->|"1 h, 120 min, 14 days"| E1["judge and settle:<br/>g to i"]
```

Money jobs are listed in `FINANCIAL_JOB_NAMES` and pause in DEGRADED maintenance; all of them pause when the site is offline. A money job holds a lease that fails closed, so a second run cannot start.

**The rule every sweep follows.** It moves a row only from the state it read, in the write's `WHERE`, so a run that meets a capture, a cancel or another run changes nothing. It releases by status and `deletedAt` and never deletes a row a payment points at. A sweep must tell a row that will never succeed from one that is not yet settled: a webhook that cannot be decoded is marked `permanent:` and skipped, and a refund the gateway has no record of is marked `FAILED`. Reads of "is this time held" use one definition (`liveOccurrenceWhere`, `buildDeadHoldFilter`), so a released session being moved is never taken for an abandoned one.

## 2. Each sweep

### a. Release an unpaid hold

`abandoned-payments` (`cleanup-abandoned-payments`) finds `PENDING` payments past their window. It asks Razorpay first and skips an order that holds an authorised or captured payment. Then in one transaction it moves the payment to `EXPIRED`, returns the credits, discount use and organisation engagement, and releases the booking: a request `EXPIRED` with its tentative times cancelled and tombstoned, or a held seat `CANCELLED` with the waiting list told. It also sends the pay-link reminder at 12 hours and lapses a link past its window. It never expires a paid order.

### b. Cleanup tentative slots

`tentative-occurrences` cancels and tombstones a tentative session that has no successful payment 24 hours after its last write (`TENTATIVE_EXPIRATION_HOURS`), at most 200 a run. It is the backstop to the sweep above. It never touches:

- a session whose booking has a successful payment;
- a request still under review (`PENDING`, `APPROVED_PENDING_PAYMENT`);
- a draft or live webinar or class, because a draft keeps the times its host typed;
- a booking with an open reschedule request, or a live trial.

A buyer can release their own hold at once (`DELETE /api/checkout/pending/[paymentId]`).

### c. Expire unpaid trials

`expire-unpaid-trials` cancels a paid trial still `AWAITING_PAYMENT` past `paymentDueAt`, expires its order, tells the learner in the same transaction and tombstones the session. A second arm re-tombstones a cancelled trial whose session is still live. A third ends a confirmed trial left 7 days without a time and sends back whatever was paid ([trials](./09-trials.md#6-moving-a-trial)). The first two move no money.

### d. Expire stale requests

`expire-stale-requests` ends requests past their deadline: the table is in [requests and approval](./11-requests-and-approval.md#5-expiry). Each arm that owes money stamps the refund in the same transaction as the `EXPIRED` move and drives it afterwards ([owed refunds](../jobs/04-worker-recovery.md#a-refund-that-is-owed)). The same run also:

- cancels a consultation **parked** because a move from [an older build](./07-rescheduling-flow.md#moves-opened-by-an-older-build) lost its original time, 7 days after the park or 48 hours after the released session's start, with a full refund and a strike only when the expert started the move (at most 25 cancellations a run, oldest first, reading past rows that wait or fail);
- nudges the expert of an unplaced plan at 12, 24 and 36 hours, and weekly plan reminders on days 0, 1 and 3 ([plans](./16-recurring-events-journey.md));
- expires and purges notify-me rows ([waitlist and backup interest](../growth/01-appointment-waitlist-and-backup-interest.md)).

Its `unallocatedHasMore` result means refunds are still unresolved, some of which need a person. It is not a signal to run again in a loop.

It never expires a request with a live reschedule proposal or a released session awaiting a new time.

### e. Reschedule proposals

`reschedule-proposals` expires a proposal nobody answered, at the earlier of 72 hours and 24 hours before the earliest session it names. The sessions kept their times, so it only closes the request under the appointment lock and tells both parties in the same transaction. A session an older build released is put back, or, when its time was booked meanwhile, stays for the expert to place (a trial ends after 7 days instead) and the run counts it as unrestored.

### f. Reminders

`appointment-reminders` reminds each confirmed session, trial sessions included, in three windows: 23 to 25 hours ahead, 45 to 75 minutes and 5 to 21 minutes. A group event reminds the host, accepted co-hosts and paid seats only, never a `HELD` seat. The dedupe key includes the start time, so a moved session is reminded again for its new time and a repeated tick sends nothing.

### g. Complete and judge sessions

`auto-complete-appointments` runs one hour after a session's end. It first writes an outcome per session from Stream's record, then completes parents: a consultation, mentorship, webinar, class or trial. A verdict against the expert is only proposed, and a session nobody can judge waits for a person ([rules after the sale](25-rules-after-the-sale.md)). A consultation in the shape of a no-show is left for the detector until four hours after its end (`NO_SHOW_HANDOFF_MINUTES`), so it is never completed out from under it. It completes a mentorship only when no session of the plan remains. It never completes a booking with a session still waiting for a person, or a class between batches. Sessions waiting over 72 hours are reported, and over 7 days escalated.

Completing a class stamps a refund for seats sold sessions no row ever placed, so this job is a money job.

### h. Detect expert no-shows

`detect-expert-no-shows` looks at consultations only (a plan's miss is a per-session remedy) whose session ended at least 120 minutes ago, settles Stream's record and parks a no-show `UNVERIFIED` with an unconfirmed verdict. It moves no money. The window-close pass or an ops confirm claims the refund.

### i. Settle missed and ended bookings

| Job                               | Changes                                                                                                                                                                                                | Never touches                                               |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `settle-cancelled-sessions`       | A host-cancelled or voided class, webinar or 1:1 session with no make-up in 14 days: each seat's share refunded. Ended plans: unused share ([plans](./16-recurring-events-journey.md#how-a-plan-ends)) | A frozen (disputed) booking, or a plan waiting on a verdict |
| `settle-platform-incidents`       | Voids sessions overlapping a declared outage and applies each remedy ([runbook](../finance/70-operations/02-admin-money-doors.md#declaring-a-platform-incident))                                       | A refund another door already owes                          |
| `maintenance-booking-remediation` | One cancellation an admin confirmed for a maintenance window, with its refunds, after maintenance ends                                                                                                 | Anything not confirmed                                      |

A declared platform incident's remedy depends on the product: a 1:1 or paid trial is refunded 48 hours after the void, a webinar at once, a free trial is offered again and a plan's end is extended at once (or that session's share is paid in cash when it can no longer be), and a class gets nothing beyond the void. A remedy that fails three times is set aside for an operator, and "Settle now" gives the tries back.

### j. Finish a paid booking

| Job                                | Changes                                                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `reconcile-payment-status`         | Asks Razorpay about a `PENDING` payment and applies what it says, and re-reads orders closed recently |
| `reconcile-orphaned-confirmations` | Re-runs confirmation for a paid booking still tentative, and releases and refunds one it then refuses |
| `reconcile-orphaned-payments`      | Refunds a captured payment with no booking, or lists an old one                                       |
| `retry-auto-refunds`               | Drives refunds still owed, without changing bookings                                                  |

### k. Check calendars

`reconcile-occurrence-availability` confirms a paid 1:1 session left tentative when nobody else holds that time on the expert's or the learner's calendar. When someone does, or the session has no expert or learner on record to check, it changes nothing and reports the session. It also reports overlaps in the next 60 days and appointments with no live participant. It reports double bookings and never resolves them. It places nothing ([why](./00-architecture-decisions.md#why-nothing-is-placed-on-a-calendar-unless-a-person-clicks)). A run that finds one answers 207, so whoever is on call resolves it by hand and checks that the next run answers 200.

## The tentative hold and its expiry sweep

A 1:1 checkout and a paid trial hold the time before money arrives. One of three things happens: the capture lands inside the hold, the hold lapses and a sweep releases it, or a capture arrives after the release and is refunded. The time is free the moment the window passes, and the sweeps only tidy the rows. The sequence, with a worked example and what a late capture meets, is [from hold to booking](./10-checkout-payment-integration.md#3-from-hold-to-booking).

The exits of a `PENDING` payment, and why each returns what checkout consumed, are [how an unpaid order ends](../finance/10-money-in/06-holds-retries-and-deadlines.md#5-how-an-unpaid-order-ends).

## Where in code

- `lib/cron/schedule.ts`, `lib/cron/cleanup-registry.ts`, `lib/cron/financial-jobs.ts`, `netlify/functions/cron-tick.mts`
- `scripts/appointments/`, `scripts/payments/cleanup-abandoned-payments.ts`, `scripts/trials/expire-unpaid-trials.ts`, `lib/booking/session-outcome-sweep.ts`, `lib/booking/parked-consultation-sweep.ts`
- Tests: `__tests__/booking-algorithm/hold-expiry-predicate.test.ts`, `__tests__/maintenance/reconcile-tentative-clear-race.test.ts`

## Deprecated & Superseded Approaches

- One hourly GitHub Actions workflow per job, and a script, route and workflow file for each. The ticker and the registry replaced them.
- `auto-complete-trials`, `cleanup-stale-pending-consultations` and `cleanup-invalid-appointments`. The first two were duplicates and the third is now refused at the door.
- Completing a class an hour after its last placed session, and a sweep releasing a session being moved, a live trial's or a draft's.
- Reminder keys without the start time, and a cap on reminders per window.
- A request that held its time until a sweep expired it, and a job that placed plan weeks on its own.
