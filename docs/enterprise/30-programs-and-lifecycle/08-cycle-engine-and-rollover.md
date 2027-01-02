---
title: Cycle engine and rollover
type: reference
band: 30-programs-and-lifecycle
audience: engineers changing seat assignment, the cycle job or seat cancellation
status: live
last-reviewed: 2026-12-27
---

# Cycle engine and rollover

What happens to a seat when its period ends or it is cancelled? A **seat** is one `ProgramAssignment` row: one member's allowance under one programme for one period. What a seat meters is on [programmes](02-programs.md), and the contract above it is on [contract lifecycle](07-contract-lifecycle.md). Organisation-funded bookings are refused while `PLATFORM_GSTIN` is unset, so every sponsored example assumes it is set.

## Seat states

Look for the one way back.

```mermaid
stateDiagram-v2
  accTitle: Seat states
  accDescr: A seat is created active. The cycle job rolls or closes it, a contract end closes it, and several actions cancel it. Only a cancelled seat can become active again.
  [*] --> ACTIVE: assign, roll, supersede
  ACTIVE --> ROLLED: cycle job
  ACTIVE --> CLOSED: cycle job or contract end
  ACTIVE --> CANCELLED: cancel or cascade
  CANCELLED --> ACTIVE: assign again, same start date
  ROLLED --> [*]
  CLOSED --> [*]
```

| Status      | Meaning                                     | Written by                                                                                       |
| ----------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `ACTIVE`    | Can fund bookings while its dates cover now | Assigning, the cycle job (next period), programme supersede (new row)                            |
| `ROLLED`    | Its period ended and a next row exists      | The cycle job                                                                                    |
| `CLOSED`    | Ended with no next row                      | The cycle job, or the contract ending (expiry job, or an owner's `TERMINATED` or `EXPIRED` edit) |
| `CANCELLED` | Ended early                                 | Cancelling the seat, member removal or leaving, erasure, programme cancel or supersede           |
| `PAUSED`    | Nothing writes it                           | No writer. Contract end, removal and programme cancel would end such a row; the job skips it     |

The database holds two rules. There is one row per programme, member and start date (a unique index on `programId`, `orgMembershipId`, `periodStart`), and two `ACTIVE` periods of one member on one programme never overlap (`program_assignment_no_active_overlap`). Checkout takes only an `ACTIVE` row with `periodStart <= now <= periodEnd`, under an `ACTIVE` programme and an in-term contract (`findCoveringAssignment()`).

## When a period ends

The job `advance-program-cycles` picks `ACTIVE` rows whose `periodEnd` has passed. Look for the one path that keeps the member covered. The tests run in this order (`decideCycleTransition()`).

```mermaid
flowchart TD
  accTitle: Roll or close
  accDescr: A seat is left alone unless its programme and organisation are active. It then closes if the contract is not active, auto-renew is off or the next period passes the term. Otherwise it rolls.
  A["ACTIVE seat,<br/>period ended"] --> B{"Programme and<br/>organisation ACTIVE?"}
  B -->|"no"| W["Left as it is"]
  B -->|"yes"| C{"Contract ACTIVE?"}
  C -->|"no"| X["CLOSED<br/>CONTRACT_INACTIVE"]
  C -->|"yes"| D{"autoRenew on?"}
  D -->|"no"| Y["CLOSED<br/>AUTORENEW_OFF"]
  D -->|"yes"| E{"Next period ends<br/>after effectiveTo?"}
  E -->|"yes"| Z["CLOSED<br/>CLAMPED"]
  E -->|"no"| R["ROLLED,<br/>new ACTIVE row"]
```

An archived programme is left alone too. Two consequences are easy to miss:

- **`autoRenew` off closes every seat at its own period end, even in the middle of the term.** The contracts API turns it on by default, the dashboard's create dialog leaves it off, and the seeded IIT Madras contract has it off.
- **The whole next period must fit in the term.** An annual seat that ends on 1 January, under a contract that ends on 30 June, is closed on 1 January although the contract still runs. A contract with no `effectiveTo` never clamps.

**A roll** writes a row that starts at the old `periodEnd`, lasts one cycle and has every counter at zero, so the 80 % warning and the overage ceiling start afresh. It moves no money. The old row points to it through `rolledToAssignmentId`. The cycle is the programme's `MONTHLY`, `QUARTERLY` or `ANNUAL` setting, added in [India calendar months](#months-are-counted-in-india) (`nextPeriodEnd()`).

**A close** frees the billed seat on a licensed programme and tells the member by bell and email. A roll tells nobody. Both write `PROGRAM_ASSIGNMENT_ROLLED` to the organisation's audit log, and a close adds `closed: true` and the reason.

A refund of a booking made before the roll returns its units to the old row, so the new period does not grow.

### Months are counted in India

Program places and the [licence clock](07-contract-lifecycle.md#licence-fee-and-the-term) both add their months to the India date and keep the India time of day, so a month from 1 March 00:00 IST ends on 1 April, not on 29 March.

- **A day the month lacks** becomes its last day: from 31 January, 28 February (29 in a leap year).
- **The day comes back** after it: the next period ends on 31 March. A licence takes the day from the day it started (`startsAt`); a place takes it from the row being rolled and the one before it. So a yearly place that started on 29 February stays on the 28th after two years.
- **A period already stored with a shifted end** finishes as stored, and the next is one month from that day: stored to 29 March, then 29 April. Nothing is rewritten.

### When the job runs

The job runs hourly from 03:20 to 19:20 UTC and takes only periods that ended by 03:00 UTC that day. One run reads up to 500 due seats and claims at most 25, oldest end first ([scheduled jobs](../../finance/70-operations/01-scheduled-jobs.md)). It runs under a Postgres lease, rereads the programme, contract and organisation inside a Serializable transaction, and claims the row with a conditional update, so two runs cannot roll one seat twice. It comes after the renewal job (:15), so a seat ending with a renewing term rolls on the successor, and before the expiry job (:35).

**Between the period end and the run, the member has no covering seat**, and a sponsored booking is refused (409, `PROGRAM_ASSIGNMENT_INACTIVE`, or `PROGRAM_COVER_NOT_STARTED` with the day when a later seat exists). A period that ends at 00:00 UTC (05:30 IST) is rolled at 03:20 UTC (08:50 IST). One that ends after 03:00 UTC waits for the next day's window. A run from the job console repeats the latest window, so it takes nothing newer. Only a call to the job's route without `windowStart` takes every period already ended ([running a job by hand](../../finance/70-operations/01-scheduled-jobs.md#running-a-job-by-hand)).

## Example: a credit pool seat rolls from March to April

Rachel Anderson has a seat in the seeded `IIT Student Coaching Pool`, a credit pool of ₹10,000.00 (1,000,000 paise) a month. The seed differs in two ways, so assume that the IIT Madras contract has `autoRenew` on and ends on 31 December 2027, and that her seat runs monthly from 1 March 2027, 00:00 IST (the seed writes a year-long period). In March she books one consultation for ₹4,720.00 (472,000 paise).

On Thursday 1 April her period ends at 00:00 IST. The 03:20 UTC run (08:50 IST) finds the contract active, auto-renew on and a next period ending 1 May, inside the term.

| Field                  | March row afterwards | New April row          |
| ---------------------- | -------------------- | ---------------------- |
| `periodStart`          | 1 March, 00:00 IST   | 1 April, 00:00 IST     |
| `periodEnd`            | 1 April, 00:00 IST   | 1 May, 00:00 IST       |
| `status`               | `ROLLED`             | `ACTIVE`               |
| `consumedPaise`        | 472,000, kept        | 0, so ₹10,000.00 spare |
| `engagementsUsed`      | 1, kept              | 0                      |
| `rolledAt`             | 1 April, 03:20 UTC   | empty                  |
| `rolledToAssignmentId` | the April row        | empty                  |

With auto-renew off, the March row would be `CLOSED` (`AUTORENEW_OFF`) and Rachel would need a new seat. With the contract ending on 15 April, the April period would pass the term, and the row would be `CLOSED` (`CLAMPED`).

## Cancelling, changing and bringing back a seat

The seat actions below need an `ACTIVE` sponsor.

| Action                             | Who                                                                                     | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cancel (`PATCH` `{"cancel":true}`) | `programs.assign`: `OWNER`, `MAINTAINER`, `MANAGER`                                     | `CANCELLED`; the period ends now, or at its start if it had not begun. Usage stays, the billed seat is freed and the member is told. A row that is not `ACTIVE` answers 409                                                                                                                                                                                                                                                                 |
| Delete                             | `programs.assign`                                                                       | Only a seat with no recorded booking (409 `PLACE_USED`), and on a per-person licence only one that has not started (409 `PLACE_STARTED`). An `ACTIVE` one frees its billed seat                                                                                                                                                                                                                                                             |
| Change the dates                   | `programs.seat.period`: `OWNER`, `MAINTAINER` (else 403)                                | `ACTIVE` or `PAUSED` rows only (409 `ASSIGNMENT_NOT_LIVE`); an overlap answers 409 `ASSIGNMENT_OVERLAP`, and a place changed meanwhile 409 `ASSIGNMENT_CHANGED`. Longer dates arm sponsored spend again, hence the narrower role. On a per-person licence a started seat keeps its first day and can't end before today (409 `PLACE_STARTED`), and [no date adds days nobody had](09-ended-places-and-closing.md#a-place-that-ends-partway) |
| Member removed, leaves or erased   | [Membership rules](../00-foundations/05-organization-lifecycle.md#removing-and-leaving) | `ACTIVE` and `PAUSED` seats become `CANCELLED`, end now and leave the billed count. One whose period is already over is not rolled                                                                                                                                                                                                                                                                                                          |
| Programme cancelled                | `programs.manage`                                                                       | Its `ACTIVE` and `PAUSED` seats become `CANCELLED`                                                                                                                                                                                                                                                                                                                                                                                          |
| Programme superseded               | `programs.manage`                                                                       | Old seats become `CANCELLED` and new rows carry them on ([programmes](02-programs.md#changing-and-retiring-a-programme))                                                                                                                                                                                                                                                                                                                    |
| Contract ends                      | Expiry job or `OWNER`                                                                   | Seats become `CLOSED`, with one audit row each ([contracts](07-contract-lifecycle.md))                                                                                                                                                                                                                                                                                                                                                      |

On a per-person licence an ended seat's [days are still billed](09-ended-places-and-closing.md#a-place-that-ends-partway), once, on the period's invoice.

**A cancelled seat comes back** when the member is assigned to the programme again from the same start date. The row returns to `ACTIVE` with the new end date, keeps its usage, is billed again, and the member is told (`reviveCancelledSeats()`). Keeping the usage means a cancel followed by an assign never resets the cap, and the overage ceiling still counts the earlier charges. The new end can't be before the day it was cancelled. On a per-person licence this works only on the day it was cancelled; later, [add the member again from today](09-ended-places-and-closing.md#a-place-that-ends-partway). A rolled, closed or paused row from that date answers 409 `ASSIGNMENT_NOT_ACTIVE`: choose another start date.

## When something goes wrong

| What is seen                                          | Cause and what to do                                                                                                                                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An ended seat is still `ACTIVE`                       | The organisation is not `ACTIVE`, or the programme is paused, expired or archived. Reactivate, resume or unarchive it, and the job then rolls one period per run until the seat is current. An expired programme stays expired |
| The job skips or fails the same seat on every run     | The member already has a seat for the next period. The same start date is skipped; an overlapping one fails and is reported. Cancel the ended row, which also frees its billed seat                                            |
| A seat closed that was expected to roll               | `autoRenew` was off, or the next period passed the term. Assign a new seat with a new start date                                                                                                                               |
| A counter disagrees with the usage ledger             | `reconcile-ledgers` reports it for seats not yet ended (`PROGRAM_ASSIGNMENT_ENGAGEMENTS_DRIFT`, `CREDIT_POOL_CONSUMED_DRIFT`, `OVERAGE_COUNT_DRIFT`). Fix the cause before refunding against that seat                         |
| A programme with no seat or pool settings never rolls | The job skips it, because there is no cycle length to add                                                                                                                                                                      |

### Why a roll writes a new row

**Enforced by** the conditional claim in `advance-program-cycles` and the unique indexes on the start date and on `rolledToAssignmentId`.

A seat's state is stored, so no reader has to work it out from dates, and each period keeps its own counters: what Rachel used in March is one row, not a sum over the ledger. A second run also has something to collide with, because it cannot insert the same start date twice.

| Considered                                 | Why not                                                                                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Move the dates and zero the same row       | A rerun would silently zero a period that had started to fill, and the closed period's totals would be lost |
| Infer "live" from `periodEnd` at each read | An ended row stayed live wherever a reader forgot the test, and kept its place in the billed seat count     |

## Where in code

| What                                           | Where                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| Roll or close, date addition                   | `lib/enterprise/cycle-engine.ts`, `lib/compliance/ist-period.ts`           |
| The job, its slot and window                   | `jobs/billing/advance-program-cycles.ts`, `lib/cron/schedule.ts`           |
| Seat routes                                    | `app/api/organizations/[orgId]/programs/[programId]/assignments/`          |
| Claim, revival, reversal                       | `lib/api/organizations/program-helpers.ts`                                 |
| Billed seat count, contract end, member's exit | `lib/api/organizations/seat-count.ts`                                      |
| Removal and erasure                            | `lib/enterprise/member-removal.ts`, `lib/compliance/erasure/scrub-user.ts` |
| Which organisations roll                       | `lib/enterprise/org-status.ts`                                             |

## Deprecated & Superseded Approaches

- Reading whether a seat is live from `periodEnd` alone. Read `status` as well as the dates.
- A GitHub Actions workflow for the cycle job. The ticker runs it.
- Pausing seats when an organisation is suspended. Suspension changes no seat; the job skips them.
