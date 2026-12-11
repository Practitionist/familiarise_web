# ADR: Every submission of payout bank details waits 48 hours

- **Status**: Accepted by the owner on 11 December 2026. The change to the organisation route is **(planned)**, tracked by issue #3366.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: [How payouts work](../finance/40-payouts/01-how-payouts-work.md) (section "Changing a payout account"); [consultant payouts](../finance/40-payouts/03-consultant-payouts.md); [organisation payouts](../finance/40-payouts/05-org-payouts-and-clawbacks.md); issue #3366

## Context

A payout goes to the account the payee has on file. The wait exists so that a hijacked sign-in cannot redirect money to a new account faster than the real owner can notice. The platform emails the payee a notice with a link to a confirm page, and the payee can freeze payouts from it.

## Decision

1. **Every submission of payout bank details starts a 48-hour wait** before that account can be paid, whoever submits it and whatever it contains. The payee receives the change notice and the freeze link as today.
2. **One exception: a payee's first account while no money is owed to them.** Nothing is at risk yet.
3. **The rule is unconditional.** The wait does not depend on the platform's own judgement of whether the submission differs from what is stored.

## What the code does today

- The wait is `PAYOUT_ACCOUNT_COOLING_OFF_MS`, 48 hours, in `lib/payments/payouts/payout-requirements.ts`. `payoutAccountHold` refuses to pay an account whose `payoutsAllowedAfter` is in the future, answering `PAYOUT_ACCOUNT_COOLING_OFF`, and the payout jobs skip such a payee.
- An expert's account starts the wait when it becomes the default (`consultantDefaultSwitchStamp` in `lib/payments/payouts/payout-account-change.ts`), except for the first account of an expert with no payout and no accrued earning.
- An organisation's account is submitted with `PUT` to `app/api/organizations/[orgId]/payout-account/route.ts`. That route decides whether a submission is a change by comparing some of the fields it stores with the submission, and starts the wait only when it finds a difference, or when a first account is added while earnings have accrued (`orgHasAccruedEarnings`).

## What changes (planned)

The organisation route stops deciding whether a submission is a change. Every `PUT` stamps `payoutsAllowedAfter` and sends the notice, except the first account of an organisation with no accrued earning. The expert route is checked in the same pull request, with a test written first that submits a replacement account and expects a new wait time and the notice. The pull request also updates the pages that describe the rule.

**Worked example.** Grace Anderson, a seeded independent expert, has a verified account and a ₹1,600.00 (160,000 paise) `READY` earning on a ₹2,000.00 consultation at the 80 percent independent share. On Tuesday 12 January 2027 at 10:00 IST (04:30 UTC) she submits new bank details. The new account cannot be paid before Thursday 14 January 2027 at 10:00 IST. She and the freeze link receive the notice at once. The weekly batch of Monday 18 January 2027 (20:00 UTC, which is 01:30 IST on Tuesday 19 January) is the first that can pay her new account.

## Consequences

- A payee who changes bank details waits two days for the next payout to that account. That cost is the point.
- The wait is a hold that expires by itself, so no repair job is needed.
- The page "How payouts work" states the rule as planned until the pull request lands, and describes today's behaviour beside it.
