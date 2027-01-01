---
title: Organisation API reference
type: reference
band: 50-operations
audience: engineers adding or calling an organisation route
status: live
last-reviewed: 2026-12-27
---

# Organisation API reference

How is every organisation route gated, and where do I find one? Routes live under `app/api/organizations/`, `app/api/admin/organizations/` and `app/api/org-workspace/`. There is no list of paths here: the folder is the path, and the guard at the top of each handler is the rule. This page holds what one file does not show.

## 1. Who is let in

`requireOrgAccess(orgId, gate)` (`lib/auth-helpers.ts`) is the guard of a route under `[orgId]`. Look at the order: the first check that fails answers.

```mermaid
flowchart TD
  accTitle: The checks of requireOrgAccess
  accDescr: A request needs a session, then an organisation that exists and passes its status and capability gates. A platform admin gets a read-only owner stub on read gates. Everyone else needs an active membership holding the permission key.
  S["Session<br/>401, 403, 428"] --> O["Organisation<br/>404"]
  O --> C["Status and capability<br/>403, 409, 404"]
  C --> A{"Platform ADMIN?"}
  A -->|"yes, read gate"| Y["Admitted as an<br/>OWNER stub"]
  A -->|"yes, write"| N["403 ADMIN_READ_ONLY"]
  A -->|no| M["Membership<br/>403"]
  M --> P["Permission key<br/>403"]
  P --> OK["Admitted"]
```

| Check                                    | Refusal                                                                                                                |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Session                                  | 401 without one; 403 for a banned account; 428 `TWO_FACTOR_REQUIRED` for an operator without a second factor           |
| Organisation                             | 404 if it does not exist                                                                                               |
| Deactivated                              | 403, for everyone, admins too                                                                                          |
| `requireActive`                          | 409 `ORG_NOT_VERIFIED` unless the organisation is `ACTIVE`. Most writes set it                                         |
| `canSponsor`, `canHost`, `fundingSource` | 404 when the organisation lacks it, so a surface it does not have looks absent                                         |
| Platform `ADMIN`                         | A read-only owner stub (`__admin_stub_<userId>`) on `readOnly` gates, else 403 `ADMIN_READ_ONLY`. `STAFF` gets no stub |
| Membership                               | 403 unless `ACTIVE`. `allowSuspended` admits a suspended member, but never to a route that names a key                 |
| `permission`                             | 403 naming the key. Which role holds it is `ORG_PERMISSIONS` in `lib/auth/org-permissions.ts`                          |

Keys are not a ladder: a higher role passes only if the key lists it ([roles and permissions](../00-foundations/04-roles-and-permissions.md)). `org-route-matrix-pin.test.ts` walks every handler under `app/api/organizations/` and fails on one with no key and no allowlist entry, or with a rank check.

**A few routes name no key and check inside:** reading the organisation record, programmes and their assignments (only `programs.read` sees other people's seats), consent, documents, recordings, the checkout previews and leaving. `members/bulk` has no guard because it does nothing.

**Example.** Priya Anderson is a learner at Wipro. `GET /audit` answers 403 `your role does not grant audit.read`. A platform admin reading the same route gets every row, and a `POST` by that admin answers 403 `ADMIN_READ_ONLY`.

Outside `[orgId]`:

| Route                                        | Gate                                                                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET, POST /api/organizations`               | Signed in. Creating needs the platform role `ORG_OPERATOR` (or `ADMIN`, or an account not yet onboarded)                      |
| `GET /api/organizations/public`              | No session. Public organisations only                                                                                         |
| `POST /api/organizations/invitations/accept` | Signed in, body `{ token, grantConsent? }`. Each refusal carries a `code` ([below](#invitation-accept-refusals))              |
| `/api/org-workspace/[orgWorkspaceId]/…`      | Signed in, and the id must be the caller's own profile, else 404                                                              |
| `/api/admin/organizations/…`                 | Back office: `organizations.manage` for lifecycle and SSO, `invoices.manage` for money ([below](#platform-admin-money-doors)) |

<a id="invitation-accept-refusals"></a>

**Invitation accept refusals.** `InvitationRefusalCodeSchema` (`schemas/organizations.ts`) lists the codes the invite page shows a screen for: `INVITATION_NOT_FOUND`, `INVITATION_NOT_FOR_YOU`, `INVITATION_EMAIL_UNVERIFIED`, `INVITATION_EXPIRED`, `INVITATION_CANCELLED`, `INVITATION_ALREADY_ACCEPTED`, `ALREADY_MEMBER`, `ONBOARDING_REQUIRED`, `CONSENT_REQUIRED`, `ORG_NOT_FOUND`, `ORG_NOT_ACCEPTING`, `MEMBERSHIP_ERASED` and `NOT_AN_EXPERT`. The organisation's id and name are returned only to the verified invitee.

## 2. Conventions

- **Bodies and queries are parsed with Zod.** A bad one answers 400 with `error` and `detail`.
- **Nested ids are checked against the organisation** in the path, so another organisation's id answers 404.
- **Field rules.** `PATCH /api/organizations/[orgId]` admits any active member, then checks each field: `settings.ownerFields` may change all; `settings.manage` the name, description, industry, website, size, type of place, colours and two contact emails; `billing.manage` the billing email and payment terms. Otherwise 403 `FIELD_RBAC_FORBIDDEN` naming the fields. Logo and banner are written only by the image upload.
- **Retired doors answer 405:** `POST /members` (people join by invitation, `USE_INVITATIONS`), every verb on `/members/bulk`, and `PUT` and `DELETE` on a webinar or class plan (`/api/plans/…`).
- **Fresh sign-in.** Writes to the payout account, payouts, expert payout routing, single sign-on, domain claims and webhooks (a redelivery apart), a data export (asked for or downloaded, the activity log's CSV included), and a member edit that changes where an expert is paid (asked for, or because the persona changed), need one from the last 15 minutes (403 `REAUTH_REQUIRED`). The exception is `POST payout-account/freeze`, which needs only `payouts.account.manage`, on purpose: stopping payouts must be quick.
- **Same user.** Invitation and member writes answer 409 `IDENTITY_CHANGED` if another account signed in in another tab.
- **Rate limits** answer 429 with `Retry-After`. Per organisation: invitations 20 an hour, webhook writes 5 a minute, exports one a day for each kind.

## 3. Paging

| Style                                | Used by                                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `page`, `perPage`                    | Members, directory, invoices, wallet and top-ups, materials, call list, webhook deliveries     |
| `page`, `pageSize` (20, at most 100) | Appointments, reimbursements, support threads and tickets. A bad value silently means page one |
| `cursor`, `limit`                    | Audit, activity, earnings, workspace activity                                                  |

## 4. Refusals a caller must handle

A 404 can mean "not yours". A 409 means the state moved or a rule blocks: read again. A 503 means try again later.

| Code                                                                                          | Status     | Meaning                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORG_NOT_VERIFIED`, `ORG_NOT_ACTIVE`, `ORG_SUSPENDED`                                         | 409        | The organisation's state stops the write                                                                                                                                                                       |
| `VERSION_CONFLICT`, `CANCELLATION_POLICY_VERSION_CONFLICT`                                    | 409        | Someone saved first                                                                                                                                                                                            |
| `LAST_OWNER`, `ROLE_REQUIRES_OWNER`, `SELF_CHANGE`, `REMOVED_REQUIRES_REINVITE`               | 403 or 409 | Membership rules ([roles](../00-foundations/04-roles-and-permissions.md))                                                                                                                                      |
| `MEMBER_HAS_OBLIGATIONS`                                                                      | 409        | Sessions, seats or money still open. An owner may pass `?force=true`                                                                                                                                           |
| `EXPERT_HOSTS_SESSIONS`                                                                       | 409        | The expert still hosts bookings. Force does not pass it                                                                                                                                                        |
| `CANSPONSOR_WINDDOWN_REQUIRED`, `CANHOST_WINDDOWN_REQUIRED`, `HOST_ORGS_GATED`                | 409 or 400 | A capability cannot change yet                                                                                                                                                                                 |
| `CONTRACT_TERMS_LOCKED`, `CONTRACT_HAS_OUTSTANDING_INVOICES`, `PROGRAM_CONFIG_LOCKED`         | 409        | Terms in use cannot be edited: supersede instead                                                                                                                                                               |
| `LICENCE_SET_BY_US`                                                                           | 403        | [Only the platform](../30-programs-and-lifecycle/07-contract-lifecycle.md#only-familiarise-sets-up-a-licence) sets up a licence and its fee                                                                    |
| `LICENCE_ALREADY_SET_UP`, `LICENCE_UNCHANGED`, `LICENCE_DAYS_NOT_INVOICED`                    | 409        | Back office: the old licence is not over, it already has this fee, or [days of the old one are open](../30-programs-and-lifecycle/07-contract-lifecycle.md#a-new-licence-after-one-has-ended)                  |
| `LICENCE_CHANGED`                                                                             | 409        | Back office: the licence in force is not the one `expectedContractId` names                                                                                                                                    |
| `LICENCE_BILL_CHANGED`                                                                        | 409        | The amount for the licence days used is not `licenceBillPaise`. `licenceBill` holds the right one                                                                                                              |
| `LICENCE_DAYS_ALREADY_INVOICED`                                                               | 409        | A platform invoice names licence days that are [already invoiced](../30-programs-and-lifecycle/07-contract-lifecycle.md#an-invoice-raised-by-hand)                                                             |
| `LICENCE_DAYS_NOT_BILLED`, `LICENCE_INVOICE_DRAFT`                                            | 409        | Back office: the organisation can't close while [licence days aren't billed](../30-programs-and-lifecycle/09-ended-places-and-closing.md#before-the-organisation-closes)                                       |
| `PLACE_STARTED`, `PLACE_USED`                                                                 | 409        | A started place on a per-person licence, or one with bookings, is [cancelled, not deleted](../30-programs-and-lifecycle/09-ended-places-and-closing.md#a-place-that-ends-partway)                              |
| `PLACE_START_PAST`, `PLACE_OVER`                                                              | 409        | On a per-person licence, new dates that would [add days nobody had](../30-programs-and-lifecycle/09-ended-places-and-closing.md#a-place-that-ends-partway)                                                     |
| `ORG_NOT_INVOICEABLE`                                                                         | 409        | Back office: the organisation can't be invoiced, or is suspended and the invoice isn't for [what its licence owes](../30-programs-and-lifecycle/09-ended-places-and-closing.md#before-the-organisation-closes) |
| `SEAT_PERIOD_REQUIRES_MAINTAINER`                                                             | 403        | Only an owner or maintainer changes a seat's period                                                                                                                                                            |
| `CREDIT_LIMIT_PLATFORM_ONLY`, `INVOICE_FUNDING_PLATFORM_ONLY`, `INVOICE_CHANGE_PLATFORM_ONLY` | 403        | Only the back office may do this                                                                                                                                                                               |
| `INVOICE_STATE_CHANGED`, `ORDER_UNCONFIRMED`                                                  | 409 or 502 | Reload the invoice before paying again                                                                                                                                                                         |
| `INVITE_EMAIL_DAILY_LIMIT`, `EMAIL_SENDING_STOPPED`                                           | 429, 503   | Nothing was written                                                                                                                                                                                            |
| `PAYOUT_RECIPIENT_REQUIRES_FINANCE`                                                           | 403        | Changing where an expert is paid needs `members.payoutRecipient.change`                                                                                                                                        |
| `PAYOUT_SECOND_APPROVER_REQUIRED`, `PAYOUT_SELF_APPROVAL_CONFIRM_REQUIRED`                    | 403, 409   | The [two-person rule](../../finance/40-payouts/05-org-payouts-and-clawbacks.md) on payout approval                                                                                                             |
| `PAYOUT_HELD`, `PAYOUT_CHANGED`                                                               | 409        | Familiarise holds the payout, so it can't be cancelled; or it moved since it was read                                                                                                                          |
| `LEGACY_CLAIM_NO_TOKEN`                                                                       | 422        | Create the domain claim again, then verify it                                                                                                                                                                  |
| `WEBHOOK_MEMBER_EVENTS_OWNER_ONLY`                                                            | 403        | [Member data](../40-compliance-and-data/04-outbound-webhooks.md#2-who-may-manage-endpoints)                                                                                                                    |
| `EXPORT_NOT_READY`, `EXPORT_EXPIRED`                                                          | 409, 410   | [Exports](../40-compliance-and-data/03-data-export.md)                                                                                                                                                         |

## 5. What differs per area

Folders are under `app/api/organizations/[orgId]/`. Read is the key of the `GET`; write is the key of the other verbs.

| Folders                                                                                                      | Read / write                                                                                                                         | What is different                                                                                                                                                  | Explained in                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `.`, `settings`, `branding`, `cancellation-policy`, `verification`                                           | any member, `settings.*`, `billing.manage` / `settings.*`, `org.delete`                                                              | A suspended member gets a minimal record. `DELETE` refuses, soft-deletes or removes                                                                                | [Deletion](../40-compliance-and-data/02-deletion-policy.md)                                                                          |
| `members`, `invitations`                                                                                     | `members.read`, `members.directory`, `invitations.manage` / `members.manage`, `invitations.manage`, `members.payoutRecipient.change` | Pay fields only to `payouts.read` or yourself. "Send again" keeps an open link or replaces an expired one. Bulk import answers within 24 seconds with `notReached` | [Invitation mail](../../email/README.md), [roles](../00-foundations/04-roles-and-permissions.md)                                     |
| `sso`, `domain-claims`                                                                                       | `identity.read` / `identity.manage`                                                                                                  | A client secret is never returned                                                                                                                                  | [SSO](../20-iam-and-security/01-sso-and-authentication.md)                                                                           |
| `contracts`, `programs`                                                                                      | `contracts.read`, any member / `contracts.manage`, `programs.manage`, `programs.assign`                                              | Sponsors only                                                                                                                                                      | [Programmes](../30-programs-and-lifecycle/02-programs.md), [contracts](../30-programs-and-lifecycle/07-contract-lifecycle.md)        |
| `billing`, `billing-account`                                                                                 | `billing.read`, `purchaseOrders.read` / `billing.manage`, `purchaseOrders.manage`                                                    | Sponsors only. An organisation can pay or cancel an invoice but not create or issue one. Drafts need `billing.manage`                                              | [Invoices](../../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md), [wallet](../../finance/50-b2b/02-wallet-and-top-ups.md) |
| `payouts`, `payout-account`, `expert-payout-routing`, `rate-cards`, `earnings`, `reimbursements`, `disputes` | `payouts.read`, `reimbursements.read`, `disputes.read` / `payouts.*`                                                                 | Fresh sign-in as in section 2. The account freeze refuses a cross-site request                                                                                     | [Organisation payouts](../../finance/40-payouts/05-org-payouts-and-clawbacks.md)                                                     |
| `catalog`, `digital-products`, `materials`                                                                   | `catalog.manage`, `operations.read` / `catalog.manage`                                                                               | Hosts only for catalogue and products. A catalogue `DELETE` archives                                                                                               | [Organisation types](../00-foundations/02-organization-types.md)                                                                     |
| `appointments`, `documents`, `recordings`, `support-*`, `feedback-summary`, `analytics`                      | `operations.read`, `quality.read`, `supportRequests.org` / `appointments.allocate.calendarRead`                                      | Allocation is the only write here                                                                                                                                  | [What organisations see](../20-iam-and-security/05-what-organisations-see.md)                                                        |
| `stream`                                                                                                     | `messaging.read`                                                                                                                     | Each read writes an audit row                                                                                                                                      | [Identity on rows](../40-compliance-and-data/06-cross-cutting-integrations.md)                                                       |
| `consent`                                                                                                    | your own, or `consent.read` / your own; `consent.requestWithdrawal` to record a request                                              | Only the member grants or withdraws                                                                                                                                | [Compliance](../40-compliance-and-data/01-compliance-dpdp-gst-tds-msme.md)                                                           |
| `audit`, `activity`                                                                                          | `audit.read`, `activity.read`, `dataExports.people` for the CSV                                                                      | Rows narrowed by role                                                                                                                                              | [Audit log](05-organisation-audit-log.md)                                                                                            |
| `data-exports`, `webhooks`                                                                                   | `dataExports.*`, `integrations.manage`                                                                                               |                                                                                                                                                                    | [Exports](../40-compliance-and-data/03-data-export.md), [webhooks](../40-compliance-and-data/04-outbound-webhooks.md)                |
| `checkout`                                                                                                   | any member                                                                                                                           | Advisory. The overage preview reads the price on the server and returns checkout's refusal                                                                         | [Funding rails](../../finance/50-b2b/01-funding-rails-and-permutations.md)                                                           |

## Platform-admin money doors

The routes under `/api/admin/` that move money, hold money or run a money job are for Familiarise operators, not for members of an organisation. They share one shell, `withOpsAction()`, which applies each route's rules: surface, 15-minute step-up, reason and one ops-log row. The door index and thresholds are in [admin money doors](../../finance/70-operations/02-admin-money-doors.md).

## Where in code

- Guards: `lib/auth-helpers.ts`, `lib/auth/org-permissions.ts`, `lib/auth/step-up.ts`.
- Routes: `app/api/organizations/`, `app/api/admin/organizations/`, `app/api/org-workspace/`.
- Tests: `__tests__/enterprise/org-route-matrix-pin.test.ts`, `__tests__/enterprise/admin-stub-read-only.test.ts`, `__tests__/enterprise/org-role-matrix.test.ts`.

## Deprecated & Superseded Approaches

- This page once listed every path and its role by hand. It fell behind the tree, listed routes that did not exist and compared role ranks.
- `trials`, `experts`, `learners` and in-organisation "apply to deliver" routes are gone. Experts join by invitation, and `OrgMembership` has no application columns.
