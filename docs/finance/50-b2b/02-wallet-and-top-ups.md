---
title: Wallet and top-ups
type: reference
band: 50-b2b
audience: sde3
status: live
last-reviewed: 2026-12-29
---

# Wallet and top-ups

An organisation on the `WALLET` rail pays Familiarise in advance and spends that balance on sponsored bookings. The balance is money the platform owes the organisation. The rail is introduced in [funding rails](01-funding-rails-and-permutations.md). While `PLATFORM_GSTIN` is unset, new top-ups and wallet bookings are refused with `GST_REGISTRATION_REQUIRED`.

## The three records

| Record                              | What it is                                     | Role                                                                                                            |
| ----------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `LedgerAccount` of kind `WALLET`    | A credit-normal liability account, one per org | The source of truth for what the platform owes.                                                                 |
| `BillingAccount.walletBalancePaise` | A nullable cache of that account, in paise     | Lets an overdraft guard be one conditional statement. The database refuses a negative value.                    |
| `WalletTopUp`                       | One top-up attempt                             | `clientIdempotencyKey`, `gatewayOrderId` and `gatewayPaymentId` are unique. `PENDING`, `CONFIRMED` or `FAILED`. |

The cache is checked, never trusted. `reconcile-ledgers` compares it with the journal and raises `WALLET_BALANCE_DRIFT` when they differ, which freezes spend. The column may be `NULL` for an account never credited, and `NULL + amount` is `NULL`, so `walletDebit`, `walletCredit` and `adjustWallet` first write zero over a `NULL` in the same transaction. The top-up refund reads a `NULL` as zero.

## Top-up lifecycle

```mermaid
stateDiagram-v2
  accTitle: WalletTopUp states
  accDescr: A top-up starts pending. A capture confirms it. The abandoned-top-ups job marks an unpaid one failed, and a late capture can still confirm it.
  [*] --> PENDING: initiateTopUp
  PENDING --> CONFIRMED: confirmTopUp
  PENDING --> FAILED: abandoned-org-top-ups
  FAILED --> CONFIRMED: confirmTopUp, late capture
```

**Start.** `POST /api/organizations/[orgId]/billing-account/wallet/top-ups` needs `billing.manage` on an `ACTIVE` sponsor whose account is `WALLET` (409 otherwise), and at least ₹100.00 (10,000 paise). It writes the `PENDING` row before it asks Razorpay for an order, and a failed order call deletes that row. A call that timed out can leave an order at Razorpay with no row. The errors are 503 when no gateway key is set and 502 for a failed order call. An optional `clientIdempotencyKey` (a UUID) replays the same order instead of minting a second; the key is global, so another organisation's key is a 409, and two live requests on one key answer `TOPUP_IN_PROGRESS`. A replay on a paid or abandoned top-up is 409 `TOPUP_NOT_PENDING`.

The wallet tab (`WalletTab.tsx`) keeps one key while the amount and dialog stay the same, so pressing Continue again for ₹1,500.00 after a lost reply mints no second order; it starts a new key after `TOPUP_NOT_PENDING`. After payment it calls `verify` and polls that one top-up. No read failure is a verdict: a timeout or a 5xx reads as not settled, and the page says "We have your payment" without offering Continue again. An abort the page itself caused shows nothing.

The Add money dialog closes just before Razorpay's window opens, because an open dialog takes that window's first click. The result comes as a toast. Opened again meanwhile, its Continue stays disabled until the first payment has ended.

**Confirm.** `payment.captured` reaches `handleOrgPaymentSuccess` (`app/api/webhooks/utils.ts`); the `verify` route reaches the same handler, and only for a captured INR payment on the order. The handler first compares `notes.amountPaise` (built from the top-up row when one holds the order) with the captured amount, and `confirmTopUp` checks the row again. A difference writes an audit row, answers 200 and credits nothing. It also leaves the row unstamped (see [mismatches](#recovery-jobs-and-mismatched-captures)).

`confirmTopUp` (`lib/api/organizations/wallet.ts`) then:

1. stamps `capturedAt` and `gatewayPaymentId` outside the transaction, so the trace of captured money survives a rollback;
2. claims `PENDING` to `CONFIRMED` with a conditional `updateMany`, so only one delivery credits;
3. refuses a captured amount that differs from `amountPaise`, then row-locks the billing account;
4. pays down the organisation's open shortfall receivable first and credits the wallet with the rest; the receipt email shows the amount settled.

The journal is keyed `topup:<clientIdempotencyKey>`, so a redelivery posts nothing:

```
Dr GATEWAY_CLEARING     the whole top-up
Cr ORG_RECEIVABLE(org)  the open shortfall paid down (omitted when zero)
Cr WALLET(org)          the rest
```

Card money is debited to `GATEWAY_CLEARING`; the daily `reconcile-gateway-settlements` run later moves it to `CASH`. A top-up settles only the receivables keyed `overage-restore:` (net of `overage-recarve:`), `topup-refund-shortfall:` and `chargeback:`, never invoice accruals or payout `clawback:` debts, so a new shortfall key must join `WALLET_DEBT_KEYS` (`lib/payments/ledger/wallet-debt.ts`). Because only a top-up can settle such a shortfall, neither funding-switch door moves an account off `WALLET` while one is open (409 `WALLET_SHORTFALL_OPEN`) or while a member overage on a wallet booking is `PENDING` or `FAILED` (409 `WALLET_OVERAGE_UNSETTLED`).

A `payment.failed` for a top-up writes an audit row and leaves the row `PENDING`, so the same order can be paid again. `FAILED` means only that the top-up was abandoned.

## Late payments on an abandoned top-up

A Razorpay order cannot be cancelled and has no expiry, so an abandoned top-up can be paid days later. The row is kept as `FAILED` for that money to land on, and `confirmTopUp` claims it exactly as it claims a `PENDING` one. It goes back to the card instead in two cases: the wallet is frozen, or the organisation is deactivated or deleted.

```mermaid
sequenceDiagram
  accTitle: A late capture on a frozen or closed account
  accDescr: The late capture is refunded to the card. The row stays failed until the gateway has returned the whole amount, then the top-up and its refund are booked together.
  participant W as Webhook or sweep
  participant C as confirmTopUp
  participant G as Razorpay
  participant D as Postgres
  W->>C: late capture
  C->>D: stamp capturedAt, row is FAILED
  C->>G: list refunds on the payment
  C->>G: refund what is not returned
  alt fails or still pending
    C-->>W: stays FAILED, sweep retries
  else all returned
    C->>D: CONFIRMED, book top-up and refund
  end
```

Because the gateway's list is read first, a refund whose reply was lost is found and booked, never sent twice. A send the gateway never answered goes out again under the same idempotency key, and one the gateway itself failed goes out under a new key. A pending refund is waited for even if the wallet reopens. If the wallet is unfrozen before any refund was made, the top-up is credited after all. The same list is read before any late credit, so money an operator already refunded at the dashboard is not left in the wallet. While a refund is owed, the webhook's audit row says so, and owners are not told of a top-up that went back to the card. A late payment partly refunded at the dashboard before it is credited is credited less that refund, and the owners' notice and the audit row name what reached the wallet. The refund webhook skips a `FAILED` top-up, and `confirmTopUp` books its refunds.

The limits: the sweep looks back 30 days from the capture, so a refund still failing or pending after that is left to an operator. A refund the sweep completes writes no audit row, so it shows only on the top-up's note and in the ledger. A replay of the client key on a `FAILED` top-up answers 409 rather than reviving it.

### Why a late top-up is credited

**Decided** 12 November 2026 by the owner. **Enforced by** the conditional claims in `confirmTopUp`, and the `abandoned-org-top-ups` job, which marks a row `FAILED` instead of deleting it.

The organisation meant to pay. The late-capture rule keeps that intent and only returns the money when the wallet cannot take it.

| Considered                   | Why not                                                        |
| ---------------------------- | -------------------------------------------------------------- |
| Refund every late capture    | The organisation intended to pay and would have to start again |
| Handle late payments by hand | It depends on someone noticing a captured payment with no row  |

**Example.** Charlotte Anderson opens a ₹2,00,000.00 (20,000,000 paise) top-up at 10:00 IST on Monday 1 February 2027 and closes the tab. After the 48-hour grace the job proves the order empty and marks the row `FAILED` at 10:40 IST on Wednesday 3 February. Her bank completes the payment at 09:15 IST on Thursday 4 February, and the capture webhook credits ₹2,00,000.00 as if nothing had happened.

**Look again when** a gateway order can be cancelled or given an expiry.

## Recovery jobs and mismatched captures

Two jobs close the gap between captured money and credited wallet. Look for what the sweep does before it credits. A payment that reads `captured` or `refunded` proves the money was taken; `refunded` is how a late capture already returned to the card reads.

```mermaid
flowchart TD
  accTitle: The orphaned-capture sweep
  accDescr: For a captured but unconfirmed top-up the sweep reads the payment from Razorpay, credits it only when order and amount match, and closes a refunded mismatch.
  A["Captured, not CONFIRMED,<br/>5 min to 30 days old"] --> B{"Razorpay: captured<br/>or refunded?"}
  B -->|no| E["Error in the run"]
  B -->|yes| C{"Same order<br/>and amount?"}
  C -->|yes| D["confirmTopUp at the<br/>gateway amount"]
  C -->|no| F{"Refunded in full?"}
  F -->|yes| G["Set captureRefundedAt"]
  F -->|no| H["Alert; listed on the Stuck tab"]
```

- `sweep-orphaned-topup-captures` (every 15 minutes) takes `PENDING` and `FAILED` rows that carry `capturedAt` and `gatewayPaymentId`, least recently read first, so mismatches never crowd out a newer capture. A run answers 207 when a row stays uncredited, mismatched, or its read cursor cannot be stamped.
- `abandoned-org-top-ups` (hourly slices from 03:10 to 19:10 UTC) takes `PENDING` rows with a minted order, no payment and no capture, older than 48 hours, which is longer than Razorpay's 24-hour retry window. A captured order goes to `confirmTopUp`, a payable one is kept, and one proven empty is marked `FAILED` by a conditional write, so a webhook that confirms in between wins. A row with no order id is never touched.

Every captured top-up that is not credited and has no `captureRefundedAt` is listed on the Stuck tab of System health, under "Wallet money that didn’t arrive", at any age. See [the runbook](../70-operations/05-money-runbooks.md#2-a-wallet-top-up-was-paid-but-not-credited).

A mismatched webhook or `verify` call stops before `confirmTopUp`, so the row is stamped only when the abandoned job reads the order after 48 hours. Its `confirmTopUp` call stamps the capture, then refuses the amount, and the sweep picks the row up. A mismatched capture on an already `FAILED` row is never stamped, so it reaches neither the sweep nor the Backlog tab; the audit row is its only trace.

### Why a mismatched capture is never credited

**Decided** 12 December 2026 by the owner. **Enforced by** `captureMismatch()` in `scripts/cleanup/sweep-orphaned-topup-captures.ts` and the amount checks in `confirmTopUp` and the webhook handler. `closeRefundedMismatch()` closes a refunded one by compare-and-set.

A capture on another order, for another amount, or for a row with no order id is never credited. The sweep passes the gateway's amount to `confirmTopUp`, so the check compares two sources and not the row with itself. Each run names every such row in one alert. Once Razorpay reports it `refunded` in full (a partial refund still reads `captured`), the sweep sets `captureRefundedAt`, names it as closed, and stops reading it. Closing writes no ledger entry, because the money never reached the wallet and left outside our books. A refund after the 30-day window is not seen, so the row stays listed. A later matching payment on the same order is a new capture and is credited.

| Considered                                  | Why not                                                                      |
| ------------------------------------------- | ---------------------------------------------------------------------------- |
| A parked-at column, a new status            | A schema or API status change for a case Razorpay should never produce       |
| A marker in `WalletTopUp.notes`             | Free text that people edit, so a marker could be lost                        |
| A "close as refunded" button, or manual SQL | The sweep already reads the payment; a person would only repeat what it sees |
| Leave it listed, or clear `capturedAt`      | The alert repeats for 30 days, or a real fact is erased                      |

**Example.** IIT Madras tops up ₹5,000.00 (500,000 paise) and a gateway fault captures ₹500.00 (50,000 paise). The top-up is never credited and is named in each run's alert. An operator refunds the ₹500.00 in the Razorpay dashboard. The next run reads `refunded`, sets `captureRefundedAt` and drops the row from the Backlog tab. The wallet and ledger never changed.

**Look again when** a partial capture can happen in normal operation.

## Spending: `walletDebit`

A wallet checkout reads the freeze state inside the booking transaction, then debits [the organisation's own part](01-funding-rails-and-permutations.md#the-gates-checkout-applies) with one conditional statement:

```
UPDATE BillingAccount SET walletBalancePaise = walletBalancePaise - :amount
 WHERE id = :id AND walletBalancePaise >= :amount
```

Because the check and the decrement are one statement, two bookings cannot both spend the last rupee. The loser matches no row and `WALLET_INSUFFICIENT_FUNDS` (402) rolls the booking back. The error reports only the requested amount, because reading the balance back would add a query inside a transaction that runs on one connection.

`walletDebit` and `walletCredit` move only the cache. A `walletCredit` caller must post the `Cr WALLET` line in the same transaction, or `WALLET_BALANCE_DRIFT` freezes the wallet. For a checkout debit the `Dr WALLET` line is posted by the same transaction inside the `booking:<paymentId>` journal, and `assertWalletDebitJournaled` rolls the whole checkout back with `WALLET_DEBIT_UNJOURNALED` if that line is missing. A booking its member pays whole took nothing, so it has no such line.

## The freeze

A checkout on a frozen wallet throws `WalletFrozenError` (409).

`freezeDriftedWallets` (`lib/payments/wallet-freeze.ts`) freezes spend on every account `reconcile-ledgers` finds drifted. The state is a `WALLET_FREEZE` or `WALLET_UNFREEZE` row in the append-only `SystemEvent` log, keyed `wallet-freeze:<billingAccountId>`, and the latest wins. An unreadable log blocks the spend. The freeze stops checkout spend, and sends a late top-up back to the card; an ordinary top-up is still credited, and chargeback recovery is not stopped. A reconcile that finds the cache equal to the journal lifts the freeze it wrote itself. An admin lifts any freeze with `unfreeze`, which re-reads drift first. See the [ledger drift runbook](../70-operations/06-ledger-drift-runbook.md).

## When the bank disputes a top-up

A dispute on a top-up is a case like any other ([how it goes, with an example](../30-refunds-disputes/06-organisation-disputes-and-bank-fees.md#an-organisations-own-money)). **The wallet pays first.** While the bank has not decided, or has not said how much it took, up to the disputed amount is held from the whole balance, whichever top-up it came from, less what other open disputes hold and less credit we granted. `walletHolds` works it out at every spend, so money added meanwhile fills it. `walletDebit` and an operator's debit never go below it, under the wallet's row lock, which a dispute takes as it opens. `refund-remaining` skips a top-up only while its dispute is open.

If the dispute is lost, the money leaves the whole balance at once, except granted credit, under `chargeback:<disputeId>`, and only what the wallet could not cover is owed. New bookings on the organisation's money wait while it owes any of it, or while the amount is not known, and its next top-ups pay it first, before any other shortfall.

An organisation that no longer pays from its wallet cannot top up, so it pays by bank transfer and an admin records it (`debt-repayments`, below): `wallet-debt-repayment:<UTR>`, `Dr CASH / Cr ORG_RECEIVABLE`.

`readWalletDebt` replays the journals to tell what is owed. So when the top-up that paid a lost dispute is itself refunded, the debt and the pause come back, while a refund of other spent money pauses nothing.

`WalletTopUp.returnedPaise` counts what went back by refund or by loss, never above the amount. A refund that lands after the bank already took the top-up back is paid twice, so it is booked as owed by the gateway and not to the wallet.

## Top-up refunds

A top-up has no `Payment` row, so its refund lives only in the journal. Both paths call `bookTopUpRefund` under the same key, so whichever arrives second does nothing:

```
topup-refund:<gatewayRefundId>
  Dr WALLET(org)   /   Cr GATEWAY_CLEARING     (clamped to what is left of the top-up)
```

The wallet can only give back what its cache holds. Anything already spent is booked as `topup-refund-shortfall:<gatewayRefundId>`, `Dr ORG_RECEIVABLE / Cr WALLET`, and the next top-up pays it. No `Refund` row is written. The key names the gateway refund, not the payment, because Razorpay allows several partial refunds per payment.

- **The admin door** returns the organisation's own top-up money to the card, newest `CONFIRMED` top-ups first. It refuses a drifted wallet (409 `WALLET_DRIFTED`), freezes spend for the run and lifts the freeze only if this run set it and only operator-granted credit is left. Each refund carries the key `wallet-refund:<billingAccountId>:<topUpId>`. It stops at the first gateway failure and answers 207 naming that top-up. A pending refund moves the balance only when it settles, so the answer reports what this run newly sent (`committedPaise`, `committedPendingPaise`); a lost reply counts as pending. Refunds an earlier run sent are reused, not repeated.
- **A refund made at the gateway** is found by its `gatewayPaymentId` on the webhook and booked there.

**Operator-granted credit stays.** `grantedWalletCreditPaise` is the net of the organisation's `WALLET_ADJUSTMENT` lines. It was never paid by card, so the door treats it as spent last, holds it back and reports it as `retainedGrantedCreditPaise`. It reads balance and granted credit in one snapshot before each refund. The figure is the lifetime net, so a grant already spent still holds back that much of a later top-up, and an operator refunds any such remainder by hand. With ₹10,000.00 (1,000,000 paise) in the wallet, of which ₹3,000.00 was granted, the door refunds ₹7,000.00 and leaves ₹3,000.00.

## Operator doors

All need `payments.manage`, a step-up sign-in and a reason ([admin money doors](../70-operations/02-admin-money-doors.md)).

| Door under `/api/admin/billing-accounts/[billingAccountId]/` | Effect                                                                                                                                                                                                                         | Refusals                                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `wallet-adjustment`                                          | A signed correction: credit `Dr PLATFORM_PROMO / Cr WALLET`, debit `Dr WALLET / Cr PLATFORM_FEE`, keyed `walletadj:<account>:<key>`, at most once a key: the account row is locked first, so a second press answers `replayed` | Money-ops throttle; 409 `WALLET_INSUFFICIENT_FUNDS`, `IDEMPOTENCY_KEY_REUSED` |
| `unfreeze`                                                   | Lifts a freeze                                                                                                                                                                                                                 | 409 `NOT_FROZEN` or `WALLET_STILL_DRIFTED`                                    |
| `refund-remaining`                                           | Returns top-up money to the card                                                                                                                                                                                               | Typed `REFUND` confirmation, money-ops throttle; 409 `WALLET_DRIFTED`         |
| `debt-repayments`                                            | Records a bank transfer for a top-up a lost dispute took back, once per bank reference and never more than that debt                                                                                                           | Typed `APPROVE` from ₹10,000.00; 409 `EXCEEDS_OWED` or `REFERENCE_REUSED`     |

An admin corrects a wallet from the organisation's page: the **Wallet** panel on its Overview shows the balance, and **Correct it** adds money or takes some out, with the balance it leaves and a reason, and the word APPROVE from ₹10,000 on screen (`OrgWallet`, `components/dashboard/backoffice/organizations/OrgWallet.tsx`).

`adjustWallet` moves the cache and the journal together, so it cannot repair a drift.

## Low-balance alert

`BillingAccount.minBalancePaise` is a floor (₹2,000.00, or 200,000 paise, on a new wallet account). The `wallet-low-balance` job (23:45 UTC, then hourly to 01:45, ahead of `dunning`) claims an account below its floor by stamping `autoTopUpLastFiredAt`, at most once in 24 hours, and tells the finance roster by bell and email. It moves no money and creates no `WalletTopUp`: the wallet is never charged automatically.

## Worked example: IIT Madras

IIT Madras's seeded wallet holds ₹14,75,000.00 (147,500,000 paise): three confirmed top-ups of ₹5,00,000.00 less five booking debits of ₹5,000.00.

1. Charlotte Anderson, the owner, tops up ₹2,00,000.00. The journal is `Dr GATEWAY_CLEARING 20,000,000 / Cr WALLET 20,000,000`, and the balance reads ₹16,75,000.00 (167,500,000 paise).
2. Rachel Anderson books a ₹4,000.00 session, ₹4,720.00 (472,000 paise) with GST. The balance falls to ₹16,70,280.00 (167,028,000 paise), and the booking journal carries `Dr WALLET 472,000` ([example 1](05-worked-examples.md#example-1-iit-madras-tops-up-and-a-student-books-wallet-rail)).

The case where a refund is bigger than what is left is [example 4](05-worked-examples.md#example-4-a-top-up-is-refunded-after-the-money-was-spent).

## Where in code

| Concern                                           | File                                                                                                      |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Debit, credit, adjust, confirm, journal assertion | `lib/api/organizations/wallet.ts`                                                                         |
| Top-up and verify routes                          | `app/api/organizations/[orgId]/billing-account/wallet/top-ups/`                                           |
| Webhook success and failure                       | `app/api/webhooks/utils.ts`                                                                               |
| Freeze                                            | `lib/payments/wallet-freeze.ts`                                                                           |
| Top-up refund, late refund, granted credit        | `lib/payments/operations/wallet-refund.ts`                                                                |
| Recovery jobs                                     | `scripts/cleanup/sweep-orphaned-topup-captures.ts`, `scripts/cleanup/cleanup-abandoned-org-top-ups.ts`    |
| Admin doors                                       | `app/api/admin/billing-accounts/[billingAccountId]/`                                                      |
| Low-balance alert                                 | `jobs/billing/wallet-low-balance.ts`                                                                      |
| Disputed top-ups                                  | `lib/payments/receipt-dispute.ts`, `lib/payments/wallet-dispute.ts`, `lib/payments/ledger/wallet-debt.ts` |

See also [the chart of accounts](../20-ledger/02-chart-of-accounts.md) and [integrity and reconciliation](../20-ledger/06-integrity-and-reconciliation.md).

## Deprecated & Superseded Approaches

- A per-row `WalletEntry` log with a zero-delta placeholder. History is the `LedgerEntry` rows on the `WALLET` account, and the lifecycle is `WalletTopUp`. A route comment that says "WalletEntry" means `WalletTopUp`.
- Auto-top-up and mandates. The `autoTopUpEnabled`, amount and mandate columns were removed; a recurring debit would need a fresh design under RBI's e-mandate rules.
- Deleting an abandoned top-up row, or assuming `FAILED` is never written.
- A sweep that passed the row's own amount to `confirmTopUp`, so it credited the authorised amount whatever was captured.
- A refunded mismatched top-up staying `PENDING` with no way to close it.
- `Dr CASH` for a top-up, and a separate transaction for the wallet debit line.
