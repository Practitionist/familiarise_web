---
title: Referral credits and the ledger
type: explanation
audience: engineers changing referral rewards, checkout credits or the auditor
status: live
last-reviewed: 2026-12-24
---

# Referral credits and the ledger

A referral credit is a promotional balance in rupees. It is not cash, cannot be withdrawn or transferred, and only reduces what its holder pays later. Because the platform owes it until it is used, a spendable credit is a liability in the journal.

## 1. Where credits come from

- **The referral programme** creates one `REFERRAL_BONUS` credit for the referrer, `PENDING`, when the referee's first paid marketplace booking is captured. The referee's reward is a discount, booked on the sale's `DISCOUNT` line, and a referred expert's sale earns fee waivers instead.
- **An administrator** issues `COMPENSATION` or `MANUAL` credit through `POST /api/admin/referrals/credits`, at most ₹10,000 in one credit (`REFERRAL_CREDIT_MAX_PAISE` in `lib/referrals/credit-limit.ts`) and within 15 minutes of a sign-in or of confirming the open session again. It is spendable and in the liability at once.

## 2. Lifecycle

Only `VESTED` credit can be spent.

```mermaid
stateDiagram-v2
  accTitle: ReferralCreditState
  accDescr: A programme credit waits as pending and either vests or is voided. A vested credit expires, or is reversed by an admin, a lost chargeback or the go-live moment. An administrator's credit starts vested.
  [*] --> PENDING: capture
  [*] --> VESTED: admin issue
  PENDING --> VESTED: vest sweep
  PENDING --> VOID: void, reopen
  VOID --> PENDING: qualifies again
  VESTED --> EXPIRED: breakage job
  VESTED --> VOID: reversal
```

`vest-referral-credits` (`lib/referrals/vesting.ts`, every 30 minutes) decides each qualifying referral:

| Outcome    | When                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Vest**   | the session was delivered, its earnings hold has passed, and every check below passes                                                             |
| **Wait**   | a refund is pending, a dispute is live, the programme is off, or the weekly cap or monthly budget is used up                                      |
| **Hold**   | a review rule trips; an ADMIN releases or voids it                                                                                                |
| **Reopen** | the expert or the platform refunded a buyer's booking, so the referee may qualify again                                                           |
| **Void**   | a practice purchase, the buyer's own refund, a lost dispute, no delivery in the window, self-dealing, a shared payer, or a lifetime or yearly cap |

A `VOID` credit returns to `PENDING` only if it never vested, was never reversed and was never used. A vested credit expires `creditExpiryDays` later. A `PENDING` credit holds nothing in the ledger.

## 3. Spending at checkout

The buyer opts in. Credit applies last, to the tax-inclusive total, only when that total is at least ₹500.00 (`MIN_CREDIT_REDEMPTION_PAISE`), and within both the programme's cap and the [profitability floor](../10-money-in/01-checkout-and-pricing.md#the-profitability-floor).

`applyCreditsToPayment` (`lib/referrals/service.ts`) draws the soonest-expiring credit first, each draw conditional on the credit still being `VESTED`, unexpired and large enough. A credit that changed since the price was computed fails the checkout with a retryable 409 `CREDIT_SHORTFALL`. Each draw writes a `ReferralCreditUsage` row, and one `REFERRAL_CREDIT` [leg](03-payment-legs.md) records the total. Credit held by the buyer's own unpaid order for the same item counts as available when that order [is reused or replaced](../10-money-in/06-holds-retries-and-deadlines.md#what-a-reload-or-second-tab-counts).

## 4. The journal

Each movement is a two-line `REFERRAL_CREDIT` journal. "Raise" is Dr `PLATFORM_PROMO` / Cr `REFERRAL_CREDIT_LIABILITY`; "lower" is the reverse. Draws, restores and releases post only for a credit whose `vestedAt` is set.

| Event                                                | Liability | Key                                           |
| ---------------------------------------------------- | --------- | --------------------------------------------- |
| Vest                                                 | raise     | `referral-vest:<creditId>`                    |
| Admin issue                                          | raise     | `referral-issue:<creditId>`                   |
| Draw at checkout                                     | lower     | `referral-redeem:<usageId>`                   |
| Restore                                              | raise     | `referral-restore:<usageId>:<restored total>` |
| Expiry (breakage)                                    | lower     | `referral-breakage:<creditId>`                |
| Admin reversal, lost chargeback or practice purchase | lower     | `referral-reverse:<creditId>`                 |

**Example.** Charlotte referred Priya. On Monday 11 January 2027 at 09:00 IST her ₹500.00 reward vests, and the liability is 50,000 paise. She then books Hannah's ₹2,000.00 session with a 10 % code, where the floor leaves ₹116.45 for credit.

| Journal                                   | `PLATFORM_PROMO` | Liability after |
| ----------------------------------------- | ---------------- | --------------: |
| `referral-vest:`                          | debit 50,000     |          50,000 |
| `referral-redeem:`                        | credit 11,645    |          38,355 |
| `booking:`, for the `REFERRAL_CREDIT` leg | debit 11,645     |          38,355 |

The booking's debit offsets the draw's credit, so the reward's cost stays recognised once, at vest.

## 5. Refunds and restoring credits

`reverseCreditsForPayment` returns credit when a payment is refunded or ends unpaid. A full refund returns all of it. A partial one returns the same proportion as the cumulative refunded amount, measured against the usage's `originalAmountPaise`, which a restore never rewrites, so rounding does not drift. Who caused it decides what a lapsed credit gets.

```mermaid
flowchart TB
  accTitle: Where restored credit goes
  accDescr: A lapsed credit stays spent on a buyer cancel. A reversed credit takes the value back but stays unspendable. An expired one returns as a new credit, and any other returns to its balance.
  L{"Lapsed, and the<br/>buyer caused it?"}
  LOST["Stays spent"]
  R{"Credit already<br/>reversed?"}
  DEAD["Value recorded,<br/>never spendable"]
  E{"State EXPIRED?"}
  NEW["New VESTED credit,<br/>valid 30 days"]
  SAME["Back on the<br/>same credit"]
  L -->|"yes"| LOST
  L -->|"no"| R
  R -->|"yes"| DEAD
  R -->|"no"| E
  E -->|"yes"| NEW
  E -->|"no"| SAME
```

- The cause is read from the refund row's `metadata.initiatedByUserId`. The buyer's own id, or an unreadable value, counts as a buyer cancel, and so does an order that simply ended unpaid. A refund our team makes in the Razorpay dashboard counts as ours: the webhook records it with a null initiator when its notes carry no reservation of our app's.
- A seller-caused refund leaves the returned value spendable for at least 30 days, extending the expiry if needed.
- The new credit records its origin in `sourceCreditId`.
- A class seat paid with credit alone has ₹0 refund rows, so `restoreCreditsForPaymentUpTo` returns a stated amount, oldest draw first, and keeps the usage rows.

## 6. A lost chargeback after vest

If the platform loses a chargeback on the referee's qualifying payment, the reward was earned on money that came back. `settleLostDispute` calls `voidVestedReferralRewards` in the verdict's own transaction. The referrer's bonus credit, and every credit restored from it, loses its unused balance, and a `VESTED` one becomes `VOID`. The used part stands as a promotion cost, and any fee waivers from that referral end.

For the credit above, `referral-reverse:` lowers the liability by 38,355, and the row ends with `amountPaise` 11,645 and nothing remaining. A spent, reserved or expired credit with nothing to void is still stamped reversed, so a later restore stays unspendable. A second delivery of the verdict finds it already reversed. A balance that moves during the settlement aborts it, so the webhook is retried.

## 7. Credit from a practice purchase

From the [go-live moment](../40-payouts/11-practice-money-and-the-go-live-moment.md#referral-credit) a reward whose qualifying payment is practice money is not spendable, and `vest-referral-credits` ends it through the same reversal as a lost chargeback: key `referral-reverse:`, referral `VOID` with reason `PRACTICE_PURCHASE`, one transaction for each referrer, and one email if it took back credit they could spend. The referrer's count and total of rewards go down by what vested, and so do this year's and this week's limits. A waiting reward is voided, and the fee waivers of an expert referral end.

**Example.** Charlotte's ₹500.00 came from a test purchase and ₹200.00 of it is in an order. She loses ₹300.00. If the order is cancelled later, the ₹200.00 returns to a dead credit.

## 8. Expiry and breakage

Checkout ignores a credit once its date passes. `expire-referral-credits` runs on the first of each month, moves it to `EXPIRED` and releases the unused balance. Both referral jobs are held while maintenance is `DEGRADED`.

## 9. Rules and their enforcers

| Rule                                              | Enforcer                                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Remaining equals amount less used, never negative | checks `referral_credit_balance_consistent`, `referral_credit_usage_nonnegative`                             |
| A credit is drawn only while spendable            | the conditional update in `applyCreditsToPayment`                                                            |
| One bonus credit per referrer and referral        | unique `[userId, referralId, source]`                                                                        |
| The liability equals vested unused credit         | the auditor, [`REFERRAL_CREDIT_LIABILITY_DRIFT`](06-integrity-and-reconciliation.md#what-the-auditor-checks) |

Tests: `__tests__/referrals/referral-v2-money.test.ts`, `__tests__/referrals/chargeback-voids-referral-credit.test.ts`.

## Where in code

`lib/referrals/capture.ts`, `lib/referrals/vesting.ts`, `lib/referrals/service.ts`, `lib/referrals/credit-reversal.ts`, `app/api/admin/referrals/credits/route.ts`

## Deprecated & Superseded Approaches

A credit once had no `state` and posted nothing until it was spent, so there was no liability and no breakage. Delete code that infers status from `remainingAmountPaise` and `usedAt`, or that expects a `usedOnPaymentId` field.
