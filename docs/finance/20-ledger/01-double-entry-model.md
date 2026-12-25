---
title: The double-entry model
type: explanation
audience: engineers who change a money path
status: live
last-reviewed: 2026-12-24
---

# The double-entry model

Every movement of money is one balanced transaction in one journal, and every balance is a sum over that journal. The accounts are in [the chart of accounts](02-chart-of-accounts.md) and the lines of each event are in [postings](04-postings.md).

## 1. The rows

Look for where the idempotency key sits and where the amounts sit.

```mermaid
erDiagram
  accTitle: Journal tables
  accDescr: A transaction has two or more entries, and each entry moves one account in one direction.
  LedgerTransaction ||--|{ LedgerEntry : has
  LedgerAccount ||--o{ LedgerEntry : takes
  LedgerTransaction {
    string idempotencyKey UK
    enum kind
    uuid paymentId
    uuid invoiceId
    uuid payoutId
  }
  LedgerEntry {
    enum direction
    bigint amountPaise
  }
  LedgerAccount {
    string id PK
    enum kind
    uuid organizationId
    uuid expertProfileId
  }
```

`UsageLedgerEntry` is a separate, single-entry log of engagements used against a programme cap. It records no cash.

## 2. What the database refuses

All but the last two come from `prisma/migrations/0_baseline_06_ledger_guards`.

| Rule                                                | Enforcer                                                 |
| --------------------------------------------------- | -------------------------------------------------------- |
| Debits equal credits at `COMMIT`                    | `ledger_txn_balanced`, a deferred constraint trigger     |
| An amount is above zero                             | `ledger_entry_amount_positive`                           |
| A posted line or header is never updated or deleted | `ledger_entry_immutable`, `ledger_transaction_immutable` |
| One transaction per key                             | the unique index on `LedgerTransaction.idempotencyKey`   |
| An account or header with entries is not deleted    | the `ON DELETE RESTRICT` foreign keys                    |

A wrong posting is corrected by a new counter-transaction. The balance trigger proves balance only. Whether every event was posted, and whether a cached figure agrees, is checked by [the auditor](06-integrity-and-reconciliation.md).

## 3. How a posting behaves

`postLedgerTxn` (`lib/payments/ledger/post.ts`) is the only writer of the journal. Look for the three ways out: written, no-op and refused.

```mermaid
flowchart TB
  accTitle: postLedgerTxn
  accDescr: Invalid lines throw. A new key inserts accounts, header and entries. A posted key is a no-op when its content matches and a conflict when it does not.
  A{"Lines present,<br/>positive integers,<br/>balanced?"}
  K{"Key already<br/>posted?"}
  S{"Same kind, links<br/>and totals per<br/>account?"}
  W["Insert accounts,<br/>then header<br/>and entries"]
  X["Throw,<br/>nothing written"]
  N["created: false"]
  C["LedgerReplayConflictError"]
  R["Unique violation<br/>inside a transaction:<br/>caller rolls back"]
  A -->|"no"| X
  A -->|"yes"| K
  K -->|"yes"| S
  K -->|"no"| W
  S -->|"yes"| N
  S -->|"no"| C
  W -->|"lost a race,<br/>base client"| S
  W -->|"lost a race,<br/>in a transaction"| R
```

- Missing accounts are inserted in one statement, in id order, skipping duplicates, so concurrent first postings converge on one row and lock in one order.
- Pass the caller's `tx`, so the business write and the journal commit or roll back together.
- Each flow derives its key from a stable upstream id, such as `booking:<paymentId>`, so a redelivered webhook or a retried sweep posts once.
- A replay ignores line order, line splits and the description. A [conflict](06-integrity-and-reconciliation.md#journal-balance-and-replay-equality) needs a person.

## 4. Balances and caches

`ledgerBalancePaise` returns `Σ DEBIT − Σ CREDIT`. For an asset, expense or contra-revenue account that is the balance. For a liability or revenue account the amount owed or earned is its negative.

No balance is stored per account, because every confirmation would then update the same few rows. The exception is `BillingAccount.walletBalancePaise`: two bookings must not both spend the last rupee, and the guard is a conditional update on a stored figure (floor: `billing_account_wallet_nonnegative`). The journal stays the truth and the auditor compares the two. Earnings amounts and programme usage counters are caches under the same rule.

Every amount is a `BigInt` paise column, read as a `number` through `lib/prisma.ts`. Aggregates bypass that conversion, so they go through `sumPaise`, which throws outside the safe integer range, and proportions go through `prorate`, which multiplies in `BigInt` (`lib/payments/utils/money.ts`). The ledger is INR only, and no ledger row stores a [currency](../10-money-in/04-razorpay-gateway-and-currency.md).

## 5. Worked example

Charlotte pays ₹1,180.00 for Hannah's consultation, listed at ₹1,000.00. Follow Hannah's `EXPERT_PAYABLE` account.

| When (IST, January 2027) | Journal                   | Line on the account | Signed balance | Owed to Hannah |
| ------------------------ | ------------------------- | ------------------- | -------------: | -------------: |
| Mon 11, 10:05            | `booking:<paymentId>`     | credit 80,000 paise |        −80,000 |        ₹800.00 |
| Tue 12, 09:00            | `refund:<refundId>`, half | debit 40,000 paise  |        −40,000 |        ₹400.00 |
| A later weekly batch     | `payout:<payoutId>`       | debit 40,000 paise  |              0 |          ₹0.00 |

### Why one double-entry journal

**Enforced by** `postLedgerTxn` and `ledger_txn_balanced`.

Separate money logs can each be consistent and still disagree with each other, and nothing makes them agree. With one journal, "the books are wrong" is a question about one transaction, which the database answers at commit. The cost is a header and at least two entry rows for every event.

| Considered                                    | Why not                                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------------------------- |
| Three single-entry logs and a cross-check job | It finds a disagreement afterwards and cannot make agreement a property of the write    |
| One signed-delta log with a running balance   | It cannot tie three accounts into one event, and nothing forces the parts to reach zero |
| A stored, authoritative balance per account   | The balance and the log can drift apart, which is the same problem                      |

**Look again when** the ledger must hold more than one currency, so that one equality of debits and credits is not enough.

### Why integer paise and basis points

**Enforced by** the `BigInt` columns, `scripts/ci/check-money-columns.ts` and the check `rate_card_bps_sum_is_whole`.

A split must account for every paise. With shares in integer basis points (10,000 is the whole), "the shares sum to the whole" is an exact comparison. The cost is scaling rupees at every input and display.

| Considered                                | Why not                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| Floating-point rupees                     | Binary floats cannot hold most decimals, so sums drift                             |
| Postgres `numeric` with a JS decimal type | A `Decimal` object must be converted at every edge, and each edge can get it wrong |
| Percentages as floats                     | `0.1 + 0.2` is not `0.3`, and `10` could mean 10 % or 0.1 %                        |

**Look again when** money settles in a currency whose minor unit is not a hundredth.

## Where in code

`lib/payments/ledger/post.ts`, `lib/payments/utils/money.ts`, `lib/prisma.ts`, `prisma/migrations/0_baseline_06_ledger_guards`

## Deprecated & Superseded Approaches

Three signed-delta logs (`FundingLedgerEntry`, `WalletEntry`, `SettlementLedgerEntry` with `SettlementKind`) were replaced by the one journal; treat any use of those names as stale. A maintained `LedgerAccountBalance` snapshot was removed, because no request read it and it made a few accounts hot rows. Float share percentages on rate cards gave way to basis points.
