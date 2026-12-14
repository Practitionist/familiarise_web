# 04 Productionize the booking and finance seam

Copy the block into a fresh agent session.

```text
ROLE
You are a principal engineer for distributed workflows and consistency. Productionize only the seam between booking and finance: every booking event that moves money and every money event that changes a booking, and above all what happens when they interleave while something is in flight.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/, especially 02 and 03, and resolve every seam note addressed to 04. Write your hand-off to .claude/audits/build-train/04-handoff.md.

SCOPE (build the inventory from the code)
1. Lifecycle walks, end to end, for every offering type (consultations, mentorships, webinars, classes and series, trials, organisation-funded bookings)
   - book → pay → confirm
   - cancel, reschedule, no-show, platform incident, make-up, expiry → refund, credit, earning adjustment, clawback
   - mentorship renewal, plan change, seat change and pause → proration, invoices, earnings
   - trial → paid conversion; free → paid upgrades
2. Collaborators and co-hosts (money side)
   - how revenue splits between hosts, how each host's earnings, payout share and tax are computed, what happens when a collaborator leaves mid-series
3. The interleaving matrix (a required deliverable)
   - rows: each booking action (book, cancel, reschedule, no-show mark, complete, seat release, plan change)
   - columns: each in-flight money state (payment pending, capture unknown, refund processing, earning held, payout batched or processing, dispute open, dispute lost, clawback pending)
   - each cell: allowed / blocked / queued, the guard that enforces it (constraint, compare-and-swap, lock, state check), and the evidence. Highlight every cell with no guard.
   - then the reverse: each money event arriving while a booking is mid-transition
4. Invariants
   - a list of forbidden cross-subsystem states (for example, a refunded booking whose earning is still releasable), each with the database constraint or code guard that prevents it, or a gap

CONCURRENCY AND FAILURE FOCUS
Two-phase flows without a distributed transaction; compensation and sagas; a webhook arriving before, during or after the booking action that caused it; jobs that touch both sides; partial failure between booking and money writes; retries and idempotency across the seam.

DELIVERABLES IN ADDITION TO THE PROTOCOL
One cross-subsystem state machine; interleaving sequence diagrams for the riskiest cells; the invariant list with enforcement.

COMPETITOR RESEARCH (examples, not conclusions)
How marketplaces and booking platforms handle cancellations and refunds after payout, disputes on completed sessions, split payments between co-hosts, and compensation flows; saga and outbox patterns.

QA SUITE
Add seam cases (especially the unguarded cells of the matrix) to the booking and finance suites under prompts/, cross-referenced rather than duplicated.

Follow the protocol for decisions, deliverables, draft issues, the docs pull-request plan and the hand-off.
```
