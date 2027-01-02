---
title: Ended places and closing on a licence
type: reference
band: 30-programs-and-lifecycle
audience: engineers changing seat cancellation, licence billing or how an organisation closes
status: live
last-reviewed: 2026-12-27
---

# Ended places and closing on a licence

What is billed when a person joins or leaves in the middle of a licence period, and what has to be billed before the organisation closes? The licence clock, its fee and its invoices are on [contract lifecycle](07-contract-lifecycle.md#licence-fee-and-the-term), and a seat's states are on [cycle engine and rollover](08-cycle-engine-and-rollover.md). A **place** is one seat, a `ProgramAssignment` row.

## One rule for joining and leaving

A per-person licence is billed by the day. A person who held a place for the whole period costs the whole rate; one who joined or left partway costs `rate × days held ÷ days in the period`. Days are India days. **The day someone joins counts, the day they leave does not**, and someone who does both on one day is billed for that day.

**Example.** The rate is ₹600.00 a month and someone joins on 16 January. They held a place for 16 of 31 days, so January costs ₹309.68 before GST and February ₹600.00. Had they left on 16 January instead, January would cost 15 of 31 days, ₹290.32.

## A place that ends partway

On a per-person licence the days a place was held are billed once, on the invoice for the period it ended in. Nothing is invoiced on the day it ends, so there is no second bill to keep in step: an ended place keeps its row (`ProgramAssignment`), and the invoice reads the days from it (`lib/payments/billing/licence-places.ts`) under the same claim on the licence clock that bills everyone else.

| How a place ends                                                                  | What its row keeps                             | What is billed                                                 |
| --------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| Cancelled; its member is removed, leaves or is erased; its programme is cancelled | Ends now, or on its own end if that has passed | The days before that day                                       |
| Its last day passes and it is not renewed                                         | Its own end                                    | The days before that day                                       |
| It is past its last day, but the cycle job has not closed it yet                  | Its own end                                    | The days before that day, unless the job is due to carry it on |
| Its contract ends                                                                 | Ends now, or on its own end if that has passed | The last invoice bills the days it was held                    |
| It rolls over, or its programme is replaced                                       | Its days pass to the next row                  | Nothing apart: the next row is counted, or bills its own       |
| Deleted, which is allowed only before it starts                                   | No row                                         | Nothing                                                        |

- **The amount** is the days of everyone who joined or left partway added up, rounded once, on a line of its own. The people who were there for the whole period are on their own line.
- **A day is billed once per person and programme**, however many rows cover it. Places on two programmes are two places.
- **A person never pays twice for a day.** Two places that follow each other are one run of days, and only days on which someone held more places than that are added.
- **Days nobody held are not billed.** A place given today with a start in the past counts from today, and keeps that day through every roll and replacement, however late the cycle job makes them. A place cancelled on an earlier day can't be brought back on its old start (409 `ASSIGNMENT_NOT_ACTIVE`), because its row would cover the days between; the person is added again from today.
- **A started place can't lose its days.** Deleting it, moving its first day, or ending it before today answers 409 `PLACE_STARTED`. Cancel it instead.
- **Dates can't add days nobody had.** Moving a place that hasn't started to a day before today answers 409 `PLACE_START_PAST`, and lengthening one that ended on an earlier day answers 409 `PLACE_OVER`.

**Example.** Two people are on a licence of ₹3,100.00 a month. One leaves on 13 January. The January invoice has ₹3,100.00 for the other and ₹1,200.00 for 12 of 31 days, before GST. February has ₹3,100.00.

A place still counted after its own end is the one the licence job may meet before `advance-program-cycles` does. The bill then asks the question that job asks (`decideCycleTransition()`): a place it would close is taken out of the count and charged for its held days, and one it would roll stays counted.

### A period nobody held a place in

It costs nothing, so the licence job moves the clock past it without an invoice, one period a run, and the day of the month stays. The rows decide, not the count, so someone who joins before a late job has run is not billed for it either. They pay from the day they join. An invoice raised by hand for only the days someone held leaves the rest of that period owed. A term that ends in such a period leaves nothing open, and no renewal reminder is sent while nothing is owed.

**Example.** Everyone leaves in January and one person joins on 10 April. January's invoice has the days used, February and March have none, and April is billed for 21 of 30 days.

### Why the days wait for the period's invoice

**Enforced by** the compare-and-set on the billing clock, which one invoice per period can win.

| Considered                              | Why not                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| An invoice on the day the place ends    | A second way to bill the same days, one small invoice per leaver, and leaving or erasure would fail whenever no invoice can be raised |
| A stored count of days owed per licence | A counter to keep in step with rows that already say it                                                                               |

## Before the organisation closes

Nothing is billed once an organisation is closed. So both closing doors, the owner's `DELETE /api/organizations/[orgId]` and the platform's `DEACTIVATE`, refuse while licence days with a price have no invoice, or a licence invoice is still a draft (`lib/enterprise/licence-closing.ts`). This holds for flat and per-person fees; a per-person licence nobody used owes nothing. No job closes an organisation.

| Who closes it | The answer                                                                                     | How to get to zero                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The owner     | 409 `ORG_WIND_DOWN_REQUIRED`, `licenceDays` or `licenceDrafts`                                 | End the contract, which [invoices the days used](07-contract-lifecycle.md#days-used-before-a-change), then pay. If it had already ended, ask us           |
| The platform  | 409 `LICENCE_DAYS_NOT_BILLED` with each run of days and its amount, or `LICENCE_INVOICE_DRAFT` | [Raise an invoice](07-contract-lifecycle.md#an-invoice-raised-by-hand) for the contract and each run of days, or issue the draft, then close the same day |

The runs are listed apart because an invoice that covers days already invoiced is refused.

**A suspended organisation is invoiced as it is, for its licence only** (`lib/payments/billing/platform-invoice-door.ts`). Anything else answers 409 `ORG_NOT_INVOICEABLE`.

| The platform               | What it may do while the organisation is suspended                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Raises an invoice          | One whole run of open days, from its first to its last, at the amount the server works out. The refusal names each run, and the invoice window starts from the first one |
| Sends a draft made earlier | Any draft that names licence days, once the last of them is over. Its amount is not worked out again: the count and the contract may have changed since it was made      |

A part of a run is refused because each invoice rounds on its own, so two parts priced alone need not add up to the run. No open day lies before the billing clock: the clock only passes days that are on an invoice, cost nothing, or were written off with a voided one.

The organisation's status and its public pages do not change. Its owners are told of the invoice and [can pay it by card](../00-foundations/05-organization-lifecycle.md#what-a-suspended-organisation-can-still-do), or by bank transfer, which the platform notes.

**An invoice and a closing never cross.** Both take the licence clock, then the organisation's row, and the invoice doors read the status last. So a closing that got there first is seen and the invoice is rolled back, whatever it was for.

An invoice that is issued and unpaid blocks an owner's closing (`invoices`), and not the platform's. After that nobody is chased for it, because dunning leaves out closed organisations.

Today is never one of those days, as when a contract is ended.

## Where in code

| What                             | Where                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------- |
| Days of every place              | `lib/payments/billing/licence-places.ts`, `usedLicence()` in `lib/payments/billing/used-licence.ts` |
| Cancel, delete, change the dates | `app/api/organizations/[orgId]/programs/[programId]/assignments/[assignmentId]/route.ts`            |
| Removal, leaving, erasure        | `endMemberPlaces()` in `lib/api/organizations/seat-count.ts`                                        |
| The closing check                | `lib/enterprise/licence-closing.ts`, `lib/enterprise/closing-blockers.ts`                           |
| Tests                            | `__tests__/db/enterprise/licence-endings.db.test.ts`                                                |

## Deprecated & Superseded Approaches

- Charging the whole period for anyone who joined in it. Someone who left was already billed by the day, so joining and leaving had two rules.
- Dropping an ended place from a per-person bill. Only the people still on the licence were charged, so the days a leaver had used were never billed.
- Deleting a place at any time while it had no booking. On a per-person licence that erased days already used.
