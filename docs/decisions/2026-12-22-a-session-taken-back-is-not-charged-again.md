# ADR: A class session a learner already took back is not charged to them again

- **Status**: Accepted by the owner on 23 December 2026, with the figures below for every door, a learner's own leave included.
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: [class series money rules](2026-09-25-class-series-money-rules.md) (sections 3, 6 and 7), [chargebacks](../finance/30-refunds-disputes/02-chargebacks.md) (section 5), [cancellation flow](../booking/08-cancellation-flow.md)

## Context

A learner can take one class session's share back and keep the seat, for example by skipping a make-up. The class then holds that session without them. When the seat later ended, the session counted as delivered, and its refund was still subtracted from the sessions left. The learner paid for the session they had given back.

The rule was already decided. The class series record says a buyer is never short at the series level (section 3) and that a skipped make-up returns that one unit (section 6). The owner's decision of 3 December 2026 takes off what was paid "for those same sessions", the undelivered ones. A held session is not one of them.

## Decision

1. **A session number whose share went back is neither delivered to that seat nor still owed.** Its refund is never subtracted from another session. A refund in flight, an owed one not yet sent, and a hand refund recorded for the session count like a sent one.
2. **A learner's own leave prices each session by notice.** A returned session that notice would price at half, or a session under way that a leave forfeits, no longer takes the difference from the others.
3. **One sizing for every door.** The leave, the exit right, an organiser's removal, a ban, a conduct removal, a lost dispute, a class cancel and every preview use it.

## Worked example

An ₹8,000 seat of eight ₹1,000 sessions. Session 3 was already refunded (₹1,000). The figure is what the closing door sends; the total includes the ₹1,000.

| Case                                            | Door                | Before | Now    | Total now |
| ----------------------------------------------- | ------------------- | ------ | ------ | --------- |
| Sessions 1 to 3 held                            | Every door          | ₹4,000 | ₹5,000 | ₹6,000    |
| Sessions 1 and 2 held, session 3 in 12 hours    | Learner's own leave | ₹4,500 | ₹5,000 | ₹6,000    |
| The same                                        | Every other door    | ₹5,000 | ₹5,000 | ₹6,000    |
| Sessions 1 and 2 held, session 3 under way      | Learner's own leave | ₹4,000 | ₹5,000 | ₹6,000    |
| The same                                        | Every other door    | ₹5,000 | ₹5,000 | ₹6,000    |
| Only session 1 held, and session 1 was refunded | Every door          | ₹6,000 | ₹7,000 | ₹8,000    |

## Limits

- The make-up of a session a platform problem took is priced in full until it starts, so giving it back takes one full session off, as for any session priced in full. A refund an operator sent from a parked seat's row (`seat-share:`) counts against the whole share, and a goodwill refund never counts as a returned session.
- Never above what is left on the payment.
- At most one session's price per session number. A second refund of the same session is still subtracted.
- An operator's refund that names no session still goes to a person, an admin whole-class refund and a lost dispute's return are still subtracted, and a seat paid in credit is unchanged.
- A seat with no returned session gets the same figure as before.

`__tests__/payments/seat-share-returned-session.vt.test.ts` pins each figure above and each limit.
