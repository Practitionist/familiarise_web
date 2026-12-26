---
title: Organisation audit log
type: reference
band: 50-operations
audience: engineers who write an audit row or show one to a member
status: live
last-reviewed: 2026-12-24
---

# Organisation audit log

What does an organisation's audit log record, who reads which rows, and in what words? The log is the `OrgAuditLog` table, one row for each change or access that the organisation may see. Engineering failures go to a separate stream that no organisation route reads ([system events](04-system-events.md)).

## 1. From a change to a reader

Look for where a row is narrowed by role before anything is shown.

```mermaid
flowchart TD
  accTitle: From a change to a reader of the audit log
  accDescr: A route, job or webhook handler writes a row. A role scope drops the rows a reader may not see. On screen the row is put into words and scrubbed. The CSV export only scrubs it.
  W["Route, job or<br/>webhook handler"] -->|writes| T[("OrgAuditLog")]
  T --> S["auditRowScope(role)<br/>drops rows"]
  S --> D["describeAuditRows<br/>names, money, dates"]
  S --> C["CSV export<br/>stored wording"]
  D --> X["sanitize<br/>description and details"]
  C --> X
  X --> R["Activity log, CSV,<br/>activity feeds"]
  T --> P["prune-audit-logs<br/>after 2 or 8 years"]
```

## 2. What a row holds

| Column                  | Meaning                                                                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `organizationId`        | The organisation. The row blocks deletion of that organisation (`onDelete: Restrict`)                                                     |
| `actorOrgMembershipId`  | Who did it: a membership id, `__admin_stub_<userId>` for a platform admin, or empty for a job. A plain string with no foreign key         |
| `targetOrgMembershipId` | The member the row is about, so it appears on their timeline                                                                              |
| `category`              | One of the `OrgAuditCategory` values. It drives who reads the row and how long it is kept                                                 |
| `action`                | A free string. `lib/enterprise/audit-actions.ts` is the catalogue, but the database does not check it, so a new action needs no migration |
| `description`           | A sentence written for people                                                                                                             |
| `details`               | JSON facts such as ids, old and new values and amounts in paise                                                                           |
| `createdAt`             | When it happened                                                                                                                          |

**The database keeps the log append-only.** The trigger `org_audit_log_append_only` refuses every update, and it refuses the delete of a row younger than two years. The one exception is a transaction that sets `familiarise.org_audit_purge` to `on`. Only the organisation delete route does that, when it hard-deletes a shell that never touched money ([deletion policy](../40-compliance-and-data/02-deletion-policy.md)).

## 3. Which rows each role reads

On the screens and the CSV in section 4, `auditRowScope(role)` in `lib/enterprise/audit-visibility.ts` turns the permission matrix into a query filter. A **money row** is any row in `CONTRACT`, `WALLET`, `INVOICE`, `PAYOUT` or `WEBHOOK`, plus `RATE_CARD_BUMPED`. Every other row is an operations row.

| Role                 | Operations rows | Money rows       | Draft invoice's row |
| -------------------- | --------------- | ---------------- | ------------------- |
| `OWNER`              | yes             | yes              | yes                 |
| `MAINTAINER`         | yes             | yes              | no                  |
| `BILLING_ADMIN`      | no              | yes              | yes                 |
| `MANAGER`, `SUPPORT` | yes             | no               | no                  |
| `MEMBER`             | no              | no               | no                  |
| Platform `ADMIN`     | yes             | yes (reads only) | yes                 |

The grants are `audit.read.ops` and `audit.read.money`. A platform admin reads through the read-only owner stub ([API reference](01-api-reference.md#1-who-is-let-in)).

## 4. Where members read it

| Reader             | Route under `/api/organizations/[orgId]` | Who gets in                                                   | Filters and paging                                                                                                                            | Words |
| ------------------ | ---------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Activity log       | `GET /audit`                             | `audit.read`                                                  | `categories`, `actions`, `actorOrgMembershipId`, `q`, `from`, `to`; opaque `cursor`, `limit` 25 by default, 100 at most                       | yes   |
| CSV export         | `GET /audit/export`                      | `dataExports.people` (`OWNER`, `MAINTAINER`)                  | The same filters, no paging                                                                                                                   | no    |
| Home activity      | `GET /activity`, seeded by the home page | `activity.read` (`OWNER`, `MAINTAINER`, `MANAGER`)            | `category`, `action`, actor, target, `from`, `to`; `cursor` is a row id, `limit` 50 by default, 200 at most. The home page shows the latest 5 | yes   |
| Workspace activity | `GET /api/org-workspace/[id]/activity`   | The caller's own organisations as an `OWNER`, not deactivated | `organizationId`, `category`; `cursor`, `limit` 50 by default, 100 at most. Returns no `details`                                              | yes   |

- `q` searches the **stored** description, not the sentence on screen.
- The `category` filter of `/activity` does not accept `CATALOG` or `WEBHOOK` (400).
- A plan's owner also sees the latest `CATALOG` material changes on that plan, as `orgChanges` in the materials response.

### The CSV export

Its columns are `createdAt, category, action, actor_email, actor_role, target_email, description, details_json`, newest first. Formula characters are neutralised (`escapeCsvField`).

- **It audits itself first.** An `AUDIT_LOG_EXPORTED` row, with the filters and the number of matching rows, is written before the file streams, so a cancelled download still leaves a trace.
- **It stops at 200,000 rows.** The route reads 500 rows at a time, at most 400 times. A longer result ends there with no error. If the `rowCount` on the audit row is above 200,000, the file is cut short: narrow the date range.

## 5. Words and the scrub

The two on-screen feeds and the Audit page rewrite each row (`describeAuditRows`, `lib/enterprise/audit-describe.ts`). It looks up the members, contracts, programs and invoices a page of rows names, one query for each kind, within the rows' organisations, and writes names for ids, money from paise, dates in the viewer's zone and labels for codes. A row written by an older writer therefore reads like a new one, with no backfill. An action the describer does not know keeps its stored text.

**Example.** The stored `Contract <id> auto-expired (effectiveTo=2026-10-19T20:08:36.260Z)` reads "The contract starting 1 Oct 2026 expired on 20 Oct 2026" to a viewer in India.

Every reader in section 4 also scrubs what it shows (`lib/enterprise/audit-sanitize.ts`). The stored row is never changed.

| Field         | What is removed                                                                                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description` | Anything that looks like a Prisma error or type name, a stack frame or a long JSON blob. It becomes `<prefix>: [redacted — engineering details available to platform admins only]` |
| `details`     | The top-level keys `error`, `stack`, `prismaError`, `errorStack` and `rawError`                                                                                                    |

## 6. How long rows are kept

`prune-audit-logs` runs once a day, deletes the oldest rows past their limit in a bounded slice, and writes one `AUDIT_PRUNED` row for each organisation it touched, in the same transaction.

| Kept    | Categories                                                      |
| ------- | --------------------------------------------------------------- |
| 8 years | `INVOICE`, `PAYOUT`, `WALLET`, `CONTRACT`, `CONSENT`            |
| 2 years | `MEMBER`, `SETTINGS`, `CATALOG`, `SYSTEM`, `PROGRAM`, `WEBHOOK` |

The visibility split in section 3 is a different list from the retention split: `CONSENT` is an operations row kept 8 years, and `WEBHOOK` is a money row kept 2.

## 7. Categories and actions

The names below are written today. The catalogue file also declares names that nothing writes, so search for the writer before you build a filter or an alert on a name.

| Category   | Actions written                                                                                                                                                                                                                                                                                        | Note                                                                                                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEMBER`   | `MEMBER_ADDED`, `MEMBER_REMOVED`, `ROLE_CHANGE`, `STATUS_CHANGE`, `INVITE_SENT`, `INVITE_RESENT`, `INVITE_ACCEPTED`, `INVITE_REVOKED`, `INVITE_EXPIRED`, `APPOINTMENT_CANCELLED_FOR_ORG`, `APPOINTMENT_RESCHEDULE_REQUESTED_FOR_ORG`, `APPOINTMENT_ALLOCATED_FOR_ORG`                                  | `INVITE_EXPIRED` comes from the `auth-tokens` job. The last three are an operator acting on a member's booking                                                                                                      |
| `CONTRACT` | `CONTRACT_CREATED`, `CONTRACT_SIGNED`, `CONTRACT_TERMINATED`, `CONTRACT_EXPIRED`, `CONTRACT_SUPERSEDED`, `CONTRACT_AUTO_RENEWED`                                                                                                                                                                       |                                                                                                                                                                                                                     |
| `PROGRAM`  | `PROGRAM_CREATED`, `_PAUSED`, `_RESUMED`, `_CANCELLED`, `_EXPIRED`, `_ARCHIVED`, `_DELETED`, `_SUPERSEDED`, `_ASSIGNED`, `_UNASSIGNED`, `_ASSIGNMENT_UPDATED`, `_ASSIGNMENT_ROLLED`, `ASSIGNMENT_CLOSED_BY_CONTRACT`, `RELATED_PARTY_BOOKING`, `RATE_CARD_BUMPED`                                      | One `_ASSIGNMENT_ROLLED` row for each roll and each close; `details.closed` tells them apart                                                                                                                        |
| `WALLET`   | `WALLET_TOPUP`, `WALLET_TOPUP_CONFIRMED`, `WALLET_REFUND`                                                                                                                                                                                                                                              |                                                                                                                                                                                                                     |
| `INVOICE`  | Invoice generated, issued, overdue, dunning suspended, payment initiated and retired, paid, receipt recorded, cancelled, voided, refunded and exported; purchase order created, updated, closed, cancelled and deleted; `FUNDING_SOURCE_CHANGED`, `BILLING_ACCOUNT_UPDATED`, `REIMBURSEMENTS_EXPORTED` | `INVOICE_VOIDED` carries `details.mode` (`REBILL` or `FORGIVE`). Billing-account edits are filed here, not under `SETTINGS`, so an operations-only reader never sees a credit limit. Dunning reminders write no row |
| `PAYOUT`   | Payout initiated, processed, completed, cancelled, failed, reversed, clawback, status overridden, recipient changed and exported; payout account created and updated                                                                                                                                   | `selfApproved: true` marks a one-person organisation approving its own batch                                                                                                                                        |
| `SETTINGS` | `SETTINGS_CHANGED`, `ORG_SOFT_DELETED`, `SSO_ENABLED`, `SSO_DISABLED`, `SSO_PROVIDER_UPDATED`, `SSO_SIGN_IN_REFUSED`, `DOMAIN_CLAIMED`, `DOMAIN_VERIFIED`, `DOMAIN_RELEASED`, `AUDIT_LOG_EXPORTED`, `CANCELLATION_POLICY_PUBLISHED`                                                                    | A refused sign-in is recorded at most once an hour for each email and code                                                                                                                                          |
| `CONSENT`  | `CONSENT_GRANTED`, `CONSENT_WITHDRAWN`, `CONSENT_WITHDRAWAL_REQUESTED`                                                                                                                                                                                                                                 |                                                                                                                                                                                                                     |
| `CATALOG`  | `CATALOG_PLAN_CREATED`, `_DEACTIVATED`, `_RESTORED`, `PLAN_MATERIAL_ADDED`, `_UPDATED`, `_REMOVED`                                                                                                                                                                                                     | A material row targets the delivering expert's membership                                                                                                                                                           |
| `SYSTEM`   | `VERIFIED`, `SUSPENDED`, `REACTIVATED`, `DEACTIVATED`, `VERIFICATION_REJECTED`, `_RESUBMITTED`, `AUDIT_PRUNED`, `STREAM_*` (recordings, calls, channels, retention), `SUPPORT_CHAT_REVIEWED`, `_INTERVENTION`, `USER_ERASURE_PROCESSED`, `DATA_EXPORT_*`                                               | The stream wind-down job also writes its own two marker actions, which the catalogue does not list                                                                                                                  |
| `WEBHOOK`  | `WEBHOOK_ENDPOINT_CREATED`, `_UPDATED`, `_DELETED`, `_PAUSED`, `_RESUMED`, `WEBHOOK_SECRET_ROTATED`, `WEBHOOK_DELIVERY_FAILED`, `_REDELIVERED`                                                                                                                                                         | A successful delivery writes no row ([webhooks](../40-compliance-and-data/04-outbound-webhooks.md))                                                                                                                 |

## 8. Rows the code reads back

Some rows are not only history: other code looks them up. Renaming such an action, or a key in its `details`, changes behaviour, and pruning a row ends what it remembered.

| What reads it                          | Row it looks for                                                   |
| -------------------------------------- | ------------------------------------------------------------------ |
| The two-person rule on payout approval | `PAYOUT_INITIATED` by `details.payoutId`, to find who made a batch |
| Bulk invitation import                 | A recent `MEMBER` row with the same `details.importId` and email   |
| Restoring a suspended expert's plans   | The last `STATUS_CHANGE`, `details.plansWithdrawnAt`               |
| Open consent withdrawal requests       | `CONSENT_WITHDRAWAL_REQUESTED`                                     |
| Throttle on refused SSO sign-ins       | `SSO_SIGN_IN_REFUSED` within the last hour                         |
| Chat access after an erasure           | `USER_ERASURE_PROCESSED`, `details.previousStatus`                 |
| Stream wind-down of a deactivated org  | Its own two marker rows                                            |

## 9. Decisions

### Why only a billing manager sees a draft invoice

**Decided** 19 November 2026 by the owner. **Enforced by** `visibleInvoiceWhere(role)` in `lib/enterprise/invoice-visibility.ts` and `auditRowScope(role)` in `lib/enterprise/audit-visibility.ts`.

A draft is not issued, has no legal PDF and is not owed, so it tells a reader who cannot act on it nothing. Who may see it comes from the permission matrix: the holders of `billing.manage`, `OWNER` and `BILLING_ADMIN`. The rule covers the invoice list, detail, PDF, CSV export, a purchase order's linked invoices, the billing account's invoice count and the usage panel, which shows "On an invoice not yet issued" instead of the number. On the Audit page, its CSV and the activity feeds it also covers the audit row written when a draft is created, whose description names the draft. A request for a draft by id answers 404; a billing manager asking for a draft's PDF gets 409 `INVOICE_NOT_ISSUED`. Totals do not change, because "Outstanding" never counted drafts.

| Considered                        | Why not                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------- |
| Hide drafts only in the interface | The API and the CSV export would still hand them out                          |
| Hide drafts from every role       | Billing managers are the people who cancel a draft or ask for it to be issued |

**Example.** Wipro's draft WIPRO-2026-0001 is for ₹1,18,000.00 (11,800,000 paise). Samantha Anderson, its owner, sees it. A maintainer of Wipro sees neither the invoice nor its creation row.

### Why engineering detail is kept out of this log

**Enforced by** the failure paths writing prose here and the raw error to `SystemEvent`, and by the scrub in section 5.

A single log would show engineering errors to members. A raw Prisma error lists model names, so an organisation could learn the schema by provoking errors. So a failure writes "Data export bundle could not be generated" here and the stack trace to the other table, keyed by the same job id.

| Considered                   | Why not                                                            |
| ---------------------------- | ------------------------------------------------------------------ |
| One log, scrubbed on reading | A scrub only knows the patterns it was taught, so it is the backup |

## Where in code

- Table and trigger: `OrgAuditLog` in `prisma/schema.prisma`, `prisma/migrations/0_baseline_08_organisation_guards/migration.sql`.
- Rules: `lib/enterprise/audit-actions.ts`, `lib/enterprise/audit-visibility.ts`, `lib/enterprise/invoice-visibility.ts`, `lib/enterprise/audit-describe.ts`, `lib/enterprise/audit-sanitize.ts`.
- Readers: `app/api/organizations/[orgId]/audit/route.ts`, `app/api/organizations/[orgId]/audit/export/route.ts`, `app/api/organizations/[orgId]/activity/route.ts`, `lib/data/org-activity.ts`, `lib/data/org-workspace.ts`.
- Retention: `scripts/cleanup/prune-audit-logs.ts`.
- Tests: `__tests__/enterprise/audit-describe.test.ts`, `__tests__/enterprise/audit-sanitize.test.ts`, `__tests__/db/org-audit-draft-scope.db.test.ts`, `__tests__/db/audit-guard-triggers.db.test.ts`.

## Deprecated & Superseded Approaches

- Every billing reader once saw draft invoices, in the list, the exports and the audit trail.
- `EXPERT_APPLIED`, `EXPERT_APPROVED` and `EXPERT_REJECTED` and the `OrgAuditAction` enum are gone: experts join by invitation.
- `DATA_EXPORT_DOWNLOADED` rows remain as written; the present action records only that a link was requested.
