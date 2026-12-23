# ADR: A class is created without a calendar

- **Status**: Accepted by the owner on 23 December 2026.
- **Date**: 2026-12-23
- **Author**: Platform engineering
- **Related**: [scheduling surfaces](2026-11-09-scheduling-surfaces-and-feasibility.md), [event seat waitlist](2026-11-07-event-seat-waitlist.md), [event types](../booking/02-event-types-and-validation.md)

## Context

The class editor asked for a first session and repeated its weekday and time. Manage timings does the same job with a weekly pattern, a calendar and co-host checks. A host had to pick dates before they could publish, and then often picked them again.

## Decision

1. **Two steps.** The editor saves the class with no date and opens Manage timings, which offers "Do this later". The late-join settings stay in the editor.
2. **A class can be published without times.** Its page says "Dates to be announced", offers "Notify me when dates are set" and has no way to pay.
3. **It sells once every session has a time.** This is the checkout rule that already existed. A class with some of its sessions placed is still not for sale.
4. **People waiting are told once**, when the last missing session is placed.
5. **A webinar is unchanged**: it needs its time before it is published.
6. **The 1:1 editors say what the expert's open hours allow.** A mentorship reads "Your open hours can fit about N sessions a week"; a consultation or a mentorship with no open hours warns and links to Availability.

## Worked example

On Friday Asha publishes an eight-session class and presses "Do this later". Ravi opens it, sees "Dates to be announced" and asks to be told. On Sunday she sets Mondays and Thursdays at 18:00. Ravi gets one bell and one email with a link to enrol. On Tuesday she moves the whole pattern to 19:00, before anyone has bought; Ravi hears nothing more.

## Limits

- **An organisation's class form keeps its required "First session"**, and its class is created with every session dated. Organisations have no timings page yet, so an undated class would leave their manager with nowhere to set the times. The create route accepts both.
- Classes already published are not changed.
- The programs list has no order by date, so an undated class keeps its place there. Within a class page, an undated batch comes after dated ones. The sitemap still lists only classes with a session ahead.
- "Take a waitlist when sold out" does not touch this list: an undated class always takes names, and turning the switch off keeps them until its dates are set.
