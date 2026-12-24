# ADR: A host can add free extra sessions to a sold class or mentorship

- **Status**: Accepted by the owner on 23 December 2026. Built so far: the booking kind and its safeguards, and adding, cancelling and joining an extra on a class page. Recordings, mentorship extras and moving an extra followed on 24 December 2026.
- **Date**: 2026-12-23
- **Author**: Platform engineering
- **Related**: [class series money rules](2026-09-25-class-series-money-rules.md), [event types](../booking/02-event-types-and-validation.md), [schema reference](../booking/21-schema-reference.md)

## Context

Hosts want to give a doubt session or a revision without selling it. The only way was a free public webinar, which strangers can join and which has no link to the class. Adding a session to the class itself would change what was sold: refunds, earnings and the class's end all count the class's sessions.

## Decision

An extra session is a booking of its own, of kind `EXTRA_SESSION`, with one session and a nullable link to the sold booking (`Appointment.extraOfAppointmentId`).

1. **Free, and outside everything sold.** No refund, earning, strike, make-up or exit right, and never a number in the sold series.
2. **At most one per four sold sessions, rounded up.** 10 sold sessions allow 3. The same rule holds for a mentorship, which counts the sessions it sold less the ones support refunded. Beyond that the expert sells a new class or plan.
3. **The whole class is invited**, or the mentorship's one learner. Inviting only some learners is not offered for now. A learner who is booked elsewhere then is a warning on a class and a refusal on a mentorship, because nobody else would come.
4. **Up to 14 days after** the last sold session or the plan's end.
5. **24 hours' notice** to add or move one. A move needs it before the old time and before the new one, keeps the other limits of adding, and leaves the extra its number, its length and its place in the allowance.
6. **No longer than the class's own usual session**, in half-hour steps. The platform pays for the video.
7. **A cancel before the start gives the place back.** An extra that started, or that the host missed, stays used. Cancelling the class, or ending the plan early, cancels its extras still ahead; one that ran its course keeps them.
8. **On an organisation's class or plan**, the named expert and the organisation's operators may both add one.
9. **Recordings.** An extra is recorded by the class's own recording setting, and only on the yes of everyone who can be heard, as any class session is. A learner who joined after it ran sees its recording by the class's late-joiner setting as it stands when they look, so switching it on later also covers people who already joined.

The right to enter an extra is read from the seat on the class or mentorship at the moment of joining. The extra's own participant rows are a calendar copy: a missing one can hide a reminder, and never lets the wrong person in.

## Options not chosen

- **A hidden free webinar with a link to the class.** Every public reader of webinars would need a new filter, and one that was missed would show or sell a private session.
- **A flagged session inside the class.** One missed filter would change a refund, an earning or the class's end.

With a separate kind the failure is the safe one: a reader that does not know it shows too little.

## Consequences

- Readers that start from a session, not from a class, had to learn the kind. They are the busy-time filter, the outcome sweep, room access and creation, recording retention, reminders, the calendar file, support, erasure, the maintenance freeze, platform incidents and the public count of sessions held.
- A build from before this change can't read an extra's row, because its database client does not know the kind. Rolling back after the first extra exists needs those rows removed first.
- The database does not check that the parent is a class or a mentorship. The door that creates an extra must.
- An expert with an extra that has not finished can't be erased.

`__tests__/db/booking/extra-session-kind.db.test.ts` inserts extras by hand and shows that no refund, class end or count changes.
