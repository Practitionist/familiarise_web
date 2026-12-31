---
title: What the database enforces
type: reference
audience: engineers adding a rule, a delete path or a check on money and bookings
status: live
last-reviewed: 2026-12-29
---

# What the database enforces

Which rules hold even if the code has a bug? Some mistakes would lose money, double-book a person or erase evidence, so Postgres itself refuses them. This page explains each kind of guard, gives the main examples by area and says how a new one is written. A folder's shape is in [writing a schema change](01-migrations-guide.md).

**Do not write a job that checks one of these rules again.** The write that would break it never commits. A job compares only what crosses to a vendor, such as Razorpay or Stream.

## 1. Where the guards live

Every guard is SQL in `prisma/migrations`. The folders `0_baseline_04_booking_guards` to `0_baseline_11_platform_guards` hold the first set, one folder for each area so that one failure does not block every guard, and later folders add to them, replace them or rename them. `prisma/schema.prisma` shows the keys, the plain indexes and the foreign keys. It cannot show a `CHECK`, an exclusion constraint, a partial index or a trigger. So read the history, not only the schema:

```sh
git grep -n '<constraint or table name>' -- prisma/migrations
```

The object check (`scripts/ci/check-db-sidecars.ts`, `npm run db:check`) replays the history, drops and renames included, and fails when a database lacks an object it leaves in place. It finds a function by its arguments and return type, so another version with the same name does not count.

| Kind                 | What it can hold                                  | When it speaks             | What the caller sees                          |
| -------------------- | ------------------------------------------------- | -------------------------- | --------------------------------------------- |
| `CHECK`              | A rule inside one row                             | At the write               | `23514`, read by `isCheckViolation()`         |
| Unique index         | No second row with these values, or in this state | At the write               | `23505`                                       |
| Exclusion constraint | No two rows whose times overlap                   | At the write               | `23P01`, read by `isExclusionViolation()`     |
| Foreign key          | The named row exists, and `Restrict` keeps it     | At the write or the delete | `23503` or `23001`, `isForeignKeyViolation()` |
| Constraint trigger   | A sum over several rows                           | At `COMMIT`                | The whole transaction rolls back              |
| Row trigger          | Which columns may change, and from which state    | At the write               | The statement fails                           |

The helpers are in `lib/db/pg-errors.ts`. A route that expects a refusal answers with its own code.

## 2. Money

The journal's guards are explained in [the double-entry model](../finance/20-ledger/01-double-entry-model.md#2-what-the-database-refuses) and those on payment legs in [payment legs](../finance/20-ledger/03-payment-legs.md#3-the-sum-identity).

Seven constraint triggers run at `COMMIT`. A transaction may therefore write its rows in any order, as long as they agree at the end.

| Trigger                                                             | The rule at `COMMIT`                                                                                                                                            |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ledger_txn_balanced`                                               | The debits and credits of one ledger transaction are equal                                                                                                      |
| `payment_legs_sum_to_amount`, `payment_amount_vs_legs`              | A payment's funding legs add up to its amount, whichever side was written                                                                                       |
| `payment_refunds_within_amount`                                     | A new refund, with the live refunds and lost disputes before it, stays within the payment. Recording a refund that Razorpay has already paid is always possible |
| `payment_amount_vs_refunds`                                         | A payment's amount is never lowered below its live refunds and lost disputes                                                                                    |
| `parked_capture_refunded_sum`, `parked_capture_refund_refunded_sum` | The refunded total on a parked capture equals its successful refunds                                                                                            |

The refund check writes the payment row without changing a value, so two refunds, or a refund and a lower amount, are counted one after the other. A plain lock would not be enough: a transaction with an older snapshot would not see the other refund. The write makes it fail with `40001`, and it retries. A lost, charge-refunded or closed dispute counts its recorded deduction, or its whole amount while no deduction is recorded.

| Rule                                                                                                                          | Guard                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| A wallet's balance is never below zero                                                                                        | `billing_account_wallet_nonnegative`                                    |
| The shares of a rate card make exactly 10,000 basis points                                                                    | `rate_card_bps_sum_is_whole`                                            |
| One earning per payment, expert, role and cycle, and for organisations per organisation too. An empty value counts as a value | `expert_earnings_occurrence_key`, `organization_earnings_split_key`     |
| A batched earning names its payout                                                                                            | `expert_earnings_batched_has_payout`, `org_earnings_batched_has_payout` |
| A payout is retried at most twice, and each retry names the last                                                              | `expert_payout_attempt_chain`                                           |
| A payout held by a gate is never approved by the system                                                                       | `expert_payout_held_never_auto_approved`                                |
| A bank account counts as verified only after its name check                                                                   | `payout_account_verified_name_passed`                                   |
| A dispute names exactly one receipt: a payment, a wallet top-up, an invoice payment or a parked capture                       | `dispute_one_receipt`                                                   |
| A credit note has exactly one cause                                                                                           | `credit_note_trigger_xor`                                               |
| One welcome discount in use per person                                                                                        | `Payment_live_welcome_discount_user_key`                                |
| A credit pool's budget is a whole number of rupees, at least ₹1                                                               | `credit_pool_config_pricing_sane`                                       |

A usage entry (`UsageLedgerEntry`) may be negative, because giving a session back writes a negative row. `usage_ledger_price_sign_matches_engagements` therefore refuses only a price and a count with opposite signs. A zero count with a negative price is right: a refund to a credit pool whose sessions are spent writes it. A settlement line (`GatewaySettlementLine`) is stored as Razorpay sent it, so that a surprising amount becomes a difference to reconcile and does not stop the import.

An earning's key has no session id. One capture gives all its rows the same session, so the id told no two rows apart, and after a reschedule it named a deleted session.

## 3. Bookings and plans

| Rule                                                                          | Guard                                                                         |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| One expert's confirmed, live sessions do not overlap                          | `occurrence_no_confirmed_overlap`                                             |
| One member's active assignments to one programme do not overlap               | `program_assignment_no_active_overlap`                                        |
| A confirmed, live session has an expert                                       | `occurrence_confirmed_requires_expert_chk`                                    |
| A learner and an expert have at most one trial that is due, booked or used    | `trial_one_blocking_per_pair_key`                                             |
| A booking names the one event that its type says                              | `appointment_parent_matches_type`                                             |
| A collaborator starts as an invitation and follows the allowed moves          | `collaborator_transition_guard`, which also stamps `acceptedAt` and `endedAt` |
| A plan has at most 3 open or accepted collaborators, with at most 90 % shared | `collaborator_plan_caps`                                                      |
| A question or a file on a plan belongs to exactly one plan                    | `PlanFaq_single_plan_fk_check`, `PlanMaterial_single_plan_fk_check`           |

Both exclusion constraints treat a period as closed at its start and open at its end, so back-to-back sessions are accepted. What the booking code does before it reaches them is in `lib/booking/AGENTS.md` and [concurrency and locking](../booking/12-concurrency-and-locking.md).

**Example.** Hannah has a confirmed session on Thursday 14 January 2027, 10:00 to 11:00 IST. Two learners try to confirm 10:30 to 11:30 with her at the same moment, and a bug lets both past the lock. Each insert is compared with the committed row, so both fail with `23P01` and nothing is stored. A session from 11:00 to 12:00 is accepted.

## 4. One open row at a time

A partial unique index makes "only one at a time" a fact of the table. Two requests that both read "none open" then cannot both write.

| Only one of these                       | Index                                         |
| --------------------------------------- | --------------------------------------------- |
| Default bank account of an expert       | `payout_account_one_default`                  |
| Active contract of a billing account    | `contract_one_active_per_billing_account_idx` |
| Open rate card for one owner and plan   | `rate_card_one_open_window`                   |
| Active cancellation policy in one scope | `cancellation_policy_one_active_per_scope`    |
| Open erasure request of a person        | `erasure_request_active_user_key`             |
| Running execution of a scheduled job    | `SystemJobExecution_running_jobName_key`      |

An ordinary unique index lets several empty values through. Where an empty value means something, such as "the whole platform", the index says `NULLS NOT DISTINCT`. The schema cannot declare that, which is why Prisma proposes to drop such an index and [you delete the proposal](01-migrations-guide.md#3-read-the-sql-and-correct-it).

## 5. Records that do not change

These tables record what happened. A trigger refuses a change to a recorded fact and allows only what a named writer needs.

| Table and trigger                                                 | What may still change                                                           | When a row may go                                                                                                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `LedgerTransaction`, `LedgerEntry` (`ledger_*_immutable`)         | Nothing                                                                         | Never                                                                                                              |
| `UsageLedgerEntry` (`usage_ledger_entry_immutable`)               | Nothing                                                                         | Never                                                                                                              |
| `ExpertEarningsReversal` (`expert_earnings_reversal_append_only`) | Nothing                                                                         | Never                                                                                                              |
| `TdsRate` (`tds_rate_append_only`)                                | Nothing. A new rate is a new row                                                | Never                                                                                                              |
| `SupportCaseDecision` (`support_case_decision_immutable`)         | Nothing. A new decision supersedes the old one                                  | Never                                                                                                              |
| `SupportCaseEvent` (`support_case_event_append_only`)             | `note` and `actorId`, to empty only                                             | Never                                                                                                              |
| `ModerationAction` (`moderation_action_append_only`)              | `sideEffects`; `notes`, `takenById`, `reviewId` and `feedbackId`, to empty only | Never                                                                                                              |
| `SupportCaseChatAccess` (`support_chat_access_append_only`)       | The end, the Stream join and leave times and the notice time, each set once     | Never                                                                                                              |
| `ParkedCapture` (`parked_capture_identity_fixed`)                 | Its progress, not the capture it names                                          | Never in practice: a closed one is still named by its refunds or its dispute, which restrict it                    |
| `ParkedCaptureRefund` (`parked_capture_refund_fixed`)             | Its status, until it succeeds                                                   | Never                                                                                                              |
| `ExpertReviewRevision` (`review_revision_immutable`)              | `reviewDescription`, to empty only, which erasure needs                         | With its review                                                                                                    |
| `BookingStatusHistory` (`booking_status_history_immutable`)       | The links to the booking, the person and the organisation                       | After 3 years                                                                                                      |
| `OpsActionLog` (`ops_action_log_append_only`)                     | `after`, when a pending action settles; `actorUserId`, to empty only            | After 2 years                                                                                                      |
| `OrgAuditLog` (`org_audit_log_append_only`)                       | Nothing                                                                         | After 2 years, or with an organisation that has no money history, whose delete sets a flag for its own transaction |

The ages are floors, set by the shortest retention window. The job in `scripts/cleanup/prune-audit-logs.ts` keeps money entries for 8 years. It deletes an expired `OpsActionProposal` before the log entries, and keeps an entry that a remaining proposal names, because that key restricts. A new writer that updates one of these columns, or deletes a row early, is refused until a folder changes the trigger.

## 6. Deletes

A foreign key says what happens to the child rows when their parent is deleted.

- **`Restrict`** protects evidence: money, tax, audit rows, support decisions and bookings. The parent cannot be deleted while such a row names it. Rows that would go with an account keep the account instead: the count below finds them first.
- **`Cascade`** is for parts that mean nothing without their parent, such as a session row of an `Appointment`. A payment restricts its appointment, so a paid booking and its sessions stay.
- **`SetNull`** is for a link that may be forgotten while the record stays, such as the actor of a log entry.

Code that deletes a parent counts the protected rows first and chooses the gentler path. The key is what holds when a new row arrives in between. Look for the two ways a parent survives.

```mermaid
flowchart TD
  accTitle: What a Restrict refusal protects
  accDescr: A delete path counts the protected rows. If there are some, the parent stays, scrubbed or switched off, or the delete is refused with a reason. If there are none, the delete runs, and a row that arrived since the count makes the foreign key refuse it, so nothing is deleted.
  A["A path wants to delete<br/>a user, a profile or<br/>an organisation"] --> B{"Counts evidence:<br/>money, tax, support,<br/>bookings"}
  B -->|"some"| C["The parent stays:<br/>scrubbed, switched off<br/>or refused with a reason"]
  B -->|"none"| D["DELETE"]
  D --> E{"Did a protected<br/>row arrive since<br/>the count?"}
  E -->|"no"| F["Parent and its<br/>own parts are gone"]
  E -->|"yes"| G["Restrict refuses,<br/>the transaction<br/>rolls back"]
  G --> C
```

| Parent                | What counts it                                                                   | When evidence exists                                                                                             | When the key refuses                                         |
| --------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| An erased account     | `hasRetainedHistory()` in `lib/compliance/erasure/account-removal.ts`            | The scrubbed row stays under a pseudonym                                                                         | The row stays, and the step still ends as done               |
| An expert's profile   | `DELETE` in `app/api/user/experts/[id]/route.ts`, any booking on a plan included | The profile is switched off and its plans stay                                                                   | 409 `BOOKING_HISTORY_BLOCKS_DELETE`; a retry switches it off |
| A learner's profile   | `DELETE` in `app/api/user/learners/[id]/route.ts`                                | Refused: `MONEY_HISTORY_BLOCKS_DELETE` for a payment, `BOOKING_HISTORY_BLOCKS_DELETE` for a request, paid or not | 409 `BOOKING_HISTORY_BLOCKS_DELETE`                          |
| An organisation       | `hasSettledFinancialHistory()` in `app/api/organizations/[orgId]/route.ts`       | It is deactivated and its contact details are cleared                                                            | The transaction rolls back                                   |
| An unverified sign-up | `unverifiedUserPurgeWhere()` in `lib/auth/purge-unverified-users.ts`             | It is skipped. The condition is repeated in the delete, so someone who verifies meanwhile stays                  | The account stays, and the job reports it                    |

`hasRetainedHistory()` also counts what other people wrote about the account, such as reviews and open reports. `removeErasedAccount()` counts those again under row locks before it deletes. [Support privacy and retention](../support/08-privacy-and-retention.md) says which free text a scrub clears.

**Example.** Hannah once filed a report, and staff acted on it. When her account is erased, `supportRetainedHistoryCount()` finds one `ModerationAction`, so her account row stays without her personal data. The report's free text is cleared, and the action remains. Had the count missed it, `ModerationAction.report` would have refused the delete.

**Before you make a relation `Restrict`,** give every path that deletes the parent, or anything that cascades to it, a count and a gentler path. Tests: `__tests__/schema/delete-actions.test.ts`, `__tests__/db/erasure-inventory.db.test.ts`.

**A link without a key.** An `…Id` column has no foreign key when it holds a vendor's id, a label, or an id that must outlive its row. `Recording.streamCallId` holds Stream's id and not one of ours. `__tests__/schema/uuid-row-ids.test.ts` lists each text column with its reason.

## 7. Writing a new guard

- **A rule inside one row is a `CHECK`,** never a trigger or a sweep. An order of times is strict (`end > start`). A weekly window may wrap midnight in UTC, so it is bounded instead: 0 to 1439 minutes, offset −720 to 840.
- **Refuse it in the route first.** An edit of one date is compared with the stored other one and answers 400, so a person sees a message and not a failed request.
- **A trigger that guards stays `FOR EACH ROW`.** Postgres allows nothing else for a constraint trigger. Keep its work inside one transaction or one parent.
- **A trigger that rebuilds a summary is `FOR EACH STATEMENT`,** with transition tables, or it marks rows for a job to rebuild. Written for each row, it repeats the whole rebuild for every row of a bulk write. `chat_mark_dirty_from_booking_history` writes one mark for each booking in a statement.
- **Every function ends `SET search_path = public, pg_temp`.**
- **Test it with real rows in a transaction that rolls back.** Temporary tables no longer stand in for a guard's tables, so a test built on them would pass without proving anything.
- **An index must earn its place.** A plain index is redundant when a key or a longer index starts with the same columns, and `__tests__/schema/no-redundant-indexes.test.ts` refuses it. Between two unique indexes on the same columns, keep the one that says more: `cancellation_policy_scope_version` is `NULLS NOT DISTINCT`, so two platform-wide policies cannot share a version. `Recording.storagePath` has an index that is not unique, because the recordings of one shared session may name one file.

## 8. The Data API is closed

Supabase can serve every table in `public` over HTTP to anyone who holds the publishable key, which is public by design. Two locks close it. `0_baseline_01_data_api_lockdown` takes every right from the roles `anon` and `authenticated`, on present and future objects. Then every table has row-level security with no policy, so those roles read no row even if a grant comes back. The view `demand` runs with its caller's rights, so it opens no way round. The roles, and when a policy would be needed, are in [row-level security](../compliance/04-rls-design-memo.md).

## 9. Decisions

### Why evidence restricts a delete

**Decided** 8 and 9 December 2026 by the owner. **Enforced by** the `ON DELETE RESTRICT` keys and the counts in section 6.

A cascade deletes silently: a refund still owed or a moderation act would vanish with the session or account it hangs on. A refusal is loud, and the path can then choose what to keep. `Payment` restricts its organisations for the same reason, because a payment must keep who sponsored it and who hosted it.

| Considered                                              | Why not                                                                            |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Count in the code only                                  | A path that forgets, or a row that arrives after the count, erases history         |
| Delete a refund obligation before its session           | It is the record that a learner is owed money or a session, so the re-plan refuses |
| `SetNull` on a payment's organisations                  | It erases who was owed                                                             |
| Refuse to delete an expert profile with unpaid bookings | Switching the profile off keeps the bookings and does not make the expert wait     |

### Why a vendor's id never sits in a foreign key column

**Decided** 9 December 2026 by the owner. **Enforced by** the keys on `CreditNote` and `credit_note_trigger_xor`.

A credit note names its real cause, and that cause cannot be deleted. A refund of an invoice that an organisation paid directly has no local `Refund` row, so its Razorpay id has its own unique column, `gatewayRefundId`.

| Considered                   | Why not                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| Create a `Refund` row for it | A `Refund` needs a `Payment`, and an invented one would be read as a booking's payment |

### Why audit tables are guarded by column

**Decided** 9 December 2026 by the owner. **Enforced by** the triggers in section 5.

| Considered                             | Why not                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Refuse every update and delete         | Settling an action, retrying enforcement, erasure and retention all change these rows on purpose              |
| A flag that the retention job must set | The age in the trigger is enough. Only the delete of an organisation with no money history removes newer rows |

### Why every function pins its search path

**Decided** December 2026. **Enforced by** the history gate for trigger functions and by `__tests__/db/sidecar-search-path.db.test.ts` for every SQL and PL/pgSQL function.

Postgres looks for a bare name such as `"Payment"` in the session's temporary tables first. A session with a temporary table of that name could then change what a money guard reads. With the path pinned, `public` comes first and temporary tables last.

| Considered                                 | Why not                                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| An empty path, with every name written out | It rewrites every body and protects no more, because only the `postgres` role can create in `public` |

### Why a switch of the default bank account waits

**Decided** 9 December 2026. **Enforced by** `lockExpertPayoutDefault()` in `lib/payments/payouts/payout-account-change.ts`, with `payout_account_one_default` behind it.

Every change of an expert's default account first locks the expert's row, so two changes run one after the other and the later one wins.

| Considered                             | Why not                                                        |
| -------------------------------------- | -------------------------------------------------------------- |
| Answer 409 when the index refuses      | A double click would become an error that the payee must retry |
| Read "is this the first account" first | Two requests can both read yes                                 |

### Why row-level security is listed table by table

**Decided** 11 December 2026. **Enforced by** `__tests__/schema/row-level-security.test.ts`.

The application connects as the owner of the tables, so nothing changes for it. An event trigger that switches the security on for each new table was rejected: neither the folder nor the history gate would show it.

### Why `btree_gist` is in the `extensions` schema

**Decided** 8 December 2026 by the owner. **Enforced by** `0_baseline_02_extensions` and `__tests__/db/rehearsal-9-checks.db.test.ts`.

The overlap constraints need this extension to compare an id and a period together. Leaving it in `public` was rejected: Supabase's security advisor flags an extension in the schema that the Data API serves. The constraints find its operators by type, whatever the schema.

## Where in code

- `prisma/migrations/`; `scripts/db/sidecar-objects.ts` reads the declared objects, and `scripts/ci/check-db-sidecars.ts` compares them.
- `lib/db/pg-errors.ts`, `lib/compliance/erasure/account-removal.ts`, `lib/support/erasure.ts`, `lib/auth/purge-unverified-users.ts`.
- Tests: `__tests__/db/audit-guard-triggers.db.test.ts`, `baseline-integrity.db.test.ts`, `baseline-integrity-checks.db.test.ts`, `refund-cap-trigger.db.test.ts`, `payout-default-switch-race.db.test.ts`.

## Deprecated & Superseded Approaches

- **Guard names with `consultant` or `subscription`.** `20261224040000_rename_retired_words_contract` renamed them. An applied folder still shows the old words.
- **SQL files in `prisma/sql/` as the source of a guard.** They are frozen; the history is the source.
- **`evaluateUserDeletionEligibility` as the gate of a user's delete.** `hasRetainedHistory()` replaced it.
- **A gateway refund id in `CreditNote.refundId`,** which now names a local `Refund`.
- **A sweep that re-reads a sum the database proves at `COMMIT`.**
