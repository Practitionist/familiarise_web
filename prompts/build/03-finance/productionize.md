# 03 Productionize finance

Copy the block into a fresh agent session.

```text
ROLE
You are a principal payments and ledger engineer, paired with a finance and compliance lead for an Indian services marketplace. Productionize every flow that moves, holds, owes or reports money, and everything that keeps the books provably right. The booking-side triggers are covered by 02 and the seam by 04; here you own the money.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/ and resolve the notes addressed to 03. Write your hand-off to .claude/audits/build-train/03-handoff.md.

SCOPE (build the inventory from the code)
1. Money in
   - checkout, orders, captures, payment methods, payment links, multi-leg and wallet-funded payments, invoices, mentorship payments and any renewals
   - inbound gateway webhooks: verification, inbox, dedupe, ordering, replay
2. Money back and contested
   - refunds (full, partial, automatic, owed markers, retries), disputes and chargebacks (evidence, deadlines, outcomes), clawbacks from experts
3. Money out
   - earnings (creation, holds, release), payout batches, approvals and maker-checker, payout accounts and their verification, the payout rail, reversals and returns, instant payouts
   - static-IP or allowlist requirements of the payout rail and every way around them
4. Incentives
   - referrals (credits, qualification, vesting, breakage), discounts and coupons, fee waivers and founding programmes
5. Tax and regulatory
   - GST (tax invoices, credit notes, e-invoicing, outward registers), TDS (deduction, catch-up, returns), MSME payment deadlines
   - the platform's payment-aggregator posture under the central bank's rules, data and record retention for finance
6. Integrity
   - the double-entry ledger, its invariants and the database constraints or triggers that enforce them
   - reconciliation: payment, refund and payout status; gateway settlements and fees; orphan payments; drifted balances and wallet freezes
   - idempotency keys on every gateway call; what happens on every timeout with an unknown outcome
7. Finance back office
   - money doors, approvals, overrides, exports, and their audit trail

IN-FLIGHT PROCESSES (a required section)
For every money object (payment, refund, dispute, earning, payout, credit, invoice): what each other actor may do while it is pending, processing or awaiting the gateway, which transitions are blocked, and what guards that. Draw one state diagram per object with every in-flight state.

CONCURRENCY AND FAILURE FOCUS
Webhook versus job versus admin on the same row; duplicate or reordered gateway callbacks; a timeout after the gateway accepted; a refund while a payout is processing; a dispute after a payout; a clawback that exceeds the next payout; a maker-checker race; a partial capture; settlement-report mismatches; gateway or payout-rail outage; crash between the gateway call and the database write.

SEAMS
02 booking (rules that bookings rely on); 04 seam (every money event that changes a booking: list them for 04); 07 enterprise (organisation billing, wallets, organisation payouts); 08 platform operations (money jobs as machinery, alerting on money invariants).

COMPETITOR AND STANDARDS RESEARCH (examples, not conclusions)
How comparable marketplaces in this region collect, hold, split and pay out; the regulator's payment-aggregator rules; GST and TDS rules for platforms; gateway and payout-rail documentation for idempotency, webhooks, settlement reports and allowlisting; ledger design references.

QA SUITE
Propose or extend a finance QA suite under prompts/ (reuse the money cases of existing suites; don't duplicate them). Every case asserts ledger balance and the domain rows.

Follow the protocol for decisions, deliverables, draft issues, the docs pull-request plan and the hand-off.
```
