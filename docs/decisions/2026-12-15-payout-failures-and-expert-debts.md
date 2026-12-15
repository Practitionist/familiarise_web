# ADR: A failed payout is classified before it is retried, and an expert's debt comes out of every later payout

- **Status**: Accepted by the owner on 12 December 2026 (decisions D1 to D8); the ending of the "what you owe" sentence is confirmed separately.
- **Date**: 2026-12-15
- **Author**: Platform engineering
- **Related**: `docs/finance/40-payouts/03-consultant-payouts.md` ("A failed payout: its class and its retry"), `docs/finance/40-payouts/05-org-payouts-and-clawbacks.md` ("Repayment and write-off"), `docs/finance/20-ledger/04-postings.md`, `docs/api/wire-change-ledger.md` section 6.26

## Context

A payout that the bank failed took one path whatever the reason: its earnings returned to the next weekly batch. A closed bank account was therefore tried again every week, and a thirty-minute bank outage delayed the money by up to six days. RazorpayX sends a reason code with every failure (`status_details.reason` and `.source`), and the platform threw it away.

An expert who owed the platform money (a refund or a lost dispute after they were paid) had it recovered from later payouts, keeping the ₹250 minimum and room for the 20 % tax rate. An expert owing more than ₹10,000 got no payout at all, so the debt could never come down from payouts and every later earning was held without paying anything off. No door recorded a repayment or a write-off, although the operations runbook told operators to recover a stale debt "outside payouts".

## Decision

The general rule: classify a payout failure before deciding whether to retry; never retry a failure the bank says is permanent; retry a transient one a bounded number of times with growing gaps, as a new transfer under a new idempotency key; and recover a payee's debt from later payouts while leaving them something on every payout but the exception in item 4.

1. **Three classes** (D7). `BAD_ACCOUNT` (the destination cannot take money: closed, frozen, invalid, dormant, a bad IFSC or UPI ID), `TRANSIENT` (a bank, NPCI, gateway or platform-side outage RazorpayX says to retry), and `OTHER`, the safe default for everything else, including a rejection, a cancellation, a local failure, no code and any code not in the table. An unknown code is recorded once per webhook as a system event and once per run by the status-read jobs. The table is `lib/payments/payouts/payout-failure-class.ts`.
2. **A bad account is made unverified, not frozen** (D5). The account the payout went to loses its verification as an invalid validation answer leaves it, so the expert's next validation is scored against the PAN name from the start; the expert fixes it alone. A bank return after completion with a bad-account code does the same; with any other code the account is frozen as before, and only an administrator lifts that.
3. **Two retries for a transient failure** (D1): no sooner than one hour after attempt 1 failed, then no sooner than six hours after attempt 2 failed; then the weekly batch. Each retry is a new payout row naming its predecessor (unique, so overlapping runs mint one), capped at three attempts by a CHECK, minted by the hourly disbursement run before it sends. Only a failure RazorpayX itself reported is retried: a local failure may still complete at the gateway. A retry inherits its predecessor's approval, because it holds only earnings that were approved, and passes every send gate again, the daily caps included; it counts once against the day it was admitted.
4. **Debt recovery takes everything but ₹250** (D2): each later payout gives the debt its gross less ₹250 and less the most 194-O tax its own gross can carry at the expert's rate (the no-PAN rate unless a verified PAN is on file, with no ₹5 lakh exemption), never below 0 and never above what is owed. The ₹10,000 rule that stopped payouts is deleted. Example: ₹15,000 owed, ₹6,000 payout, verified PAN: ₹5,744 to the debt and ₹256 sent.
5. **Repayment and write-off doors** (D3, D4). An administrator records the expert's bank transfer (`Dr CASH / Cr EXPERT_RECEIVABLE`, keyed on the bank reference, unique per expert) or writes a debt off (`Dr EXPERT_DEBT_WRITE_OFF / Cr EXPERT_RECEIVABLE`, a new expense account), never more than is owed, with a fresh sign-in and a reason. Above ₹25,000 a second administrator approves only while two or more are active; with one administrator every amount goes through.
6. **The expert sees what they owe** (D6): one line on the Earnings summary while they owe money, from `readExpertDebt`.
7. **The sentences** (D8) are the approved ones, in `lib/dashboard/payout-failure-words.ts`; a page row shows its whole sentence only while the money waits for the step it names, and its first sentence after.

## Consequences

- A closed account is tried once, and the expert is told to verify it again; a bank outage is usually paid the same day.
- Experts who owed more than ₹10,000 see their payouts shrink at once; the Earnings line explains why.
- The cap of three attempts sits in a CHECK, so changing it needs a migration.
- The send's withholding is capped by what the payout kept, not by the ₹250. In the payout where the year's gross crosses ₹5 lakh (the TDS catch-up), where tax carries in from earlier payouts, or where the PAN's verification is reset or the rate changes between mint and send, the withholding can exceed the bound in item 4, so that one payout can send less than ₹250 or nothing; the rest of the tax carries forward. Whether tax may take the ₹250 there is open for the owner.
- Tax questions stay with the accountant: whether a write-off changes TDS already deposited, whether it is income to the expert, and which attempt's date is the deduction date of a retried payout.

## Alternatives considered

- **One retry after an hour**, or **one a day for three days** (D1 B, C): the first leaves a long outage to the weekly batch, the second makes a thirty-minute blip wait a day.
- **Keeping ₹250 and 20 %** or **a 50 % cap** (D2 A, C): kinder, but slower to clear a debt; the first is filed as a follow-up.
- **Unverify and freeze** a bad account (D5 B): safer against a takeover, but every honest expert would need support.
- **A caller-minted key for repayments** (D4 B): two dialogs could record one transfer twice.
- **Treating an unknown code as a bad account** (D7 B): every new RazorpayX code would tell experts, wrongly, that their account is bad.

## Deprecated & Superseded Approaches

- The ₹10,000 recovery pause (`CLAWBACK_RECOVERY_PAUSE_PAISE`, eligibility reason `CLAWBACK_RECOVERY_PAUSE`) and the 20 % withholding room in every recovery are gone.
- Every bank failure took one path back to the weekly batch; the reason code was folded into free text and lost.
