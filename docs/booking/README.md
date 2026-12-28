---
title: Booking documentation
type: reference
audience: engineers and agents who change booking
status: live
last-reviewed: 2026-12-24
---

# Booking documentation

How an expert's time is offered, held, sold, moved, cancelled and judged. New here: read [the booking system HLD](../start-here/01-booking-system-hld.md), then [the overview](./00-architecture-decisions.md). Money rules live in [finance](../finance/README.md), and organisation rules in [the enterprise docs](../enterprise/README.md).

## Which page do I read?

| My question                                                     | Page                                                                    |
| --------------------------------------------------------------- | ----------------------------------------------------------------------- |
| What are the parts, and which rules always hold?                | [Overview and decisions](./00-architecture-decisions.md)                |
| Who calls whom when times are picked and written?               | [Detailed design](./01-architecture.md)                                 |
| What can an expert sell?                                        | [Offerings and validation](./02-event-types-and-validation.md)          |
| How do published hours become bookable times?                   | [Hours, intervals and sessions](./03-interval-math-and-calculations.md) |
| Which route does what?                                          | [API reference](./04-api-reference.md)                                  |
| A booking looks wrong. What do I check?                         | [Troubleshooting](./05-troubleshooting-and-changelog.md)                |
| What happens from purchase to completion?                       | [Booking lifecycle](./06-booking-lifecycle.md)                          |
| Who may move a session, and at what cost?                       | [Rescheduling](./07-rescheduling-flow.md)                               |
| Who may cancel, and what goes back?                             | [Cancellation](./08-cancellation-flow.md)                               |
| How is a trial booked, paid and converted?                      | [Trials](./09-trials.md)                                                |
| What does a checkout write on the booking?                      | [Checkout](./10-checkout-payment-integration.md)                        |
| How is a request made, answered, paid and expired?              | [Requests and approval](./11-requests-and-approval.md)                  |
| What stops two people taking one time?                          | [Concurrency and locking](./12-concurrency-and-locking.md)              |
| What does each sweep change?                                    | [Booking sweeps](./13-cron-jobs-and-background-tasks.md)                |
| How do I run and test booking code?                             | [Running and testing](./14-local-development-and-testing.md)            |
| Which rule, enforced by what, up to the sale?                   | [Checklist](./15-checklist.md)                                          |
| Which rule holds after the sale?                                | [Rules after the sale](25-rules-after-the-sale.md)                      |
| How does a plan or a class run?                                 | [Plans and classes](./16-recurring-events-journey.md)                   |
| What changes when an organisation pays?                         | [Organisation-funded checkout](./17-org-funded-checkout.md)             |
| Which status may become which?                                  | [State machines](./18-state-machines.md)                                |
| How do wall-clock times and DST work?                           | [Time zones](./19-dst-and-timezone-posture.md)                          |
| What does one calendar poll cost?                               | [Availability grid cost](./20-availability-grid-cost.md)                |
| What are the tables and their guards?                           | [Schema reference](./21-schema-reference.md)                            |
| What does a buyer see when picking a time?                      | [Booking dialog](./22-explore-booking-dialog.md)                        |
| Why does auto-schedule take the earliest time?                  | [Earliest-fit](./23-allocator-objective-earliest-fit.md)                |
| What happens to a payment or seat on the wrong side of a start? | [Late joiners](./24-late-joiners.md)                                    |
| What is a session recorded as, and what does it cost?           | [Session outcomes](./26-session-outcomes.md)                            |
| What if someone leaves, is removed, banned or disputes?         | [Leaving, removal and freezes](./27-leaving-removal-and-freezes.md)     |
| How does a host add a free session?                             | [Extra sessions](./28-extra-sessions.md)                                |
| What are all the rules, their numbers and who can change them?  | [Rules at a glance](./29-rules-at-a-glance.md)                          |
| What happens to pay for a session later ruled not held?         | [Pay for a session not held](./30-pay-for-a-session-not-held.md)        |

## Reading order

1. [The HLD](../start-here/01-booking-system-hld.md), then [the overview](./00-architecture-decisions.md).
2. [Offerings](./02-event-types-and-validation.md) and [hours to times](./03-interval-math-and-calculations.md).
3. [Detailed design](./01-architecture.md) and [concurrency](./12-concurrency-and-locking.md).
4. [Checkout](./10-checkout-payment-integration.md), [requests](./11-requests-and-approval.md) and [trials](./09-trials.md).
5. [Lifecycle](./06-booking-lifecycle.md), then [moves](./07-rescheduling-flow.md), [cancels](./08-cancellation-flow.md), [outcomes](./26-session-outcomes.md) and [plans and classes](./16-recurring-events-journey.md).

## Related

- [Calendar links, the 15-minute reminder and "host is live"](../decisions/2026-11-07-attendee-comms.md) and [the sold-out notify-me list](../decisions/2026-11-07-event-seat-waitlist.md).
- [Scheduling glossary](../enterprise/00-foundations/06-scheduling-glossary.md), [notifications](../notifications/README.md), [support](../support/README.md).
- The agent-run QA cases in `prompts/booking-qa/`, and the agent skill in `.claude/skills/booking/`.
