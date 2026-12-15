# ADR: One return per class session, enforced by the database

- **Status**: Accepted for the first pull request; the three owner choices below are built at their defaults until the owner answers.
- **Date**: 2026-12-15
- **Author**: Platform engineering
- **Related**: [Refunds](../finance/30-refunds-disputes/01-refunds.md) ("A class session goes back once"); [Cancellation flow](../booking/08-cancellation-flow.md) ("A release closes the class sessions it settles"); [Schema reference](../booking/21-schema-reference.md) (`SessionReturn`); [A once-only rule with many entry points](../../.claude/skills/schema/references/sidecars-as-migrations.md).

## Context

A class seat's money or credit can go back for one session through many doors:

- the make-up-or-refund sweep;
- a learner's skipped make-up;
- an operator's session refund;
- a platform incident;
- an owed marker and its drive;
- the operator's partial credit return;
- the organisation wallet rail;
- every seat release (leave, exit right, conduct removal, lost dispute, moderation, whole-class cancel, admin whole-event refund, class end).

Each door checked for itself, by parsing refund keys, that the session had not already gone back. Several review rounds each found a door that missed a case. The root `AGENTS.md` prefers a Postgres rule to a check in each caller.

## Decisions

1. **The rule is a CHECK.** `SessionReturn` holds one row per payment and session number (`UNIQUE (paymentId, ordinal)`) with the session's unit, a cap and what it got back. `CHECK (0 <= returnedPaise <= LEAST(capPaise, unitPaise))` refuses a return that would take the session past its unit in all, whichever door sends it. Migration `20261215100000_session_return_ledger`.
2. **The total accumulates, and each change is an entry.** A partial refund leaves the rest of the unit returnable. `SessionReturnEntry` records each change (signed, with the key or refund behind it), append-only. A deferred trigger proves at commit that the row's total is the sum of its entries. This lets a failed refund give back exactly what it recorded, and a revived one take it again.
3. **A release closes rather than "writes the full unit".** A leave can price the sessions it settles below their unit (the notice ladder). So a release adds what it actually returns and lowers the cap to the new total. Returned stays true to the money, and no later door returns more. A refund that fails after the close lowers what was returned but not the cap, so exactly its amount becomes returnable again.
4. **Units sum to the price.** `unit = floor(value / sessions sold)`. The remainder sits on row 0, the seat's residue, which only a seat-level return fills. No door's amount changes. For example, a ₹1,000 seat over 3 sessions has rows of ₹333.33 each plus ₹0.01. A session refund pays ₹333.33, and a leave after session 1 pays ₹666.67 (rows 2, 3 and 0).
5. **Units follow the payment's current amount.** An organisation seat's amount moves when an overage base is carved, restored or carved again, and when an invoice credit note lands. Every write re-bases the payment's rows. A session that already got back more than a lowered unit keeps what it got as its unit and cap. No other session's door is refused, and that session takes nothing more. After such a clamp the rows can sum to more than the payment's current amount, and that is the true record: the session was returned at the price it had then. A closed session keeps the cap its release set: a lowered unit limits it only while the unit is lowered. A re-base changes no returned total, so it writes no entry.
6. **One writer.** `lib/booking/session-returns.ts` is the only code that touches the tables. An ESLint rule guards that in part: it refuses `tx`, `db`, `prisma` or `client` access and raw SQL naming the tables in `.ts` files under `lib/`, `app/`, `scripts/`, `jobs/`, `utils/` and `actions/`, so review still checks ownership. Every call of `refundPayment` and `refundBookingPayment` declares a required `sessionReturn` scope:
   - `session`: one class session, by its occurrence;
   - `obligation`: a marker's drive, or a release's follow-up refund, already recorded under its key;
   - `payment`: no class session.

   Where the writes happen:
   - A marker under a session key records the session when it is stamped.
   - A release closes in `releasedSeatSharesTx`; class end closes in `classEndSharesTx`. A whole roster costs a fixed number of statements.
   - The whole credit rail closes every session.
   - The partial credit return places its credit on missed (live seat) or undelivered (released seat) sessions, earliest first.
   - A refund that fails or is cancelled gives back what it recorded.
   - A revived refund takes it again as far as there is room and never refuses money the bank may have paid; only once it is paid does any excess become one `session-return-over:<refundId>` item.
   - A reservation the gateway's own refund row replaces hands its hold to that row, or gives it back when that refund failed.

7. **Class seats only.** A webinar seat is one session, and the payment cap already stops a second whole return. A mentorship plan's sessions are re-booked as new occurrences, so a session number is not stable there. That needs its own design.
8. **The key-based checks stay** (`lib/booking/session-number-refunds.ts`) until the returns made before the table are covered. The ledger refuses what they miss. A session owed by hand behind another door's marker is not recorded at its hold, because the release that follows folds that held top-up into its own share.

## Owner choices, built at their defaults

1. **After a partial session refund, may a later session door return the rest?** Built: today's behaviour. The key checks refuse a second per-session refund of a session, and only a release pays the rest. The ledger would allow the rest.
2. **An operator's or support's refund of an amount with no session named.** Built: unattributed, as today. The ledger ignores it, and the next release is left to a person.
3. **Backfill.** Built: none. Both guards stay.

## Consequences

- A door that misses a check no longer pays twice: the database refuses it with the existing `SESSION_ALREADY_REFUNDED` ("This session can no longer be refunded.").
- A release whose sized share is more than its sessions have room for is refused and rolls back. That is a double return the old netting missed.
- The previous build writes no rows, so it is unaffected by the new tables. Its returns stay guarded by key.

## Deprecated & Superseded Approaches

- A class session's "already returned" decided only by parsing refund and marker keys in each door (`sessionNumberRefunded`, `sessionKeyAlreadyReturned`). It still runs alongside the ledger until the older returns are covered. Then it goes.
