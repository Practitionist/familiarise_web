---
title: ADR B12, the allocator takes the earliest time that fits
type: explanation
audience: engineers changing auto-scheduling or its ordering
status: live
last-reviewed: 2026-12-24
---

# ADR B12: the allocator takes the earliest time that fits

Why does auto-schedule take the earliest time? Auto-scheduling picks the earliest time that satisfies every hard rule, with one refinement for plans and classes: it first tries to leave a free day between sessions. It optimises nothing else. **Enforced by** `findAvailableSlots()` (`lib/booking/allocation/search/find-available-slots.ts`), which `autoAllocate()` calls.

## 1. The order of the search

The search walks days forward, then each day's available spans in time order, then every half-hour start. The first candidate that holds a whole session is placed, the counters move, and the same day is tried again while its cap allows.

| Event        | Where it looks                | Order                                                                                              |
| ------------ | ----------------------------- | -------------------------------------------------------------------------------------------------- |
| Consultation | The next 8 weeks              | The earliest block of the session's length                                                         |
| Webinar      | The next 4 weeks              | The same                                                                                           |
| Mentorship   | The open plan week only       | Days with a free day between, then any day, one session a day                                      |
| Class        | The class's scheduling period | Days with a free day between, then one a day, then two a day; `sessionsPerWeek` each calendar week |

The hard rules are published hours, the expert's and learner's live bookings, every accepted co-host's published hours and bookings for a webinar or class, the lead time (15 minutes, 2 hours for an unpaid request, 24 hours for a one-sided move), the per-day cap (`sessionCaps.ts`), the class's weekly ceiling and the period.

**Example.** Priya's mentorship has 3 sessions to place in the week from Monday 11 January 2027, and Hannah is open every day. Auto-schedule places Monday, Wednesday and Friday, not Monday, Tuesday and Wednesday. If Hannah publishes only Monday and Tuesday, the spaced pass places one and the packed pass places the second, because spacing never costs a session.

## 2. Preferences and co-hosts

A learner's stated preference from a released session (time of day, weekdays or weekends) is applied only to candidates that are already legal. The sweeps that accept only a full match run first and are always followed by the same sweep without the filter, so a preference changes which time is chosen and never whether one is found. With no preference the walk is exactly first-fit. Bands are read in the event's scheduling time zone.

A co-host narrows the candidates, not the order. Every half hour a co-host has not published, or is busy in, counts as booked (`loadCohostBlockedStarts()`), read once per run before the first search. A host open Tuesday 09:00 and Wednesday 11:00, with a co-host open from Wednesday 10:00, gets Wednesday.

The preference and spacing sweeps may spend at most half of the search time left (the ceiling is 10 seconds), so the packed sweep always gets the rest. A search cut short answers `SEARCH_TIMEOUT`, never a shortage ([allocation codes](./01-architecture.md#4-auto-allocation)).

## 3. Sessions that do not fit

A short period answers `SLOT_SHORTAGE` with how many whole sessions fit. With `allowPartial` (expert and staff only) those are placed and the rest stay owed. A period already over answers `PERIOD_ENDED`, and unheld sessions are refunded when the plan settles.

## 4. Non-goals

- **No fragmentation rule.** The allocator does not try to leave a bookable remainder or avoid splitting a long free block.
- **No balancing across weeks, weekdays or times of day.** Apart from the free day between sessions, a balanced shape can be asked for as a preference but is never the default.
- **No cost function.** No weights, and no score other than the preference.
- **No fairness between sessions.** Session k is placed by the same rule as session 1.

## Why

Earliest-fill is cheap, easy to explain to the person whose calendar it touches, and deterministic: the same availability gives the same plan, so a retry is reproducible and auditable. A richer objective costs search time or a scoring function nobody can state, to buy a property no party has asked for. A scoring function that filtered was rejected: an earlier browser allocator that did so answered "no slots" when the whole afternoon was free.

The case for fragmentation or balance rests on several claimants needing a usable chunk. Each placement here is one session inside one expert's own hours, so a leftover block denies nobody.

**Look again when** a second claimant for the same hours appears, or experts ask for a different shape than their availability can force. Today an expert shapes a plan by choosing which days and hours to publish.

## Where in code

| Concern                                  | Location                                                                                                 |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| The day-by-day walk and the sweeps       | `findAvailableSlots` → `sweepPeriod` (`lib/booking/allocation/search/find-available-slots.ts`)           |
| One block in one row, and one-off events | `bestFittingBlockInRow`, `bestBlockForSingleSession` (`lib/booking/allocation/search/blocks.ts`)         |
| A custom row's days                      | `customRowDaySlices` (`lib/booking/allocation/search/recurrence.ts`)                                     |
| Preference scoring                       | `utils/scheduling-engine/preferenceScoring.ts`                                                           |
| Caps                                     | `utils/scheduling-engine/sessionCaps.ts`                                                                 |
| The mentorship's plan week               | `mentorshipEntitlement()` in `lib/booking/entitlement.ts`, set in `lib/booking/allocation/event-data.ts` |

Tests: `__tests__/booking-algorithm/mentorship-week-spread.test.ts`, `__tests__/booking-algorithm/custom-row-day-slices.test.ts`.

## Deprecated & Superseded Approaches

- A search that ignored co-hosts, so auto-schedule answered 400 on every attempt although a shared series existed.
- Matching a custom row to its start day only, which offered only the first 24 hours of a row spanning days.
- Placing a whole mentorship in one run, filling each week in turn. A mentorship is placed one plan week at a time.
