# Practice money and the go-live moment

Before launch a platform takes test payments that look like real ones in its own database. Draw one line between them and keep every rule on it.

- **One moment, one file.** One setting holds the instant real money starts (`PAYMENTS_LIVE_FROM`), and one file reads it (`lib/payments/go-live.ts`). Every reader asks that file; none compares dates itself.
- **Date a payment by the gateway.** The signed capture event proves the time; without one, the payment's start, and only if that is after the moment. What nobody can prove is practice money, with a warning to a person. Our own clock never decides, because a stored event can be processed days later. A bank transfer staff recorded is real. A payment no gateway took, such as one from a wallet, counts from its creation.
- **Practice money does nothing afterwards:** no payout to an expert or a host, no wallet balance to spend, no proof that a sponsor pays, no tax invoice, number or credit note, no line in the tax register, no turnover, no referral credit, no first purchase. An unpaid practice invoice voids itself, and until it does nobody is asked to pay it and it stops no booking.
- **Take nothing away early.** The setting is made shortly before the moment, so whatever ends practice money waits until the moment has passed. An unpaid order from before it can still become real, so it keeps what it holds.
- **Uncount what you take back:** totals and limits lose what was first counted, not what is left of it.
- **Refuse where the thing is spent or made,** and let a job clean up after. A rule only a job enforces leaves minutes open.
- **Pick the safe side while the moment is not set.** Payouts do not run live, and no tax number is taken. A wrong value stops both, never counts as "not set", and still lets a refund of an existing invoice have its credit note.
- **Never undo a statutory number.** One that a practice sale took stays, is left out of the register and goes to the accountant.

Detail: [practice money and the go-live moment](../../../../docs/finance/40-payouts/11-practice-money-and-the-go-live-moment.md).

## Where a money setting lives

- Settled: code, with no switch.
- Changes often: a row an admin edits with a reason, sent with what the form showed, so a second edit never overwrites the first.
- Waits for an outside answer, or must need a deploy: one host variable that reads one exact word, the same everywhere it is read.
- How to change one: `docs/finance/70-operations/09-turning-a-money-setting-on-or-off.md`. Before turning one on, ask what happens to work that is already waiting.
