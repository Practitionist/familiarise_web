---
title: Failed and lost payouts
type: reference
audience: engineers and finance operators who run or change either payout rail
status: live
last-reviewed: 2026-12-28
---

# Failed and lost payouts

A payout can go wrong in three ways. RazorpayX says no, or returns the money. The answer is lost, so nobody knows whether the money left. Or a job cannot prove either, and a person has to decide. This page covers each, on both rails. The send itself is in [expert payouts](03-expert-payouts.md) and [organisation payouts](05-org-payouts-and-clawbacks.md), and the gateway in [RazorpayX](04-razorpayx.md).

## Failure classes and what each one does

On the expert rail, `classifyPayoutFailure` (`lib/payments/payouts/payout-failure-class.ts`) reads RazorpayX's reason (`status_details.reason`, else `error.reason`) and names one class. The update that fails the payout writes `failureCode`, `failureSource`, `failureClass` and `failedAt` in the same conditional write (CHECK `expert_payout_failure_class_dated`). Every failure returns the earnings to `READY` with `releasedFromPayoutId`, deletes the TDS records and re-opens debt recovery. The class then decides what else happens.

Look for where the class changes what happens to the account.

```mermaid
flowchart TB
  accTitle: What a failed or returned payout does next
  accDescr: A return after completion is never retried and either unverifies or freezes the account. A failure before completion is retried only when transient and under three attempts, unverifies the account when it is a bad account, and otherwise waits for the weekly batch.
  F["RazorpayX fails or returns<br/>a payout"]
  R{"Had it<br/>completed?"}
  RB{"Bad-account<br/>reason?"}
  Frz["Freeze the account"]
  U["Unverify the account"]
  C{"Failure<br/>class"}
  A{"Third<br/>attempt?"}
  S["Retry as a new payout"]
  W["Weekly batch"]
  F --> R
  R -->|"yes"| RB
  RB -->|"no"| Frz
  RB -->|"yes"| U
  R -->|"no"| C
  C -->|"BAD_ACCOUNT"| U
  C -->|"TRANSIENT"| A
  C -->|"OTHER"| W
  A -->|"no"| S
  A -->|"yes"| W
```

| Class         | RazorpayX reasons                                                                                                                                                                                                                                                                              | What happens                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `BAD_ACCOUNT` | `bank_account_closed`, `bank_account_frozen`, `bank_account_invalid`, `beneficiary_account_dormant`, `invalid_ifsc_code`, `beneficiary_account_invalid`, `beneficiary_vpa_invalid`, `invalid_beneficiary`                                                                                      | The account the payout went to is made unverified; no retry until the expert verifies it again |
| `TRANSIENT`   | `beneficiary_bank_failure`, `beneficiary_bank_offline`, `beneficiary_bank_technical_error`, `beneficiary_psp_offline`, `npci_beneficiary_timeout`, `gateway_down`, `gateway_technical_error`, `gateway_timeout`, `server_error_temporary`, `insufficient_funds`, `amount_limit_exhausted_neft` | Retried as a new payout, below; the account is untouched                                       |
| `OTHER`       | `beneficiary_bank_rejected`, `transaction_limit_exceeded`, `imps_not_allowed`, `server_error`, every rejection and cancellation, a send refused or never made, no reason, any unlisted reason                                                                                                  | The earnings go out with the next weekly batch; the account is untouched                       |

`OTHER` is the safe default, so a new RazorpayX code never tells an expert that their account is bad. An unlisted code is recorded once per webhook as a WARN `PAYOUT_FAILURE_CODE_UNKNOWN` event, and once per run by the status-read jobs (`payout.failure-code-unknown`). A failure the platform itself made (a 4xx refusal, a shortfall, an unpayable account) is never retried, because a refused send can still complete at RazorpayX.

**A bad account.** The account loses its verification as an invalid validation answer leaves it: name check, score and any administrator's decision cleared, under the expert's payout lock; a validation already waiting keeps its slot. The expert verifies it again on their own, and the next payout pays it. A payout with no recorded account records a WARN `PAYOUT_BAD_ACCOUNT_NO_ACCOUNT_SNAPSHOT`.

**A return after completion** is never retried, because the money came back. A bad-account reason unverifies the account; any other reason freezes it, and only an administrator lifts that ([what a confirmed answer does](03-expert-payouts.md#what-a-confirmed-answer-does)). For example, a ₹4,000.00 payout returned for `bank_account_closed` reopens the ₹4,000.00, and the next batch pays it once to the account the expert verifies next.

**The organisation rail has no classes.** Every failure is treated alike: the earnings return to `READY` and a new batch with its own approval pays them, and a return after completion suspends the account.

### The one retry rule

A payout RazorpayX itself failed, or returned before it completed, with a `TRANSIENT` reason gets a successor payout no sooner than one hour after attempt 1 failed, and no sooner than six hours after attempt 2 failed. After a third transient failure the earnings wait for the weekly batch and a `PAYOUT_RETRIES_EXHAUSTED` event is recorded.

The hourly `process-payouts` run mints due successors first (`mintTransientRetries`), so a successor joins that run's approved queue, though it is not guaranteed to go in that run.

- **What is picked.** It reads the released earnings first (`retryableEarnings`: nothing owed back on the payment, ₹250 or more net of refunds per failed payout), then the oldest 50 due failures from the past week of an expert who is not paused, whose account is still the verified default with no hold. Picking before the limit means failures that cannot be retried never hide one that can. The mint reads the same function again, so a candidate that changed is counted as `skipped`.
- **What is minted.** One Serializable transaction per candidate builds a row from those earnings to the same account, keyed `retry_<predecessorId>` so RazorpayX sees a new idempotency key and reference, names `retryOfPayoutId` (unique, so two runs mint one) and `attempt` (1 to 3, CHECK `expert_payout_attempt_chain`), and nets the debt as the first mint does. Nothing is minted while the stop switch is on. One failing candidate rolls back alone and is reported once per run (`payout.retry-mint-failed`).
- **What it inherits.** `APPROVED` with the same approver, approval time and `holdGates`, because it holds only approved earnings. It does not inherit a daily-cap bypass, and it passes every send gate again. It counts once against the daily caps: a failed predecessor never counts, and one returned before completion stops counting once it has a successor. The run reports `retriesMinted`.

The weekly batch's "already paid this window" filter ignores successors.

**Example.** Hannah's ₹4,000.00 (400,000 paise) payout fails with `gateway_timeout` on Wednesday at 10:07 IST. The hourly run is at half past the hour in India, so the 10:30 run is too early and the 11:30 run mints attempt 2, which fails at 11:31 with `beneficiary_bank_offline`. Six hours later is 17:31, so the 17:30 run is a minute early and the 18:30 run mints attempt 3. It completes, and Hannah receives ₹4,000.00 once. Had it failed, the money would join next Tuesday's batch.

### Why a failure is classified before it is retried

**Decided** 12 December 2026 by the owner. **Enforced by** `classifyPayoutFailure`, `mintTransientRetries` and the CHECK `expert_payout_attempt_chain`.

One path for every failure tried a closed account again every week and made a half-hour bank outage wait up to six days. Classifying first means a permanent failure is never retried and a temporary one is usually paid the same day, as a new transfer under a new key, a bounded number of times with growing gaps.

| Considered                             | Why not                                                         |
| -------------------------------------- | --------------------------------------------------------------- |
| One retry after an hour                | A long outage falls to the weekly batch                         |
| One retry a day for three days         | A thirty-minute fault would wait a day                          |
| Treat an unknown code as a bad account | Every new code would tell experts their account is wrong        |
| Unverify and freeze a bad account      | Safer against a takeover, but every honest expert needs support |

**Look again when** RazorpayX adds reasons, or temporary faults often outlast three attempts; the cap sits in a CHECK, so changing it needs a migration.

### What the expert is told

One approved sentence per failure, in the bell and the email (`payoutFailureMessage`, `lib/dashboard/payout-failure-words.ts`): a bad account (with what the bank said), a temporary fault while retries remain, retries used up, and anything else. A temporary or retries-used notice promises a retry or the weekly payout only while one can come; while the stop switch or a pause holds every payout, or the account is no longer the verified default, it carries only its first sentence. A payout row shows the whole sentence while the money still waits for the step it names, and only the first sentence after.

## A lost answer: send again in place, or park

A payout is failed only if the send [refused it before the request](10-an-error-before-a-payout-is-sent.md), or RazorpayX rejected it definitively: an HTTP 4xx other than 408, 409 and 429 (`classifyGatewaySubmissionError`, both rails). Every other outcome is unknown, and unknown keeps the payout `PROCESSING` with its earnings linked, because a second payout under a new key would pay twice.

| Situation                                                             | Result                                                                                    |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| RazorpayX accepted the payout but the database write failed           | Stays `PROCESSING` with the gateway id saved if possible; a fatal report names the payout |
| The request left and failed with a timeout, 5xx or unreadable success | Stays `PROCESSING`, noted as outcome unknown; a job asks RazorpayX by reference           |
| The send refused it, or a definitive 4xx                              | `FAILED` by conditional update, earnings back to `READY`, debt recovery re-opened         |

A request stopped or paused just before it left is not "lost": nothing was sent. An expert first send goes back to `APPROVED`, an organisation first send stays `PROCESSING` for the stuck-payout job, and a retry hands its attempt back.

```mermaid
sequenceDiagram
  accTitle: A lost reply on either rail
  accDescr: A send gets no reply, so the payout stays PROCESSING. A job later asks RazorpayX for payouts under the platform's payout id and either binds what it finds, sends the same request again, or leaves the payout and reports it.
  participant S as Send
  participant X as RazorpayX
  participant D as Postgres
  participant J as Stuck-payout job
  S->>X: create payout, key and reference id
  X--xS: reply lost
  S->>D: stays PROCESSING, outcome unknown
  J->>X: list payouts by reference, after 24 h
  alt RazorpayX holds it
    X-->>J: payout id and status
    J->>D: bind the id, apply the status
  else holds nothing
    J->>D: gates again, record the attempt
    J->>X: same amount, same key and reference
  else error or ambiguous
    J->>D: leave as it is, report
  end
```

### The jobs that repair a missed answer

All of them hold fail-closed locks and are held while maintenance is DEGRADED. Webhooks stay open.

- **`handle-stuck-payouts`**, every two hours, up to five rows per rail, takes payouts `PROCESSING` for more than 24 hours that are not parked. With no gateway id it asks by reference; with one it asks for the status. Each rail has half the run's start budget, and they swap which goes first, so a backlog on one cannot starve the other. Both ticker jobs take the least recently reconciled rows first, so a backlog drains.
- **`reconcile-payout-status`**, every two hours, up to eight rows per group. It polls expert payouts that are `PENDING` or `PROCESSING`, 48 hours to 30 days old, with a gateway id, and `COMPLETED` payouts of the past 14 days on both rails for a late return. The stale group stops starting rows at half the run's time, so held rows cannot crowd out the return check.
- **The organisation re-drive**, inside each `process-payouts` run, reconciles organisation payouts `PROCESSING` for over an hour. It only reconciles; the stuck job does any retry.

A status read that proves nothing (an id RazorpayX does not know, a failed read, a status the code does not know, a non-INR amount) holds the payout where it is (`classifyPayoutStatusRead`). Only a terminal state that RazorpayX reports for that id moves it. A list answer with no item list, or one returning payouts under other references, is a lookup error and never "no record". Two payouts on one reference is also reported and left.

### Retry in place

Only when RazorpayX confirms it holds nothing is a staged payout sent again, and it stays `PROCESSING` throughout (`retryStagedExpertPayout`, `retryStagedOrgPayout`). The send gate runs in the transaction that records the attempt, by a compare-and-set increment of `retryCount`, with the same member-overage write as the first send, and the request is the staged net amount under the first send's idempotency key and reference. The send-start mark and last brake check apply again. A dispute, refund, unpaid overage, stop, pause or the live flag holds the retry with nothing sent and the next run decides again; no error from a re-send fails the row, a 4xx included. An organisation payout held at its send after the claim was never submitted, so this send is its first and dates its TDS.

A job never fails a payout that may have been sent; it parks it instead. Look for the three ways out before a payout is sent again.

```mermaid
flowchart TB
  accTitle: Send again in place or park
  accDescr: A stuck payout RazorpayX holds nothing for is re-armed or failed if it is an expert payout never staged, parked if it was sent too often or too long ago or its account or earnings changed, held while a gate is on, and otherwise sent again.
  N["RazorpayX holds nothing<br/>under the reference"]
  T{"Expert payout<br/>never staged?"}
  Re["Back to APPROVED,<br/>or FAILED at the third miss"]
  C{"Three sends, six days,<br/>account or cover lost?"}
  P["Park for a person"]
  G{"A gate<br/>holds?"}
  H["Wait for the next run"]
  S["Send again in place"]
  N --> T
  T -->|"yes"| Re
  T -->|"no"| C
  C -->|"yes"| P
  C -->|"no"| G
  G -->|"yes"| H
  G -->|"no"| S
```

| Parked because                                                                                                      | Cause                                               |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| It has had `MAX_RETRY_ATTEMPTS` (3) sends, the first included                                                       | `RETRY_CEILING`                                     |
| More than six days since the first submission (RazorpayX keeps an idempotency key for seven)                        | `KEY_WINDOW_PASSED`                                 |
| It has no first-submission date                                                                                     | `NO_FIRST_SUBMISSION_DATE`                          |
| Its account is refused, was written after the first submission, or names another fund account than the one recorded | `DESTINATION_REFUSED`, `DESTINATION_CHANGED`        |
| Its earnings no longer cover it                                                                                     | `SHORTFALL`                                         |
| The RazorpayX debit account is not the one it was first sent under, or none was recorded                            | `DEBIT_ACCOUNT_CHANGED`, `DEBIT_ACCOUNT_UNVERIFIED` |
| RazorpayX does not know the gateway id the row carries                                                              | `UNKNOWN_GATEWAY_ID`                                |

An expert payout that was claimed but never staged was never sent, so a job may act on it: it goes back to `APPROVED` (by a compare-and-set that requires it still unstaged, clearing its cap admission), and on the third "no record" it is failed with its earnings released and the expert told. An organisation payout is never moved back: the job sends it in place, as its first send if it has no date yet.

### The debit account each payout records

The transaction that stages the first send (on the organisation rail, the claim) stamps `debitAccountHash`, a hash of `RAZORPAYX_ACCOUNT_NUMBER` and the payout key, never either value. A retry never overwrites it. Every read by id or by reference, and every retry in place, first requires that hash to equal the one configured now. Only a payout never sent, which records none, is read under the current account. A read under another account would mistake a real transfer for "no record".

**Example.** A deploy configured with account B runs its stuck pass at 10:00 IST and finds nothing staged. At 10:01 a retiring deploy still on account A stages a ₹1,800.00 payout, sends it under A and loses the reply. A day later B's pass finds it recorded under A, parks it and sends nothing; an operator settles it against A's statement.

**A backstop for payouts staged before the column.** The job also keeps the fingerprint in its checkpoint (run history, kept 180 days). When it differs or none is stored, the run parks the unrecorded staged payouts with no gateway id on both rails (with no stored value, only those staged before the run began), raises one finding (`payout.debit-account-changed` or `payout.debit-account-unverified`), and stores the new value only when none is left. The job's idle probe reports work while the configured account is not the recorded one.

## Payouts that wait for a person

A parked payout stays `PROCESSING` with its earnings linked. `needsReconciliationAt` is set by a compare-and-set, so one pass parks it, records an ERROR `PAYOUT_NEEDS_RECONCILIATION` event, reports once to Sentry and tells the payee once that the payout is delayed and being checked. `failureReason` says why, in words for the operator (`NEEDS_RECONCILIATION <cause>`), and nothing reads it as state.

No job sends, fails, completes or re-arms a parked payout. Every write of the platform's own judgement requires `needsReconciliationAt` to be null. Only RazorpayX's terminal answer (completed, failed, cancelled or reversed, by webhook or status read) settles it and clears the mark. A queued or processing event leaves the mark, but still binds its gateway id. So a payout parked while its first send is still in flight stays parked whatever that send answers. The stuck job skips parked rows in its query, while `reconcile-payout-status` still reads one that has a gateway id. In the stuck-work inbox, "Payouts that haven’t arrived" lists a parked payout as having no clear answer from RazorpayX and waiting for a person, not only as processing.

A stop longer than six days parks each payout staged before it whose first answer was lost. For example, a payout staged on Monday with its reply lost, with payouts stopped until the next Tuesday, is parked by the following Sunday.

**Another example.** An expert's ₹4,000.00 reply is lost on Monday and two retries a day apart meet a RazorpayX 5xx. On Thursday the job finds three sends used and parks it; the money stays with that payout until a person settles it.

### Settling it

The Payouts page lists and settles both kinds. Each outcome is a compare-and-set on a marked row, needs a fresh sign-in and a reason, and writes one ops log row. The payout's creator may resolve it.

| Rail         | List                                               | Settle                                                                     |
| ------------ | -------------------------------------------------- | -------------------------------------------------------------------------- |
| Expert       | `GET /api/admin/payouts?needsReconciliation=1`     | `POST /api/admin/payouts/[id]`, `resolve-not-paid` or `resolve-paid`       |
| Organisation | `GET /api/admin/org-payouts?needsReconciliation=1` | `POST /api/admin/org-payouts/[id]/resolve`, `outcome` `not-paid` or `paid` |

Vendor guidance, not enforced by our code: an IMPS or UPI payout `processing` past 3 minutes may be network-deemed successful and settle up to three working days later. Never fail or resend it.

First check the RazorpayX statement of the debit account the first send recorded. **Not paid** fails the payout, returns its earnings and tells the payee. It first asks RazorpayX by the payout's own reference and refuses (`GATEWAY_KNOWS_PAYOUT`) while a payout is held there, so a transfer the list shows late is bound instead of paid again. **Paid**, with the RazorpayX payout id, binds it, and the jobs and webhooks then settle it. A parked payout that carries a gateway id is settled only while RazorpayX still does not know that id.

"Paid" binds only on positive evidence that the RazorpayX payout is this one.

| Required evidence                                         | Refusal                                                                    |
| --------------------------------------------------------- | -------------------------------------------------------------------------- |
| RazorpayX knows the id                                    | `GATEWAY_PAYOUT_UNKNOWN`                                                   |
| It carries a reference, and it is this payout's id        | `GATEWAY_PAYOUT_REFERENCE_MISSING`, `GATEWAY_PAYOUT_REFERENCE_MISMATCH`    |
| Its amount equals the staged net (organisation: the cash) | `GATEWAY_PAYOUT_AMOUNT_MISMATCH`                                           |
| Its currency is the payout's                              | `GATEWAY_PAYOUT_CURRENCY_MISMATCH`                                         |
| It names a fund account, the first send recorded one      | `GATEWAY_PAYOUT_DESTINATION_MISSING`, `GATEWAY_PAYOUT_DESTINATION_UNKNOWN` |
| The two fund accounts are the same                        | `GATEWAY_PAYOUT_DESTINATION_MISMATCH`                                      |
| The id is bound to no other payout, on either rail        | `GATEWAY_PAYOUT_ALREADY_BOUND`                                             |
| RazorpayX can be read now                                 | `GATEWAY_UNREADABLE`                                                       |

Every refusal answers 409 and writes nothing. The first send records `sentFundAccountId`, once, so a later edit to the account row (a renamed branch, an unfreeze) does not lose it. A payment made by hand carries no reference, so this door cannot bind it; an audited resolution for that case is **(planned)**.

**Payouts older than the send record** have no debit account, fund account or first-submission date. The door refuses them: `PAYOUT_PREDATES_SEND_EVIDENCE` for one with no record, `PAYOUT_SENT_UNDER_ANOTHER_DEBIT_ACCOUNT` for another account. None can exist where live payouts were never on. If they ever were, check before go-live, read-only, for `ExpertPayout` rows with `debitAccountHash` null that are `PROCESSING`, or `APPROVED` with `retryCount` above zero or a `netAmountPaise`; a re-armed one is looked up under the current account, and a re-armed organisation row with `retryCount` 0 can be cancelled.

### Why a job never fails a payout that may have been sent

**Decided** by the owner. **Enforced by** `retryStagedExpertPayout`, `retryStagedOrgPayout` and the `NOT_PARKED` condition on every platform write.

A "no record" can be wrong: the list can miss a payout, or the debit account can change between sends. Releasing the earnings on it pays the same money again under a new key, which cannot be undone. A person with the bank statement can settle what a job cannot.

| Considered                                      | Why not                                                              |
| ----------------------------------------------- | -------------------------------------------------------------------- |
| Fail the payout when the gateway call times out | It released the earnings into the next batch and paid twice          |
| Fail a staged payout at the third "no record"   | A wrong "no record" would pay twice                                  |
| Reset a staged payout to `APPROVED`             | It planned TDS afresh and could send another amount under a used key |
| Fail a payout whose gateway id RazorpayX lacks  | An unknown id can mean the wrong key mode or a gateway fault         |

**Example.** A ₹4,000.00 payout's reply is lost. RazorpayX accepted it, but the list does not show it. Releasing the earnings would pay ₹4,000.00 a second time next Tuesday.

**Look again when** RazorpayX states how long it keeps an idempotency key, or offers a query that proves no payout exists.

## What a run reports

Each key is one report per run, naming the payouts it touched. Set `ENABLE_BETTERSTACK_TELEMETRY=true`, with its token and URL, before live payouts, or payout events never leave Postgres.

| Report key                                                                       | Meaning                                                                                     |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `payout.held-by-member-overage` (also `-by-dispute`, `-by-refund`)               | An expert payout was not claimed: that money is still owed                                  |
| `org-payout.held-at-send`                                                        | Claimed but not sent: money became owed, or a stop, hold or account change refused the send |
| `org-payout.shortfall-before-send`                                               | Failed unsent: the earnings no longer cover it                                              |
| `org-payout.account-refused`                                                     | Failed unsent: the payout account check refused                                             |
| `org-payout.status-read-held` (stuck and status jobs: `payout.status-read-held`) | A status read proved nothing, and the payout is held                                        |

## Rules and their enforcers

| Rule                                               | Enforcer                                                | Test                                                           |
| -------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------- |
| A timed-out submission never fails                 | `isDefinitiveGatewayRejection`                          | `__tests__/enterprise/process-payouts-false-failed.test.ts`    |
| A failure has its class and date together          | CHECK `expert_payout_failure_class_dated`               | `__tests__/db/booking/payout-failure-classes.db.test.ts`       |
| One successor per failed payout, three attempts    | Unique `retryOfPayoutId`, `expert_payout_attempt_chain` | `__tests__/db/booking/payout-transient-retry.db.test.ts`       |
| Parked payouts are touched only by a person        | `NOT_PARKED`, `needsReconciliationAt`                   | `__tests__/payments/stuck-payout-retry-ceiling.test.ts`        |
| A payout the gateway confirms late still completes | `completeLocallyFailedPayoutInTx`                       | `__tests__/db/booking/payout-failed-then-confirmed.db.test.ts` |
| Operator "paid" needs evidence                     | `assertGatewayPayoutIsOurs`                             | `__tests__/payments/org-payout-resolve-door.test.ts`           |

## Where in code

- `lib/payments/payouts/payout-failure-class.ts`, `payout-gateway-lookup.ts`, `shared-lifecycle.ts`.
- `lib/payments/payouts/payout-service.ts`: `mintTransientRetries`, `retryStagedExpertPayout`, `resolveParkedExpertPayout`, `parkExpertPayoutForOperator`.
- `lib/payments/payouts/org-payout-service.ts`: `retryStagedOrgPayout`, `resolveParkedOrgPayout`.
- `scripts/payouts/handle-stuck-payouts.ts`, `reconcile-payout-status.ts`.
- `lib/dashboard/payout-failure-words.ts`.

## Deprecated & Superseded Approaches

- **One path for every bank failure.** Every failure returned to the weekly batch and the reason code was folded into free text.
- **Picking retries by "at least one `READY` earning".** The pick did not test money owed or the ₹250 minimum, so failures the mint refuses could fill every run.
- **Failing, or resetting, a staged payout** at the retry ceiling or on "no record", and **moving a stale organisation payout back to `APPROVED`** in the hourly re-drive with no counter.
- **Inferring a payout's debit account from the job's checkpoint alone.** The first send records it on the payout now; the checkpoint only backstops older rows.
- **Binding a gateway payout with no reference or fund account at the door.** An unrelated transfer of the same amount could consume the payout's earnings.
