# ADR: A host can move one session of a sold class

- **Status**: Accepted by the owner on 22 December 2026.
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: [scheduling surfaces](2026-11-09-scheduling-surfaces-and-feasibility.md) (decision 5, the series move), [class series money rules](2026-09-25-class-series-money-rules.md), [a session taken back is not charged again](2026-12-22-a-session-taken-back-is-not-charged-again.md), [rescheduling flow](../booking/07-rescheduling-flow.md)

## Context

A host who could not hold one session of a sold class had two choices: move every upcoming session to a new weekly pattern, or cancel the session and owe a make-up, which counts as a miss. Neither fits a class that moves from Tuesday to Wednesday once.

## Decision

1. **The host moves chosen sessions, and learners are told at once** with every old and new time in one notice, by bell and required email. It is not a miss. The session keeps its number, its room and its recordings.
2. **24 hours at both ends.** The session starts at least 24 hours from now, and so does its new time. Closer than that, the host cancels it and owes a make-up.
3. **Once per session.** A second change is a cancel and a make-up. A make-up cannot be moved this way. A session the whole-series move already moved may still move once.
4. **No override.** The new time is inside the published hours of every accepted co-host, and free for all of them and the host. The host's own hours only warn since [23 December 2026](2026-12-23-how-often-a-host-may-move-an-event.md). Two sessions a day at most.
5. **All or nothing.** The door takes a list of up to ten sessions, so the notice can name each one. The first screen moves one.
6. **Only that session's share may be taken back.** A learner who bought before the move and holds the session may give it up until it starts, and keeps the seat. The move does not open the whole-class free leave; leaving the class stays on the platform ladder. A learner who is busy at the new time is told so and never blocks the move.
7. **An unsold class uses Timings**, as its session cancel does.

## How it is recorded

The move is one history row on the session (`Host moved this session from <old start>`), written with the move. "Moved once", the old time and "bought before the move" are read from it. The session is not stamped `movedAt`, because a stamped next session refunds everything left when a learner leaves the class.

The share goes back under the session's own refund key, the one a skipped make-up and the 14-day job use. So a session number is refunded once, whether the host cancels it later, the make-up window lapses, the class is cancelled or ends, or an incident covers it. A seat paid in referral credit gets one item for a person per session number. A free seat has nothing to take back and gets no offer.

## Considered

- **Opening the whole-class free leave, as the series move does.** Rejected: one changed date would let every learner leave with a full refund.
- **A waiting state in which learners accept the new time.** Rejected: the host decides, and a learner who cannot come has the share back.
- **A column for the move.** Not needed: the history row carries the session, the old start and the instant.

## Known limits

- A session returned in credit names no session on its refund, so that session's room stays open to the learner. A cash seat's room closes with its refund (see the [cancellation flow](../booking/08-cancellation-flow.md), "A refunded session's room is closed").
- The screen moves one session at a time; the door already takes several.
