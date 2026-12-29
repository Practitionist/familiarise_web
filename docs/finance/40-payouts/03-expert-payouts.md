---
title: Expert payouts
type: reference
audience: engineers and operators who change or run the expert payout rail
status: live
last-reviewed: 2026-12-24
---

# Expert payouts

An expert payout (`ExpertPayout`) pays one expert the sum of their `READY` earnings in one bank transfer. This page is the reference for how it is built, approved and sent, and what a confirmed answer does. What happens when the bank refuses it, or the answer is lost, is in [failed and lost payouts](07-failed-and-lost-payouts.md). The organisation rail is in [organisation payouts and clawbacks](05-org-payouts-and-clawbacks.md), the bank rail in [RazorpayX](04-razorpayx.md) and the tax in [TDS withholding](06-tds-withholding.md).

## Constants

Money is integer paise. The values are in `PAYOUT_CONSTANTS` (`lib/payments/payouts/constants.ts`) unless noted.

| Constant                        | Value           | Meaning                                                                                      |
| ------------------------------- | --------------- | -------------------------------------------------------------------------------------------- |
| `MINIMUM_PAYOUT_AMOUNT`         | 25,000 (₹250)   | No payout is minted below it, and no cap is set below it                                     |
| `LARGEST_COMPLETED_MULTIPLE`    | 3               | A payout above this multiple of the largest completed one waits for a person                 |
| `MAX_RETRY_ATTEMPTS`            | 3               | Sends of one payout in place, or claims of a never-staged one, before it is parked or failed |
| `PAYOUT_ACCOUNT_COOLING_OFF_MS` | 48 hours        | New payout details cannot be paid sooner (`payout-requirements.ts`)                          |
| `TRANSIENT_RETRY_DELAYS_MS`     | 1 hour, 6 hours | Wait after a transient failure before attempt 2, then attempt 3                              |
| `MAX_PAYOUT_ATTEMPTS`           | 3               | Attempts of one payout's money; CHECK `expert_payout_attempt_chain` holds the same           |
| `RETRY_IN_PLACE_WINDOW_MS`      | 6 days          | Latest a retry in place may follow the first submission (`shared-lifecycle.ts`)              |

The ₹250 minimum, the hold periods, the factor 3 and the 7-day account-change window are code, not settings.

## The stored controls

Five values an administrator changes without a redeploy live in one row, `PlatformPayoutConfig` (`id` `singleton`), read through the transaction that mints or claims (`readPayoutControls`, `lib/payments/payouts/payout-controls.ts`). A missing row reads as the starting values (`PAYOUT_CONTROLS_START`), and a failed read fails the mint or the claim; nothing falls back to a looser value.

| Control                  | Column                  | Starting value      | Effect                                                         |
| ------------------------ | ----------------------- | ------------------- | -------------------------------------------------------------- |
| Stop switch              | `payoutsStopped`        | off                 | No mint on either rail, no claim, and no new gateway request   |
| Automatic-approval limit | `autoApproveLimitPaise` | 0                   | A payout above it waits for a person, so ₹0 holds every payout |
| Cap per payout           | `perPayoutCapPaise`     | 500,000 (₹5,000)    | Whole earnings, oldest first, up to it; NULL is no cap         |
| Platform daily cap       | `platformDailyCapPaise` | 2,500,000 (₹25,000) | Money first sent to all experts in an IST day; NULL is no cap  |
| Expert daily cap         | `expertDailyCapPaise`   | 1,000,000 (₹10,000) | Money first sent to one expert in an IST day; NULL is no cap   |

The CHECK `platform_payout_config_amounts` keeps every set cap at ₹250 or more, the limit at or below the cap per payout, and each daily cap at or above it. The door refuses the same with `CONTROLS_INVALID` before the write.

A **pause** (`ExpertProfile.payoutsPausedAt`) does for one expert what the stop switch does for all: nothing is minted, approved or sent for them, and nothing is rejected. It leaves their open payouts where they are. A held payout waits, and an administrator rejects a pending one deliberately.

**A daily cap counts a payout once, on the IST day it was admitted to send.** The day's total is every payout on the expert rail whose first submission (`tdsDeductedAt`) falls in that day and is `PROCESSING`, `COMPLETED` or returned without a retry, plus those claimed that day and not yet staged (`sentTodayPaise`). The admission instant is the database's clock inside the claim (`databaseNow`), so a claim at 00:00:01 IST counts on the new day. A retry in place on a later day is not checked again, so that day can exceed the cap by the retried amount; RazorpayX ignores a repeat of a request it already received under the same key, so nothing is paid twice. For example, with a ₹10,000 expert cap, Monday's ₹6,000 passes and its answer is lost, Tuesday's ₹9,000 passes, and the stuck-payout job sends the ₹6,000 again on Tuesday. If the bank never had Monday's request, ₹15,000 reaches the expert that day, against ₹20,000 allowed over the two days. The job reports such sends once per run.

### Why Stop is instant

**Decided** 13 and 14 December 2026 by the owner. **Enforced by** the send-start advisory lock in `markExpertSendStarting`, `markOrgSendStarting`, `readPayoutControlsForMint` and `setPayoutsStopped`, and by `lastBrakeCheck`.

Every gateway request, first send or retry, first marks its payout (`sendStartedAt`) in a short transaction that holds the lock shared and reads the switch, and on this rail the pause under the expert row's lock. Stop takes the lock exclusively, so it waits only for marks in progress, never for a bank call. Each request reads the switch and the pause once more just before it leaves. After Stop returns, no payout it did not list starts a request, and no new payout is created. The list (`onTheirWay`: count, total, ids) names payouts that were starting, which may not have gone. Stop first stores the starting values if no row exists, so there is always a row for a mint to lock. A pause is ordered the same way through the expert row's lock and lists that expert's payouts on their way. Every payout transaction takes its locks in one order: the send-start lock, the settings row, the expert row, the expert's account rows, then the payout row (on the organisation rail its account row stands in for the expert's rows).

| Considered                                     | Why not                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| Stop waits for sends in flight                 | The brake would be as slow as RazorpayX                            |
| Hold a lock across the bank call               | Same, and a slow bank would block every other payout               |
| Use the staging transaction as the mark        | A retry in place has no staging step                               |
| Reuse the payee's account freeze for the pause | The payee sets that freeze, so one column would carry two meanings |
| Require a fresh sign-in to stop or pause       | The brake would be slowest when it is most needed                  |

**Example.** At 10:20 IST a ₹5,000 payout commits its staging and Stop commits at 10:20:01. The payout's mark then reads the switch, nothing is sent, and it goes back to `APPROVED` to be sent after resume.

**Look again when** a gateway offers a way to recall a request.

A stop longer than six days parks for an operator every payout that was staged before it began and whose first answer was lost, because the six-day window for a retry in place has passed; resuming does not return them ([parked payouts](07-failed-and-lost-payouts.md#payouts-that-wait-for-a-person)).

## Who is eligible

`payoutEligibilityReason` (`lib/payments/payouts/payout-requirements.ts`) answers with the first gate that fails, in this order.

| Order | Reason                                                                  | Fails when                                               |
| ----- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| 1     | `LIVE_PAYOUTS_OFF`                                                      | The `ENABLE_LIVE_PAYOUTS` flag is off                    |
| 2     | `NON_INDIA`                                                             | The tax record says the expert is not an Indian resident |
| 3     | `NO_ACCOUNT`                                                            | There is no default payout account                       |
| 4     | `UNVERIFIED`, `PAN_NOT_CONFIRMED`, `NAME_UNDER_REVIEW`, `NAME_MISMATCH` | The account is unverified, or its name check holds it    |
| 5     | `PAYOUT_ACCOUNT_FROZEN`, `PAYOUT_ACCOUNT_COOLING_OFF`                   | The account is frozen, or submitted within 48 hours      |
| 6     | `BELOW_MINIMUM`                                                         | `READY` earnings net of refunds are under ₹250           |

The name rules are in [the holder name must match the PAN](04-razorpayx.md#the-holder-name-must-match-the-pan). Money owed back on a payment keeps its earning out of the `READY` total, as the batch would not take it. The same function feeds the Earnings banner, the Get-paid page and the Home row, so they cannot disagree. `payoutRequirements` adds what the expert still has to give: a missing account or unverified name blocks a transfer, a missing PAN or entity type only raises the tax rate, so those are due only once earnings exist, and a GSTIN is only ever "eventually due".

## Building a batch

Look for what happens inside one transaction, which either mints a whole payout or nothing.

```mermaid
sequenceDiagram
  accTitle: Minting the weekly expert batch
  accDescr: The ticker calls the batch job on Monday evening. The job takes a lease and a Redis lock, checks the stop switch, then mints one payout per eligible expert in a Serializable transaction that reads the controls, account and earnings, runs the risk gates, nets any debt and marks the earnings BATCHED.
  participant T as Ticker
  participant B as create-payout-batch
  participant D as Postgres
  T->>B: Monday from 20:05 UTC
  B->>B: cron lease and Redis lock, fail closed
  B->>D: stop off? experts with ₹250 or more READY
  loop up to 10 experts
    B->>D: mint transaction
    Note over D: controls, pause, account, earnings, gates
    alt nothing to mint, or expert skipped
      D-->>B: nothing
    else payout created
      Note over D: debt netted, earnings READY to BATCHED
      D-->>B: PENDING or APPROVED
    end
  end
```

`runCreatePayoutBatches` (`lib/payments/payouts/scheduled-runs.ts`) runs the expert and organisation rails in one cron lease. The ticker fires it every 15 minutes from 20:00 to 23:00 UTC on Mondays (Tuesday 01:30 to 04:30 IST), at most 10 payouts per rail a slice. A slice skips an expert who already got a weekly batch payout since the window opened (instant and retry payouts do not count), so each expert is batched at most once a window. A paused expert is left out of the expert query, so a pause never spends the slice. While the stop switch is on nothing is minted and the run says so; a stop mid-slice ends it. The run's `notice` says how much money the cap per payout left for later (also reported once as `payout-batch-cap-split`). The batch lock is a Redis mutex that fails closed, and cron exclusion itself is the Postgres lease of `withCronLock`.

`mintExpertPayout` (`payout-service.ts`) builds one payout in one Serializable transaction, so a clawback or a bank change that commits after its reads makes it retry.

1. **Controls and pause**, ordered against Stop: the send-start lock shared, the settings row under a share lock, then the expert row under a share lock. It refuses while stopped or paused.
2. **Account**: the verified default, read in the same transaction. No account, a frozen or cooling-off one, or an unimplemented gateway skips the expert.
3. **Earnings**: `READY` and net of refunds, oldest first by `createdAt` then `id`, leaving out any whose payment has money owed back on it (a pending or uncascaded refund, an owed-refund marker, an active chargeback or an unpaid member overage: `NO_MONEY_OWED_PAYMENT`). The eligibility check and the instant preview read the same filter.
4. **Cap**: the longest oldest-first run that fits under the cap per payout (`earningsWithinPayoutCap`). If that run is below ₹250 and more remain, one more earning is taken and the payout is held, so ₹100 then ₹4,950 under a ₹5,000 cap make one ₹5,050 payout for a person. Below ₹250 in all, nothing is minted.
5. **Risk gates** (below).
6. **The row**: key `payout_<expertProfileId>_<batchId>`; `APPROVED` with approver `SYSTEM_AUTO_APPROVE` when no gate holds it, else `PENDING` with every gate in `holdGates`, which is never cleared; the bank method from the account type; and the MSME deadline `mustPayByAt` ([MSME](../60-tax/04-msme-statutory-exports-and-calendar.md)).
7. **Debt**: what the expert owes is netted from the payout as a reservation that the send settles, leaving ₹250 and the most tax the payout can carry ([how much a payout gives](05-org-payouts-and-clawbacks.md#how-much-a-payout-gives-to-an-experts-debt)). No debt stops a payout.
8. **Claim** the chosen earnings `READY` to `BATCHED` with the same filter, their payments locked since they were chosen ([the lock order](../../booking/30-pay-for-a-session-not-held.md#the-lock-order)); a different count rolls everything back.

A gate that appears after batching un-batches. A chargeback, a refund (owed, sent or left to a person) or a support-case hold cancels the payout in the same transaction while its send has not started, its earnings return to `READY`, and the next batch pays the rest ([the rule](../30-refunds-disputes/05-one-refund-per-obligation.md#money-owed-back-stops-a-payout-not-yet-sent)).

For example, Hannah has two `READY` earnings of ₹2,000.00 (200,000 paise). On Monday night ₹1,500.00 becomes owed back on the first payment. The batch mints ₹2,000.00 for the second earning alone, and the first joins a later batch after the refund has gone out.

An administrator can also mint for named experts with `POST /api/admin/payouts`. It uses the same transaction and gates, and answers 409 `PAYOUTS_STOPPED` while the switch is on.

## Risk gates

Look for the one way a payout leaves without a person: no gate holds it.

```mermaid
flowchart TB
  accTitle: Risk gates of an expert payout
  accDescr: A minted payout is tested against five gates. Any gate that holds makes the payout PENDING with every holding gate recorded; only a payout no gate holds is APPROVED by the system.
  M["Minted payout"]
  A["FIRST_PAYOUT<br/>none completed yet"]
  B["ACCOUNT_CHANGED<br/>details under 7 days old"]
  C["ABOVE_AUTO_LIMIT<br/>over the stored limit"]
  D["THREE_TIMES_LARGEST<br/>over 3x the largest"]
  E["ABOVE_PAYOUT_CAP<br/>one earning over the cap"]
  Q{"Any gate<br/>holds?"}
  P["PENDING,<br/>gates recorded"]
  Y["APPROVED by<br/>the system"]
  M --> A & B & C & D & E
  A & B & C & D & E --> Q
  Q -->|"yes"| P
  Q -->|"no"| Y
```

`payoutHoldGates` (`lib/payments/payouts/payout-risk-gates.ts`) records every gate that holds, in the order above. "Completed" means `COMPLETED` only, so a failed, cancelled, reversed or open payout does not count. `ACCOUNT_CHANGED` uses the organisation rail's 7-day window (`ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS`); the first 48 hours are already refused by the cooling-off, and an administrator approving a holder name or lifting a freeze is not a change. `ABOVE_AUTO_LIMIT` and `THREE_TIMES_LARGEST` hold only amounts strictly above the figure.

Example, with a ₹2,500 limit and a ₹5,000 cap: a first payout of ₹1,800 is held `FIRST_PAYOUT`; after it completes, ₹1,900 goes; ₹2,500 goes and ₹2,600 is held `ABOVE_AUTO_LIMIT`; with a largest completed payout of ₹500, ₹2,000 is held `THREE_TIMES_LARGEST`. A first payout of ₹6,000 under a ₹10,000 cap records both `FIRST_PAYOUT` and `ABOVE_AUTO_LIMIT`.

### Why a payout is approved by rule only past the gates

**Decided** 12 December 2026 by the owner. **Enforced by** `payoutHoldGates`, the stored controls and the CHECK `expert_payout_held_never_auto_approved`.

The earlier rule approved by amount alone, and nothing asked whether the expert had ever been paid, had just changed bank details, or was being paid far more than usual. The controls let the owner launch in stages without a redeploy: a limit of ₹0 approves everything by hand, friendly experts are chosen by hand approval, and the limit is raised after clean weeks. Organisation payouts get only the stop switch, because each already needs the organisation's approval. One administrator decides, with no second approver at any amount.

| Considered                                                  | Why not                                                                                                    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Settings in Upstash Redis                                   | It fails open when unreadable, which is wrong for money                                                    |
| One environment variable per setting                        | Every change needs a redeploy                                                                              |
| "Changed recently" of 48 hours, or of 14 or 30 days         | 48 hours never fires past the cooling-off; longer windows put honest experts in a queue                    |
| Hold a payout over a daily cap for a person, or not mint it | More work for the same safety, or the payout is hidden from the expert for a week                          |
| One daily cap, or one across both rails                     | Two totals on this rail; org payouts approved twice would use up the experts' budget                       |
| Gates and caps on organisation payouts                      | They already need the organisation's approval, and the platform's above ₹50,000 unpaid, or paid in 30 days |
| Tell the expert which gate held them                        | It teaches which thresholds to stay under                                                                  |
| A separate approve-by-hand switch, or an allowlist          | A second knob that can disagree with the limit                                                             |
| Reject a paused expert's pending payouts automatically      | It emails "payout failed" for an operator's precaution                                                     |

**Example.** The starting values apply and Hannah's first payout of ₹4,000.00 is `PENDING` with `FIRST_PAYOUT` and `ABOVE_AUTO_LIMIT`. An administrator approves it and it is sent. Later the limit is ₹5,000.00, and other experts were sent ₹20,000.00 today and Hannah ₹4,000.00. Her ₹3,000.00 payout passes the gates, but ₹27,000.00 would cross the ₹25,000.00 platform cap, so it waits for the first run after IST midnight unless an administrator bypasses the caps for it.

**Look again when** the queue of held payouts costs more than the risk it removes.

A payout over a daily cap stays `APPROVED`, is passed so the ones behind it still run, and is reported once per run (`payout.held-by-daily-cap`, with count, total and caps). An administrator can let one `APPROVED` payout go over both daily caps with a reason and a fresh sign-in (`dailyCapBypassedAt`). The payout's page names each cap it would pass and offers this to an admin. The bypass does not lift the stop, a pause or the live flag, and the amount still counts toward the day. An approved payout larger than a cap waits every day, and is reported every hour, until it is bypassed. There is no bypass of the gates beyond a person's approval.

## Approval

`POST /api/admin/payouts/[id]` takes `approve` or `reject` with a reason, step-up and one ops log row (`payout.approve`). `approvePayout` moves `PENDING` to `APPROVED` by conditional update, so a concurrent reject cannot produce an approved payout with no backing, and it refuses a paused expert (`EXPERT_PAYOUTS_PAUSED`, 409), reading the pause again under the expert row's lock. The stop switch does not stop approval. Approving ₹10,000 or more asks the administrator to type a confirmation word, and the daily [large-action digest](../70-operations/02-admin-money-doors.md#large-action-digest) lists it. The administrator who created a payout by hand may approve it.

`rejectPayout` moves `PENDING` to `CANCELLED` and returns the earnings to `READY`. Its reason is emailed to the expert, so it is written for them and never names a gate.

## Get paid now

`POST /api/expert/payouts/instant` needs a sign-in within the last 15 minutes and is rate-limited. It mints under the same cap and gates as the batch, keyed `instant_<expertProfileId>_<YYYYMMDD in IST>`, so a day gets one, even if it fails.

| Refusal                                    | When                                              |
| ------------------------------------------ | ------------------------------------------------- |
| `PAYOUTS_DISABLED` (503)                   | The live flag is off                              |
| `PAYOUTS_PAUSED` (409)                     | The stop switch is on or the expert is paused     |
| `NOTHING_AVAILABLE`, `PAYOUT_NOT_ELIGIBLE` | Nothing is `READY`, or an eligibility check fails |
| `PAYOUT_BUSY`                              | A batch is running                                |
| `INSTANT_ALREADY_TODAY`                    | A second request on the same India day            |

A stop and a pause answer identically, with the sentence "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.", so the expert cannot tell them apart; only the server log names which. A payout no gate holds is approved and sent in the same request, still under the daily caps. The answer is `payoutId`, `amountPaise`, `awaitingApproval`, `status` and `sendingPaise` (the net sent, after tax and recovery), and never a gate or a cap. `status` is read from the row afterwards: `SENDING` once a gateway request has started, `AWAITING_APPROVAL`, `WAITING_TO_SEND` while approved or claimed and unsent, or `NOT_SENT` once it failed and its money is back.

`GET /api/expert/payouts/instant/preview` reads the mint's own selection and gates and prices tax and recovery in the send's order, so it names the amount the request mints. It is refused exactly as the request is while payouts are stopped or paused, and says a person will check the payout without saying why. With earnings of ₹3,000, ₹1,500 and ₹1,000 under a ₹5,000 cap it shows ₹5,500 available, ₹4,500 in this payout and ₹1,000 later; with ₹225 of TDS estimated, ₹4,275 goes to the bank.

## Disbursement

Look for the two places Stop can land: before the mark, or after it.

```mermaid
sequenceDiagram
  accTitle: Claim, stage and send of one payout, with Stop racing
  accDescr: A run claims an approved payout, stages its tax and net amount, then marks the send under a shared lock. A stop committed before the mark refuses it. A stop committed after the mark lists the payout, and the last brake check before the request can still refuse it.
  participant R as process-payouts
  participant D as Postgres
  participant A as Administrator
  participant X as RazorpayX
  R->>D: claim: gates and daily caps, APPROVED to PROCESSING
  R->>D: stage: gates again, account, TDS and net
  alt Stop commits before the mark
    A->>D: Stop takes the send-start lock
    R->>D: mark reads the switch: refused
    R->>D: back to APPROVED, nothing staged
  else the mark commits first
    R->>D: mark sets sendStartedAt
    A->>D: Stop lists the payout as on its way
    R->>D: last brake check, no lock
    alt switch read as on
      R->>D: back to APPROVED
    else switch still off
      R->>X: create payout with idempotency key
      X-->>R: payout id and status
    end
  end
```

`processApprovedPayouts` takes `APPROVED` payouts oldest first. It runs only while `ENABLE_LIVE_PAYOUTS` is on, Redis answers a ping within 1.5 seconds, the stop switch is off and it holds `lock:payout_processing`. The hourly run starts at most five expert and five organisation payouts inside a 20-second budget, so a large batch can wait into the next day. The on-demand `POST /api/admin/payouts/process` (step-up, a reason and a typed `PAY`) has the same budget. A run takes no actor, so it sends a payout its own administrator approved. What holds or fails a payout is reported to Sentry once per run and kind, never once per payout.

Before it starts anything, the run checks the RazorpayX balance for the oldest payouts it expects to send (`assertPayoutBalance`). An unread or short balance holds the whole batch. A held payout is passed, but no payout starts that would take the total past what was checked. For example, with a limit of two and payouts of ₹1,000 (held), ₹1,000, ₹9,000 and ₹1,000, the check covers ₹2,000, the run sends the second and fourth, and the ₹9,000 waits. A paused expert is left out before planning. Daily-cap waits are planned from the day's totals, and planned again, with a second balance check if needed, whenever a payout does not go, so its headroom passes to the next one.

For each payout (`processSinglePayout`), in order:

1. **Ask first if claimed before.** A row with `retryCount` above zero is looked up by its reference id; a payout RazorpayX already holds is bound and left `PROCESSING` for reconciliation, unsent.
2. **Claim gate**, Serializable. `decidePayoutSend` checks, in a fixed order: live flag, platform hold (stop or pause), destination, live chargeback, refund in flight, owed or [left to a person](../30-refunds-disputes/05-one-refund-per-obligation.md#a-payout-claimed-earlier-waits), unpaid member overage, shortfall. A shortfall (refunds since batching leave the earnings owing less than the payout) fails it with `SHORTFALL_BEFORE_DISBURSEMENT` and returns the earnings. Then the daily caps, then `APPROVED` to `PROCESSING` with `dailyCapAdmittedAt`.
3. **Residency.** A non-resident expert's payout is failed: Section 195 withholding is not built.
4. **TDS plan** ([TDS withholding](06-tds-withholding.md)).
5. **Stage**, the send boundary, one Serializable transaction. It runs the gate again (a hold returns the payout to `APPROVED` with its cap admission cleared; a shortfall fails it), reads the account recorded at mint as it is now, never a later default (frozen, unverified or cooling off fails it; a payout minted before accounts were recorded uses the current default, which must also be out of cooling-off), makes a no-op write on the `FAILED` member overages behind its earnings so a concurrent overage retry is ordered against the send, writes `tdsAmountPaise`, `netAmountPaise` and `tdsDeductedAt` (the TDS date, which never moves), and records `debitAccountHash` and `sentFundAccountId` once. A conflict that outlasts its retries stages nothing and returns the payout to `APPROVED`. Only one payout a year holds the TDS catch-up; the loser is planned again on its own gross.
6. **Zero cash.** If tax absorbs the whole payout it completes locally, with no gateway call.
7. **Send-start mark** (`markExpertSendStarting`): under the send-start lock, the stop switch, the expert's pause, the account rows and the destination are read again, then `sendStartedAt` is set, so any write that could make the account unpayable is ordered against the mark. A refusal, or a lost run lease, returns the payout to `APPROVED` with nothing staged.
8. **Submit.** `lastBrakeCheck` reads the switch and pause after every other await. The request carries the net amount, a mode chosen by amount and account type, the reference id (the payout id) and an idempotency header derived from the stored key.

On a payout that recovers a debt, the stage settles the mint's reservation in one order: tax in full, then ₹250 for the expert, then the debt, and it releases the rest back to the debt ([why](05-org-payouts-and-clawbacks.md#why-tax-comes-before-the-debt)).

A chargeback, a refund or a support-case hold that commits after staging and before the send-start mark cancels the payout, and the mark is then refused. A chargeback or a refund that commits after the mark is caught at completion, as a clawback; the hold is refused. A member overage retry that commits after the no-op write is ordered after the send, so the payout goes out and the member is still charged.

## Payout statuses

Look for `PROCESSING`: every uncertain outcome stays there.

```mermaid
stateDiagram-v2
  accTitle: ExpertPayout statuses
  accDescr: A payout starts PENDING or APPROVED, is claimed into PROCESSING, and ends COMPLETED, FAILED, CANCELLED or REVERSED. Money owed back cancels a payout whose send has not started.
  [*] --> PENDING: a gate holds it
  [*] --> APPROVED: no gate, or a retry
  PENDING --> APPROVED: approvePayout
  PENDING --> CANCELLED: rejected, or money owed
  APPROVED --> CANCELLED: money owed
  APPROVED --> PROCESSING: claim
  APPROVED --> FAILED: shortfall at claim
  PROCESSING --> APPROVED: nothing sent
  PROCESSING --> PROCESSING: sent again, or parked
  PROCESSING --> COMPLETED: bank confirms
  PROCESSING --> FAILED: refused, or not paid
  PROCESSING --> CANCELLED: RazorpayX cancels, or money owed before the send
  PROCESSING --> REVERSED: returned early
  FAILED --> COMPLETED: bank confirms late
  COMPLETED --> REVERSED: bank returns it
```

## What a confirmed answer does

`handlePayoutWebhook` applies RazorpayX's status in a Serializable transaction. A terminal status is never overwritten, apart from the one case below. The payout is found by its gateway id, or by the platform's own id carried as the reference when the gateway id was never saved.

- **Completed.** Earnings go `BATCHED` to `PAID`. If refunds landed while it was in flight and the earnings now owe less than it, the shortfall is added to `clawbackAmountPaise` and booked. The journal `payout:<id>` posts `Dr EXPERT_PAYABLE` (the amount less any recovery), `Cr CASH` (the net sent) and `Cr TDS_PAYABLE` (a tax credit posts the other way), and a `TDSRecord` is written, with a negative record and `TdsAdjustment` for a credit.
- **Failed or cancelled.** Earnings return to `READY`, TDS records are deleted and debt recovery is re-opened. A cancelled payout's staged tax fields are cleared; a failed one keeps the amounts it was submitted with in case the bank confirms later, and the expert's pages show no withholding for it. The next payout's tax counts only `PROCESSING` and `COMPLETED` payouts, so it is computed afresh. What happens next is [by class](07-failed-and-lost-payouts.md#failure-classes-and-what-each-one-does).
- **Failed, then confirmed.** `completeLocallyFailedPayoutInTx` completes it on those amounts: earnings still `READY` re-attach, the recovery is taken again, what the others no longer cover becomes a clawback, less [pay the platform bears](../../booking/30-pay-for-a-session-not-held.md#when-that-payout-fails), and an ERROR `PAYOUT_COMPLETED_AFTER_LOCAL_FAILED` event is recorded. A later payout that took the year's TDS catch-up keeps it. For example, a ₹1,000.00 payout sent as ₹790.00, after ₹10.00 of TDS and ₹200.00 of an earlier clawback, books ₹790.00 of cash and ₹10.00 of TDS.
- **Reversed** (`markExpertPayoutReversed`). After completion, the inverse journal `payout-reversal:<id>` posts, `PAID` earnings reopen as `READY`, the TDS deduction is reversed, the recovery released and clawbacks raised on this payout voided; if one had already been recovered from later payouts, an ERROR event says that sum is owed back to the expert. A bad-account reason makes the account unverified; any other reason freezes the account it was sent to, and only it, until an administrator lifts it through `POST /api/admin/payout-accounts/unfreeze`. A freeze carries to whichever account the expert makes the default. The expert's email and bell say the account is paused and how to resume. A payout with no recorded account freezes nothing and records an ERROR `PAYOUT_REVERSED_NO_ACCOUNT_SNAPSHOT`. Before completion, earnings just detach with no journal and no freeze.

### Why the live flag freezes only the send

**Decided** by the owner. **Enforced by** the `ENABLE_LIVE_PAYOUTS` checks in `processApprovedPayouts`, `createInstantPayout`, `processOrgPayout` and `decidePayoutSend`. `scripts/smoke/org-payout-sandbox-smoke.ts` proves on the RazorpayX sandbox that nothing is submitted while it is off.

Sending money is the one step that cannot be undone, so it is the only step the flag holds. Earnings, batches, approvals and the reconcile jobs all run on real data while it is off, so go-live is one redeploy of an already exercised pipeline. A batch nobody approved stays `PENDING`, and an approved one stays `APPROVED` with no TDS record. The flag is deliberately redeploy-gated, so rollback stops only new sends and in-flight transfers still settle by webhook. Because the next run after the flip sends every approved payout on both rails, the [go-live checklist](../70-operations/07-go-live-checklist.md) keeps one small canary eligible for the first run.

| Considered                             | Why not                                                        |
| -------------------------------------- | -------------------------------------------------------------- |
| One flag that darkens the whole system | It proves nothing, and go-live would flip on an unrun pipeline |
| A manual approval per payout instead   | It mixes daily approval with the one-time "is it proven" gate  |

**Example.** With the flag off, Hannah's approved ₹4,000.00 payout stays `APPROVED` for weeks. After the redeploy the next hourly run claims and sends it.

**Look again when** live payouts have run cleanly long enough that the flag is only overhead.

## Routes

| Route                                                                | Who and what                                                       |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `GET /api/admin/payouts`, `GET /api/admin/payout-controls[/held]`    | Back office, `payouts.read`: lists, controls, today's total, holds |
| `POST /api/admin/payouts`, `/[id]`, `/process`                       | Administrator, `payouts.manage`, step-up, reason, ops log          |
| `POST /api/expert/payouts/instant` (and `GET .../preview`)           | The expert; the request needs a fresh sign-in                      |
| `PATCH /api/admin/payout-controls`, `POST .../resume`                | Administrator, step-up; changes limits and caps, lifts the stop    |
| `POST /api/admin/payout-controls/stop`, `.../experts/[id]/pause`     | Administrator, reason, ops log, no step-up                         |
| `POST .../experts/[id]/resume`, `.../payouts/[id]/bypass-daily-caps` | Administrator, step-up, reason, ops log                            |
| `POST /api/cleanup/create-payout-batch` and the other three jobs     | The ticker, `Authorization: Bearer $CRON_SECRET`                   |

While maintenance is DEGRADED, `/api/admin/payouts`, the controls' writes except stop and pause, "Get paid now" and the four payout jobs are blocked (`lib/maintenance-edge.ts`, `FINANCIAL_JOB_NAMES`). Webhooks are exempt, so a bank confirmation still applies.

## Rules and their enforcers

| Rule                                                        | Enforcer                                                        | Test                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------- |
| Approval moves only from `PENDING`                          | Conditional `updateMany` in `approvePayout`                     | `__tests__/enterprise/payout-approval-cas.test.ts`        |
| A held payout is approved only by a person                  | CHECK `expert_payout_held_never_auto_approved`                  | `__tests__/db/booking/payout-approval-gates.db.test.ts`   |
| No send takes a day past a daily cap unless bypassed        | `dailyCapsCrossed` in the claim gate                            | `__tests__/db/booking/payout-approval-gates.db.test.ts`   |
| Two runners never send one payout                           | `APPROVED` to `PROCESSING` claim                                | `__tests__/payments/money-races.test.ts`                  |
| Money owed back keeps an earning out and cancels the unsent | `NO_MONEY_OWED_PAYMENT`, `cancelOpenPayoutsForPayments`         | `__tests__/db/booking/owed-money-unsent-claim.db.test.ts` |
| An unpaid member overage blocks the claim and every send    | `MEMBER_OVERAGE_GATED_PAYMENT_WHERE`                            | `__tests__/db/booking/payout-member-overage.db.test.ts`   |
| Nothing is sent while the live flag is off                  | `ENABLE_LIVE_PAYOUTS` checks                                    | `__tests__/payments/process-payouts-flag-off.test.ts`     |
| One instant payout per expert per India day                 | The unique `idempotencyKey`                                     | `__tests__/payments/instant-payout.test.ts`               |
| A stored control stays in bounds                            | CHECK `platform_payout_config_amounts`, `payoutControlsProblem` | `__tests__/payments/payout-controls.test.ts`              |
| A webhook applies once                                      | Terminal statuses excluded in `handlePayoutWebhook`             | `__tests__/enterprise/payout-webhook-reconciler.test.ts`  |
| A chargeback or in-flight refund blocks the send            | `DISPUTE_GATED_PAYMENT_WHERE`, `REFUND_GATED_PAYMENT_WHERE`     | `__tests__/payments/dispute-payout-block.test.ts`         |
| A refund left to a person holds a payout claimed before it  | `awaitsPersonsAnswer`, `lockEarningsForSend`                    | `__tests__/db/booking/payout-person-answer.db.test.ts`    |
| Stop and pause hold every mint and send they cover          | `readPayoutControls` in each mint; the send-start lock          | `__tests__/db/booking/payout-approval-gates.db.test.ts`   |

## Where in code

- `lib/payments/payouts/payout-service.ts`: `createPayoutBatchSlice`, `mintExpertPayout`, `approvePayout`, `rejectPayout`, `processApprovedPayouts`, `createInstantPayout`, `handlePayoutWebhook`, `markExpertPayoutReversed`.
- `lib/payments/payouts/payout-controls.ts`, `payout-risk-gates.ts`, `payout-requirements.ts`, `scheduled-runs.ts`, `shared-lifecycle.ts`, `balance-preflight.ts`, `cancel-open-payouts.ts`, `clawback-recovery.ts`, `expert-tds.ts`.
- `app/api/admin/payout-controls/`, `app/api/admin/payouts/`, `app/api/expert/payouts/instant/`.
- `scripts/payouts/handle-stuck-payouts.ts`, `reconcile-payout-status.ts`.

## Related

[How payouts work](01-how-payouts-work.md), [earnings lifecycle](02-earnings-lifecycle.md), [admin money doors](../70-operations/02-admin-money-doors.md).

## Deprecated & Superseded Approaches

- **Automatic approval by amount alone.** A batch payout below `AUTO_APPROVE_THRESHOLD` (₹5,000) and an instant one up to `INSTANT_PAYOUT_AUTO_APPROVE_PAISE` (₹5,000 by default, never ₹25,000) were approved at mint, with a different edge on each door. Both are deleted.
- **Payout maker-checker.** While two or more administrators existed, a payout's creator could not approve it (`PAYOUT_MAKER_CHECKER_VIOLATION`) and a run skipped payouts its administrator had approved. One administrator decides now.
- **The ₹10,000 recovery pause** (`CLAWBACK_RECOVERY_PAUSE`): an expert owing more got no payout at all. Recovery now takes all of each later payout but ₹250 and its most tax, and nothing stops a payout.
- **Recovery reserving 20 % tax** regardless of PAN, and **tax taking the ₹250** on a payout that recovers a debt. The order is tax, then ₹250, then the debt.
- **The send's last brake read in its staging transaction**, **a "Get paid now" preview priced on every `READY` earning** and **dating a payout's TDS at the bank's confirmation** (the date is the first submission, `tdsDeductedAt`).
- **Stripe transfers.** `STRIPE_CONNECT` and `STRIPE_TRANSFER` remain as enum values, but no code sends money through them. `PAYOUT_MODES`, with `RTGS_MIN`, is read nowhere.
- **A model called `Payout`.** It is `ExpertPayout`; the organisation twin is `OrganizationPayout`.
