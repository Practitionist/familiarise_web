---
title: Organisation layer documentation
type: reference
band: index
audience: sde1
status: live
last-reviewed: 2026-12-24
---

# Organisation layer documentation

Organisations pay for their members' bookings, host experts who earn through them, or both. This folder documents that layer. The money itself (checkout, ledger, wallet, invoices, payouts and tax) is in [`docs/finance/`](../finance/README.md).

New here? Read [the overview](00-foundations/01-overview.md), then the rest of `00-foundations/` in order. For the whole design in one document, read [enterprise system design](../start-here/07-enterprise-system-design.md). For booking and money across individual and organisation buyers, read [booking and money machinery](../start-here/03-booking-and-money-machinery.md).

A page's `status` is `live`, `partial` (some of what it covers is built but not active), or another word the page explains at its top. Its `audience` is the most junior level (`sde1` to `sde4`) it is written for. Where a page and the code disagree, the code is right: fix the page and its `last-reviewed` date in the same pull request as the behaviour change.

## Foundations

| Page                                                                   | It answers                                                                  |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [01 Overview](00-foundations/01-overview.md)                           | What the layer is, which parts exist and what always holds                  |
| [02 Organisation types](00-foundations/02-organization-types.md)       | What `canSponsor` and `canHost` decide, and when either may be switched     |
| [03 Funding and programmes](00-foundations/03-funding-and-programs.md) | Who pays, what a programme meters and what happens at the cap               |
| [04 Roles and permissions](00-foundations/04-roles-and-permissions.md) | Who may do what in an organisation                                          |
| [05 Lifecycle](00-foundations/05-organization-lifecycle.md)            | Which states an organisation and a membership can be in, and who moves them |
| [06 Scheduling glossary](00-foundations/06-scheduling-glossary.md)     | What each scheduling word means                                             |

## Sign-in and security

Platform sign-in (passwords, two-factor, sessions, staff accounts) is in [`docs/authentication/`](../authentication/README.md).

| Page                                                                          | It covers                                                     |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [01 SSO and authentication](20-iam-and-security/01-sso-and-authentication.md) | Organisation OIDC settings, providers and domain claims       |
| [02 Joining and sessions](20-iam-and-security/02-jit-and-session-refresh.md)  | How a person joins, and when a change reaches their session   |
| [03 Rate limiting](20-iam-and-security/03-rate-limiting.md)                   | The sign-in limiter and edge rules                            |
| [04 Security headers](20-iam-and-security/04-security-headers.md)             | The content security policy and other headers                 |
| [05 What organisations see](20-iam-and-security/05-what-organisations-see.md) | Session metadata, never content                               |
| [06 Connect Okta or Entra](20-iam-and-security/06-connect-okta-or-entra.md)   | Vendor steps, a free test tenant, and what each refusal means |

## Programmes, dashboard and lifecycle

| Page                                                                                          | It covers                                                                 |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [01 Concurrency and idempotency](30-programs-and-lifecycle/01-concurrency-and-idempotency.md) | Atomic write patterns and idempotency keys                                |
| [02 Programmes](30-programs-and-lifecycle/02-programs.md)                                     | Programmes, seats and booking utilisation                                 |
| [03 Expert lifecycle](30-programs-and-lifecycle/03-expert-lifecycle.md)                       | How an expert joins a host, and `PayoutRecipient`                         |
| [04 Dashboard pages](30-programs-and-lifecycle/04-dashboard-pages.md)                         | The organisation dashboard pages                                          |
| [05 Public pages and discovery](30-programs-and-lifecycle/05-public-pages-and-discovery.md)   | The organisation directory, catalogue and search                          |
| [06 Feature flags and rollout](30-programs-and-lifecycle/06-feature-flags-and-rollout.md)     | Deployment flags, including `ENABLE_HOST_ORGS`                            |
| [07 Contract lifecycle](30-programs-and-lifecycle/07-contract-lifecycle.md)                   | Contract states, renewal, supersession and ending early                   |
| [08 Cycle engine and rollover](30-programs-and-lifecycle/08-cycle-engine-and-rollover.md)     | How seats roll over or close at the end of a cycle                        |
| [09 Ended places and closing](30-programs-and-lifecycle/09-ended-places-and-closing.md)       | What a licence bills when a place ends, and before an organisation closes |

## Compliance, data and integrations

| Page                                                                                     | It covers                                         |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------- |
| [01 Compliance map](40-compliance-and-data/01-compliance-dpdp-gst-tds-msme.md)           | Where GST, TDS, MSME and DPDP touch organisations |
| [02 Deletion policy](40-compliance-and-data/02-deletion-policy.md)                       | Erasure, retention and what is never deleted      |
| [03 Data export](40-compliance-and-data/03-data-export.md)                               | Organisation data export jobs                     |
| [04 Outbound webhooks](40-compliance-and-data/04-outbound-webhooks.md)                   | Endpoints, delivery and signing                   |
| [05 Workspace preferences](40-compliance-and-data/05-workspace-preferences.md)           | An operator's preferences across organisations    |
| [06 Cross-cutting integrations](40-compliance-and-data/06-cross-cutting-integrations.md) | How far each subsystem is wired to organisations  |

## Operations

Money runbooks and the live-payout go-live steps are in [`docs/finance/70-operations/`](../finance/70-operations/07-go-live-checklist.md).

| Page                                                                    | It covers                                            |
| ----------------------------------------------------------------------- | ---------------------------------------------------- |
| [01 API reference](50-operations/01-api-reference.md)                   | Organisation routes, their roles and audit actions   |
| [02 Runbooks](50-operations/02-runbooks.md)                             | Incident response outside money, and scheduled tasks |
| [03 Monitoring](50-operations/03-monitoring.md)                         | Logs, alerts and dashboards                          |
| [04 System events](50-operations/04-system-events.md)                   | Operational events and audit actions                 |
| [05 Organisation audit log](50-operations/05-organisation-audit-log.md) | What is recorded, who reads it, and for how long     |
| [06 Chaos test runbook](50-operations/06-chaos-test-runbook.md)         | Concurrency and failure drills                       |
| [07 Required secrets](50-operations/07-required-secrets.md)             | The GitHub Actions secrets manifest                  |
| [08 Capacity ladder](50-operations/08-capacity-ladder.md)               | What breaks first as load grows                      |
| [09 Load gate runbook](50-operations/09-load-gate-runbook.md)           | The k6 load gate                                     |
| [10 Load test plan](50-operations/10-load-test-plan.md)                 | The staged load test, not yet run                    |

## Scenarios and decisions

| Page                                                                             | It covers                                           |
| -------------------------------------------------------------------------------- | --------------------------------------------------- |
| [Scenarios and examples](60-scenarios-and-verdicts/01-scenarios-and-examples.md) | How each shape of organisation runs from end to end |
| [Design decision records](70-design-decisions/00-README.md)                      | Records not yet folded into the pages they explain  |

A new decision is not a new record. Write it as a `### Why ...` heading in the page it explains.
