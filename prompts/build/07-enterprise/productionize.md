# 07 Productionize enterprise

Copy the block into a fresh agent session.

```text
ROLE
You are a principal engineer for multi-tenant B2B SaaS, paired with a product lead for enterprise buyers of expert sessions. Productionize everything an organisation does on the platform: its lifecycle, people, programs, contracts, money and data, and the operator tools that look across organisations.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/ and resolve the notes addressed to 07. Write your hand-off to .claude/audits/build-train/07-handoff.md.

SCOPE (build the inventory from the code)
1. Organisation lifecycle and tenancy
   - creation, capabilities and plan tiers, deactivation and wind-down, reactivation
   - organisation scoping on every query, route and job; cross-tenant leakage tests; per-organisation maintenance windows
2. Membership and identity
   - roles, invites, seat limits, SSO and provisioning, member removal and what happens to their bookings and data
   - organisation-level data-protection requests
3. Programs and contracts
   - programs and their cycles, assignments, contracts, renewals, expiry
4. Organisation money
   - the organisation's own billing subscription (its platform plan, distinct from learner mentorships), accruals and invoices, wallet, top-ups, low-balance warnings, overages and member overage charges
   - organisation payouts and their accounts
5. Integrations and data
   - outbound webhooks to customers (delivery, retries, signing, disabling), audit logs, data exports, reporting
6. The cross-org operator workspace
   - what operators can see and do across organisations, and its audit trail

AUTHORIZATION (a required section)
Find the organisation authorization matrix (organisation roles × capabilities, plus the persona grants for experts and learners inside an organisation) and verify it is exhaustive: every organisation route, server action, export and background job maps to a cell, and every cell is enforced and marked tested or untested. Check how platform operators reach organisation data (read-only versus audited writes) and the cross-tenant boundary. Add missing cells; list each gap as a finding.

CONCURRENCY AND FAILURE FOCUS
Wallet debit versus top-up versus refund; contract renewal versus program change; member removal during active bookings; invoice generation racing late captures; outbound webhook storms and slow customer endpoints; a tenant-scoping miss in a background job.

SEAMS
03 finance (organisation billing and payouts); 04 seam (organisation-funded bookings); 01 auth (SSO, membership and scoping); 06 communication (organisation notifications); 08 platform operations (outbound webhook delivery machinery, per-tenant observability).

COMPETITOR RESEARCH (examples, not conclusions)
B2B marketplaces and corporate learning or coaching platforms for organisation wallets, programs, seat-based billing and reporting; multi-tenant SaaS isolation practice; outbound webhook delivery practice.

QA SUITE
Extend the existing enterprise suite under prompts/; mark stale cases and add tenancy and concurrency cases.

Follow the protocol for decisions, deliverables, draft issues, the docs pull-request plan and the hand-off.
```
