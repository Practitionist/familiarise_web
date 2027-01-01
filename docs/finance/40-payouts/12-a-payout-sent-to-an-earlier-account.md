---
title: A payout sent to an earlier account
type: reference
audience: engineers, support and finance operators who answer a payee about a payout
status: live
last-reviewed: 2027-01-01
---

# A payout sent to an earlier account

An expert or an organisation can change its bank account while a payout is on its way to the old one. This page says what happens to that money, on both rails.

## The rule

**Decided** 1 January 2027 by the owner. A payout that lands in the account the payee had before counts as paid. The payee gets the bank's reference (UTR) and takes it up with that bank. It is never paid twice. If the bank sends it back, the money goes to the account in use, by itself and once.

```mermaid
flowchart TB
  accTitle: A payout on its way to an account that was replaced
  accDescr: If the transfer lands in the earlier account it is paid. If the bank refuses or returns it, the earnings wait for the current account and go out once in a later payout.
  S["Sent to the<br/>earlier account"] --> Q{"Did it<br/>land?"}
  Q -->|"yes"| P["Paid<br/>with the UTR"]
  Q -->|"refused or<br/>returned"| R["Earnings<br/>READY again"]
  R --> W["The current account's<br/>48-hour wait"]
  W --> N["One new payout to<br/>the current account"]
```

**Example.** ₹8,000.00 leaves on Tuesday for Hannah's account ending 1111, and on Wednesday she makes the one ending 2222 her account. If it lands, her payout row reads "Paid 12 Jan to the account you had before, ending 1111 · UTR …". If the bank returns it on Thursday, the ₹8,000.00 joins the next weekly payout after Friday, to the account ending 2222.

## How each rail knows

| Rail         | The earlier account is                                                                    | What a return does to accounts                                                               |
| ------------ | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Expert       | The payout's own `payoutAccount`, sent (`sentFundAccountId`) and no longer the default    | It freezes or unverifies that account only; no retry goes there, and the current one is free |
| Organisation | A `sentFundAccountId` other than the fund account of the one account row, edited in place | The current account stays `VERIFIED`; it is suspended only when it is the one that bounced   |

A payout whose answer was lost is not a return: it stays parked until RazorpayX or a person settles it ([payouts that wait for a person](07-failed-and-lost-payouts.md#payouts-that-wait-for-a-person)). The tax follows the payout: a failed or returned payout takes its TDS record back, and the new payout deducts on its own date.

## What each side reads

- **The expert**: the payout's row, its page, the bell and the email name the earlier account and say where the money goes next (`earlierAccountOf`, `goesToCurrentAccount` in `lib/dashboard/payout-failure-words.ts`).
- **The organisation**: a note on the payout's page, with the bank's reference once it is paid (`readOrgPayout`).
- **Staff**: the Payout page's "Goes to" panel, and the row in the organisation payouts list.

## Rules and their enforcers

| Rule                                                | Enforcer                                                             | Test                                                     |
| --------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------- |
| Landed money is paid, once                          | `COMPLETED` keeps its earnings `PAID`; no batch takes them           | `__tests__/db/booking/payout-earlier-account.db.test.ts` |
| Returned money goes once to the current account     | `returnExpertShares`, `returnOrgShares`, the batch's default account | the same                                                 |
| An organisation's current account survives a return | `markOrgPayoutReversed` compares the fund accounts                   | the same                                                 |

## Where in code

`lib/payments/payouts/payout-service.ts` (`markExpertPayoutReversed`, `failureNoticeMessage`), `lib/payments/payouts/org-payout-service.ts` (`markOrgPayoutReversed`), `lib/dashboard/payout-failure-words.ts`, `lib/dashboard/earnings-state.ts`, `lib/data/org-payouts.ts`
