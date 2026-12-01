---
title: Consultant payouts
type: reference
audience: engineers and operators who change or run the expert payout rail
status: live
last-reviewed: 2026-10-23
---

# Consultant payouts

A consultant payout (`ConsultantPayout`) pays an individual expert the sum of their READY earnings in one bank transfer. This page is the reference for the whole rail: who is eligible, how a batch is built, what approves it, every check that runs before money leaves, how the answer from the bank is applied, and how the platform recovers when the answer is lost. The organisation rail has the same shape and is in [organisation payouts and clawbacks](05-org-payouts-and-clawbacks.md). The bank rail itself is in [RazorpayX](04-razorpayx.md), and the tax taken out is in [TDS withholding](06-tds-withholding.md).

## Constants

All amounts are integer paise. They live in `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`) unless noted.

| Constant                            | Value               | Meaning                                                                                            |
| ----------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------- |
| `MINIMUM_PAYOUT_AMOUNT`             | 25,000 (₹250)       | A payout below this is never minted                                                                |
| `AUTO_APPROVE_THRESHOLD`            | 500,000 (₹5,000)    | A batch payout strictly below this is approved at mint; at or above it waits for an administrator  |
| `INSTANT_PAYOUT_AUTO_APPROVE_PAISE` | 500,000 (₹5,000)    | An instant payout at or below this is approved and sent at once; the default is the constant above |
| `CLAWBACK_RECOVERY_PAUSE_PAISE`     | 1,000,000 (₹10,000) | An expert owing more than this in clawback is skipped by mint                                      |
| `MAX_RETRY_ATTEMPTS`                | 3                   | Resets of a payout that was never sent before it is failed for good                                |
| `PAYOUT_ACCOUNT_COOLING_OFF_MS`     | 48 hours            | A new default payout account cannot be paid sooner (`payout-requirements.ts`)                      |

## Who is eligible

`checkPayoutEligibility` and `payoutEligibilityReason` (`lib/payments/payouts/payout-requirements.ts`) answer with the first gate that fails, in the order the batch job would refuse.

1. `LIVE_PAYOUTS_OFF` — the `ENABLE_LIVE_PAYOUTS` flag is off.
2. `NON_INDIA` — the expert's tax information says they are not an Indian resident.
3. `NO_ACCOUNT` — there is no default payout account.
4. `UNVERIFIED` — the default account has not passed verification (penny drop or reverse penny drop).
5. `PAYOUT_ACCOUNT_FROZEN` or `PAYOUT_ACCOUNT_COOLING_OFF` — the payee froze the account, or it became the default less than 48 hours ago (`payoutAccountHold`).
6. `CLAWBACK_RECOVERY_PAUSE` — the expert owes more than ₹10,000.
7. `BELOW_MINIMUM` — READY earnings net of refunds are under ₹250. An earning whose payment has money owed back on it (below) is not counted, as the batch would not take it.

The same function feeds the Earnings banner, the Get-paid page and the Home needs-you row, so the three cannot disagree. `payoutRequirements` adds what the expert still has to give: a payout account and its verification block a transfer outright, while a missing PAN or entity type only raises the withholding rate, so those are due now only once earnings exist. A missing GSTIN is only ever "eventually due".

## Building a batch

```mermaid
sequenceDiagram
  participant T as Ticker (Monday 20:05 UTC)
  participant B as create-payout-batch
  participant S as mintConsultantPayout
  participant D as Database
  T->>B: POST /api/cleanup/create-payout-batch?limit=10
  B->>B: withCronLock fail-closed, Redis lock lock:payout_batch_creation
  B->>D: group READY earnings by expert, total at least ₹250
  loop up to 10 experts per slice
    B->>S: mint
    S->>D: Serializable tx: clawback pause, sum READY, create payout, net clawback, READY to BATCHED
  end
```

`runCreatePayoutBatches` (`lib/payments/payouts/scheduled-runs.ts`) runs the consultant and organisation rails in one cron lease. The ticker fires it every 15 minutes at :05, :20, :35 and :50 on Mondays from 20:00 to 23:00 UTC (Tuesday 01:30 to 04:30 IST). Each slice mints at most 10 payouts per rail, and `createPayoutBatchSlice` skips an expert who already received a batch payout since the window opened, so every slice of one window batches each expert at most once. Only a minted payout spends the slice's budget.

`mintConsultantPayout` in `payout-service.ts` builds one expert's payout. It does the following, mostly inside one Serializable transaction.

1. Skips the expert if there is no verified default account, if the account is frozen or cooling off, or if the account is on a gateway with no implementation (`isUnimplementedGateway`).
2. Skips the expert if the outstanding clawback exceeds ₹10,000, so a clawback committing after the read conflicts and retries.
3. Sums the READY earnings net of refunds, leaving out any whose payment has money owed back on it: a cash refund that is pending or has succeeded but not yet cascaded, an active chargeback, or an owed-refund marker (`NO_MONEY_OWED_PAYMENT`, defined beside `RELEASABLE_PAYMENT` in `scripts/earnings/release-earnings.ts`). Such an earning stays READY and a later batch takes it once the refund settles, the chargeback is decided or the marker clears. The expert query in `runPayoutBatch`, `checkPayoutEligibility` and the instant-payout preview read the same filter. Below ₹250 it mints nothing.
4. Creates the payout with the idempotency key `payout_<consultantProfileId>_<batchId>`, status APPROVED with approver `SYSTEM_AUTO_APPROVE` if the amount is below ₹5,000 and PENDING otherwise, the bank method (BANK_TRANSFER or UPI) from the account type, and an MSME deadline `mustPayByDate` (see [MSME and statutory exports](../60-tax/04-msme-statutory-exports-and-calendar.md)).
5. Nets any outstanding clawback against the payout, up to what leaves the payout minimum and room for the highest withholding rate (`recoverClawbackOnPayout`, `recoverablePaise`).
6. Claims the earnings READY to BATCHED with a conditional update that repeats the same filter, and rolls the whole transaction back if the count differs from what was read.

For example, Hannah has two READY earnings of 400,000 paise each. A learner cancels a later session on the first payment and ₹1,500 is owed back, so that payment carries an owed-refund marker on Monday night. The batch mints a payout of 400,000 paise for the second earning alone; the first stays READY and joins the next batch after the refund has gone out and been applied.

A gate that appears after batching un-batches. Stamping an owed-refund marker (`stampRefundOwed`, `stampRefundsOwed` in `lib/payments/operations/refund-owed.ts`) and opening a chargeback or a support-case hold each call `cancelOpenPayoutsForPayment` in the same transaction: every PENDING or APPROVED payout that batched one of the payment's earnings is cancelled, all of its earnings return to READY, and the next batch pays the rest. A PROCESSING payout is left alone, and an approved amount is never re-planned in place.

The batch lock is a short-lived Redis mutex that fails closed: if Redis is mocked or unreachable the run throws `CronLockUnavailableError` rather than risk two runners batching the same experts. Cron mutual exclusion itself is the Postgres lease from `withCronLock`.

A person can also mint a batch on demand through `POST /api/admin/payouts` (an admin money door with step-up, reason and ops log), naming the experts.

## Approval

A PENDING payout is decided at `POST /api/admin/payouts/[id]` with `approve` or `reject` and a reason. `approvePayout` moves PENDING to APPROVED by conditional update, so a concurrent reject cannot produce an APPROVED payout with no backing. `rejectPayout` moves PENDING to CANCELLED and returns the BATCHED earnings to READY. Maker-checker applies while the platform has more than one active administrator: the administrator who created a payout cannot approve it (`PAYOUT_MAKER_CHECKER_VIOLATION`). With a single administrator the self-approval is allowed and recorded as a `PAYOUT_SOLO_ADMIN_SELF_APPROVAL` system event. In the back office, approving ₹10,000 or more asks the administrator to type a confirmation word.

An instant payout (`createInstantPayout`) is the expert's own request, `POST /api/consultant/payouts/instant`, which needs a recently re-authenticated session and is rate-limited. It is refused with `PAYOUTS_DISABLED` while the live flag is off, `NOTHING_AVAILABLE` when nothing is READY, `PAYOUT_NOT_ELIGIBLE` when a gate fails, `PAYOUT_BUSY` while a batch is running and `INSTANT_ALREADY_TODAY` for a second request on the same India day. The day's idempotency key is `instant_<consultantProfileId>_<YYYYMMDD in IST>`, so a second request on the same day finds the existing row. At or below ₹5,000 it is approved and sent immediately; above that it queues for an administrator. `previewInstantPayout` runs the same planner as disbursement so the preview matches the payout.

## Disbursement

`processApprovedPayouts` takes APPROVED payouts oldest first, with a `retryCount` below three. It runs only while `ENABLE_LIVE_PAYOUTS` is on and Redis answers its health ping within 1.5 seconds (a ping that stalls counts as Redis down, and the run refuses to start), it holds the Redis lock `lock:payout_processing`, and it checks the RazorpayX balance before the run (`assertPayoutBalance`, which holds the batch on a known shortfall and fails open but loudly on an unknown balance). The ticker passes `limit=5`, so each hourly run starts at most five consultant payouts and five organisation payouts. The balance check sums the oldest five. A payout the gate holds (an open dispute, a refund owed) does not count and is passed, so it never blocks the payouts behind it, but no payout starts that would take the amounts started in the run past the total the balance check summed. For example, with a limit of two and payouts of ₹1,000 (held), ₹1,000, ₹9,000 and ₹1,000, the check covers ₹2,000 and the run sends the second and the fourth; the ₹9,000 payout waits for a run whose check covers it. An on-demand run through `POST /api/admin/payouts/process` is bound to a 20-second budget.

For each payout, `processSinglePayout` does the following in order.

1. **Maker-checker on disbursement.** An administrator who approved a payout cannot also trigger its disbursement by hand while more than one administrator exists.
2. **The claim gate**, in a Serializable transaction (`runConsultantPayoutClaimGate`). It decides through `decidePayoutSend` in `shared-lifecycle.ts`, the one send gate both rails and every retry use, whose order is fixed: the live flag, a platform hold, the destination, a live chargeback, a refund in flight or owed, a member overage still unpaid, and the shortfall. It refuses to send while any earning's payment has a live chargeback (`DISPUTE_GATED_PAYMENT_WHERE`), or a refund that is still pending, has not cascaded or is still owed by a marker (`REFUND_GATED_PAYMENT_WHERE`), or while a member overage on the payment is still unpaid (`MEMBER_OVERAGE_GATED_PAYMENT_WHERE`, reported once per run as `payout.held-by-member-overage`; the payout stays APPROVED with its earnings until the member pays); both in `shared-lifecycle.ts` are built from the clauses batching reads. This is the last check, for a gate that appeared between batching and sending without cancelling the payout: a refund row reserved after batching, or a chargeback that re-opens after its warning closed. It fails the payout with `SHORTFALL_BEFORE_DISBURSEMENT`, returns the earnings to READY and stages the payout-failed notice for the expert in the same transaction if refunds since batching mean the earnings now owe less than the payout. Otherwise it claims APPROVED to PROCESSING by conditional update; a lost claim means another runner owns the row.
3. **Destination.** The payout is sent to the account recorded at mint, never to a later default. A pre-snapshot payout falls back to the current default, which must also be out of cooling-off. The account is read at the send boundary (step 5), not from the row the run loaded, so an account paused by a bank return while the run was busy is not paid.
4. **Residency.** A non-resident expert's payout is refused: section 195 withholding is not implemented.
5. **TDS plan.** `planConsultantPayoutTds` computes the withholding, any carry from earlier payouts and any credit, and `stage` writes the result to the row before the gateway call, together with `tdsDeductedAt`, the deduction date, so an immediate completion webhook posts the correct cash leg. That write is the **send boundary**, one Serializable transaction: it reads the money gate again (a live chargeback or a refund in flight or owed holds the payout with nothing staged and nothing sent; a shortfall fails it with its earnings returned and the expert told), then the account as it is now (an account that can no longer be paid fails the payout), and only then stages. A serialization conflict there is retried (`withSerializableRetry`); one that outlasts the retries stages and sends nothing, so the payout is left claimed and unsent for the stuck-payout job, never failed and never notified. A refund or chargeback that commits after this transaction is recovered at completion: the earnings then owe less than the payout paid, and the difference is booked as a clawback. The staged amount and TDS fields are the body every later retry sends; they are never planned again. If a second payout wins the one TDS catch-up allowed per financial year, the loser re-plans on its own gross (see [TDS withholding](06-tds-withholding.md)).
6. **Zero cash.** If clawback recovery and TDS absorb the whole payout, `completeZeroCashConsultantPayout` completes it locally with no gateway call.
7. **Submit.** The payout goes to RazorpayX with the net amount, a bank mode chosen by amount and account type, and an idempotency header derived from the stored key. `submittedToGateway` is set just before the request leaves.

### When the answer is not clear

`handleProcessSinglePayoutError` applies one rule: a payout fails only if the request never left (`submittedToGateway` false) or the gateway rejected it definitively. A definitive rejection is an HTTP 4xx other than 408, 409 and 429 (`classifyGatewaySubmissionError`, shared with the organisation rail). A row that was claimed before (`retryCount` above zero) is looked up by its reference id before the claim; if the gateway holds a payout for it, the id is bound and nothing is sent.

What holds or fails a payout in a run is reported to Sentry once per run and per kind (`createRunFailureReporter`), with the payouts named in the event's sample, never once per payout.

| Situation                                                             | Result                                                                                                              |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| The gateway accepted the payout but the database write failed         | Stays PROCESSING with the gateway id saved if possible; the run's fatal report names the payout                     |
| The request left and the failure is a timeout, 5xx or unknown         | Stays PROCESSING with a note that the outcome is unknown; the stuck-payout job asks the gateway by reference id     |
| The request never left, or the gateway answered with a definitive 4xx | PROCESSING to FAILED by conditional update, earnings back to READY, TDS fields cleared, clawback recovery re-opened |

## The outcome

```mermaid
stateDiagram-v2
  [*] --> PENDING: minted at ₹5,000 or more
  [*] --> APPROVED: minted below ₹5,000, or instant at or below ₹5,000
  PENDING --> APPROVED: administrator approves
  PENDING --> CANCELLED: administrator rejects
  APPROVED --> PROCESSING: claimed for disbursement
  APPROVED --> FAILED: shortfall before disbursement
  PROCESSING --> COMPLETED: bank confirms
  PROCESSING --> FAILED: definitive rejection or bank failure
  PROCESSING --> APPROVED: claimed but never staged, reset
  PROCESSING --> PROCESSING: staged, never received, sent again in place (up to 3 sends, within 6 days), then parked for an operator
  PROCESSING --> FAILED: operator confirms a parked payout was not paid
  FAILED --> COMPLETED: bank later confirms
  COMPLETED --> REVERSED: bank returns the money
  PROCESSING --> REVERSED: bank returns before completion
```

`handlePayoutWebhook` applies the bank's status inside a Serializable transaction and is idempotent: a terminal status is never overwritten. The payout is found by the gateway id, or by the platform's own id carried as the reference when the gateway id was never saved.

- **COMPLETED.** The earnings move BATCHED to PAID. If refunds landed while the payout was in flight and the earnings now owe less than the payout, the shortfall is added to `clawbackAmountPaise` and booked as a clawback. The ledger posts `payout:<id>`: `Dr CONSULTANT_PAYABLE` for the amount less any recovered clawback, `Cr CASH` for the net sent, and `Cr TDS_PAYABLE` for the TDS withheld (a TDS credit posts the other way). A `TDSRecord` for section 194O is written, and a credit writes a negative record with a `TdsAdjustment` (see [TDS withholding](06-tds-withholding.md)).
- **FAILED or CANCELLED.** The earnings return to READY, the TDS records and staged TDS fields are cleared, and clawback recovery is re-opened, so the next Monday batch pays them again.
- **FAILED, then the bank confirms.** `completeLocallyFailedPayoutInTx` completes the payout, re-attaches the earnings that are still READY under it, books the rest as a clawback, and records an ERROR `PAYOUT_COMPLETED_AFTER_LOCAL_FAILED` event.
- **REVERSED** (`markConsultantPayoutReversed`, from the `payout.reversed` event). After completion, the inverse of the completion journal posts under `payout-reversal:<id>`, PAID earnings reopen as READY, the TDS deduction is reversed, clawback recovery is released, and clawbacks raised against that payout are voided so the reopened earnings are not netted twice. In the same transaction the account the payout was sent to is frozen (`payoutsFrozenAt` on the snapshotted `payoutAccountId`, and on no other account of the expert), so the next batch does not pay the same destination again; the expert's email and bell say the account is paused and how to resume, and an administrator lifts the freeze through `POST /api/admin/payout-accounts/unfreeze`. A freeze carries over to whichever account the expert makes the default, so choosing another account does not resume payouts by itself. A payout minted before account snapshots names no account; nothing is frozen and an ERROR `PAYOUT_REVERSED_NO_ACCOUNT_SNAPSHOT` event is recorded. Before completion, the earnings simply detach to READY with no journal and no freeze.

## When the answer never arrives

Two jobs on the ticker repair what a webhook missed. Both hold fail-closed locks and are held while maintenance is DEGRADED.

- `handle-stuck-payouts` runs every two hours, with up to five rows per rail, and looks at payouts that have been PROCESSING for more than 24 hours. With no gateway id it asks RazorpayX by the platform's own reference id. A payout the gateway holds is settled through `handlePayoutWebhook`. A staged payout the gateway has no record of is **sent again in place** (`retryStagedConsultantPayout`): it stays PROCESSING and never returns to APPROVED, the send gate runs in the transaction that records the attempt by a compare-and-set increment of `retryCount`, and the request is the staged net amount under the first send's idempotency key and reference id. A live chargeback, a refund in flight or owed, a member overage still unpaid, or the live flag being off holds the retry with nothing sent, and the next run decides again. No error from a re-send fails the row, a 4xx included: it stays PROCESSING for the next lookup.

  **A job never fails a payout that may have been sent.** A "no record" can be wrong (the list missed the payout, or the RazorpayX debit account changed between sends), and releasing the earnings on it would pay the same money again under a new key. So a staged payout is **parked for an operator** instead, in any of these cases: it has used its `MAX_RETRY_ATTEMPTS` (3) sends; more than six days have passed since its first submission (`RETRY_IN_PLACE_WINDOW_MS`; RazorpayX keeps an idempotency key for seven days, so a later re-send could create a second payout); it carries no first-submission date; its earnings no longer cover it; or its account is refused, was written since the first submission (`updatedAt` later than `tdsDeductedAt`), or now names a fund account other than the one the first send recorded (`sentFundAccountId`): a retry goes only to the recorded destination. A parked payout stays PROCESSING with its earnings linked. The mark is the column `needsReconciliationAt`, set by a compare-and-set that takes only an unmarked row, so exactly one pass parks the payout: it records one ERROR `PAYOUT_NEEDS_RECONCILIATION` system event, reports once to Sentry, and tells the expert once that the payout is delayed and being checked. `failureReason` says why in words for the operator (`NEEDS_RECONCILIATION <cause>`, then what the last attempt recorded); nothing reads that text as state. A parked payout is excluded, in the query, from every page the stuck-payout job takes, so nothing is looked up, sent, re-armed or failed for it and a page of parked payouts never hides one that is not; `reconcile-payout-status` still reads the status of a parked payout that has a gateway id. For example, an expert's ₹12,000 payout whose reply is lost on Monday and whose two retries meet a RazorpayX 5xx is parked on Thursday; the ₹12,000 stays with that payout until an operator settles it.

  An operator lists parked payouts with `GET /api/admin/payouts?needsReconciliation=1` and settles one through `POST /api/admin/payouts/[id]`: `resolve-not-paid` fails it, returns its earnings to READY and tells the expert; `resolve-paid` with `gatewayPayoutId` binds the RazorpayX payout id, after which the status jobs and webhooks settle it like any payout the gateway holds. Both are a compare-and-set that takes only a marked row and clears the mark, need a reason and step-up, write one ops log row, and are refused to the administrator who created the payout while another administrator exists. The door asks RazorpayX before it applies a finding, and only under the debit account the payout's first send recorded: a payout sent under another account is refused with `PAYOUT_SENT_UNDER_ANOTHER_DEBIT_ACCOUNT` and settled against that account's statement, and one that recorded none (sent before the record existed) with `PAYOUT_PREDATES_SEND_EVIDENCE`, which says it needs an audited resolution that is not built yet; both stay parked and listed. `resolve-not-paid` first asks RazorpayX by the payout's own reference and refuses (`GATEWAY_KNOWS_PAYOUT`) while a payout is held there, so a ₹18,000 payout whose transfer the list only shows after the third "none" is bound, not failed and paid again. A parked payout that carries a gateway id is settled only while RazorpayX still does not know that id (`GATEWAY_KNOWS_PAYOUT` otherwise: the status jobs settle it). `resolve-paid` binds only on positive evidence that the RazorpayX payout is this payout: RazorpayX knows the id (`GATEWAY_PAYOUT_UNKNOWN` otherwise); it carries a reference (`GATEWAY_PAYOUT_REFERENCE_MISSING`) and the reference is this payout's id (`GATEWAY_PAYOUT_REFERENCE_MISMATCH`); its amount equals the staged net amount (`GATEWAY_PAYOUT_AMOUNT_MISMATCH`); its currency is the payout's (`GATEWAY_PAYOUT_CURRENCY_MISMATCH`); RazorpayX names its fund account (`GATEWAY_PAYOUT_DESTINATION_MISSING`); the fund account the first send went to is on record (`GATEWAY_PAYOUT_DESTINATION_UNKNOWN`); and the two are the same (`GATEWAY_PAYOUT_DESTINATION_MISMATCH`). The first send's transaction records that fund account on the payout (`sentFundAccountId`, stamped once with `debitAccountHash`, never by a retry), so a later edit of the account row (the payee's metadata, an unfreeze) does not lose it: a ₹18,000 payout paid at RazorpayX whose reply was lost is still bound to its transfer after the payee renames the bank branch. A payout sent before that record existed also recorded no debit account, so the door refuses it before any comparison (`PAYOUT_PREDATES_SEND_EVIDENCE`): nothing on such a row shows when or under which account its first send went out (the deduction date and both records arrived with this rule), so it stays parked and listed until an audited resolution exists. Each refusal names the evidence that was missing or different. An id already bound to another payout on either rail is refused (`GATEWAY_PAYOUT_ALREADY_BOUND`); the check and the bind run in one serializable transaction. For example, a payout staged at ₹18,000 that never reached RazorpayX is not bound to an unrelated ₹18,000 transfer made by hand to the same fund account with no reference, nor to a payout under its reference that RazorpayX reports with no fund account. A payment made by hand carries no reference, so this door cannot bind it; a separate, audited resolution for that case is not built yet. A read that fails changes nothing (`GATEWAY_UNREADABLE`). Every refusal answers 409 and writes nothing.

  **A parked payout leaves PROCESSING only through the door, or on the gateway's own outcome.** Every write that fails, completes, re-arms or re-sends a payout on the platform's own judgement requires `needsReconciliationAt` to be null: the first send's definitive rejection, the failure found at the send boundary, the never-sent failure and reset in the stuck-payout job, the zero-cash completion and the retry in place. The gateway's own terminal answer for the payout (completed, failed, cancelled or reversed, by webhook or status read) settles it and clears the mark in the same write; an event that is not an outcome (queued, pending, processing) writes no failure reason and leaves the mark, and still binds its gateway id to a payout matched by reference. So a payout parked while its first send is still in flight stays parked whatever that send answers: a rejection does not fail it, and a lost reply leaves it for the operator, never for a later lookup under another debit account.

  **Each payout records the debit account its first send went out under.** The transaction that stages the first send (on the organisation rail, the claim) stamps `debitAccountHash`: a hash of the configured RazorpayX debit account (`RAZORPAYX_ACCOUNT_NUMBER`) and the key payouts are sent with, never either value (`debitAccountFingerprint`). It is a compare-and-set on `debitAccountHash` null, so a retry never overwrites it. Every gateway read about a payout, by its gateway id or by its reference, in the jobs (stuck-payout on both rails, the organisation re-drive, `reconcile-payout-status`) and at the doors, goes through `getRazorpayPayoutStatus` or `findRazorpayPayoutByReference`, which first require that hash to equal the one configured now; so does every retry in place (`debitAccountDoubt`). Only a payout never sent, which records no account, is read under the account configured now. A payout that recorded another account is parked with cause `DEBIT_ACCOUNT_CHANGED`, one that recorded none with `DEBIT_ACCOUNT_UNVERIFIED`; neither is read, looked up or sent again, because a read under the account configured now would take a payout sent from another one for "no record" or an unknown id; `reconcile-payout-status` holds such a payout and reports it once per run. For example, a deploy configured with account B runs its stuck-payout pass at 10:00 and finds nothing staged; at 10:01 a retiring deploy still configured with account A stages an ₹18,000 payout, sends it under A and loses the reply. A day later B's pass finds the payout recorded under A, parks it and sends nothing; an operator settles it against A's statement. A payout that carries a gateway id is read by that id and is untouched by this rule.

  **The backstop for payouts staged before the column.** The job also keeps the fingerprint in its job checkpoint. When it differs from the stored one, or none is stored, the run first parks the PROCESSING payouts staged with no gateway id that record no debit account (when none is stored, only those staged before the run began), on both rails, with the causes above, and raises one finding for the run (`payout.debit-account-changed` or `payout.debit-account-unverified`). It stores the new fingerprint only when none is left; the rest of the run goes on, since each lookup and retry checks the payout's own record. The job's idle probe reports work while the configured account is not the one on record, so on a first deployment, where nothing is staged yet, the first tick records the account and parks nothing. The checkpoint lives on the job's run history, which is kept 180 days; it guards only payouts that record no account.

  A row that was claimed but never staged was never sent: it is reset to APPROVED for the disbursement run, by a compare-and-set that also requires it still unstaged (a body staged while the lookup was out may have been sent, so that row is left PROCESSING), and at the third "no record" it is failed with its earnings released, its failure reason keeping what the last attempt recorded, and the expert told. Any other lookup answer (an error, two payouts on one reference, a gateway id bound meanwhile) leaves the payout PROCESSING with its earnings linked. A status read that proves nothing (an id the gateway does not know, a failed read, a status the code does not know) also holds the row: only a terminal state the gateway reports for that payout id moves it (`classifyPayoutStatusRead`, shared with the organisation rail). A held unknown id is listed in the run's `held` and reported once per run, naming the payout, and this job marks it once for an operator (cause `UNKNOWN_GATEWAY_ID`), so it appears in the needs-reconciliation list and is settled through the same door. A list answer with no item list, or one that returns payouts under other references, proves nothing and is treated as a lookup error, never as "no record". Each rail has half of a run's start budget, the second rail inherits what the first leaves, and the rails swap who goes first from one run to the next, so a backlog on one rail cannot starve the other.

- `reconcile-payout-status` runs every two hours, offset from the stuck handler, with up to eight rows per cohort. It polls consultant payouts that are PENDING or PROCESSING, older than 48 hours and younger than 30 days, with a gateway id, and applies the status through `handlePayoutWebhook`; an id the gateway does not know is held and reported, never failed. This cohort stops starting rows at half the run's budget, so held rows cannot crowd out the checks that follow. A second cohort is payouts COMPLETED within the last 14 days (a read there that proves nothing is listed in `held` or the run's errors, and the payout is left as it is): if RazorpayX now reports the payout reversed, `markConsultantPayoutReversed` runs. The organisation rail has matching cohorts. Both jobs rotate through rows by the least recently reconciled, so a large backlog drains.

## Routes

| Route                                                                                                         | Who                                                       | Does                                       |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------ |
| `GET /api/admin/payouts`                                                                                      | Back office, `payouts.read`                               | Lists payouts                              |
| `POST /api/admin/payouts`                                                                                     | Administrator, `payouts.manage`, step-up, reason, ops log | Mints a batch for named experts            |
| `POST /api/admin/payouts/[id]`                                                                                | Administrator, `payouts.manage`, step-up, reason, ops log | Approves or rejects a PENDING payout       |
| `POST /api/admin/payouts/process`                                                                             | Administrator, `payouts.manage`, step-up, reason, ops log | Runs disbursement for APPROVED payouts     |
| `POST /api/consultant/payouts/instant` and `/preview`                                                         | The expert, fresh session                                 | Requests or previews a Get-paid-now payout |
| `POST /api/cleanup/create-payout-batch`, `process-payouts`, `handle-stuck-payouts`, `reconcile-payout-status` | The ticker, `Authorization: Bearer $CRON_SECRET`          | Runs the scheduled job in a bounded slice  |

While maintenance is DEGRADED, `/api/admin/payouts`, `/api/consultant/payouts/instant` and the four financial jobs above are blocked (`WRITE_BLOCKED_IN_DEGRADED` in `lib/maintenance-edge.ts`, `FINANCIAL_JOB_NAMES` in `lib/cron/financial-jobs.ts`). Webhooks are exempt, so a bank confirmation is still applied.

## Worked examples

**A clawback is netted.** Hannah was paid ₹12,000 on 2026-10-20. Later Priya's ₹5,000 session in that payout is refunded in full, and Hannah's 400,000 paise share was already paid out with no TDS withheld. The refund posts `Dr CONSULTANT_RECEIVABLE 400,000 / Cr CONSULTANT_PAYABLE 400,000` (key `clawback:<refundId>:<payoutId>`). On Monday 2026-10-26 Hannah has 1,000,000 paise READY. Her outstanding clawback of 400,000 is below the ₹10,000 pause, so the payout is minted with the clawback netted: the recoverable ceiling is 1,000,000 − 25,000 − 200,000 = 775,000, and 400,000 is recovered under `clawback-recovery:<payoutId>` (`Dr CONSULTANT_PAYABLE / Cr CONSULTANT_RECEIVABLE`). The payout row keeps its 1,000,000 gross, and 600,000 paise, less any TDS, reaches Hannah's bank. If the payout fails, the recovery journal is mirrored back and the clawback is owed again.

**A lost answer.** A payout of 1,200,000 paise is sent at 12:00 IST, and the request times out. The payout stays PROCESSING with its idempotency key stored. The next stuck-payout run asks RazorpayX for a payout with reference equal to the payout id. If RazorpayX holds it, its status is applied. If RazorpayX has no record, the payout resets to APPROVED and the retry sends it under the same key, so RazorpayX can deduplicate a request it did accept. That protection lasts only as long as RazorpayX keeps the idempotency key, which its documentation does not state, so an empty lookup is strong evidence, not proof, that the first request was never accepted.

## Rules and their enforcers

| Rule                                                                                           | Enforcer                                                                          | Test                                                         | Repair                                                                 |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| A payout is approved from PENDING only                                                         | Conditional `updateMany` in `approvePayout`                                       | `__tests__/enterprise/payout-approval-cas.test.ts`           | Re-read; the other decision won                                        |
| Two runners never disburse the same payout                                                     | The APPROVED to PROCESSING claim in `runConsultantPayoutClaimGate`                | `__tests__/payments/money-races.test.ts`                     | The loser skips the row                                                |
| A chargeback or in-flight refund blocks disbursement                                           | `DISPUTE_GATED_PAYMENT_WHERE`, `REFUND_GATED_PAYMENT_WHERE`                       | `__tests__/payments/dispute-payout-block.test.ts`            | The payout waits; the gate lifts when they settle                      |
| A member overage unpaid after the batch blocks the batched payout, at the claim and every send | `MEMBER_OVERAGE_GATED_PAYMENT_WHERE` in `decidePayoutSend`                        | `__tests__/db/booking/payout-member-overage.db.test.ts`      | The payout waits with its earnings; collection lets the same payout go |
| An earning with money owed back on its payment is not batched                                  | `NO_MONEY_OWED_PAYMENT` in the batch read and claim                               | `__tests__/payments/payout-batch-money-owed.test.ts`         | A later batch takes it once the gate lifts                             |
| An owed refund on a batched earning cancels the unsent payout                                  | `cancelOpenPayoutsForPayment` inside the two marker stamps                        | `__tests__/payments/owed-refund-cancels-open-payout.test.ts` | The next batch pays the payout's other earnings                        |
| A timed-out submission is never failed on a guess                                              | `isDefinitiveGatewayRejection`, `handleProcessSinglePayoutError`                  | `__tests__/enterprise/process-payouts-false-failed.test.ts`  | The stuck-payout job asks by reference                                 |
| A payout is not sent while live payouts are off                                                | `ENABLE_LIVE_PAYOUTS` check in `processApprovedPayouts` and `createInstantPayout` | `__tests__/payments/process-payouts-flag-off.test.ts`        | Turn the flag on at go-live                                            |
| An expert gets at most one instant payout per India day                                        | The unique `idempotencyKey` `instant_<profile>_<YYYYMMDD>`                        | `__tests__/payments/instant-payout.test.ts`                  | Wait until midnight IST                                                |
| A bank webhook applies once                                                                    | Terminal statuses are excluded in `handlePayoutWebhook`'s conditional update      | `__tests__/enterprise/payout-webhook-reconciler.test.ts`     | None needed                                                            |

## Where in code

- `lib/payments/payouts/payout-service.ts` — `createPayoutBatchSlice`, `mintConsultantPayout`, `approvePayout`, `rejectPayout`, `processApprovedPayouts`, `createInstantPayout`, `handlePayoutWebhook`, `markConsultantPayoutReversed`.
- `lib/payments/payouts/scheduled-runs.ts` — `runCreatePayoutBatches`, `runProcessPayouts`.
- `lib/payments/payouts/payout-requirements.ts` — eligibility and requirements.
- `lib/payments/payouts/balance-preflight.ts` — `assertPayoutBalance`.
- `lib/payments/payouts/clawback-recovery.ts`, `paid-consultant-clawback.ts` — clawbacks.
- `scripts/payouts/handle-stuck-payouts.ts`, `scripts/payouts/reconcile-payout-status.ts` — the repair jobs.

## Related

- [How payouts work](01-how-payouts-work.md)
- [Earnings lifecycle](02-earnings-lifecycle.md)
- [Money console and admin doors](../70-operations/02-admin-money-doors.md)

## Deprecated & Superseded Approaches

- **Stripe transfers and a `STRIPE_CONNECT` payout rail.** Stripe was removed. `PayoutAccountType.STRIPE_CONNECT` and `PayoutMethod.STRIPE_TRANSFER` remain as enum values, and `resolvePayoutMethodFromAccountType` still maps them, but no code sends money through them and a non-RAZORPAY provider throws `Unsupported provider`.
- **RTGS.** The mode selector chooses only UPI, IMPS or NEFT. The exported `PAYOUT_MODES` constant, with `IMPS_LIMIT` and `RTGS_MIN`, is read nowhere and can be deleted.
- **A model called `Payout`.** The model is `ConsultantPayout`; the organisation twin is `OrganizationPayout`.
- **Failing a payout when the gateway call times out.** It released the earnings into the next batch and paid twice. A payout now fails only when the request never left or the gateway rejected it definitively.
- **An instant-payout auto-approve of ₹25,000.** The value is ₹5,000.
- **Resetting a staged stuck payout to APPROVED.** The reset sent it through the first-send path again, which planned its TDS afresh and could send a different amount under a key the gateway had already seen. A staged payout is now sent again in place with the body it was staged with.
- **Failing a payout whose gateway id the gateway does not know.** An unknown id can mean the wrong key mode or a gateway fault, so the money may have moved. The row is held, reported and marked for an operator instead.
- **Failing a staged payout at the retry ceiling.** The job failed it and released its earnings on the third "no record". A wrong "no record" would then pay twice, so the payout is parked for an operator, who alone may fail it.
- **Dating a payout's TDS at the bank's confirmation.** The deduction date is the first submission, stored in `tdsDeductedAt`.
- **Inferring a payout's debit account from the stuck-payout job's checkpoint alone.** A payout staged and sent by a retiring deploy after the new deploy's scan was later looked up and re-sent under the new account. The first send now records `debitAccountHash` on the payout, and the checkpoint only backstops payouts staged before the column.
- **Binding a gateway payout with no reference or no fund account at the door.** An unrelated transfer of the same amount to the same fund account could be bound and the payout's earnings consumed. The door now needs the reference and the first send's fund account on both sides.
