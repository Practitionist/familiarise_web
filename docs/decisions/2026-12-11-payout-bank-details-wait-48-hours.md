# ADR: Every submission of payout details waits 48 hours

- **Status**: Accepted by the owner on 11 December 2026.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: `docs/finance/40-payouts/01-how-payouts-work.md`; issue #3366 "Replacing an organisation's bank account can skip the cooling-off wait"; issue #3371 "Organisation invoicing and payout follow-ups", item 2

## Context

The cooling-off gives a payee 48 hours to notice that someone else has changed where their money goes. The platform keeps the last four digits, the IFSC and the holder name of an account, and sends the full number to RazorpayX once, so what it holds identifies an account to a person but is not proof of identity. The rule therefore cannot depend on comparing two accounts.

## Decision

1. Every submission of payout details waits 48 hours before any payout to them, on the expert rail and the organisation rail, for a bank account or a UPI id. The owner is emailed each time.
2. Submitting identical details waits too. The form says so before the payee submits.
3. The one exemption is a payee's first account, added before any money is owed to them. An organisation's first account added while its earnings are already accruing waits.
4. A reverse penny drop reports the account that paid the rupee. An expert's saved account is identified by its RazorpayX fund account id.
5. An approved payout whose account is submitted again before the send is not sent. Its earnings return to a batch after the wait, which is how the organisation rail already treated a changed account.

**Worked example.** Grace Anderson, a seeded independent expert, has a verified account and a ₹1,600.00 (160,000 paise) `READY` earning on a ₹2,000.00 consultation at the 80 percent independent share. On Tuesday 12 January 2027 at 10:00 IST (04:30 UTC) she submits new bank details. The new account cannot be paid before Thursday 14 January 2027 at 10:00 IST. She is emailed the notice and its freeze link at once. The weekly batch of Monday 18 January 2027 (20:00 UTC, which is 01:30 IST on Tuesday 19 January) is the first that can pay her new account.

## Alternatives considered

- **Store a keyed hash of the account number and compare it.** Exact, but it adds a column and a secret to keep for the life of the account, and it saves only the wait on resubmitting identical details, which is rare.
- **Keep the comparison and add the bank name.** Two accounts at one branch share it, so it proves nothing more.

## Consequences

An expert who adds an account and makes it the default in one go receives two notices, one for the submission and one for the switch. A payee who re-enters the details they already use delays their own next payout by 48 hours.
