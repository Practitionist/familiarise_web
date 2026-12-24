---
title: Extra sessions
type: explanation
audience: engineers changing the free sessions a host adds to a sold class or mentorship
status: live
last-reviewed: 2026-12-24
---

# Extra sessions

What may a host add free to a sold class or mentorship, and what does it never change? An extra is a doubt session or a revision that was not sold. It is a booking of its own, of type `EXTRA_SESSION`, with one session and a link (`extraOfAppointmentId`) to the sold one. It has no payment, refund, earning, strike, make-up or exit right, and it is never a number in the sold series.

## 1. Adding one

The plan's expert or an operator of its host organisation may add one; a co-host and platform staff may not. Look for the order of the refusals.

```mermaid
flowchart TD
  accTitle: Adding an extra session
  accDescr: An extra is refused unless the class or plan still stands and has a learner, a place is free, the length is no longer than usual and the time is open. Otherwise it is created and the learners are told.
  A["host picks a start<br/>and a length"] --> S{"Booking stands,<br/>with a learner?"}
  S -->|"no"| X["409 EXTRA_SESSION_NOT_ALLOWED"]
  S -->|"yes"| N{"A place left?"}
  N -->|"no"| U["409 EXTRA_SESSIONS_USED_UP"]
  N -->|"yes"| T{"Length and time<br/>allowed?"}
  T -->|"no"| R["400 EVENT_TIME_INVALID<br/>or a 409 conflict"]
  T -->|"yes"| C["create, copy seats,<br/>tell learners"]
```

| Rule         | What holds                                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which parent | A published or completed class, or an approved or completed mentorship. A mentorship also needs no dispute freeze, no lost dispute and not a full refund                                                            |
| How many     | One for every four sold sessions, rounded up: 10 sold allow 3. A mentorship counts what it sold less what support refunded (`extraSessionUse()`)                                                                    |
| Numbering    | "Extra 2" keeps its number for ever: the next one follows the highest used, cancelled ones included                                                                                                                 |
| When         | On the half hour, at least 24 hours ahead, at most 14 days after the class's last sold session or the plan's end                                                                                                    |
| Length       | Half-hour steps, no longer than most sold sessions (`usualSessionMinutes()`), because the platform pays for the video                                                                                               |
| Whose time   | Inside the host's published hours and every co-host's, and free for all of them. No override (409 `HOST_OUTSIDE_HOURS`, `COHOST_OUTSIDE_HOURS`, `SCHEDULE_CONFLICT`). It stays busy time after the parent completes |
| Learners     | A class invites all its learners; one who is booked then is counted, not refused. A mentorship's learner being booked refuses it, because nobody else would come                                                    |
| Daily cap    | Outside the class's two-a-day cap                                                                                                                                                                                   |

The same start and length again answers with the extra already there and tells nobody. The write takes the locks of a [class move](./07-rescheduling-flow.md#6-webinars-and-classes), and the confirmed-overlap constraint backs it.

**Example.** Grace's mentorship sold twelve sessions of an hour. Hannah may add three extras. She adds one for Saturday 16 January 2027 at 11:00 IST: two places are left. She cancels it on Wednesday: three are free again, and the next one is "Extra 2".

## 2. Moving and cancelling

|             | Move                                                            | Cancel                                         |
| ----------- | --------------------------------------------------------------- | ---------------------------------------------- |
| Door        | `POST …/extra-sessions/[extraId]/move`                          | `POST …/extra-sessions/[extraId]/cancel`       |
| Notice      | The old and the new time both at least 24 hours ahead           | Any time before it starts                      |
| Checks      | Those of adding. The parent must still stand and have a learner | Only that it has not started                   |
| What stays  | The row, number, length and place in the allowance              | The number. The place comes back               |
| How often   | No limit                                                        | Once; a repeat answers the same                |
| Who is told | Learners get a required bell and email with both times          | Every learner gets the required bell and email |

A move is recorded as that session's history row with its old start. `movedAt` stays empty on purpose: that stamp opens a class seat's [free leave](./27-leaving-removal-and-freezes.md#a-moves-free-leave). The expert and co-hosts who did not act are told too. A cancel is not a host miss, and the notice says the class or plan itself goes ahead.

Only a cancel before the start gives the place back. An extra that started, or that the host missed, stays used.

## 3. When the parent ends

| What happens to the class or mentorship                                           | Its extras still ahead                             |
| --------------------------------------------------------------------------------- | -------------------------------------------------- |
| Class cancelled, by its host, a ban or a maintenance freeze                       | Cancelled in the same transaction                  |
| Host ends the class early                                                         | Cancelled                                          |
| Mentorship ends `CANCELLED`, `EXPIRED` or `REJECTED`                              | Cancelled in the same transaction                  |
| It completes                                                                      | Kept                                               |
| A refund ends the plan learner's place, or a bank dispute is lost, even once over | Cancelled, and the learner and expert are told     |
| A dispute is open on a plan                                                       | They stay; none can be added or moved              |
| A ban of the host of a class whose sold sessions are over                         | Cancelled one by one (a co-host's ban leaves them) |

The cancel notice of the class or plan says that its extra sessions end too. They add nothing to any refund. The bulk cancel of a ban reaches the extras of a finished mentorship when either party is banned.

## 4. Running one

The right to join is read from the seat on the class or mentorship at the moment of joining. The extra's own participant rows only mark each learner busy (`syncExtraSeats()`), so a missing copy can hide nothing worse than a clash and never lets the wrong person in.

| What                                | Follows the parent                                                                                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Room                                | Shaped as a class room or a 1:1 room, and extended as the parent's sessions are. Leaving or losing the seat takes the learner out of it                                      |
| Reminders, calendar file, live bell | Go to the paid learners of the parent                                                                                                                                        |
| Recordings                          | The parent's recording setting, and only with consent from everyone who can be heard. A later joiner sees one by the class's late-joiner setting as it stands when they look |
| Support and erasure                 | Read as the parent's. An expert with an unfinished extra cannot be erased                                                                                                    |
| Platform incident                   | Nothing: a free extra is owed no remedy, so none voids it                                                                                                                    |

**Once it is over** it closes `COMPLETED` whether anybody came or not (`extraSessionVerdict()`). It is never void, no-show or parked, so no refund, strike or review can start from it. The public count of sessions held leaves extras out.

## 5. Decisions

### Why an extra is a booking of its own

**Decided** 23 December 2026 by the owner. **Enforced by** the CHECK `appointment_parent_matches_type`: a parent link exists exactly on `EXTRA_SESSION`, which carries no product id of its own. The database does not check that the parent is a class or a mentorship; the door that creates an extra does.

Hosts wanted to give a doubt session without selling it. The only way had been a free public webinar, which strangers could join and which had no link to the class. With a separate type the failure is the safe one: a reader that does not know it shows too little.

| Considered                         | Why not                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| A hidden free webinar with a link  | Every public reader of webinars needs a new filter, and a missed one sells it |
| A flagged session inside the class | One missed filter changes a refund, an earning or the class's end             |
| Invite only some learners          | Not offered for now                                                           |

**Example.** Ten sold sessions allow three extras. Beyond that the host sells a new class or plan.

A build from before 23 December 2026 cannot read an extra's row, so rolling back that far needs the extra rows removed first.

## Where in code

- `lib/booking/{extra-session-doors,extra-session-rules,extra-session-parent}.ts`
- `lib/booking/{extra-session-seats,extra-session-end,extra-sessions}.ts`, `cancelExtrasAhead()` in `lib/booking/transitions.ts`
- `app/api/appointments/[appointmentId]/extra-sessions/`
- Tests: `__tests__/booking/extra-session-doors.test.ts`, `__tests__/db/booking/extra-session-kind.db.test.ts`

## Deprecated & Superseded Approaches

- A free public webinar used as a class's doubt session.
