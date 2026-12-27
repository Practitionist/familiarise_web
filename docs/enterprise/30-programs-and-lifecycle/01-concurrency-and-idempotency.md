---
title: Concurrency and idempotency
type: reference
band: 30-programs-and-lifecycle
audience: engineers changing an organisation write or a billing job
status: live
last-reviewed: 2026-12-24
---

# Concurrency and idempotency

What stops two requests, or two job runs, doing one organisation write twice. Each guard is a conditional update (compare-and-set: the update matches only while the row is as expected), a unique constraint, or a transaction that Postgres aborts when it conflicts with another. The Redis lock at checkout is only a first gate ([booking concurrency](../../booking/12-concurrency-and-locking.md)).

## The last covered booking

Rachel Anderson's IIT Madras seat has ₹4,000.00 (400,000 paise) of its ₹10,000.00 monthly pool left, and the pool blocks at the cap. Two tabs each book a different ₹4,000.00 session. Look for which statement decides.

```mermaid
sequenceDiagram
  accTitle: Two bookings race for the last of an allowance
  accDescr: Both transactions try one guarded update. The first wins the row. The second is aborted by Serializable isolation, retries, matches no row and is refused.
  participant A as Tab A
  participant B as Tab B
  participant P as Postgres
  A->>P: add 400000 if consumed is at most 600000
  B->>P: the same guarded update
  P-->>A: 1 row, commits
  P-->>B: serialization failure
  B->>P: retry the whole transaction
  P-->>B: 0 rows
  Note over B: 402 PROGRAM_SESSION_CAP_REACHED
```

The guard is in `recordBookingUtilization` (`lib/api/organizations/program-helpers.ts`). Checkout runs Serializable, so the loser is aborted and `withSerializableRetry` runs it again. A Read Committed writer would instead check the condition again once it got the row lock. Either way one booking wins. Under a charging behaviour the increment is unconditional, and the booking that reads a total past the cap is the one billed as overage ([programmes](02-programs.md)).

## Write guards

| Write                                                     | Guard                                                                                                                                                                                                                                                                                                 | Enforcer                                                                                   |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Wallet debit                                              | Decrement only while the balance covers it, else 402 `WALLET_INSUFFICIENT_FUNDS`. The `booking:<paymentId>` journal must post in the same transaction                                                                                                                                                 | `walletDebit`, `billing_account_wallet_nonnegative`, `assertWalletDebitJournaled`          |
| Wallet top-up                                             | One row per `clientIdempotencyKey`. A repeat returns the first order at its stored amount, and a key that is finished or another organisation's is 409. Confirmation claims the row `PENDING` to `CONFIRMED` and refuses a capture for another amount                                                 | unique column, the top-ups route, `confirmTopUp`                                           |
| Wallet adjustment                                         | Key `walletadj:<billingAccountId>:<key>`. The same key with another amount is refused                                                                                                                                                                                                                 | `adjustWallet`                                                                             |
| Seat claim                                                | One row per programme, member and start date, so a duplicate inserts nothing and bills no second seat. It uses `createMany` with `skipDuplicates`, because a caught `P2002` would leave the transaction unusable. Active periods cannot overlap. A cancelled seat from the same start date is revived | `claimProgramAssignment`, the unique constraint, `program_assignment_no_active_overlap`    |
| Usage meter                                               | The guarded update above. One utilisation row per payment, and appointments already counted are skipped. The usage ledger is append-only. The reconciler reports a meter that drifted from its ledger                                                                                                 | `recordBookingUtilization`, `BookingUtilization.paymentId`, `usage_ledger_entry_immutable` |
| Overage row                                               | One per utilisation and batch                                                                                                                                                                                                                                                                         | unique `(bookingUtilizationId, batchKey)`                                                  |
| Invoice payment                                           | One gateway order and one payment per organisation invoice                                                                                                                                                                                                                                            | unique `providerPaymentOrderId` and `providerPaymentId`                                    |
| Funding leg                                               | One per payment and source                                                                                                                                                                                                                                                                            | unique `(paymentId, source)`                                                               |
| Invoice credit limit                                      | Exposure is read again inside the Serializable booking transaction                                                                                                                                                                                                                                    | `assertWithinInvoiceCreditLimit`                                                           |
| Purchase-order draw                                       | Decrement only while the order is `ACTIVE`, unexpired and still covers the invoice total                                                                                                                                                                                                              | `drawPurchaseOrder`, `purchase_order_amounts_coherent`                                     |
| Rate-card change                                          | Closes the open card and inserts the next in one transaction. Only one card per scope can be open                                                                                                                                                                                                     | `bumpRateCard`, `rate_card_one_open_window`                                                |
| Domain claim                                              | One claim per organisation and domain, and one verified claim per domain across organisations                                                                                                                                                                                                         | unique constraint, `org_domain_claims_verified_domain_key`                                 |
| Invitation                                                | One pending invitation per organisation and e-mail. Accepting claims it while it is pending and unexpired                                                                                                                                                                                             | `invitations_org_email_pending_key`, the accept route                                      |
| Contract                                                  | One `ACTIVE` contract per billing account, and one predecessor per successor                                                                                                                                                                                                                          | `contract_one_active_per_billing_account_idx`, unique `supersededByContractId`             |
| Status moves                                              | The allowed source statuses are in the update's `WHERE`. A stale request answers 409 `ILLEGAL_TRANSITION`                                                                                                                                                                                             | `lib/enterprise/transitions.ts`                                                            |
| Member edit and removal, org delete and capability switch | Serializable, so the last-owner count and the open-money checks cannot be raced                                                                                                                                                                                                                       | [organisation lifecycle](../00-foundations/05-organization-lifecycle.md)                   |
| Audit row                                                 | Written in the business transaction, so a failed operation leaves none, and a failed audit write rolls the operation back. Never updated. Deleted only after two years or by the named purge switch                                                                                                   | `org_audit_log_append_only`                                                                |

## Billing and contract jobs

Each job takes a **lease** in `SystemJobExecution`: at most one `RUNNING` row per job (`SystemJobExecution_running_jobName_key`), renewed while the job runs and capped at 90 seconds, so a dead run is taken over. Money jobs refuse to run without it (`failMode: "closed"`). The wallet alert runs unlocked if the lease table is unavailable. No job takes a Redis lock (`withCronLock`).

The lease only prevents overlap. A job must still survive a replay, so each claims its row before acting on it. Contract renewal and expiry, cycle advance, dunning, accrual rollup, member-overage timeout and subscription invoicing each make the claim and its effects in one Serializable transaction.

| Job                               | Claim                                                                                    | Backstop                                                             |
| --------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `advance-program-cycles`          | `ACTIVE` and `rolledAt` null, to `ROLLED` or `CLOSED`                                    | unique `rolledToAssignmentId` and the seat's unique key, then a skip |
| `auto-renew-contracts`            | `ACTIVE` and `autoRenewedAt` null ([contract lifecycle](07-contract-lifecycle.md))       | unique `supersededByContractId`                                      |
| `expire-contracts`                | still due, to `EXPIRED`                                                                  | the claim alone                                                      |
| `dunning`                         | stage by stage: `markedOverdueAt` null, then the reminder stamp as read, then suspension | a run that lost the race matches nothing                             |
| `generate-subscription-invoices`  | `nextInvoiceAt` due and the terms unchanged since the read                               | invoice numbers are unique per organisation                          |
| `settle-invoice-accruals`         | unbilled payments are read and stamped together                                          | the loser reads an empty set                                         |
| `timeout-member-overages`         | `PENDING` and `chargeTimedOutAt` null, to `FAILED`                                       | a paid or already failed row no longer matches                       |
| `sweep-abandoned-overage-charges` | a never-started `PENDING` member charge, through the overage transition guard            | a paid charge no longer matches                                      |
| `wallet-low-balance`              | `autoTopUpLastFiredAt` as read, one alert a day                                          | none, because it only notifies                                       |

Schedules are in [scheduled money jobs](../../finance/70-operations/01-scheduled-jobs.md).

## Keys kept elsewhere

- **Journal keys** such as `topup:` and `booking:` are listed in [postings](../../finance/20-ledger/04-postings.md#1-the-journal-vocabulary). Posting a key twice writes nothing, and the same key with other content is a conflict ([double-entry model](../../finance/20-ledger/01-double-entry-model.md#3-how-a-posting-behaves)).
- **Gateway webhooks** are deduplicated on `WebhookEvent.eventId` ([capture and webhooks](../../finance/10-money-in/02-capture-confirmation-and-webhooks.md)).
- **E-mail** sends carry a per-row `Idempotency-Key` ([e-mail](../../email/README.md)).

A key comes from server-side facts where it can, never from the clock or a random value chosen per attempt. Two come from outside: a top-up key from the client and an adjustment key from the operator. A reused one cannot stand for different money, because the guards above compare what it was first used for. A write key travels in the request body, not the URL path, which a cache may treat as the identity. Test a new money path by replaying it: the identical request again writes nothing.

### Why the database decides, not a lock

**Enforced by** the constraints and conditional updates above.

A lock can expire under a slow operation. A predicate in the update, or a constraint, holds for every writer.

| Considered                                  | Why not                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| A Redis lock around each organisation write | It adds a vendor call and a failure mode, and the row still needs a guard |
| Read the row, then update it                | Two requests both pass the read                                           |
| Merge duplicates afterwards                 | Balances are sums, so a duplicate posting has already counted twice       |

**Example.** The race above: with no guard, Rachel's seat would end at ₹14,000.00 against a ₹10,000.00 pool.

**Look again when** a write has to hold a rule across a vendor call, which no database constraint can cover.

## Where in code

| What                 | Where                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Wallet, seats, meter | `lib/api/organizations/wallet.ts`, `lib/api/organizations/program-helpers.ts`, `lib/api/organizations/seat-count.ts`                |
| PO draw, rate card   | `lib/payments/billing/purchase-order-draw.ts`, `lib/api/organizations/rate-card.ts`                                                 |
| Transitions, retry   | `lib/enterprise/transitions.ts`, `lib/db/serializable-retry.ts`                                                                     |
| Job lease and claims | `lib/cron/with-cron-lock.ts`, `jobs/billing/`, `jobs/contracts/`, `scripts/cleanup/sweep-abandoned-overage-charges.ts`              |
| Constraints          | `prisma/migrations/0_baseline_05_payment_guards/migration.sql`, `prisma/migrations/0_baseline_08_organisation_guards/migration.sql` |

## Deprecated & Superseded Approaches

- **Redis locks for jobs, and GitHub Actions schedules.** A Postgres lease and the Netlify ticker replaced them.
- **"No Serializable transactions and no advisory locks on hot paths".** Checkout is Serializable and takes advisory locks on the times it holds.
- **`event.id` in `WebhookEvent.id` as the webhook key, Stripe, and `providerOrderId` for top-ups.** The key is `WebhookEvent.eventId`, the gateway is Razorpay and the column is `gatewayOrderId`.
