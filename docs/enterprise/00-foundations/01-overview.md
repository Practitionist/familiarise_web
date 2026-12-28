---
title: Organisation layer overview
type: explanation
band: 00-foundations
audience: sde1
status: live
last-reviewed: 2026-12-24
---

# Organisation layer overview

The organisation layer lets a company or institute use the same marketplace in two ways. It can pay for its members' bookings, and it can host experts who earn through it. Both use the same experts, the same checkout and the same ledger as an individual buyer. This page shows the parts, the rules that always hold, and two decisions that shape the whole layer.

**Organisation billing is refused today.** While `PLATFORM_GSTIN` is unset, checkout on an organisation's wallet, invoice or licence, a wallet top-up and organisation invoices are all refused. A member can still pay with their own card. The reason is in [the second decision](#why-organisations-buy-only-after-gst-registration).

## Parts

Look for what crosses each boundary. Postgres holds all organisation and money state.

```mermaid
flowchart LR
  accTitle: Parts of the organisation layer
  accDescr: Sponsor admins, host admins and members use the app. The app keeps state in Postgres, takes money through Razorpay, pays hosts through RazorpayX, and sends data to Stream and Novu. A ticker starts the scheduled jobs.
  Sponsor["Sponsor organisation<br/>admins"]
  Member["Member<br/>(learner or expert)"]
  Host["Host organisation<br/>admins"]
  App["Next.js app"]
  DB[("Postgres")]
  Ticker["Netlify ticker"]
  RZP["Razorpay"]
  RZPX["RazorpayX"]
  Stream["Stream"]
  Novu["Novu"]
  Sponsor -->|"members, programmes"| App
  Member -->|"bookings, sessions"| App
  Host -->|"experts, rate cards"| App
  App -->|"rows, journal"| DB
  Ticker -->|"scheduled jobs"| App
  App <-->|"top-ups, invoice payments"| RZP
  App <-->|"payout requests, results"| RZPX
  RZPX -->|"cash"| Host
  App -->|"calls and chat"| Stream
  App -->|"notifications"| Novu
```

| Part                                           | What it is responsible for                             | Read                                                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Capabilities                                   | Whether an organisation may sponsor, host or both      | [Organisation types](02-organization-types.md)                                                                                             |
| Funding and programmes                         | Who pays, what a seat meters, what happens past a cap  | [Funding and programmes](03-funding-and-programs.md)                                                                                       |
| Memberships and permissions                    | Who may do what. Every route reads the `OrgMembership` | [Roles and permissions](04-roles-and-permissions.md)                                                                                       |
| Lifecycle                                      | Verification, suspension, removal and deletion         | [Organisation lifecycle](05-organization-lifecycle.md)                                                                                     |
| Contracts, seats and cycles                    | The commercial term and how it renews                  | [Contracts](../30-programs-and-lifecycle/07-contract-lifecycle.md), [cycles](../30-programs-and-lifecycle/08-cycle-engine-and-rollover.md) |
| Wallet, invoices, rate cards, earnings, payout | The money                                              | [Finance, organisation money](../../finance/50-b2b/01-funding-rails-and-permutations.md)                                                   |
| Sign-in through the organisation               | OIDC single sign-on and just-in-time joining           | [SSO](../20-iam-and-security/01-sso-and-authentication.md)                                                                                 |

## Terms

| Term           | Meaning                                                                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sponsor        | An organisation with `canSponsor`. It pays for its members' bookings.                                                                                                               |
| Host           | An organisation with `canHost`. Its experts' sales are split with it. An organisation with both is a hybrid.                                                                        |
| Role           | One of `OWNER`, `MAINTAINER`, `BILLING_ADMIN`, `MANAGER`, `SUPPORT`, `MEMBER`, stored on the `OrgMembership`. It decides what the member may manage.                                |
| Persona        | `EXPERT` or `LEARNER`, stored on the same row. It says which side of a session the member is on here. A `MEMBER` must have one; other roles may.                                    |
| Funding source | How a sponsor pays: `PERSONAL` (the member's card), `WALLET` (prepaid), `INVOICE` (billed monthly) or `LICENSE` (a flat fee already paid). It is on the sponsor's `BillingAccount`. |
| Contract       | The agreement a programme sits under.                                                                                                                                               |
| Programme      | What a sponsor offers its members (`Program`): `LICENSED_SEAT` counts sessions, `CREDIT_POOL` spends an amount of money.                                                            |
| Seat           | One member's place on one programme for one period (`ProgramAssignment`).                                                                                                           |

## What an organisation holds

Look for the two ways an organisation touches a `Payment`: a seat meters it, and a host earns from it.

```mermaid
erDiagram
  accTitle: Core organisation tables
  accDescr: An organisation has memberships, invitations, one billing account and contracts. Contracts hold programmes, members take seats on them, and each metered payment counts against a seat. A host organisation earns from payments.
  Organization ||--o{ OrgMembership : "has"
  Organization ||--o{ Invitation : "sends"
  Organization ||--o| BillingAccount : "owns"
  Organization ||--o{ Contract : "signs"
  BillingAccount ||--o{ Contract : "funds"
  Contract ||--o{ Program : "holds"
  Program ||--o{ ProgramAssignment : "seats"
  OrgMembership ||--o{ ProgramAssignment : "takes"
  ProgramAssignment ||--o{ BookingUtilization : "meters"
  Payment ||--o| BookingUtilization : "counts as"
  Organization |o--o{ Payment : "sponsors or hosts"
  Payment ||--o{ OrganizationEarnings : "splits into"
  Organization ||--o{ OrganizationEarnings : "earns"
```

A `Payment` names the sponsor in `organizationId` and the host in `hostOrganizationId`, and the two can differ. [Funding rails](../../finance/50-b2b/01-funding-rails-and-permutations.md#what-a-payment-records-about-the-organisation) explains each column.

## One organisation-funded booking

Rachel Anderson is a learner at IIT Madras, which pays from its wallet. On Monday 11 January 2027 at 11:00 IST she books a ₹4,000.00 consultation with Benjamin Anderson. The example assumes the platform is GST-registered. Look for the three places the booking can be refused.

```mermaid
sequenceDiagram
  accTitle: One organisation-funded booking
  accDescr: Checkout checks the membership and seat, then GST registration, prices the booking, and writes the booking, wallet debit, seat meter and journal in one transaction. A missing seat, an unregistered platform or a spent budget refuses it.
  actor R as Rachel
  participant C as Checkout
  participant D as Postgres
  R->>C: pay on IIT Madras account
  C->>D: read organisation, membership, consent, seat
  alt no seat covers this kind of booking
    C-->>R: 409 PROGRAM_ASSIGNMENT_INACTIVE
  else platform unregistered
    C-->>R: 403 GST_REGISTRATION_REQUIRED
  else gates pass
    C->>C: price 4,000 plus 18% GST is 4,720
    C->>D: take locks, check the gates again
    C->>D: begin, session, payment, wallet debit, seat meter
    alt over the budget or the per-session cap
      D-->>C: roll back
      C-->>R: 402 PROGRAM_SESSION_CAP_REACHED
    else within the caps
      C->>D: earnings and journal, commit
      C-->>R: booked, nothing to pay
    end
  end
```

The result:

| What                             | Value                                                           |
| -------------------------------- | --------------------------------------------------------------- |
| `Payment`                        | `SUCCEEDED` at once, ₹4,720.00 (472,000 paise), with no gateway |
| IIT Madras wallet                | ₹14,75,000.00 to ₹14,70,280.00 (147,028,000 paise)              |
| Rachel's pool budget this period | ₹10,000.00 less ₹4,720.00 leaves ₹5,280.00 (528,000 paise)      |

IIT Madras also hosts Benjamin, so with host organisations switched on (`ENABLE_HOST_ORGS`) the sale is split: ₹400.00 to the platform, ₹400.00 to IIT Madras, ₹3,200.00 to Benjamin and ₹720.00 GST. The journal lines are in [the B2B worked examples](../../finance/50-b2b/05-worked-examples.md#example-1-iit-madras-tops-up-and-a-student-books-wallet-rail).

What else can go wrong: a short wallet refuses with `WALLET_INSUFFICIENT_FUNDS` (402), a wallet frozen by reconciliation refuses, and a webinar booked by Rachel gets the first refusal, because this programme covers only consultations and mentorships. A second ₹4,720.00 booking fits the pool; a third does not. The full gate list is in [funding rails](../../finance/50-b2b/01-funding-rails-and-permutations.md#the-gates-checkout-applies).

## Rules that always hold

| Rule                                                                                                  | Enforced by                                                                                                    |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| An organisation sponsors, hosts or both                                                               | the create and update routes under `app/api/organizations/` (app only, no database constraint)                 |
| One membership per person per organisation                                                            | the unique key on `OrgMembership` (`userId`, `organizationId`)                                                 |
| A `MEMBER` has a persona, and the persona matches the linked profile                                  | `org_membership_member_has_persona`, `invitation_member_has_persona`, `org_membership_persona_matches_profile` |
| One open invitation per email per organisation                                                        | `invitations_org_email_pending_key`                                                                            |
| One billing account per organisation                                                                  | the unique key on `BillingAccount.ownerOrgId`                                                                  |
| One `ACTIVE` contract per billing account, and a contract ends after it starts                        | `contract_one_active_per_billing_account_idx`, `contract_effective_order`                                      |
| A member never holds two overlapping `ACTIVE` seats on one programme                                  | `program_assignment_no_active_overlap`                                                                         |
| Programme prices and caps are within range                                                            | `licensed_seat_config_pricing_sane`, `credit_pool_config_pricing_sane`                                         |
| Wallet balance, credit limit and low-balance floor are never negative                                 | `billing_account_wallet_nonnegative`, `billing_account_credit_nonnegative`                                     |
| A rate card's three shares add up to 100 %                                                            | `rate_card_bps_sum_is_whole`                                                                                   |
| Funding legs add up to the payment amount (referral-credit, licence and reversal legs are outside it) | `payment_legs_sum_to_amount`                                                                                   |
| A payment is metered once                                                                             | the unique key on `BookingUtilization.paymentId`                                                               |
| One organisation earnings row per payment, organisation, expert, role and cycle                       | `organization_earnings_split_key`                                                                              |
| One overage record per over-cap batch, charging at least its base plus surcharge                      | the unique key on (`bookingUtilizationId`, `batchKey`), `overage_marginal_is_base_plus_surcharge`              |
| A checkout wallet debit commits only with its journal line                                            | `assertWalletDebitJournaled()`                                                                                 |
| The usage log is never edited. The audit log loses only rows over two years old, or in a purge        | `usage_ledger_entry_immutable`, `org_audit_log_append_only`                                                    |
| A domain is verified by at most one organisation; others may hold unverified claims                   | `org_domain_claims_verified_domain_key`                                                                        |
| Without a verified domain, no new invitation once active members and open invitations reach five      | `UNVERIFIED_ORG_SEAT_CAP` in `lib/enterprise/invitations.ts`                                                   |
| `INVOICE` funding and enforced single sign-on need a verified domain                                  | `assertVerifiedDomainOrThrow()`, `hasVerifiedDomain()`                                                         |
| Organisation money pays only for an `ACTIVE` member with the `LEARNER` persona                        | `checkAssignee()`, run at seat assignment and at checkout                                                      |
| Nobody books their own plan                                                                           | `assertNotSelfBooking()`                                                                                       |
| Organisation billing needs a GST registration                                                         | `assertOrgBillingAvailable()`                                                                                  |

The named constraints and triggers are in the SQL of `prisma/migrations/`.

## Decisions

### Why the B2B and B2C sides stay open to each other

**Decided** 11 July 2026. **Enforced by** `revalidateInsideLock()` for the two optional restrictions, `readStanding()` for exclusive experts on teams, and the `collaborator_plan_caps` trigger for team shares.

A sponsor can pay for any marketplace expert, including one hosted by a competing organisation. The host share follows the expert, not the sponsor: it goes to the host that owns the plan, or else to the expert's oldest host membership. A co-host's share is the exception. It goes to the organisation that owns the plan when they are its active expert, and otherwise to the co-host themself at the stamped platform fee, whatever their own organisation's `payoutRecipient` or rate card. An organisation's expert can therefore bring in an outside guest speaker, who is paid directly. The only structural limit is that a plan has at most three pending or accepted collaborators whose shares total at most 9,000 basis points, so the owner keeps at least 10 %.

A salaried expert (`payoutRecipient = ORGANIZATION`) may still sell independent plans. Exclusivity is a matter for the contract between the organisation and the expert, unless one of these two switches is set:

- **Curated panel.** Rows in `ProgramExpertAllowlist` limit a programme's bookings to the listed experts (`EXPERT_NOT_ON_PANEL`). No rows means the whole marketplace.
- **Exclusive engagement.** `OrgMembership.isExclusive` on an `ACTIVE` membership blocks bookings of the expert's independent plans (`EXPERT_EXCLUSIVE_ENGAGEMENT`). Plans owned by an organisation stay bookable. It also keeps the expert off outside teams: they cannot be invited to, or accept, co-hosting on a plan that organisation does not own (`readStanding()` in `lib/collaborators/service.ts`). A co-hosting they had already accepted keeps running.

Checkout enforces both on bookings, but no route or screen sets either one. Superseding a programme copies its panel rows, and otherwise both are set only in the database. They exist ahead of a screen on purpose, because adding a column after launch costs more than carrying one, so do not remove them as unused. The flag also does not hide the expert's plans from marketplace listings, so no screen may suggest that it does.

One related case is allowed and flagged. When the sponsor's money pays for a session by one of its own owners, the booking is written to the organisation's audit log and marked on its appointment list.

| Considered                                               | Why not                                                                                                                      |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Let a sponsor book only experts linked to it             | It removes the reason to sponsor on a marketplace, and paying a competitor's expert does the platform no harm                |
| Require organisation approval for outside collaborators  | Nobody has asked for the workflow; a programme panel covers the strongest form of the need                                   |
| Block or surcharge independent sales by salaried experts | Exclusivity is normally handled by contract, and this would turn one organisation's employment terms into platform behaviour |

**Example.** Rachel's IIT Madras seat can pay for a ₹4,000.00 consultation with Aditi Anderson, an expert hosted by LearnPro Academy. IIT Madras pays ₹4,720.00 (472,000 paise) from its wallet, and LearnPro's card splits the ₹4,000.00 into ₹400.00 platform, ₹400.00 LearnPro and ₹3,200.00 Aditi. If the IIT programme had a panel that listed only Benjamin, checkout would refuse Aditi.

**Look again when** an organisation's plan with an outside collaborator causes a brand or quality incident (add an approval step at invite time), or a host reports lost revenue through an exclusive expert's visible independent plans (filter them from listings).

### Why organisations buy only after GST registration

**Decided** 11 December 2026 by the owner. **Enforced by** `assertOrgBillingAvailable()` (`lib/payments/tax/gst-regime.ts`).

The platform launches below the GST registration threshold, so it charges no GST and issues receipts instead of tax invoices. A buying organisation needs a tax invoice to claim input credit, and the wallet, invoice and licence rails all rest on invoices. So the launch is for individual buyers, and organisation billing is refused with `GST_REGISTRATION_REQUIRED` (403) instead of being hidden or left to fail later.

While `PLATFORM_GSTIN` is unset, checkout on the wallet, invoice and licence rails and wallet top-ups are refused, `createOrgInvoice` refuses, and the invoice rollup and subscription-invoice job skip. A member's own, personally paid checkout stays available. No wallet balance, invoice accrual or licence can exist before registration, so none of them carries launch risk. Nothing needs building to open the rails: a valid `PLATFORM_GSTIN` and a redeploy open all of them.

| Considered                                      | Why not                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------- |
| Hide organisation billing, or let it fail later | The buyer would not know why, or would find out only after choosing |

**Example.** Charlotte Brown buys Grace Anderson's ₹2,000.00 (200,000 paise) consultation herself on launch day: it works, and she pays ₹2,000.00 with no GST. A company that tries to fund the same session from its wallet is told `GST_REGISTRATION_REQUIRED`. The daily ops digest raises the registration alarm at ₹15,00,000 of financial-year turnover. After registration the same session on the company's wallet costs ₹2,360.00 (236,000 paise), with a tax invoice.

**Look again when** the platform registers: follow the [switch-over runbook](../../finance/60-tax/05-gst-registration-and-tax-regime.md#5-switch-over-runbook).

## Seeded organisations

Use these for local work and examples. The names are those of the default small seed. Slugs and names are stable and row ids are not (`prisma/seedFiles/14a-create-organizations.ts`).

| Organisation and slug                                                             | Shape                               | What the seed gives it                                                                                                                                                                               |
| --------------------------------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wipro Limited, `wipro`                                                            | Sponsor, `INVOICE`, `LICENSED_SEAT` | Owner Samantha Anderson; learners Olivia, Patrick and Priya Anderson; a purchase order and a draft invoice                                                                                           |
| LearnPro Academy, `learnpro-academy`                                              | Host                                | Owner Daniel Anderson; experts Aarav, Aditi, Alex, Amit and Ananya Anderson; a payout account and a 10/10/80 rate card                                                                               |
| IIT Madras, `iit-madras`                                                          | Hybrid, `WALLET`, `CREDIT_POOL`     | Owner Charlotte Anderson; learners Rachel, Raj, Rebecca and Robert Anderson; salaried experts Andrew and Angela Anderson; self-paid experts Arjun, Benjamin and Catherine Anderson; a payout account |
| Arjun Anderson's Coaching, `arjun-anderson-coaching-` plus four random characters | Host, one person                    | Arjun Anderson, who is also on the IIT Madras panel                                                                                                                                                  |

The seed also adds `tour-owner@familiarise.dev`, a second owner of Wipro with the platform role `ORG_OPERATOR`. The password is `SEED_PASSWORD`, or the seed default in `prisma/seedFiles/config.ts`.

## Where in code

- `app/api/organizations/`, `app/api/admin/organizations/`, `app/dashboard/organization/`
- `lib/api/organizations/`, `lib/enterprise/`, `lib/labels/org-labels.ts`, `lib/auth/org-permissions.ts`, `lib/auth-helpers.ts`
- `lib/payments/checkout/org-funding.ts`, `lib/payments/checkout/orchestrate.ts`, `lib/payments/checkout/revalidate.ts`, `lib/payments/checkout/commit/org-utilization.ts`
- `lib/payments/payouts/earnings-service.ts`, `lib/payments/tax/gst-regime.ts`, `lib/compliance/gst-turnover.ts`
- `lib/enterprise/related-party.ts`, `lib/collaborators/rules.ts`
- `prisma/schema.prisma`, `prisma/migrations/`, `prisma/seedFiles/14a-create-organizations.ts`

## Deprecated & Superseded Approaches

Delete any trace of an `OrganizationKind` enum or a `capabilitiesExtra` column, three single-entry money logs (`WalletEntry`, `FundingLedgerEntry`, `SettlementLedgerEntry`), a BetterAuth `Member` row behind memberships, `EXPERT` or `LEARNER` as an `OrgRole`, `Contract.kind`, group hierarchy columns on `Organization`, or a journal deferred for bookings with several collaborators. Every paid booking posts one `booking:<paymentId>` journal.
