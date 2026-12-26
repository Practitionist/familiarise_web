---
title: Organisation payouts and clawbacks
type: reference
audience: engineers and finance operators who pay host organisations or recover money after a payout
status: live
last-reviewed: 2026-12-24
---

# Organisation payouts and clawbacks

This page answers how a host organisation is paid, and how the platform recovers money it has already paid out. A host organisation earns a share of each booking its experts deliver (`OrganizationEarnings`), and an `OrganizationPayout` pays it out. The rail mirrors the [expert rail](03-expert-payouts.md) and adds an approval inside the organisation, a platform co-approval for large or recently changed payouts, a platform hold, and tax on the organisation's net share. Clawbacks and expert debts, on both rails, are in the second half.

## What a payout holds

An earning stores the gross, the platform fee, the organisation's share and the refunded amount, all snapshotted from the rate card at booking ([earnings lifecycle](02-earnings-lifecycle.md)). The payout totals them:

| Column                                                  | Meaning                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------ |
| `grossRevenuePaise`, `platformFeePaise`, `refundsPaise` | Sums over the batched earnings                               |
| `netPayoutPaise`                                        | Share less refunds. The base for tax and for the payable     |
| `tdsAmountPaise`, `tdsRateAppliedBps`                   | Tax withheld                                                 |
| `amountPaise`                                           | Cash sent: `netPayoutPaise` less tax less recovered clawback |

`amountPaise + TDS + recovered clawback = netPayoutPaise` is asserted before any ledger posting (`assertOrgPayoutWithholdingIdentity`). A violation refuses the posting, raises `ORG_PAYOUT_WITHHOLDING_MISMATCH` and leaves the payout where it is.

## Building a batch

`createOrgPayoutBatch` (`org-payout-service.ts`) makes one payout for one organisation and window, in a Serializable transaction behind a short Redis lock (`org:<orgId>:payout-batch`).

1. The stop switch must be off, and the payout account `VERIFIED` and neither frozen nor cooling off. The payout records that account's id.
2. It creates the row `PENDING` and claims every `READY`, unbatched earning created in the window. An earning whose payment owes money back (a pending or uncascaded cash refund, an active chargeback, an owed-refund marker) stays `READY`. Nothing claimed, or a net of zero or less, refuses the batch.
3. It computes TDS on the net, recovers any clawback, stamps the MSME deadline and moves the claimed earnings to `BATCHED`.

The scheduled batch runs on Monday from 20:00 to 23:00 UTC, ten payouts per slice. Each organisation's window starts at its oldest claimable earning, so one released late or delayed by a refund is still batched, and the idempotency key is a hash of the organisation and the window end, so a window has one payout. An organisation in an `OFFLINE` maintenance window of its own is skipped. A member with `payouts.manage` and a fresh session can also batch from the organisation's Payouts page (`POST /api/organizations/[orgId]/payouts`), which calls the same function.

## Approval and states

Look for what can still move once a payout is approved. Every move is a conditional update on the expected prior status.

```mermaid
stateDiagram-v2
  accTitle: Organisation payout states
  accDescr: A payout is pending until approved, is claimed for processing, and completes, fails or is reversed. Money owed back cancels a pending or approved payout, and a failed payout can still complete when the bank confirms it.
  [*] --> PENDING: batch created
  PENDING --> APPROVED: organisation, and platform if needed
  PENDING --> CANCELLED: organisation cancels, or money owed back
  APPROVED --> CANCELLED: money owed back, never claimed
  APPROVED --> PROCESSING: hourly run claims
  APPROVED --> FAILED: account refused
  PROCESSING --> COMPLETED: bank confirms
  PROCESSING --> FAILED: refused, or not paid
  FAILED --> COMPLETED: bank confirms later
  COMPLETED --> REVERSED: bank returns money
  PROCESSING --> REVERSED: bank reverses first
```

The bank can also reverse a `PENDING` or `APPROVED` payout; the drawing leaves those two edges out. `PAYOUT_ALLOWED_FROM` (`lib/enterprise/transitions.ts`) holds the ordinary moves; the late confirmation, the reversal before completion and the cancel for money owed (`cancelOpenPayoutsForPayments`) are their own conditional updates.

**Inside the organisation.** `PATCH /api/organizations/[orgId]/payouts/[payoutId]` with `APPROVED` needs `payouts.manage`, a fresh session and `payouts.approve`, which Owner and Billing admin hold. The member who created the batch cannot approve it while a second holder exists. When only one person can approve, they approve their own by typing the organisation's slug, and the audit row records `selfApproved`. A scheduled batch has no human creator. Only a `PENDING` payout that Familiarise does not hold can be cancelled (409 `PAYOUT_HELD`): a cancel returns its earnings to `READY`, and a payout prepared from them would carry no hold.

**By the platform.** The organisation's approval is not enough when this payout's cash amount plus the organisation's others is above ₹50,000 (5,000,000 paise), or the payout was created within 7 days of the payout account changing (`orgPayoutPlatformReview`). The others are every payout approved but not yet paid, whatever its age, including one still waiting for the platform, and every payout completed in the last 30 days, by `processedAt` (`recentOrgPayoutPaise`). A cancelled, failed or reversed payout and one nobody has approved do not count, and neither does another organisation's. For example, after ₹30,000 is approved, ₹25,000 needs the platform and ₹20,000 does not. The payout stays `PENDING` with `platformApprovalRequiredAt`, and an administrator co-approves at `POST /api/admin/org-payouts/[id]/approve` (step-up, reason, and the word `APPROVE` from ₹10,000). The door refuses the person who approved it for the organisation, and a creator who is a member of that organisation. An administrator who started the batch from the back office may co-approve it, and no second administrator is needed ([admin money doors](../70-operations/02-admin-money-doors.md)).

The sum is read in the transaction that approves, after a lock per organisation (`lockOrgPayoutApprovals`), so of two approvals at the same moment the second counts the first. Every payout is approved through this one route, whether a member, the schedule or the back office prepared it, so none skips the sum. The payout page reads the same rule before the approval and says why the platform checks it; the audit row keeps the reason as `platformReview`.

**Holds and the stop switch.** `POST /api/admin/org-payouts/[id]/hold` (step-up, reason) stamps `platformHeldAt` on a `PENDING` or `APPROVED` payout, which the run then neither selects nor claims; `.../release` clears it. A `PROCESSING` payout cannot be held. Of the [stored payout controls](03-expert-payouts.md#the-stored-controls), only the stop switch applies to this rail. While it is on, no batch is created (the member's request answers 409), approval still works, and an approved payout waits. Every gateway request, first or repeated, first marks the payout under the lock Stop takes (`markOrgSendStarting`), re-reading the switch, any hold and the destination, and reads the switch once more just before the request leaves, so a stop committed late still sends nothing. A first send refused at either check stays `PROCESSING` for the stuck-payout job. Stop's answer lists the payouts already on their way. The risk gates and caps are the expert rail's, because every organisation payout already needs an approval.

In maintenance `DEGRADED`, the admin approve, hold and release doors and the organisation's payout and payout-account writes are blocked (`lib/maintenance-edge.ts`). Webhooks stay open.

## Sending

`processPendingOrgPayouts` runs inside `process-payouts`, five organisation payouts per run, least recently touched first. It reads the RazorpayX balance once; a short balance holds them all as `APPROVED` ([balance check](04-razorpayx.md#live-key-guards-and-the-balance-check)), and no payout is claimed that would take the run past the total it checked. A held payout is passed and does not count toward the five. With live payouts off nothing is claimed. A run reports account refusals, shortfalls and a short balance once each.

The claim transaction is retried once on a serialization conflict. If it still conflicts it rolls back whole, the payout stays `APPROVED` and the run reports an error. A payout that already carries a RazorpayX id (a webhook can bind one) moves to `PROCESSING` and is only reconciled. Otherwise the claim transaction reads the send gate that both rails share (`decidePayoutSend`): a hold or the stop switch, then the destination, a live chargeback, a refund in flight, owed or [left to a person](../30-refunds-disputes/05-one-refund-per-obligation.md#a-payout-claimed-earlier-waits), an unpaid member overage, and the shortfall. A hold leaves the payout waiting. A destination refusal or a shortfall fails it with its earnings back to `READY`, its recovery released and the organisation told. The destination checks are that the account recorded at mint exists with a RazorpayX fund account, is not frozen, is `VERIFIED`, and has not changed since the payout was created (the row is edited in place, so a new destination is a different one). A payout with no recorded account uses the organisation's current one, which must also be out of its wait. The failure reason names the check, such as `PAYOUT_ACCOUNT_PAYOUTS_FROZEN` or `PAYOUT_ACCOUNT_CHANGED`. The second needs a new batch and a fresh approval, and is not the reverify 409 of the same name. For example, a ₹40,000 payout whose account is frozen after approval fails at the next run, and the ₹40,000 waits as `READY`.

A second Serializable transaction, the **send boundary**, reads the whole gate again, writes a no-op on the FAILED member overages behind the earnings (a member's retry runs at READ COMMITTED, which Serializable does not track) and only then dates the first submission (`tdsDeductedAt`, the TDS deduction date). A hold found here, or a conflict that outlasts the retries, leaves the payout `PROCESSING` with nothing sent for the stuck-payout job. These transactions wait at most 8 seconds. **Known limit:** a member retry that arrives after that write is ordered after the send, so the payout goes out and the charge proceeds; if the member never pays, the abandoned-charge sweep restores the base. The claim also records the fund account and the RazorpayX debit account, and a send that would use another is failed or held.

The request is IMPS up to ₹5,00,000 and NEFT above, with the key `payout_<id>`. A definitive 4xx on the first send fails the payout; any other error leaves it `PROCESSING`. After an hour `redriveStaleProcessingOrgPayouts` asks RazorpayX by gateway id or reference and applies only what that answer proves; it never sends, and never fails a payout on doubt. Sending again, parking for an operator and the operator's door are in [a lost answer](07-failed-and-lost-payouts.md#a-lost-answer-send-again-in-place-or-park) and [payouts that wait for a person](07-failed-and-lost-payouts.md#payouts-that-wait-for-a-person).

## Completion, failure and reversal

- **Completed** (`markOrgPayoutCompleted`): earnings `BATCHED` to `PAID`. A refund that landed in flight makes a shortfall, which becomes a clawback. The ledger posts `orgpayout:<id>`: `Dr ORG_PAYABLE` for the net less recovered clawback, `Cr CASH` for `amountPaise`, `Cr TDS_PAYABLE` for the tax. A `TDSRecord` is written when tax was withheld at a positive rate; tax with no rate raises `ORG_PAYOUT_TDS_RATE_MISSING` instead.
- **Failed** (`markOrgPayoutFailed`): earnings back to `READY`, staged tax rows dropped, recovery released. It is never sent again; a new batch pays the earnings.
- **Failed, then confirmed**: the payout completes on the amounts it was sent with. Earnings still `READY` return to it, the recovery is taken again, and whatever another payout already paid becomes a clawback. `PAYOUT_COMPLETED_AFTER_LOCAL_FAILED` tells an operator.
- **Reversed** (`markOrgPayoutReversed`): after completion, the inverse journal `orgpayout-reversal:<id>` posts, `PAID` earnings reopen, the tax record is reversed in full, recovery is released and the account moves `VERIFIED` to `SUSPENDED`, so no batch is made for it until the details are saved and verified again. Before completion, the earnings only detach and the account is untouched.

## Tax on this rail

The organisation rail withholds under 194-O (0.1 percent, or 5 percent with no PAN on file) on `netPayoutPaise`, from the first rupee: it has no yearly exemption and no catch-up. The expert rail taxes the gross consideration instead. Whether this rail should too is not yet confirmed by a chartered accountant. [TDS withholding](06-tds-withholding.md#the-organisation-rail) has the rest.

## Clawbacks

A clawback is a debt created when a refund or a lost chargeback reverses an earning whose payout has already `COMPLETED`. The payout's status never changes, because that would reopen paid earnings for a second payout. Look for the life of one debt.

```mermaid
sequenceDiagram
  accTitle: A clawback, its recovery and a release
  accDescr: A refund after completion books a receivable. The next payout nets it out when it is built. If that payout does not complete, the recovery is released and the debt is owed again.
  participant R as Refund or dispute
  participant L as Ledger
  participant P as Next payout
  participant B as Bank
  R->>L: clawback journal (receivable)
  P->>L: at build: recover up to the ceiling
  P->>B: send the rest
  alt fails, cancelled or reversed
    B-->>P: not paid
    P->>L: release: debt owed again
  else completes
    B-->>P: processed
  end
```

| Rail         | Journal                                                                                                 | Net of TDS                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Expert       | `Dr EXPERT_RECEIVABLE / Cr EXPERT_PAYABLE`, key `clawback:<refundId>:<payoutId>`                        | Less the tax given back on the reversed share; a completion shortfall is not netted |
| Organisation | `Dr ORG_RECEIVABLE / Cr ORG_PAYABLE`, key `clawback:<driver>:<payoutId>:<orgEarningsId>`, one per share | Less the tax reversed pro rata (`orgClawbackNetOfTds`)                              |

A lost dispute uses `dispute:<disputeId>` as the driver and a completion shortfall `shortfall:<payoutId>`. The payout's `clawbackAmountPaise` rises by the same figure. No cash moves: the refund journal left a debit on the payable and the clawback moves it onto a receivable. A wallet top-up never settles it, and the organisation's accrued-usage panel leaves it out.

**Recovery** happens when the next payout is built (`recoverClawbackOnPayout`), posting `clawback-recovery:<payoutId>` (`Dr` payable, `Cr` receivable). The expert row keeps its gross `amountPaise` and the recovery lives only in the ledger; the organisation row's `amountPaise` is reduced. The TDS base is untouched on both rails, and no debt stops a payout. What is owed is the receivable balance on the expert rail, and the net of the `clawback:` family of journals on the organisation rail.

**Release and void.** A payout that recovered a debt and then fails, is cancelled or is reversed releases it (`clawback-recovery-release:<payoutId>`). A late bank confirmation takes it again (`clawback-recovery-retake:<payoutId>`). When the bank returns a payout, the clawbacks raised against it are voided as far as they are still unrecovered (`voidClawbacksRaisedOnPayout`), because the reopened earnings are already net of the refund; anything already recovered stays booked and an `ERROR` event (`PAYOUT_REVERSED_CLAWBACK_ALREADY_RECOVERED`) names what is owed back. Where another payout recovered the same debt in between, the balance goes into credit and offsets the next clawback.

## How much a payout gives to an expert's debt

The organisation rail reserves all but ₹250 of the payout after tax. The expert rail also holds back room for tax at the mint, then settles again at the send: tax in full, then ₹250 for the expert, then the debt takes what is left. When the tax due at the send is larger than reserved (the payout that crosses the year's exemption, carried tax, or a changed PAN status or rate), the difference is released from the recovery back to the debt in the staging transaction (`releaseClawbackRecoveryAbove`). The send only releases; it never takes more. The instant-payout preview applies the same order. A release at the send stages no bell, so the expert's earlier bell names the amount reserved at mint and the debt line shows the smaller one.

### Why a debt takes everything but ₹250

**Decided** 12 December 2026 by the owner. **Enforced by** `debtRecoverablePaise` in `payout-service.ts`: the payout less ₹250 less the most 194-O tax its own gross can carry at the expert's rate (the no-PAN rate unless a verified PAN is on file, with no exemption), never below 0 and never above what is owed.

An earlier rule stopped every payout of an expert owing more than ₹10,000. The debt could then never come down from payouts, and later earnings were held without repaying anything.

| Considered               | Why not                      |
| ------------------------ | ---------------------------- |
| Keep ₹250 and 20 percent | Slower to clear a debt       |
| A 50 percent cap         | Slower still to clear a debt |

**Example.** Hannah Anderson, an individual with a verified PAN, owes ₹15,000.00. A payout of ₹6,000.00 (600,000 paise) on a ₹7,500.00 gross, inside the yearly exemption, reserves 600,000 − 25,000 − 750 = 574,250 paise for the debt. No tax falls due at the send, so she receives ₹257.50 and owes ₹9,257.50.

### Why tax comes before the debt

**Decided** 15 December 2026 by the owner. **Enforced by** `recoveryAfterTaxPaise` in the send's staging transaction.

A statutory deduction comes before the platform's own recovery, and the ₹250 is protected from the recovery, not from tax. So tax alone can still leave a payout under ₹250. A ₹250.00 payout on a ₹312.50 gross at the 5 percent no-PAN rate withholds ₹15.62 and sends ₹234.38.

| Considered                                  | Why not                    |
| ------------------------------------------- | -------------------------- |
| Tax takes the ₹250                          | It breaks the ₹250 promise |
| Carry tax past the ₹250 to protect the debt | It defers tax that is due  |

**Example.** Hannah has earned ₹4,98,000.00 gross this year and owes ₹15,000.00. A ₹5,600.00 payout on a ₹7,000.00 gross crosses the exemption, so ₹505.00 of catch-up tax is due. The mint reserved ₹5,343.00 for the debt. At the send, tax takes ₹505.00, she keeps ₹250.00, the debt takes ₹4,845.00 and the other ₹498.00 goes back to it; she owes ₹10,155.00.

## Repayment and write-off

An expert's debt can also come down outside payouts, through two administrator doors under `app/api/admin/experts/[expertProfileId]/debt/`. There is no such door for organisations.

| Door                                   | Journal                                                                          | Key                                                                            |
| -------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Repayment (the expert's bank transfer) | `Dr CASH / Cr EXPERT_RECEIVABLE`                                                 | `expert-debt-repayment:<expertProfileId>:<UTR>`                                |
| Write-off                              | `Dr EXPERT_DEBT_WRITE_OFF` (a platform expense account) `/ Cr EXPERT_RECEIVABLE` | `expert-debt-write-off:<uuid>`, minted by the dialog so a double-click replays |

Both need `payouts.manage`, a sign-in within 15 minutes and a reason, spend the money-ops budget and write one ops log row with what was owed before and after. Each runs in a Serializable transaction that reads the debt and refuses a larger amount (409 `EXCEEDS_OWED`) or a zero debt (`NOTHING_OWED`); the ledger has no balance CHECK, so that read is the guard, and it serialises against a mint's recovery. A bank reference (6 to 35 letters and digits) is recorded once: the same UTR with the same amount replays, and with another amount it is refused (`REFERENCE_REUSED`). A repayment date in the future is refused. One administrator's call is enough at any amount. `GET .../debt` (`payouts.read`) lists what is owed, each journal as a line, the transient failures still waiting for a retry and the latest classified failure.

The expert reads one line on the Earnings summary while money is owed, and each posting stages a bell. A payout that recovered part of a debt and then fails releases it, so the expert owes that part again even after a write-off of everything, because it was never received. A clawback unrecovered after 90 days raises `CLAWBACK_RECEIVABLE_STALE` in the ledger audit; repayments and write-offs count as recovered there.

Whether a write-off changes tax already deposited, and whether it is income to the expert, are open questions for the accountant.

### Why an administrator records repayments and write-offs

**Decided** 12 December 2026 by the owner. **Enforced by** the two doors and `lib/payments/payouts/expert-debt.ts`.

The debt must be able to come down when an expert pays by transfer or when it will never be recovered, and the ledger is the only record of it. The repayment is keyed on the bank's reference, not on a key the dialog mints, because two dialogs could then record one transfer twice.

**Example.** Grace Anderson owes ₹15,000.00 and pays ₹5,000.00 by transfer with UTR `HDFC0000123`. The administrator records it (`Dr CASH` 500,000 paise, `Cr EXPERT_RECEIVABLE` 500,000), and she owes ₹10,000.00.

## Notices

Each newly created clawback journal stages a bell in the same transaction (`stageClawbackNotice`): `payout-clawback` for the expert and `org-payout-clawback` for the organisation's billing roster. Only a newly raised debt also emails. A recovery, a release and a void are bells, and one bank return rings one voided bell for the sum voided. A replayed journal stages nothing, and a broken email template leaves a `review:render_failed` row without rolling the clawback back.

## Worked example

LearnPro Academy hosts experts on the seeded rate card of 1000, 1000 and 8000 basis points. In one week 60 bookings of ₹10,000.00 are `READY`, each giving LearnPro 100,000 paise, so the net is 6,000,000 paise (₹60,000.00).

1. On Monday 26 October 2026 at 20:05 UTC the batch creates a payout `PENDING`. Tax at 0.1 percent is 6,000 paise, so `amountPaise` is 5,994,000. That is above ₹50,000, so after the organisation's Owner approves, a platform administrator co-approves.
2. The hourly run sends 5,994,000 paise by IMPS. Completion posts `Dr ORG_PAYABLE` 6,000,000, `Cr CASH` 5,994,000 and `Cr TDS_PAYABLE` 6,000.
3. One booking is later refunded in full, reversing LearnPro's 100,000 paise share. The tax on it is 6,000 × 100,000 ÷ 6,000,000 = 100 paise, which is reversed, and the clawback is `Dr ORG_RECEIVABLE / Cr ORG_PAYABLE` for 99,900.
4. Next week's net is 1,000,000 paise. Tax is 1,000, the ceiling is 1,000,000 − 1,000 − 25,000 = 974,000, so all 99,900 is recovered: `amountPaise` is 899,100. The batch posts `clawback-recovery:<payoutId>` (`Dr ORG_PAYABLE / Cr ORG_RECEIVABLE` 99,900), and completion posts `Dr ORG_PAYABLE` 900,100, `Cr CASH` 899,100 and `Cr TDS_PAYABLE` 1,000.

## Rules and their enforcers

| Rule                                                                  | Enforcer                                             | Test                                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------- |
| A batched organisation earning points at a payout                     | CHECK `org_earnings_batched_has_payout`              | None (database constraint)                                     |
| `amount + TDS + recovered = net` before a posting                     | `assertOrgPayoutWithholdingIdentity`                 | `__tests__/enterprise/org-payout-withholding-postings.test.ts` |
| The organisation's approver or member-creator never co-approves       | `approveOrgPayout`                                   | `__tests__/payments/org-payout-platform-controls.test.ts`      |
| The platform's limit counts 30 days, one approval at a time           | `recentOrgPayoutPaise`, `lockOrgPayoutApprovals`     | `__tests__/db/enterprise/org-payout-decisions.db.test.ts`      |
| A held payout is never sent                                           | `platformHeldAt` null in the claim and the selection | `__tests__/payments/org-payout-platform-controls.test.ts`      |
| A held payout is never cancelled by the organisation                  | `platformHeldAt` null in the cancel                  | `__tests__/db/enterprise/org-payout-decisions.db.test.ts`      |
| A payout goes only to the account recorded at mint                    | `orgPayoutAccountRefusal`                            | `__tests__/enterprise/org-payout-redrive-gates.test.ts`        |
| A recovery posts once per payout and is released when it does not pay | The `clawback-recovery` key family                   | `__tests__/payments/clawback-recovery-netting.test.ts`         |
| Debt repayment and write-off never exceed what is owed                | The read inside the Serializable door                | `__tests__/db/booking/expert-debt.db.test.ts`                  |
| Tax is taken before the debt                                          | `recoveryAfterTaxPaise`                              | `__tests__/db/booking/debt-recovery-yields-to-tax.db.test.ts`  |
| Every journal balances                                                | Trigger `ledger_txn_balanced`                        | `__tests__/enterprise/ledger-invariants.test.ts`               |

## Where in code

- `lib/payments/payouts/org-payout-service.ts`: batch, approval, claim, send, completion, failure, reversal and re-drive.
- `lib/payments/payouts/org-payout-platform-hold.ts`, `org-payout-approvals.ts` (the 30-day sum and its lock), `payout-requirements.ts` (`orgPayoutPlatformReview`), `cancel-open-payouts.ts`.
- `lib/payments/payouts/clawback-recovery.ts`, `paid-expert-clawback.ts`, `clawback-notifications.ts`, `expert-debt.ts` and `lib/payments/operations/reversal-engine.ts`: debts.
- `lib/data/expert-debt.ts`: `readExpertDebt`.
- `app/api/organizations/[orgId]/payouts/`, `app/api/admin/org-payouts/`, `app/api/admin/experts/[expertProfileId]/debt/`.

## Deprecated & Superseded Approaches

- **Judging each organisation payout alone against ₹50,000.** Money split into smaller payouts never reached the platform. Payouts of 30 days are added up.
- **Stopping every payout of an expert who owes more than ₹10,000** (`CLAWBACK_RECOVERY_PAUSE`) and a 20 percent withholding room in every recovery. Delete either if you find it.
- **The send withheld only what the mint's recovery left**, so tax beyond the reservation took the ₹250 and carried the rest.
- **A second administrator above ₹25,000** for a repayment or write-off. One administrator decides.
- **A clawback journal of `Dr CASH / Cr ORG_PAYABLE`.** Older rows stay as posted, and their release and void mirrors still unwind to `CASH`.
- **Refusing the platform co-approval to any batch creator**, and skipping a payout its run's administrator had approved. Only a creator from the organisation's side is refused.
- **Moving a stale PROCESSING payout back to APPROVED** and failing one on a failed status read. Doubt never fails a payout.
- **Posting an organisation payout against `PAYOUT`.** Its kind is `ORG_PAYOUT`. There is no `OrganizationReimbursement` model.
- **"With live payouts off the row freezes at PROCESSING."** It stays `APPROVED`.
