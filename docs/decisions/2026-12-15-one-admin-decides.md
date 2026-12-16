# ADR: One admin decides: no second-admin proposals, no own-remedy rule, and an appeal can be decided by logged self-review

- **Status**: Accepted by the owner on 4 November 2026 (second-admin proposals and the own-remedy rule) and on 15 December 2026 (appeal self-review).
- **Date**: 2026-12-15
- **Author**: Platform engineering
- **Related**: `docs/finance/70-operations/02-admin-money-doors.md` ("One admin decides"), `docs/support/05-money-remedies.md`, `docs/support/03-decisions-appeals-and-supersede.md` ("Self-review"), `docs/start-here/05-support-system-design.md`

## Context

The team is one ADMIN, the owner, and a few STAFF, with escalation from STAFF to ADMIN. Three controls assumed two or more admins:

- **Second-admin proposals.** Fifteen money doors (refund issue and the legacy refund door, the support refund approval, parked-capture refund to source, wallet adjustment and refund-remaining, credit-limit change, organisation invoice issue, void and bank-transfer receipt, overage settle-to-org, organisation payout co-approval, dispute deduction, expert debt repayment and write-off) held a request above ₹25,000 as an `OpsActionProposal` for a different ADMIN while two or more non-banned ADMIN rows existed. A demo, seed or old admin row switched it on, and the owner then waited 24 hours for an approver who did not exist.
- **Own remedy.** With two or more ADMIN rows, the admin who recommended a support remedy could not approve it.
- **Independent appeal review.** The operator who made a decision, or took a moderation action, could take no action and no status change on its appeal. With one admin, such an appeal could never be decided or closed, and its SLA breach alerts went to that same person.

## Decision

1. **No second-admin proposals.** Every money door runs on the acting operator's call, with step-up, the typed confirm at ₹10,000 and above, and the `OpsActionLog` row with its reason. `secondApprover`, `requiresSecondApprover`, `SECOND_APPROVAL_THRESHOLD_PAISE`, the proposal routes and the Approvals tab are deleted. The two refund doors keep the pricing step they had (`price` on `withOpsAction`), so a run sends no more than was priced; the support refund door keeps its refusals before any audit row as a `precheck`.
2. **No own-remedy rule.** STAFF recommend; an ADMIN may recommend and execute their own recommendation. The STAFF caps and the escalation to ADMIN above them are unchanged.
3. **Appeal self-review.** The operator who made the appealed decision or moderation action may work and decide the appeal. A decision from them needs a self-review reason (20 to 2,000 characters); it is stored as an `OpsActionLog` row (`support.appeal.self-review`) on the decision, in the decision's transaction, and the appellant's notice says the same officer reviewed it and names the outside routes (the National Consumer Helpline and the consumer commissions, and the Grievance Appellate Committee). A different operator decides with no reason, as before. An appeal ends only with its decision: a status move cannot resolve or close it while it is undecided, whoever asks, and a decision's retry replays only with the reason it was recorded with.
4. **The schema stays.** `OpsActionProposal` and its one-open-row sidecar index stay, marked deprecated, until the next schema reset drops them: the schema is changed only additively between resets.
5. **No proposal is left waiting.** This build has no route that approves, rejects or runs a stored proposal. Before it ships to a database, run `SELECT status, count(*) FROM "OpsActionProposal" GROUP BY status` there; if any row is `PROPOSED`, approve or reject it on the build still serving, and reissue a rejected action through its door once this build is live. A `PROPOSED` row found after the deploy moved no money: its action is reissued through the door.

## Deferred alternative

A multi-admin model (owner and admin bundles, policy-based dual control, break-glass) is the alternative, tracked in issue #2573 ("multi-admin design"). Revisit it when a second person holds the ADMIN role for day-to-day work, when operations staff reach three or more, or when a single money action above the typed-confirm line becomes routine rather than rare.

## Consequences

- No code path behaves differently because of how many ADMIN rows exist, except the payout maker-checker and the fee-schedule self-approval wait, which have their own decisions, and the dispute owner and fee-schedule wording that follow them (`countActiveAdmins` in `lib/backoffice/active-admins.ts`).
- The audit trail replaces the second pair of eyes: every money action has its ops-log row and reason, and a self-reviewed appeal is marked on its decision.
- The appellant of a self-reviewed appeal is told so, with routes outside the platform; that copy is information only and waits for counsel's confirmation.
- An organisation's own approver is still never the platform's approver on an organisation payout: that rule separates two parties, not two of our admins, and is unchanged.
