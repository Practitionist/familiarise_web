# ADR: A sold webinar or class series moves at most twice, and the host's own hours only warn

- **Status**: Accepted by the owner on 23 December 2026.
- **Date**: 2026-12-23
- **Author**: Platform engineering
- **Related**: [moving one session of a sold class](2026-12-22-a-host-can-move-one-session-of-a-sold-class.md), [rescheduling flow](../booking/07-rescheduling-flow.md)

## Context

A host could move a sold webinar or a sold class's series any number of times, and each move reopened the full refund for every buyer. The move of one session had to fit the host's own published hours, while the series and the webinar did not.

## Decision

1. **A sold webinar or class series moves twice.** The third time it is refused (409 `MOVE_LIMIT_REACHED`), and the screen says to cancel instead.
2. **Only moves made while a learner holds a confirmed seat count.** A checkout that is not paid is not a sale. Moves made before this rule shipped don't count, and neither does "Move this session", which stays once per session.
3. **The host's own published hours warn and never block**, in all three moves, whoever makes the move. A co-host's published hours still block.

The count is read from the booking's history. Each moved session's row carries `SOLD_MOVE_REASON` (`lib/booking/event-move-limit.ts`), and the rows of one move share one instant, so a series of eight counts once. No column was added. The older words on earlier rows are what keeps them out of the count.

## Consequences

- A move to the time the event already has is refused, so a repeated request can't use up a move.
- Changing the text of `SOLD_MOVE_REASON` would reset every event's count.
- A free extra session still has to fit the host's own hours; this rule is about moves.

## Deprecated & Superseded Approaches

- **The host's hours blocked the move of one session** (409 `HOST_OUTSIDE_HOURS`), from 22 to 23 December 2026.
- **Unlimited moves** of a sold webinar or series.
