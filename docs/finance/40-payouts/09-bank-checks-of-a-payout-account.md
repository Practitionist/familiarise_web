---
title: Bank checks of a payout account
type: reference
audience: engineers and operators who change or run payout accounts
status: live
last-reviewed: 2026-12-28
---

# Bank checks of a payout account

RazorpayX checks a payout account with a validation, and its answer can come at once, minutes later, twice or never. This page says which answer an account takes and what happens when none comes. What a check is, and what the name on it must match, is in [RazorpayX](04-razorpayx.md#adding-an-account).

## One account waits on one validation

An account whose answer is still to come waits on one validation, `pendingValidationId` on the expert's or the organisation's account row, and only that validation's answer is written, whether it comes back synchronously or by webhook. A failed validation ends the wait too, also when its event names no fund account, and a redelivery writes nothing. For example, an organisation saves its account twice. The first check is slow and the second says the account is closed, so the account is `FAILED_VERIFICATION`; the first check's late "valid" then writes nothing, and the next batch pays nothing into it. Just after a wait begins the validation is read once (`applyAwaitedAnswerIfReady`, `applyAwaitedOrgAnswerIfReady`), which covers a webhook that landed before the wait was recorded. If that read also fails, the account keeps waiting and "Check again" asks the bank afresh.

`recordAccountValidation` writes an expert's answer and `recordOrgAccountValidation` an organisation's, with its audit row; only an answer already known when an expert saves the account is written with the save (`saveExpertPayoutAccount`). An organisation's save binds the wait to the version of the details it saved, so an earlier save still in flight cannot take the new details' place.

## Check again

"Check again" is the reverify action (`PATCH /api/expert/payout-accounts/[id]`). It never clears a wait before a replacement exists: it swaps the stamp it read for a reservation (`validation-reservation.ts`) by compare-and-set. A reverify that finds another's reservation under two minutes old, or that lost the compare-and-set, answers 409 `PAYOUT_ACCOUNT_CHANGED`. An older reservation belongs to a request that died and is taken over. If the bank call fails, the earlier stamp is put back (only ever a validation the bank issued) and read once. An account whose name an administrator decided answers `NAME_CHECK_DECIDED` and keeps the decision. Submitting the same details again is a new submission: it is re-scored, and an earlier decision is dropped.

**It has a daily limit.** Each press starts a validation RazorpayX charges for, so one account takes 3 in 24 hours (`payoutAccountCheckLimiter`). The next one is refused with 429 `PAYOUT_ACCOUNT_CHECK_LIMIT` and says when to try again; nothing about the account changes. The count is Upstash's sliding window, and, like every limiter here, it lets the press through when Redis cannot answer.

## When the bank says no

A negative answer, or a payout the bank refused for a bad account, stamps `PayoutAccount.validationFailedAt`, so the Get paid page still says the check failed after a reload, with what to do next. A new wait or a "yes" clears it. The expert reads it as `bankRefused`; the organisation rail has its own status for it.

## When no answer comes

`pendingValidationAt` records when a wait began, and a failed "Check again" does not move it. The Bank accounts tab of Payouts lists every expert and organisation account that has waited more than a day, longest first (`GET /api/admin/payout-accounts/validation-waits`). "Read the answer" (`POST`, `payouts.manage`, step-up, reason, one ops log row) reads that validation once more and writes its answer as the webhook would have. A reservation left by a check that never reached RazorpayX has nothing to read, and the refusal says to ask the expert to press "Check again". For example, RazorpayX errors when Rajesh presses "Check again" on his HDFC account and the webhook for the earlier check was lost. The next day the account is listed, an administrator reads the answer, and the ₹4,500 he is owed can be paid once the name is decided.

## Why the browser holds RazorpayX's id in the ₹1 check

The Get paid page polls the ₹1 check by RazorpayX's validation id. No account exists until the ₹1 lands, so no row holds that id for the server to look up. The id opens only that expert's own check (a poll by anyone else answers 404) and is not a credential at RazorpayX, so it stays; an id of our own would need a table, and would protect nothing more.

## Where in code

- `lib/payments/payouts/payout-account-change.ts`: the waits, the two writers and the read-back.
- `lib/payments/payouts/reverse-penny-drop.ts`: the webhook.
- `app/api/admin/payout-accounts/validation-waits/route.ts`: the administrator's list and read.
- `__tests__/db/payout-account-validation-waits.db.test.ts` and `payout-account-name-check.db.test.ts`: the pins.
