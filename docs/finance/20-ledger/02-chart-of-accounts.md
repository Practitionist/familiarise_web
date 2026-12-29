---
title: Chart of accounts
type: reference
audience: engineers and finance operators reading ledger balances
status: live
last-reviewed: 2026-12-24
---

# Chart of accounts

The 20 `LedgerAccountKind` values are every bucket a posting can touch. How to read a balance is in [the double-entry model](01-double-entry-model.md#4-balances-and-caches), and the lines of each event are in [postings](04-postings.md).

## 1. Where money and obligations sit

The arrows show where value goes, not single journals.

```mermaid
flowchart TB
  accTitle: Where money and obligations sit
  accDescr: Card money, wallet balances and organisation receivables fund a sale, which becomes fee revenue, payables and GST. Payouts and settlement move cash.
  GC["GATEWAY_CLEARING"]
  WL["WALLET or<br/>ORG_RECEIVABLE"]
  SALE(("booking"))
  REV["PLATFORM_FEE<br/>GST_PAYABLE"]
  PAY["EXPERT_PAYABLE<br/>ORG_PAYABLE"]
  CASH["CASH"]
  TDS["TDS_PAYABLE"]
  GC --> SALE
  WL --> SALE
  SALE --> REV
  SALE --> PAY
  GC -->|"settlement"| CASH
  PAY -->|"payout"| CASH
  PAY -->|"withheld"| TDS
```

## 2. The accounts

Debit-normal accounts are assets, expenses and contra-revenue. Credit-normal accounts are liabilities and revenue.

| Account                     | Normal | Scope    | Holds                                                                                                          |
| --------------------------- | ------ | -------- | -------------------------------------------------------------------------------------------------------------- |
| `GATEWAY_CLEARING`          | debit  | platform | Card money Razorpay holds and has not settled                                                                  |
| `CASH`                      | debit  | platform | Bank cash: settlements and transfers in, payouts out                                                           |
| `GATEWAY_FEE`               | debit  | platform | Razorpay's fee without its GST                                                                                 |
| `GST_INPUT_CREDIT`          | debit  | platform | GST on that fee, claimable as input credit                                                                     |
| `ORG_RECEIVABLE`            | debit  | org      | What an organisation owes: invoiced usage, shortfalls, clawbacks, dispute fees and payments its bank took back |
| `EXPERT_RECEIVABLE`         | debit  | expert   | Money already paid out that has been taken back, and bank fees the expert pays                                 |
| `EXPERT_DEBT_WRITE_OFF`     | debit  | platform | Expert debt the platform cancelled                                                                             |
| `GATEWAY_RECEIVABLE`        | debit  | platform | Money the bank took twice, which Razorpay owes back                                                            |
| `DISPUTE_COST`              | debit  | platform | Bank dispute fees we pay, and money taken twice that never came back                                           |
| `PLATFORM_PROMO`            | debit  | platform | Referral credit and operator wallet credit the platform funds                                                  |
| `PLATFORM_GOODWILL`         | debit  | platform | Goodwill refunds, less what later counted as money owed                                                        |
| `DISCOUNT`                  | debit  | platform | The gap between list price plus tax and what funded the sale                                                   |
| `PLATFORM_FEE`              | credit | platform | The platform's take, and the balancing line of most reversals                                                  |
| `EXPERT_PAYABLE`            | credit | expert   | Earnings owed and not paid                                                                                     |
| `ORG_PAYABLE`               | credit | org      | A host organisation's share owed                                                                               |
| `WALLET`                    | credit | org      | Prepaid balance owed to an organisation                                                                        |
| `GST_PAYABLE`               | credit | platform | GST collected for the government                                                                               |
| `TDS_PAYABLE`               | credit | platform | Tax withheld at payout for the government                                                                      |
| `UNAPPLIED_RECEIPTS`        | credit | platform | A captured payment that funds no booking, owed back to the payer                                               |
| `REFERRAL_CREDIT_LIABILITY` | credit | platform | Vested referral credit not yet used                                                                            |

`GATEWAY_RECEIVABLE` closes in full, once, when an operator records that the money came back or gives it up ([chargebacks](../30-refunds-disputes/06-organisation-disputes-and-bank-fees.md#money-the-bank-took-twice)). `EXPERT_RECEIVABLE` comes down three ways: recovery from the expert's next payouts, a bank transfer that an administrator records, and a write-off. The doors are in [organisation payouts and clawbacks](../40-payouts/05-org-payouts-and-clawbacks.md).

## 3. Addressing

An account's id is its scope. `ledgerAccountId` builds it, and the last segment is always `INR`.

| Scope    | Id                                          | Kinds                                     |
| -------- | ------------------------------------------- | ----------------------------------------- |
| Platform | `CASH\|_\|_\|INR`                           | every kind marked platform above          |
| Org      | `WALLET\|<organizationId>\|_\|INR`          | `WALLET`, `ORG_PAYABLE`, `ORG_RECEIVABLE` |
| Expert   | `EXPERT_PAYABLE\|_\|<expertProfileId>\|INR` | `EXPERT_PAYABLE`, `EXPERT_RECEIVABLE`     |

### Why an account id is its scope

**Enforced by** the primary key of `LedgerAccount`.

An account is created by the first posting that names it, so two postings can be first at once. Both compute the same id, the insert skips the duplicate, and one row results. The unique index on owner and kind cannot do this alone, because Postgres treats two `NULL` owners as distinct, so it would allow two platform `CASH` rows. The cost is that an account cannot be re-parented, and that `|` can never appear inside a segment.

| Considered                                              | Why not                                                                          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Random UUIDs, a unique scope tuple and find-or-create   | Find-or-create is a read-then-write race, and `NULL` owners are not deduplicated |
| UUIDs with a partial unique index that coalesces `NULL` | It dedupes but keeps the race and adds a synthesised key                         |

**Look again when** the ledger holds a second currency, so the segment starts to vary and the account needs a real currency column.

## Worked example

Assume host organisations are enabled (`ENABLE_HOST_ORGS`) and Hannah sells through the host organisation LearnPro Academy, whose rate card is 1,000 bps platform, 1,000 bps organisation and 8,000 bps expert. Charlotte pays by card for a session listed at ₹10,000.00, plus 18 % GST. The organisation takes the remainder of the split, so no paise is lost.

| `booking:<paymentId>` line          | Hannah paid herself (`SELF`) | Hannah salaried (`ORGANIZATION`) |
| ----------------------------------- | ---------------------------: | -------------------------------: |
| Dr `GATEWAY_CLEARING`               |          1,180,000 (₹11,800) |              1,180,000 (₹11,800) |
| Cr `PLATFORM_FEE`                   |             100,000 (₹1,000) |                 100,000 (₹1,000) |
| Cr `EXPERT_PAYABLE` (Hannah)        |             800,000 (₹8,000) |                             none |
| Cr `ORG_PAYABLE` (LearnPro Academy) |             100,000 (₹1,000) |                 900,000 (₹9,000) |
| Cr `GST_PAYABLE`                    |             180,000 (₹1,800) |                 180,000 (₹1,800) |

## Where in code

`prisma/schema.prisma` (`LedgerAccountKind`, `LedgerAccount`), `lib/payments/ledger/post.ts`, `lib/payments/ledger/gateway-account.ts`, `resolveOrgSplit` in `lib/payments/payouts/earnings-service.ts`

## Deprecated & Superseded Approaches

Card captures and top-ups once debited `CASH`; card money now waits in `GATEWAY_CLEARING` until a [settlement journal](05-gateway-clearing-and-settlement.md) moves it. A comment on `LedgerAccount` still speaks of a `resolveAccountId` upsert; accounts are now inserted together by `postLedgerTxn`.
