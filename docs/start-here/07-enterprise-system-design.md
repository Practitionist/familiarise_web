---
title: Enterprise system design
type: explanation
band: start-here
audience: sde1
status: live
last-reviewed: 2026-12-24
---

# Enterprise system design

An organisation on Familiarise can buy sessions for its people (it **sponsors**), supply experts who earn through it (it **hosts**), or both. The enterprise layer adds membership, commercial terms, spending limits, billing and governance to the ordinary booking and money machinery. An organisation booking is still an ordinary booking and an ordinary `Payment`, with no second payment engine and no second set of books.

This page is the map. It gives the words, the shape, the rules that hold across every part and the limits, and it names the page that owns each detail. It describes the code, not any deployment's configuration.

## 1. The parts

Look for what crosses each boundary. The four boxes in the middle are duties of one Next.js application over one Postgres database, not separate services.

```mermaid
flowchart LR
  accTitle: Enterprise layer parts
  accDescr: Members, organisation operators and platform staff use one application whose four parts are identity and control, booking and delivery, money, and evidence and recovery. The application signs members in through an organisation's identity provider, takes and pays money through Razorpay, runs calls on Stream and sends messages and webhooks. A ticker drives unfinished work.
  Members["Members and experts"]
  Ops["Organisation operators<br/>and platform staff"]
  IdP["Organisation's<br/>identity provider"]
  Identity["Identity and control"]
  Booking["Booking and delivery"]
  Money["Money and obligations"]
  Evidence["Evidence and recovery"]
  DB[("Postgres")]
  Rzp["Razorpay, RazorpayX"]
  Stream["Stream"]
  Out["Email, Novu,<br/>customer webhooks"]
  Ticker["Netlify ticker"]
  Members --> Booking
  Ops --> Identity
  IdP -->|"OIDC sign-in"| Identity
  Identity -->|"may this person act"| Booking
  Booking --> Money
  Booking --> Stream
  Money <-->|"orders, payouts, webhooks"| Rzp
  Money --> DB
  Ticker -->|"cleanup routes"| Evidence
  Evidence --> Out
  Evidence --> DB
```

| Part                  | Owns                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------- |
| Identity and control  | Organisation, membership, invitations, domains, SSO, permissions, contracts, programs  |
| Booking and delivery  | The shared booking engine, plus organisation attribution and allowance metering        |
| Money and obligations | `Payment` and its legs, the journal, invoices, purchase orders, earnings, payouts, TDS |
| Evidence and recovery | Audit log, system events, exports, erasure, outboxes and the scheduled jobs            |

A program allowance never makes a busy expert available, and a free slot never implies a funded entitlement. Both checks have to pass.

## 2. Where each part is explained

| Question                                     | Read                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Models, one booking end to end               | [Overview](../enterprise/00-foundations/01-overview.md)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Sponsor, host and hybrid                     | [Organisation types](../enterprise/00-foundations/02-organization-types.md)                                                                                                                                                                                                                                                                                                                                                                                                       |
| Funding sources, programs, combinations      | [Funding and programs](../enterprise/00-foundations/03-funding-and-programs.md)                                                                                                                                                                                                                                                                                                                                                                                                   |
| Who may do what, roles, personas             | [Roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md)                                                                                                                                                                                                                                                                                                                                                                                                 |
| Creation, verification, suspension, deletion | [Organisation lifecycle](../enterprise/00-foundations/05-organization-lifecycle.md), [scheduling glossary](../enterprise/00-foundations/06-scheduling-glossary.md)                                                                                                                                                                                                                                                                                                                |
| Domains, SSO, just-in-time joining, sessions | [SSO](../enterprise/20-iam-and-security/01-sso-and-authentication.md), [JIT](../enterprise/20-iam-and-security/02-jit-and-session-refresh.md)                                                                                                                                                                                                                                                                                                                                     |
| Rate limits, response headers                | [Rate limiting](../enterprise/20-iam-and-security/03-rate-limiting.md), [security headers](../enterprise/20-iam-and-security/04-security-headers.md)                                                                                                                                                                                                                                                                                                                              |
| Races and repeated requests                  | [Concurrency and idempotency](../enterprise/30-programs-and-lifecycle/01-concurrency-and-idempotency.md)                                                                                                                                                                                                                                                                                                                                                                          |
| Metering, overage states, reversal           | [Programs](../enterprise/30-programs-and-lifecycle/02-programs.md)                                                                                                                                                                                                                                                                                                                                                                                                                |
| Experts joining and leaving a host           | [Expert lifecycle](../enterprise/30-programs-and-lifecycle/03-expert-lifecycle.md)                                                                                                                                                                                                                                                                                                                                                                                                |
| Contracts, supersession, cycle rollover      | [Contracts](../enterprise/30-programs-and-lifecycle/07-contract-lifecycle.md), [cycle engine](../enterprise/30-programs-and-lifecycle/08-cycle-engine-and-rollover.md)                                                                                                                                                                                                                                                                                                            |
| Dashboards, public pages, feature flags      | [Dashboards](../enterprise/30-programs-and-lifecycle/04-dashboard-pages.md), [public pages](../enterprise/30-programs-and-lifecycle/05-public-pages-and-discovery.md), [flags](../enterprise/30-programs-and-lifecycle/06-feature-flags-and-rollout.md)                                                                                                                                                                                                                           |
| Privacy, tax and retention duties, erasure   | [Compliance](../enterprise/40-compliance-and-data/01-compliance-dpdp-gst-tds-msme.md), [deletion](../enterprise/40-compliance-and-data/02-deletion-policy.md)                                                                                                                                                                                                                                                                                                                     |
| Exports, outbound webhooks, preferences      | [Data export](../enterprise/40-compliance-and-data/03-data-export.md), [webhooks](../enterprise/40-compliance-and-data/04-outbound-webhooks.md), [workspace preferences](../enterprise/40-compliance-and-data/05-workspace-preferences.md)                                                                                                                                                                                                                                        |
| Vendors, payment-aggregator posture          | [Integrations](../enterprise/40-compliance-and-data/06-cross-cutting-integrations.md), [RBI posture](../enterprise/40-compliance-and-data/07-rbi-payment-aggregator-posture.md)                                                                                                                                                                                                                                                                                                   |
| API routes, runbooks, monitoring, events     | [API](../enterprise/50-operations/01-api-reference.md), [runbooks](../enterprise/50-operations/02-runbooks.md), [monitoring](../enterprise/50-operations/03-monitoring.md), [system events](../enterprise/50-operations/04-system-events.md)                                                                                                                                                                                                                                      |
| Going live, secrets, capacity, load tests    | [Payouts](../enterprise/50-operations/05-live-payout-go-live-runbook.md), [chaos](../enterprise/50-operations/06-chaos-test-runbook.md), [secrets](../enterprise/50-operations/07-required-secrets.md), [capacity](../enterprise/50-operations/08-capacity-ladder.md), [load gate](../enterprise/50-operations/09-load-gate-runbook.md), [load plan](../enterprise/50-operations/11-load-test-plan.md), [Novu console](../enterprise/50-operations/10-novu-console-conditions.md) |
| Worked scenarios                             | [Scenarios](../enterprise/60-scenarios-and-verdicts/01-scenarios-and-examples.md)                                                                                                                                                                                                                                                                                                                                                                                                 |
| Funding rails, wallet, rate cards, invoices  | [Rails](../finance/50-b2b/01-funding-rails-and-permutations.md), [wallet](../finance/50-b2b/02-wallet-and-top-ups.md), [rate cards and overage](../finance/50-b2b/03-rate-cards-and-overage.md), [invoices](../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md), [examples](../finance/50-b2b/05-worked-examples.md)                                                                                                                                                    |

## 3. Words that must not be mixed up

Each of these answers a different question, and none can stand in for another.

| Word            | Question                                 | Values and home                                                                                                     |
| --------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Capability      | May the organisation buy, or supply?     | `Organization.canSponsor`, `canHost`. Both true is a hybrid                                                         |
| Taxonomy        | What sort of body is it?                 | `Organization.kind` and `OrgBrandingProfile.directoryType`. Descriptive only, no authority                          |
| Funding source  | Where does the money come from?          | `BillingAccount.fundingSource`: `PERSONAL`, `WALLET`, `INVOICE`, `LICENSE`                                          |
| Program type    | What meters the allowance?               | `LICENSED_SEAT` counts engagements (one per scheduled session), `CREDIT_POOL` counts rupees (1 credit is 100 paise) |
| Membership role | What may this person do in this org?     | `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `SUPPORT`, `MEMBER`                                              |
| Persona         | Does this membership learn or deliver?   | `LEARNER` or `EXPERT`. A `MEMBER` must have one                                                                     |
| Platform role   | What may this account do on Familiarise? | `User.role`: `USER`, `ORG_OPERATOR`, `STAFF`, `ADMIN`                                                               |

A booking also carries three organisation identifiers that must never collapse.

| Identifier                   | Meaning                                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| The actor's `OrgMembership`  | Which organisation authorises this person to do this now                                                              |
| `Payment.organizationId`     | The buyer or sponsor. A tag alone does not prove the organisation paid: on `PERSONAL` funding the learner's card pays |
| `Payment.hostOrganizationId` | The supply side that earns from the delivery                                                                          |

"Three axes", "five axes" and "seven axes" are views of one model, so name the view you mean.

| View | Inputs                                                                                    | Use                                |
| ---- | ----------------------------------------------------------------------------------------- | ---------------------------------- |
| 3    | Capability, funding source, program type                                                  | Which shapes the program API takes |
| 5    | The three, plus overage behaviour and payout recipient                                    | Comparing end-to-end scenarios     |
| 7    | Capability, funding, program type, overage behaviour, surcharge, covered plan types, caps | Describing a commercial setup      |

The `RECOMMENDED`, `ADVANCED` and `DISCOURAGED` tiers are advice to the person configuring a program. They are not authorisation.

## 4. Data and organisation lifecycle

The model is one person with a separate membership per organisation, and one commercial chain from the organisation down to a member's allowance.

```mermaid
erDiagram
  accTitle: Enterprise data model
  accDescr: An organisation has memberships, one billing account and contracts. A contract holds programs, a program is assigned to memberships for a period, and a payment meters an assignment and names a buyer and a host organisation.
  Organization ||--o{ OrgMembership : has
  Organization ||--o| BillingAccount : "funds through"
  Organization ||--o{ Contract : signs
  BillingAccount ||--o{ Contract : finances
  Contract ||--o{ Program : defines
  Program ||--o{ ProgramAssignment : grants
  OrgMembership ||--o{ ProgramAssignment : holds
  ProgramAssignment ||--o{ BookingUtilization : meters
  Payment ||--o| BookingUtilization : records
  Organization ||--o{ Payment : "buys or hosts"
```

A contract starts `DRAFT`, becomes `ACTIVE`, and ends `EXPIRED` or `TERMINATED`. A change to committed terms creates a successor contract instead of editing the old one. A program's money settings freeze at first use, and an assignment covers one period and is rolled or closed when it ends.

The organisation's own status moves only through `transitionOrganization()`, which refuses a move from any other state.

```mermaid
stateDiagram-v2
  accTitle: Organisation status
  accDescr: A new organisation waits for verification. A platform admin verifies, rejects, suspends, reactivates or deactivates it. Deactivated is final.
  [*] --> PENDING_VERIFICATION : created
  PENDING_VERIFICATION --> PENDING_VERIFICATION : rejected, then resubmitted
  PENDING_VERIFICATION --> ACTIVE : admin verifies
  PENDING_VERIFICATION --> DEACTIVATED : deactivate
  ACTIVE --> SUSPENDED : admin suspends
  SUSPENDED --> ACTIVE : admin reactivates
  ACTIVE --> DEACTIVATED : deactivate
  SUSPENDED --> DEACTIVATED : deactivate
  DEACTIVATED --> [*]
```

- **Creation is one transaction.** It writes the organisation, its tax record, a billing account only if it sponsors, the creator's `OWNER` membership, the operator's workspace profile and the first audit row.
- **Waiting for verification is not read-only.** Invitations run up to five members until a domain is verified, whatever the status, and SSO joins up to five while the organisation is pending (`UNVERIFIED_ORG_SEAT_CAP`), domains can be claimed, and tax and branding can be fixed. Invoice bookings need a verified domain and stay under a ₹50,000.00 (5,000,000 paise) starter limit, and their earnings are parked until the organisation is verified or pays.
- **Suspension** stops new invitations and sponsored bookings. Sessions already booked stay until someone cancels them.
- **Deactivation** is final. Deleting an organisation with live obligations is refused, one with financial history or digital products is soft-deleted, and only an untouched shell is removed.

## 5. One cross-organisation booking

Priya Anderson, a learner at Wipro (sponsor, `INVOICE` funding, a licensed-seat program of 12 engagements a year), books a one-hour consultation with Aarav Anderson, an expert in LearnPro Academy (host, rate card 10 % platform, 10 % organisation, 80 % expert). The session is Monday 26 October 2026, 10:00 to 11:00 IST. The example assumes it is listed at ₹1,000.00 (100,000 paise), the platform is GST-registered and `ENABLE_HOST_ORGS` is on.

Wipro buys and LearnPro earns, so `Payment.organizationId` is Wipro and `Payment.hostOrganizationId` is LearnPro. The host comes from the plan's owner, or else from the expert's oldest active hosting membership. Look for where a booking can be refused.

```mermaid
sequenceDiagram
  accTitle: A sponsored booking
  accDescr: Checkout checks the organisation, membership, consent, assignment and credit before locking, checks again under the lock, then writes the booking, the funding leg, the meter, any overage, the earnings and the journal in one transaction. A cap or ceiling refusal rolls all of it back.
  actor L as Priya
  participant C as Checkout
  participant DB as One transaction
  L->>C: Book, naming Wipro
  C->>C: Org, member, consent, assignment, credit
  alt a gate fails
    C-->>L: Refusal code, nothing written
  else gates pass
    C->>C: Lock, then check again
    C->>DB: Payment SUCCEEDED, one funding leg
    DB->>DB: Meter the assignment
    alt over the cap with BLOCK
      DB-->>L: 402 PROGRAM_SESSION_CAP_REACHED, rolled back
    else over the cap, past the overage ceiling
      DB-->>L: 402 PROGRAM_CAP_EXHAUSTED, rolled back
    else within the cap, or overage accepted
      DB->>DB: Overage record, earnings, journal
      DB-->>L: Commit, booking confirmed
    end
  end
```

The gate codes are `ORG_NOT_OPERATIONAL`, `DOMAIN_VERIFICATION_REQUIRED` (invoice funding), `ORG_MEMBERSHIP_REQUIRED`, `CONSENT_REQUIRED`, `PROGRAM_ASSIGNMENT_INACTIVE`, `EXPERT_NOT_ON_PANEL` (a program's approved list), `ORG_CREDIT_LIMIT_REACHED` and, only while dunning suspension is switched on, `BILLING_SUSPENDED_DUNNING`. A missing assignment never falls back to charging the learner's card. A short wallet rolls the whole booking back with `WALLET_INSUFFICIENT_FUNDS`, and organisation funding is refused with `GST_REGISTRATION_REQUIRED` while the platform has no GSTIN.

Priya's booking is her first of twelve, so it is within the cap. The journal depends on the funding source.

| Funding source    | Debit                                                   | Credit                                                                                                            |
| ----------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `INVOICE` (Wipro) | `ORG_RECEIVABLE` (Wipro) ₹1,180.00 (118,000 paise)      | `PLATFORM_FEE` ₹100.00, `ORG_PAYABLE` (LearnPro) ₹100.00, `EXPERT_PAYABLE` (Aarav) ₹800.00, `GST_PAYABLE` ₹180.00 |
| `WALLET`          | `WALLET` ₹1,180.00, taken at booking                    | The same four lines                                                                                               |
| `PERSONAL`        | `GATEWAY_CLEARING` ₹1,180.00, at capture                | The same four lines                                                                                               |
| `LICENSE`         | `DISCOUNT` ₹1,000.00 (the contract already paid for it) | Fee ₹100.00, organisation ₹100.00, expert ₹800.00, and no GST because the licence invoice books it                |

The rupee credits are 10,000, 10,000, 80,000 and 18,000 paise. Organisation-funded bookings create no gateway order: the appointment, payment, meter, earnings and journal commit together or not at all.

Aarav's earnings and LearnPro's share start `PENDING` and become `READY` 48 hours after the session, on Wednesday 28 October at 11:00 IST or the next release run. On 1 November the monthly job puts Wipro's accrual on an invoice and stamps the payment so it cannot be billed twice. Paying the invoice clears the receivable. See [rails](../finance/50-b2b/01-funding-rails-and-permutations.md), [rate cards](../finance/50-b2b/03-rate-cards-and-overage.md) and [invoices](../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md).

When a booking goes past the cap, the program chooses `BLOCK`, `CHARGE_ORG` or `CHARGE_MEMBER`. A member charge is a second payment made later from the dashboard, not split tender, and the earnings on the booking are held until it is paid or given up. The amounts, the states and the refunds are in [programs](../enterprise/30-programs-and-lifecycle/02-programs.md) and [rate cards and overage](../finance/50-b2b/03-rate-cards-and-overage.md).

## 6. Rules that always hold

| Rule                                                                       | Enforced by                                                                              |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| One membership per person per organisation, with one role                  | unique `(userId, organizationId)` on `OrgMembership`                                     |
| A `MEMBER` has a persona, and the persona matches the linked profile       | checks `membership_member_has_persona`, `membership_persona_matches_profile`             |
| An organisation can sponsor, host or both, never neither                   | the create and update routes                                                             |
| A domain has one verified owner                                            | index `org_domain_claims_verified_domain_key`                                            |
| One pending invitation per organisation and e-mail                         | index `invitations_org_email_pending_key`                                                |
| One active contract per billing account                                    | index `contract_one_active_per_billing_account_idx`                                      |
| A member's active assignments on one program never overlap                 | constraint `program_assignment_no_active_overlap`                                        |
| Money terms that have been used are never rewritten                        | `Program.configLockedAt` and `lib/enterprise/config-lock.ts`                             |
| Two racing requests cannot both take the last `BLOCK` allowance            | conditional update in `recordBookingUtilization()`                                       |
| A wallet never goes below zero                                             | `walletDebit()` and check `billing_account_wallet_nonnegative`                           |
| Funding legs add up to the payment, outside referral and licence legs      | triggers `payment_legs_sum_to_amount`, `payment_amount_vs_legs`                          |
| Journals balance and are never edited                                      | triggers `ledger_txn_balanced`, `ledger_entry_immutable`, `ledger_transaction_immutable` |
| Usage and audit history are append-only; old audit rows may be pruned      | triggers `usage_ledger_entry_immutable`, `org_audit_log_append_only`                     |
| A status moves only from the state the writer expected                     | `lib/enterprise/transitions.ts`                                                          |
| A platform admin only reads inside an organisation; writes are back-office | `requireOrgAccess()` returns `ADMIN_READ_ONLY`                                           |
| Organisations see session metadata, never session content                  | [roles and permissions](../enterprise/00-foundations/04-roles-and-permissions.md)        |
| Inside a database transaction, every helper uses the transaction client    | root `AGENTS.md`                                                                         |

A menu that hides a page is not a permission check. Each API checks membership, the named permission and the organisation that owns the row. Permissions are named actions in `ORG_PERMISSIONS`, not a ranking: a billing admin reads invoices and payouts but cannot see the member roster.

## 7. What can go wrong, and what finishes it

A database commit cannot include a vendor call. So work that leaves the database is recorded as a row first, and a scheduled job reads the rows and completes what did not finish. Cadences are in [scheduled jobs](../finance/70-operations/01-scheduled-jobs.md).

| What is left                                            | Job                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------- |
| A member never pays their overage (7 and 14 days)       | `sweep-abandoned-overage-charges`, `timeout-member-overages`              |
| A collected member overage owed back after a refund     | `retry-auto-refunds`                                                      |
| Sponsored charges not yet invoiced                      | `settle-invoice-accruals`                                                 |
| A wallet top-up captured but not credited, or abandoned | `sweep-orphaned-topup-captures`, `abandoned-org-top-ups`                  |
| An invoice past due, or paid but not recorded           | `dunning`, `reconcile-org-invoice-payments`                               |
| A contract or allowance period ending                   | `auto-renew-contracts`, `expire-contracts`, `advance-program-cycles`      |
| A customer webhook, e-mail or notification not sent     | `drain-webhook-outbox`, `drain-email-outbox`, `drain-notification-outbox` |
| A vendor erasure or Stream revocation still owed        | `drain-vendor-revocations`                                                |
| An export request                                       | `process-data-exports`                                                    |
| A wallet cache or usage counter that drifts from rows   | `reconcile-ledgers`                                                       |

Ask of any new step which row survives a crash and which job resumes it. A vendor timeout does not prove the vendor refused, so a retry keeps the same operation identity. A Serializable transaction may run its callback again, so the callback must not send e-mail or move money.

## 8. Known limits

| Limit                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| On a `PERSONAL` sponsor the program gives access and metering only. Over the cap, checkout charges nothing extra, although a `BLOCK` cap still refuses. Lazy mentorship allocation does not repeat the sponsored-funding check, so it can still raise a surcharge-only charge for such a learner. |
| The overage ceiling is per assignment and cycle, not company-wide. With 100 assignments, a ₹2,000.00 ceiling allows ₹2,00,000.00 of overage in all.                                                                                                                                               |
| A credit pool is also per assignment. There is no shared company budget; a wallet balance or invoice credit limit is a separate organisation-level control.                                                                                                                                       |
| Settlement is INR only. `Organization.dataResidencyRegion` is a stored label and does not move any data.                                                                                                                                                                                          |
| There is no organisation hierarchy, no second role in one organisation and no SCIM. SSO is OIDC only, so removing someone at the identity provider can take up to 24 hours to end their session.                                                                                                  |
| Hosting is refused with `HOST_ORGS_GATED` while `ENABLE_HOST_ORGS` is off.                                                                                                                                                                                                                        |

## 9. Facts recorded only here

These are true in the code and have no other page yet. When the named page takes one, delete the row.

| Fact                                                                                                                                                                                                                                                             | Enforced by                                                                                            | Page that should own it                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Verifying a domain deletes every other organisation's unverified claim on it, so a pending claim that vanished was beaten, not lost.                                                                                                                             | `app/api/organizations/[orgId]/domain-claims/[domain]/verify/route.ts`                                 | [SSO](../enterprise/20-iam-and-security/01-sso-and-authentication.md)                    |
| A customer webhook must be HTTPS on port 443 to a public address. The address is resolved again and pinned at each send, redirects are not followed, and anything that cannot be resolved is refused.                                                            | `lib/enterprise/outbound-webhooks/ssrf-guard.ts`, `worker.ts`                                          | [Outbound webhooks](../enterprise/40-compliance-and-data/04-outbound-webhooks.md)        |
| Endpoint secrets are stored as plain strings, the previous one included. After 25 consecutive failures an endpoint is disabled, and the system event and audit row carry its URL, so keep tokens out of it.                                                      | `WebhookEndpoint`, `ENDPOINT_AUTO_DISABLE_FAILURES`                                                    | Outbound webhooks                                                                        |
| Sponsoring cannot be switched off with a wallet balance, an unpaid invoice or a live assignment. Hosting cannot be switched off with experts, payouts in flight or unsettled earnings.                                                                           | `app/api/organizations/[orgId]/route.ts` (`CANSPONSOR_WINDDOWN_REQUIRED`, `CANHOST_WINDDOWN_REQUIRED`) | [Organisation types](../enterprise/00-foundations/02-organization-types.md)              |
| The public contact form allows five requests an hour per address. A filled hidden field gets a success reply and nothing happens. Only `enterprise` and `team-training` make a sales `Lead`, saved before the e-mail, once per identical submission per UTC day. | `app/api/contact/route.ts`, unique `Lead.submissionKey`                                                | [Public pages](../enterprise/30-programs-and-lifecycle/05-public-pages-and-discovery.md) |
| A lead moves `NEW`, `CONTACTED`, `QUALIFIED`, then `CLOSED_WON` or `CLOSED_LOST`; it can be lost earlier, and closed is final. `CLOSED_WON` creates no organisation, contract or entitlement.                                                                    | `app/api/admin/leads/[leadId]/route.ts`, permission `leads.manage`                                     | Public pages                                                                             |
| Members and operators are warned once when a checkout booking takes an allowance past 80 %. It changes no cover, and mentorship sessions allocated later do not trigger it.                                                                                      | `recordCheckoutUtilization()`                                                                          | [Programs](../enterprise/30-programs-and-lifecycle/02-programs.md)                       |
| A partial refund returns engagements rounded up (at least one) and value rounded down. A credit pool can still return value after its engagements are all returned.                                                                                              | `reverseBookingUtilization()`                                                                          | Programs                                                                                 |
| The overage ceiling also counts the charges of a cancelled predecessor assignment with the same period start.                                                                                                                                                    | `recordOverageAtCheckout()`                                                                            | Programs                                                                                 |
| The consent gate matches user, purpose, withdrawal and expiry, not which organisation asked. `checkConsentBatch()` uses the global client, so never call it inside a transaction.                                                                                | `lib/compliance/dpdp.ts`                                                                               | [DPDP and privacy](../compliance/02-dpdp-and-privacy.md)                                 |

## Glossary

- **Sponsor, host, hybrid:** an organisation that pays for its members, that supplies experts, or both.
- **Program:** the part of a contract that says which bookings are covered and how they are metered.
- **Assignment:** one member's allowance under a program for one period.
- **Engagement:** one scheduled session, whatever its length.
- **Overage:** the part of a booking beyond the allowance.
- **Accrual:** an amount the organisation owes before it is invoiced or paid.
- **Persona:** whether a membership is a learner or an expert.
- **Compare-and-set:** an update that succeeds only if the row is still as expected.
- **Outbox:** a stored intention to call a vendor, which a job can retry.

## Where in code

- Identity: `lib/auth/org-permissions.ts`, `lib/auth-helpers.ts`, `lib/enterprise/membership-guards.ts`, `lib/sso/jit-membership.ts`
- Commercial: `lib/enterprise/reachable-paths.ts`, `config-lock.ts`, `cycle-engine.ts`, `lib/api/organizations/program-helpers.ts`
- Checkout: `lib/payments/checkout/org-funding.ts`, `revalidate.ts`, `commit/org-utilization.ts`, `lib/payments/billing/overage-settlement.ts`
- Money: `lib/api/organizations/wallet.ts`, `lib/payments/billing/invoice-rollup.ts`, `lib/payments/payouts/earnings-service.ts`, `org-payout-service.ts`
- Outbound: `lib/enterprise/outbound-webhooks/`
- Jobs: `lib/cron/cleanup-registry.ts`, `netlify/functions/cron-tick.mts`
- Schema and rules: `prisma/schema.prisma`, `prisma/migrations/`

## Deprecated & Superseded Approaches

Delete any code or diagram that still shows one of these.

- One exclusive organisation kind, or a parent and root tree: capability booleans replaced the first, and there is no tree.
- The BetterAuth organisation `Member`, or `EXPERT` and `LEARNER` as roles: `OrgMembership` carries a role and a persona.
- Adding a member directly: `POST /members` answers 405 `USE_INVITATIONS`, and joining is by invitation or approved SSO.
- A `Contract.kind` column: a successor contract records why it superseded the old one.
- `OrgBillingMode` names, `PROJECT` and `RETAINER` program types, program JSON and a credit multiplier.
- Separate funding, wallet and settlement logs: the journal is the only money record.
- Card captures posted to `CASH`: they post to `GATEWAY_CLEARING`, and settlement moves them to `CASH`.
- Redis cron locks and GitHub Actions batch jobs: a Postgres lease and the Netlify ticker run them.
- SQL files applied by hand: database rules live in `prisma/migrations/`.
