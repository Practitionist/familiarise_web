# ADR: A held whole-event refund pays at most what was approved

- **Status**: Accepted by the owner on 2026-12-12 for issue #3446 ("a held whole-class or whole-webinar refund pays what is refundable when it runs, not what was approved").
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: [Admin money doors](../finance/70-operations/02-admin-money-doors.md), [Refunds](../finance/30-refunds-disputes/01-refunds.md), [Chargebacks and released seats](../finance/30-refunds-disputes/02-chargebacks.md)

## Context

An operator can refund a whole class or webinar from the legacy refund door (`POST /api/admin/refunds` with a `classId` or `webinarId`). Above ₹25,000 the door answers 202 and waits for a second admin, who approves the amount the proposal was priced at (`OpsActionProposal.amountPaise`). The door priced the event at every paid seat's refundable balance, but the run, which happens when the second admin approves, sized each seat again from what was refundable at that moment and never read the approved figure. A seat whose pending refund failed between the request and the approval was therefore refunded in full, so the event could pay more than the second admin cleared. A class was also priced above what it would pay, because the run pays a class seat only the sessions it was not delivered.

The single-payment refund already sends exactly the figure that was priced or approved and refuses a moved figure with 409 `REFUND_QUOTE_CHANGED`. The owner decided how the event path differs: the held refund is sized when it is approved, it never pays more than was approved, and when less is available at run time, for example because part was already refunded, it pays the lower amount and operations are alerted once per run, never once per seat.

## Worked example

A webinar has two paid seats at ₹20,000 (2,000,000 paise) each. On Sat 12 Dec 2026 at 11:00 IST Olivia Brown asks to refund the whole webinar.

1. The door prices the refund by the run's own seat plan: both seats are live and owe their full balance, so the price is ₹40,000. That is above ₹25,000, so the door answers 202 and the proposal records `amountPaise` 4,000,000.
2. At 11:30 a support agent refunds ₹5,000 of the first seat through the issue door.
3. At 12:00 Patrick Brown approves. The run plans the seats again inside the transaction that stamps their owed markers: ₹15,000 for the first seat and ₹20,000 for the second, ₹35,000 in all. That is not above the ₹40,000 cleared, so both markers are stamped and the gateway is asked for ₹15,000 and ₹20,000.
4. The plan was ₹5,000 below what was cleared, so the run sends one Sentry warning, `refund.event.below-cleared`, with `clearedPaise` 4,000,000 and `plannedPaise` 3,500,000.

Had the ₹5,000 refund been pending at 11:00 rather than sent at 11:30, the price would have been ₹35,000. If that refund then failed before Patrick approved, the run would plan ₹40,000, which is above the ₹35,000 cleared, so the approval answers 409 `REFUND_QUOTE_CHANGED` with `clearedPaise` 3,500,000 and `quotePaise` 4,000,000, no seat is stamped and no money moves. Olivia opens the refund again at ₹40,000.

A class works the same way with its own sizing. An ₹40,000 seat of eight ₹5,000 sessions with two delivered is priced at ₹30,000, the undelivered share, and the approved run pays exactly ₹30,000 with no warning.

## Decisions

1. **The approved figure is the one already recorded.** No column is added. The proposal's `amountPaise` is what the second admin cleared; `withOpsAction` hands it to the run as `priced`, as it does for a single payment, and an unheld request carries the figure it was priced at.
2. **The price is the run's own plan.** The door prices a whole-event refund with `quoteWholeEventRefunds`, the read-only plan the cancel preview uses, under the door's own `admin-event-refund` keys, so a re-run replays its own earlier refunds when priced exactly as when it runs. A class is priced at its seats' undelivered shares and a webinar at its live seats' balances. The previous upper bound, every paid seat's balance, is deleted.
3. **Never more than was cleared.** `refundWholeEventPayments` takes an `assertPlanned` check that runs on the plan's cash inside the stamping transaction, before any marker is written. The admin door passes `assertNotAboveCleared` (`lib/backoffice/refund-doors.ts`), which refuses a larger plan through `assertQuoteUnchanged`, the single-payment refusal, so the code, status and fields are the same. A throw rolls the transaction back, so nothing is stamped or sent.
4. **Less is paid as planned, with one alert.** A smaller plan is stamped and driven as usual. The run compares the plan's cash (`plannedPaise` on the summary) with the cleared figure once, after the drive, and sends one warning when it is lower. The seats are not listed one by one; the event and the two figures identify the run.
5. **The ceiling holds after the run.** Each seat's drive sends at most its marker's amount, and the retry sweep drives the same markers, so the inline bite, the sweep and any re-drive together never pass the stamped plan.
6. **Credit restorations carry no cash.** A credit-funded seat's marker has no amount, so it counts as nothing in both the price and the plan, as it did in the preview.

## Consequences

- **The money triggers see ordinary writes.** The run stamps markers and drives them through the existing refund writer, so the refund cap trigger, the ledger triggers and the payment-legs sum hold without change; the database-tier suite runs them on Postgres.
- **A class refund may now run without a second admin.** Pricing a class at its undelivered share instead of every seat's balance can bring it under ₹25,000, in which case it runs at once, as any refund of that size does.
- **A replay prices at its full share.** A re-run of the admin door plans its own earlier refunds again under their keys, and they replay without moving money, but the price still counts them, so a re-run above ₹25,000 waits for a second admin.
- **A proposal priced before this change** carries the old upper bound. Its run pays the plan, which is never above that bound, and alerts once.
- `__tests__/db/booking/admin-event-refund-approved-amount.db.test.ts` pins the three cases through the real admin, issue and approval routes: a webinar approved at ₹40,000 and run after a ₹5,000 partial refund pays ₹35,000 and alerts once; one approved at ₹35,000 while ₹5,000 was pending is refused when that refund fails, with no marker stamped and nothing sent; and a class is priced at and pays its ₹30,000 undelivered share with no alert.
