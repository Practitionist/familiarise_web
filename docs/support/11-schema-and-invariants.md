---
title: Schema and invariants reference
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# Schema and invariants reference

This page answers one question: which table holds each support fact, and what stops it from being wrong? "Database" means a constraint, index or trigger that holds whatever the code does. "App" means shared TypeScript, so a new writer must call the same helper.

## Entity map

Look for the one row everything hangs from, `SupportCase`, and the two links that are not foreign keys.

```mermaid
erDiagram
  accTitle: Support tables
  accDescr: A support case owns its messages, events, subjects, evidence requests, decisions, refund recommendations, attachments and chat grants, links to a problem case, and holds earnings by a source reference.
  SupportCase ||--o{ SupportCaseMessage : "transcript"
  SupportCase ||--o{ SupportCaseEvent : "timeline"
  SupportCase ||--o{ SupportCaseSubject : "links"
  SupportCase ||--o{ SupportCaseEvidenceRequest : "asks"
  SupportCase ||--o{ SupportCaseDecision : "decides"
  SupportCase ||--o{ SupportFinancialRecommendation : "recommends"
  SupportCase ||--o{ SupportCaseAttachment : "files"
  SupportCase ||--o{ SupportCaseChatAccess : "chat grants"
  SupportCase |o--o{ SupportCase : "problem of"
  SupportCaseDecision |o--o{ SupportCase : "appealed by"
  SupportCaseDecision |o--o| SupportCaseDecision : "supersedes"
  SupportFinancialRecommendation |o--o| Refund : "executes as"
  SupportFinancialRecommendation }o--|| Payment : "on"
  SupportCase ||--o{ EarningsHold : "holds (sourceRef)"
```

A support payout hold is an `EarningsHold` row with `reason = SUPPORT_CASE` and `sourceRef` set to the case id. An appeal against a moderation action links through `appealOfModerationActionId`.

## Tables

`SupportCase` columns, grouped by what they are for:

| Columns                                                                                                                                                                      | Purpose                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `referenceNumber`                                                                                                                                                            | `FAM-<IST year>-<6 digits>`, unique, allocated from `SupportCaseCounter` in the case's own transaction                                                        |
| `clientIntakeId`                                                                                                                                                             | Retry key of the intake, unique per submitter                                                                                                                 |
| `title`, `description`, `category`, `flowKey`, `currentNodeId`                                                                                                               | What the case is about and where its guided flow stands                                                                                                       |
| `flowReason`, `flowReasonAt`                                                                                                                                                 | The reason a no-show flow reached, and when it was answered. A counted reason is never replaced ([a no-show report](01-intake-and-flows.md#a-no-show-report)) |
| `activeChannel`                                                                                                                                                              | `SELF_SERVE` or `HUMAN`. `AI` is in the enum and unused. It only moves to `HUMAN`                                                                             |
| `issueType`, `priority`, `status`, `caseKind`, `problemCaseId`                                                                                                               | Triage, [status](02-case-lifecycle.md), and the incident-to-problem link                                                                                      |
| `requesterUserId`, `submitterUserId`, `organizationId`, `ownershipScope`, `scopeKey`                                                                                         | Who it is about, who filed it and which [scope](09-org-scopes-and-visibility.md) owns it                                                                      |
| `appointmentId`, `appointmentOccurrenceId`, `assignedToId`                                                                                                                   | Booking link and assignee                                                                                                                                     |
| `receivedAt`, `ackDueAt`, `acknowledgedAt`, `resolutionDueAt`, `statutoryDueAt`, `reopenedAt`, `deadlinePolicy`, `firstAgentReplyAt`, `awaitingUserSinceAt`, `pausedSeconds` | [Clocks](01-intake-and-flows.md#references-and-clocks)                                                                                                        |
| `resolvedAt`, `closedAt`, `deletedAt`, `autoCloseLastAttemptAt`, `legalHoldAt`                                                                                               | Lifecycle stamps. `closedAt` starts the [purge clock](08-privacy-and-retention.md), and a legal hold blocks the purge                                         |
| `messageSeq`, `lastMessageAt`, `csatRating`, `csatAt`                                                                                                                        | Message numbering, the newest-message guard and the rating                                                                                                    |
| `callbackPhone`, `callbackWindow`, `externalRequesterEmail`, `externalRequesterName`                                                                                         | Callback request, and the contact of a complainant without an account                                                                                         |
| `appealOfDecisionId`, `appealOfModerationActionId`, `moderationReportId`                                                                                                     | What an appeal is against, and the report a case was opened from                                                                                              |

| Table                            | Holds                                                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `SupportCaseSubject`             | Typed links: appointment, occurrence, payment, refund, invoice, organisation, account                                                       |
| `SupportCaseMessage`             | The transcript: `seq`, sender, body, `isInternal`, `clientTurnId`, metadata                                                                 |
| `SupportCaseEvent`               | The typed audit timeline (`SupportCaseEventKind`) with from and to values and a note                                                        |
| `SupportCaseEvidenceRequest`     | A private question to one person, its deadline and answer                                                                                   |
| `SupportCaseDecision`            | Outcome, explanation, private rationale, `appealUntil`, `supersedesDecisionId`                                                              |
| `SupportFinancialRecommendation` | Payment, paise, reason, `releasesSeat`, `sessionsRemoved`, `coveredOccurrenceIds`, `purpose`, review verdict, void stamps, `refundId`       |
| `SupportCaseAttachment`          | File metadata: `storagePath`, `completedAt`, `deletedAt`. A payout account's name approval may rest on one (`PayoutAccount.nameDocumentId`) |
| `SupportCaseChatAccess`          | The append-only log of staff chat grants                                                                                                    |
| `SupportFlowOutcome`             | One row per terminal guided turn, counts only, no message bodies                                                                            |
| `SupportCaseCounter`             | The next reference number per IST year                                                                                                      |

Evidence, decisions, recommendations, attachments, chat grants and events keep their case with `onDelete: Restrict`, so a case with formal history cannot be hard-deleted. Erasure scrubs it instead ([privacy](08-privacy-and-retention.md#erasure)).

## Rules and what enforces them

The first group is enforced by the database. Folders are under `prisma/migrations/`; "trust" means `0_baseline_10_support_trust_guards`, and "schema" a unique index in `prisma/schema.prisma`.

| Rule                                                                                                                                                                  | Enforcer                                                                                                   | Declared in                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| One open, undeleted case per scope, organisation, scope key, requester, submitter and category (nulls equal)                                                          | `support_case_open_scope_key`                                                                              | trust                                                                                     |
| At most one primary subject per case                                                                                                                                  | `support_case_subject_primary_key`                                                                         | trust                                                                                     |
| A category or flow key; an occurrence implies an appointment; only incidents link to a problem; CSAT 1 to 5                                                           | `support_case_scope_and_shape_chk`, `support_case_csat_range`                                              | trust                                                                                     |
| A non-personal case names an organisation; at most one appeal target                                                                                                  | `support_case_ownership_and_appeal_shape`                                                                  | trust                                                                                     |
| A message number is used once; a retried turn is stored once                                                                                                          | `(caseId, seq)`, `(caseId, clientTurnId)`                                                                  | schema                                                                                    |
| Intake, appeal, evidence, decision and recommendation retries are stored once                                                                                         | `(submitterUserId, clientIntakeId)`, `(appealOf…, submitterUserId)`, `(caseId, clientActionId)`            | schema                                                                                    |
| Events are never rewritten; only the note and actor may be cleared                                                                                                    | `support_case_event_append_only`                                                                           | trust                                                                                     |
| Decisions are never updated or deleted; a case has one original decision, superseded at most once                                                                     | `support_case_decision_immutable`, `support_decision_one_original_per_case`, unique `supersedesDecisionId` | trust, schema                                                                             |
| Decided fields are all set or all empty; a void needs a decided, unapproved row; amount not negative                                                                  | `support_recommendation_shape`                                                                             | trust                                                                                     |
| One undecided recommendation per payment; one refund per recommendation                                                                                               | `support_recommendation_one_open_per_payment`, unique `refundId` (and `Refund.dedupeKey`)                  | trust, schema                                                                             |
| At least one session removed, if any; covered sessions within the count; no purpose on a session-count refund                                                         | `support_recommendation_sessions_removed_min`, `support_recommendation_purpose`                            | trust, `20261222180000_refund_purpose`                                                    |
| A plan's refunded sessions stay between 0 and its total                                                                                                               | `mentorship_sessions_refunded_range`                                                                       | `0_baseline_04_booking_guards`, renamed by `20261224040000_rename_retired_words_contract` |
| An attachment hangs on a message or an evidence request, not both; size not negative                                                                                  | `support_case_attachment_shape`                                                                            | trust                                                                                     |
| A hold freezes exactly one expert or organisation earning; one active hold per earning, reason and source                                                             | `earnings_hold_one_earning`, `earnings_hold_active_expert_key`, `earnings_hold_active_org_key`             | `0_baseline_07_earnings_tax_guards`; the expert key renamed by the same contract          |
| An ended grant names a reason; only an intervention carries Stream stamps; open-case access is read-only; a grant names at least one user and expires after it starts | `support_chat_access_shape`                                                                                | trust                                                                                     |
| Chat grants are never deleted and only gain end, join and notice stamps                                                                                               | `support_chat_access_append_only`                                                                          | trust                                                                                     |
| One Familiarise Support seat per channel; one live read grant per operator and case                                                                                   | `support_chat_one_live_intervention_per_channel`, `support_chat_one_live_read_per_operator`                | trust                                                                                     |
| One sweep runs at a time                                                                                                                                              | `SystemJobExecution_running_jobName_key`                                                                   | `0_baseline_11_platform_guards`                                                           |

`support_case_open_scope_key` has no `@@unique` twin in the schema, on purpose. The same folder also has partial indexes that only keep the sweep's scans cheap (`support_case_closed_at_idx`, `support_chat_access_*_idx`). Do not write an application reconciler for any rule above (`AGENTS.md` section 1.3).

These rules are enforced in application code. A new writer calls the same helper:

| Rule                                                                                                                                | Enforcer                                                                                                                                                        | Detail                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Only listed status moves by listed actors; a decided case never reopens                                                             | `CASE_TRANSITIONS`, `reopenRefusalTx()`                                                                                                                         | [lifecycle](02-case-lifecycle.md)                                     |
| No write overwrites a newer version; a staff reply never crosses an unseen customer message                                         | Compare-and-set on `updatedAt` and `lastMessageAt`                                                                                                              | [lifecycle](02-case-lifecycle.md#messages-and-concurrency)            |
| The channel never leaves `HUMAN`                                                                                                    | No writer sets another value                                                                                                                                    | [lifecycle](02-case-lifecycle.md)                                     |
| Decisions are superseded only inside the window; self-review needs a reason; money matches                                          | `supersedeDecisionTx()`, `selfReviewReasonTx()`, `assertDecisionMatchesMoney()`, `assertNoOpenRecommendation()`                                                 | [decisions](03-decisions-appeals-and-supersede.md)                    |
| Staff refund caps; one admin decides alone above them; no support refund during a live chargeback; money doors close in maintenance | `assertBoundedRefund()` under the Redis locks `staff-refund:<userId>` and `staff-refund-booking:<appointmentId>`, `quoteCaseRefund()`, `assertMoneyDoorsOpen()` | [money remedies](05-money-remedies.md)                                |
| Holds release at resolution only with step-up and open doors, and never over an open recommendation                                 | `holdReleaseRefusalTx()`, `systemCloseHoldRefusalTx()`                                                                                                          | [money remedies](05-money-remedies.md#payout-holds)                   |
| Private cases stay private; organisation cases follow current membership                                                            | `canCorrespondOnCase()`                                                                                                                                         | [scopes](09-org-scopes-and-visibility.md)                             |
| An evidence recipient never sees the transcript and answers once                                                                    | Evidence routes, compare-and-set on `respondedAt`                                                                                                               | [evidence](04-evidence-and-attachments.md)                            |
| Files match their declared type and are served by 60-second signed links                                                            | `headMatchesMimeType()`, `attachmentDownload()`                                                                                                                 | [evidence](04-evidence-and-attachments.md#attachments)                |
| Nothing under hold is purged; a purge writes nothing unless every file is gone                                                      | `purgeEligibleWhere()` under a row lock, verified deletes                                                                                                       | [privacy](08-privacy-and-retention.md)                                |
| No transcript page without its audit row                                                                                            | Strict `recordSystemEvent()`                                                                                                                                    | [chat access](06-chat-access-and-intervention.md)                     |
| While an intervention is live, parties cannot change members or clear the chat                                                      | Stream per-channel grants (`syncSupportBoundary()`)                                                                                                             | [chat access](06-chat-access-and-intervention.md#the-stream-boundary) |
| A notice exists only if its change committed, and is sent once                                                                      | Staged in the transaction, unique outbox `transactionId`                                                                                                        | [notifications](10-notifications.md)                                  |

## How to verify

- Unit and route tests: `npx vitest run __tests__/support`, plus `__tests__/backoffice/support-*` and `__tests__/compliance/support-*`. Most mock Prisma, so they prove the application rules, not the database ones.
- Database rules: `__tests__/db/support/*.db.test.ts` and `__tests__/db/audit-guard-triggers.db.test.ts`, run by CI's `db-tests` job or locally as [the database tier](../testing/vitest.md#the-database-tier) describes. The tier refuses to start unless `CI=true` and `DATABASE_URL` names a database called `ci` on localhost (`assertDisposableDatabase()` in `__tests__/db/guard.ts`), so it can never run against a shared database.
- A database that lacks an object the migrations declare: `DATABASE_URL=<url> npm run db:check` (`scripts/ci/check-db-sidecars.ts`, read-only).

## Where in code

`prisma/schema.prisma`, the migration folders named above, `scripts/ci/check-db-sidecars.ts`, `lib/support/reference.ts`.

## Deprecated & Superseded Approaches

- `SupportTicket`, `SupportResponse`, `SupportTicketAttachment`, `AppointmentSupportThread`, `SupportMessage`, `SupportTicketCounter` and `SupportCaseLegacyAlias` were dropped; seed canonical cases (`prisma/seedFiles/9b-create-support-cases.ts`).
- `SupportPaymentHold` became `EarningsHold` with reason `SUPPORT_CASE`.
- Mutable decisions became append-only rows with a superseding correction.
- There is no `ON_HOLD` status and no `DUPLICATE_CLOSED` event; marking a duplicate writes a plain `STATUS_CHANGED`.
- `ops_action_proposal_one_open_key` belongs to `OpsActionProposal`, which nothing writes.
- Deflection was once read from thread status; `SupportFlowOutcome` replaced that.
- Status writes once read a row and then updated it; writers now use compare-and-set.
- A separate SQL sidecar file once held these guards; they are migrations now.
