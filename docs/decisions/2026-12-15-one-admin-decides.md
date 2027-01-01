# ADR: One admin decides: no second-admin proposals, no own-remedy rule, no payout maker-checker, a daily large-action digest, and an appeal can be decided by logged self-review

- **Status**: Accepted by the owner on 4 November 2026 (second-admin proposals, the own-remedy rule, the payout maker-checker, the fee-schedule wait, the STAFF caps and the large-action digest), on 15 December 2026 (appeal self-review) and on 17 December 2026 (the starter of an organisation batch co-approves it).
- **Date**: 2026-12-15
- **Author**: Platform engineering
- **Related**: `docs/finance/70-operations/02-admin-money-doors.md` ("One admin decides", "Large-action digest"), `docs/finance/40-payouts/03-expert-payouts.md`, `docs/finance/40-payouts/05-org-payouts-and-clawbacks.md`, `docs/support/05-money-remedies.md`, `docs/support/03-decisions-appeals-and-supersede.md` ("Self-review"), `docs/start-here/05-support-system-design.md`

## Context

The team is one ADMIN, the owner, and a few STAFF, with escalation from STAFF to ADMIN. Three controls assumed two or more admins:

- **Second-admin proposals.** Fifteen money doors (refund issue and the legacy refund door, the support refund approval, parked-capture refund to source, wallet adjustment and refund-remaining, credit-limit change, organisation invoice issue, void and bank-transfer receipt, overage settle-to-org, organisation payout co-approval, dispute deduction, expert debt repayment and write-off) held a request above ₹25,000 as an `OpsActionProposal` for a different ADMIN while two or more non-banned ADMIN rows existed. A demo, seed or old admin row switched it on, and the owner then waited 24 hours for an approver who did not exist.
- **Own remedy.** With two or more ADMIN rows, the admin who recommended a support remedy could not approve it.
- **Payout maker-checker.** With two or more ADMIN rows, the admin who created a consultant payout could not approve it, the admin who approved a payout on either rail could not disburse it from a run they started (the run skipped it), and the admin who created a parked payout could not resolve it. With one ADMIN row the self-approval passed and wrote a `PAYOUT_SOLO_ADMIN_SELF_APPROVAL` warning event, which became noise.
- **Fee-schedule self-approval wait.** A fee schedule needed a different admin, or its author waited 24 hours as the sole admin; the database check `platform_fee_schedule_valid` held the same 24-hour floor.
- **Independent appeal review.** The operator who made a decision, or took a moderation action, could take no action and no status change on its appeal. With one admin, such an appeal could never be decided or closed, and its SLA breach alerts went to that same person.

## Decision

1. **No second-admin proposals.** Every money door runs on the acting operator's call, with step-up, the typed confirm at ₹10,000 and above, and the `OpsActionLog` row with its reason. `secondApprover`, `requiresSecondApprover`, `SECOND_APPROVAL_THRESHOLD_PAISE`, the proposal routes and the Approvals tab are deleted. The two refund doors keep the pricing step they had (`price` on `withOpsAction`), so a run sends no more than was priced; the support refund door keeps its refusals before any audit row as a `precheck`.
2. **No own-remedy rule.** STAFF recommend; an ADMIN may recommend and execute their own recommendation. The STAFF caps and the escalation to ADMIN above them are unchanged.
3. **Appeal self-review.** The operator who made the appealed decision or moderation action may work and decide the appeal. A decision from them needs a self-review reason (20 to 2,000 characters); it is stored as an `OpsActionLog` row (`support.appeal.self-review`) on the decision, in the decision's transaction, and the appellant's notice says the same officer reviewed it and names the outside routes (the National Consumer Helpline and the consumer commissions, and the Grievance Appellate Committee). A different operator decides with no reason, as before. An appeal ends only with its decision: a status move cannot resolve or close it while it is undecided, whoever asks, and a decision's retry replays only with the reason it was recorded with.
4. **No payout maker-checker.** The admin who created a consultant payout approves it; a disbursement run sends every approved payout whoever approved it, and takes no actor (`processApprovedPayouts`, `processPendingOrgPayouts`, `runProcessPayouts`); the admin who created a parked payout resolves it. The approval keeps its compare-and-set on `PENDING`, its step-up, the typed confirm at ₹10,000 and one ops-log row (`payout.approve`). `lib/payments/payouts/maker-checker.ts`, `assertParkedPayoutResolver`, the warning event and the `PAYOUT_MAKER_CHECKER_REQUIRED` switch are deleted. Amounts, rails, statuses and the RazorpayX calls are unchanged.
5. **Fee schedules at once.** Any admin, the author included, approves a proposed schedule at once after typing APPROVE in the confirm. `feeScheduleApprovalRefusal` and `SELF_APPROVAL_WAIT_MS` are deleted, and migration `20261217120000_fee_schedule_self_approval_at_once` replaces `platform_fee_schedule_valid` with the same check less the 24-hour floor (validated in the next folder).
6. **The starter of an organisation batch co-approves it.** `approveOrgPayout` refuses the organisation's approver and a creator who holds an `OrgMembership` row in that organisation, not the admin who started the batch from the back office.
7. **STAFF caps.** A STAFF member refunds at most ₹5,000 per payment and ₹30,000 over a rolling 24 hours (`lib/support/staff-refund-limits.ts`); above either, an ADMIN sends it.
8. **A daily large-action digest.** `large-action-digest`, a registry job at 02:35 UTC (08:05 IST), emails every non-banned ADMIN the previous IST day's money actions of ₹10,000 or more and refunds above ₹5,000, read from `OpsActionLog` (`lib/backoffice/large-action-digest.ts`). Nothing is sent on a day with none, and the `EmailOutbox` row each admin's digest leaves makes a re-run for the same day send nothing.
9. **One ADMIN in every seed.** The seed creates one ADMIN in every mode; the operators it used to make admins are STAFF.
10. **The schema stays.** `OpsActionProposal` and its one-open-row sidecar index stay, marked deprecated, until the next schema reset drops them: the schema is changed only additively between resets.
11. **No proposal is left waiting.** This build has no route that approves, rejects or runs a stored proposal. Before it ships to a database, run `SELECT status, count(*) FROM "OpsActionProposal" GROUP BY status` there; if any row is `PROPOSED`, approve or reject it on the build still serving, and reissue a rejected action through its door once this build is live. A `PROPOSED` row found after the deploy moved no money: its action is reissued through the door.

One exception: a deletion opened [with a video call alone](../compliance/08-requests-from-locked-out-people.md#when-there-is-nothing-to-name) needs a second person.

## Deferred alternative

A multi-admin model (owner and admin bundles, policy-based dual control, break-glass) is the alternative, tracked in issue #2573 ("multi-admin design"). Revisit it when a second person holds the ADMIN role for day-to-day work, when operations staff reach three or more, or when a single money action above the typed-confirm line becomes routine rather than rare.

## Consequences

- No code path behaves differently because of how many ADMIN rows exist; `countActiveAdmins` is deleted. A dispute names its owner whatever the number of ADMIN rows.
- A payout's creator, approver and disburser may be one person; the ops log names each step's operator, and the daily digest lists every approval of ₹10,000 or more.
- The audit trail replaces the second pair of eyes: every money action has its ops-log row and reason, and a self-reviewed appeal is marked on its decision.
- The appellant of a self-reviewed appeal is told so, with routes outside the platform; that copy is information only and waits for counsel's confirmation.
- An organisation's own approver is still never the platform's approver on an organisation payout, and neither is a creator from the organisation's side: that rule separates two parties, not two of our admins. The admin who started a batch from the back office co-approves it.
- Organisation payouts above ₹50,000, counting approved payouts not paid yet and those paid in the last 30 days, still need the platform's approval, from one ADMIN.
