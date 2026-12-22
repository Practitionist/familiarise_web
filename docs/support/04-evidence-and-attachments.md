---
title: Evidence requests and attachments
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-10-23
---

# Evidence requests and attachments

When a customer complains about a session, staff usually need the other side's account. An **evidence request** asks one delivering party, such as the expert or a host-organization operator, a private question with a deadline. The recipient answers once, in their own workspace, and never sees the customer's conversation. **Attachments** are the files a correspondent or an evidence recipient adds to a case; they live in a private bucket, are checked by their first bytes, and are only ever served through short-lived signed links.

## Evidence requests

### Who can be asked

`evidenceRecipientsByAppointment()` in `lib/support/case-actions.ts` lists the eligible recipients for the case's booking:

- consultant participants with status CONFIRMED or ATTENDED;
- the plan's consultant (consultation, subscription, webinar or class plan);
- ACCEPTED collaborators with tier PRESENTER on webinar and class plans (crew never answers for a session);
- ACTIVE OWNER, MAINTAINER, MANAGER and SUPPORT members of the host organization of a captured payment on the booking (`CAPTURED_PAYMENT_WHERE` in `lib/support/evidence-parties.ts`: SUCCEEDED and not deleted). A failed or abandoned payment makes no organization a party.

Banned users are excluded. A case with no booking has no eligible recipients. The delivering-party part is `deliveringPartiesByAppointment()` in `lib/support/evidence-parties.ts`, which chat access also uses.

Thread access is separate from evidence access. A presenter collaborator answers only the evidence request addressed to them; no collaborator can read or reply to a case another person opened, or gets a case notice about it ([organization scopes and visibility](09-org-scopes-and-visibility.md)). The request does tell its recipient that a case exists: they get a bell when asked and when a decision is ready, and their evidence page shows the booking, whether the case is closed and its decisions, never the messages. Being an evidence recipient never grants the thread. A host-organization operator who is only asked for evidence still sees only their own prompt and answer, and the evidence page never returns the case messages.

### Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Pending: REQUEST_EVIDENCE (dueAt = min(requested or now + 48 h, statutory deadline))
    Pending --> Answered: recipient answers before dueAt
    Pending --> Overdue: dueAt passes
    Overdue --> Answered: recipient answers late (flagged late)
    Pending --> Cancelled: CANCEL_EVIDENCE
    Overdue --> Cancelled: CANCEL_EVIDENCE
    Answered --> [*]
    Cancelled --> [*]
```

**Request.** `requestEvidenceTx()` refuses a recipient outside the eligible list (400 `INVALID_RECIPIENT`). The deadline is the requested time, or 48 hours from now by default, but never later than the case's statutory deadline. If that is already in the past the request is refused (409 `DEADLINE_PASSED`), because the case needs immediate review instead. The request writes `EVIDENCE_REQUESTED` and stages a bell to the recipient keyed `evidence-request:<requestId>` that links to `/dashboard/evidence/<requestId>`, not to the case. A retry with the same `clientActionId` returns the same request; the same key with another recipient or prompt is 409 `IDEMPOTENCY_KEY_REUSED`.

**Overdue.** The sweep sends the requesting operator one "Evidence response overdue" bell ([SLA sweep](07-sla-sweep.md#8-overdue-evidence)). An overdue request is also a verified basis for a chat intervention.

**Answer.** `POST /api/support/evidence/[requestId]` (`app/api/support/evidence/[requestId]/route.ts`) accepts one answer of 1–10,000 characters with a `clientTurnId`, rate-limited to 5 per hour. It refuses a cancelled, answered, resolved or deleted request (409) and a recipient who is no longer an eligible party (403 "Your delivery or organization access has changed"). It compare-and-sets the case `updatedAt` and then `respondedAt IS NULL AND cancelledAt IS NULL`, so it is answered exactly once. A late answer is accepted and flagged. It writes a `VISIBILITY_CHANGED` event with the note "Evidence received: <id>" (plus "(late)") and bells the assignee, or the operator who asked.

**Cancel.** `CANCEL_EVIDENCE` compare-and-sets `cancelledAt` on an unanswered request and writes `EVIDENCE_CANCELLED` with the reason.

**Decision.** When the case is decided, each evidence recipient gets their own bell keyed `decision:<decisionId>:<recipientUserId>`, linking to their evidence page. They may appeal the decision; their appeal is always PERSONAL ([decisions](03-decisions-appeals-and-supersede.md#appeals)).

```mermaid
sequenceDiagram
    autonumber
    participant St as Staff
    participant DB as Postgres
    participant H as Hannah (expert)
    St->>DB: REQUEST_EVIDENCE to Hannah, prompt (Serializable case action)
    DB->>DB: EVIDENCE_REQUESTED event, bell evidence-request:id staged
    DB-->>H: bell links to /dashboard/evidence/id
    H->>DB: GET evidence request (prompt, due date, booking title, decisions only)
    H->>DB: POST answer with clientTurnId
    DB->>DB: CAS case updatedAt, CAS respondedAt, VISIBILITY_CHANGED "Evidence received"
    DB-->>St: bell to assignee
```

### What the recipient sees

`GET /api/support/evidence/[requestId]` returns the prompt, due date, their own answer, the cancel date, whether the case is closed, the case's decisions (id, outcome, `appealUntil`, date) and the booking's title, start time and organization name. It never returns the case messages. A non-recipient, or a recipient who has stopped being eligible, gets 404. `GET /api/support/evidence` lists up to 100 of the caller's requests; with an `organizationId` it scopes to bookings that organization sponsors or hosts (`evidenceAppointmentScope()` in `lib/support/evidence-scope.ts`).

## Attachments

### Policy

| Rule          | Value                                                                                                                                                                                             | Where                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Bucket        | `support-attachments`, private; storage enforces the size and type list on signed uploads.                                                                                                        | `lib/support/attachment-policy.ts`, `lib/support/case-attachments.ts` |
| Types         | PDF, JPEG, PNG, WebP, plain text, Word (.docx).                                                                                                                                                   | `SUPPORT_ATTACHMENT_MIME_TYPES`                                       |
| Size          | 20 MiB per file.                                                                                                                                                                                  | `SUPPORT_ATTACHMENT_MAX_BYTES`                                        |
| Content check | The first 512 bytes must match the declared type (PDF `%PDF-`, JPEG `FF D8 FF`, PNG signature, WebP `RIFF…WEBP`, DOCX `PK`); text must have no control characters other than tab and line breaks. | `headMatchesMimeType()`                                               |
| Count         | At most 20 files per uploader per case, counting completed files and pending ones from the last 24 hours.                                                                                         | `app/api/support/cases/[caseId]/attachments/route.ts`                 |
| Rate          | 10 upload starts per minute per user (`documentUploadLimiter`).                                                                                                                                   | same                                                                  |
| Path          | `support-cases/<caseId>/<uuid>`, unique.                                                                                                                                                          | `SupportCaseAttachment.storagePath`                                   |
| Download      | A redirect to a 60-second signed URL with `Cache-Control: private, no-store`.                                                                                                                     | `app/api/support/attachments/[attachmentId]/route.ts`                 |

There is no virus scanning; the first-bytes check is the only content check.

### Upload, confirm, download

```mermaid
sequenceDiagram
    autonumber
    participant U as Uploader
    participant API as attachments route
    participant DB as Postgres
    participant ST as Supabase Storage
    U->>API: POST name, type, size (messageId or evidenceRequestId)
    API->>DB: access check, Serializable count of 20, pending row
    API-->>U: 201 signed upload URL
    U->>ST: upload bytes directly
    U->>API: PUT confirm
    API->>ST: object info and first 512 bytes
    alt size, type or first bytes do not match
        API->>DB: CAS pending live row to tombstone
        API->>ST: remove object only after winning claim
        API-->>U: 400
    else match
        API->>DB: CAS case updatedAt, set completedAt
        API-->>U: 200
    end
```

- **Who may upload.** Staff with `tickets.manage`; anyone who can correspond on the case; and, for an evidence attachment, the request's recipient while still an eligible party (`attachmentCaseAccess()`). An erased uploader is refused with 404: the grant locks their `User` row first (`lockUnerasedUserTx()`). An attachment belongs to at most one message or one evidence request; the database enforces it with `support_case_attachment_shape`.
- **Closed records.** Upload is refused (409 "This evidence record is closed") on a CLOSED case or a cancelled or answered request.
- **Confirm.** `PUT` is idempotent for completed live evidence, including after case/request closure. Pending evidence still fails on closure. An unreadable head returns 503 and can be retried; a mismatch claims the pending row before removing bytes. A finaliser that loses ownership to cleanup returns 409.
- **Listing.** Only completed, non-deleted files are listed; customers never see files on internal notes.
- **Delete.** An uploader may withdraw only a pending upload. Submitted evidence stays with the case (409 once the file is completed, the case is decided or closed).
- **Retention.** Confirmed files are deleted only by the [evidence purge](08-privacy-and-retention.md#the-evidence-purge), 1 year after the case closes, never on erasure; [erasure](08-privacy-and-retention.md#erasure) tombstones only the person's unconfirmed uploads. The daily storage reconciliation (`scripts/cleanup/reconcile-document-storage.ts`) protects only objects whose row is live (not tombstoned, and completed or pending for under 24 hours) and removes other objects older than 7 days.

### Finalisation and cleanup ownership

The pending row exists before its direct upload URL is issued. Finalisation
requires `deletedAt IS NULL`; cleanup conditionally tombstones expired pending
rows and rereads live references before each removal batch of at most 100 paths.
A completed row wins over a stale orphan snapshot, while a cleanup claim prevents
an in-flight finaliser from publishing bytes that are being removed.

Storage deletion happens outside the finalisation transaction. Failed or
interrupted deletion retains the tombstone for a later grace-eligible sweep;
finalisation cannot revive it, and the user needs a new upload. A fresh rejected
object whose immediate removal fails still waits for the existing seven-day
object grace. Unique server-generated paths and retained tombstones prevent reuse.

Finalisation repeats evidence eligibility using its transaction client after the
separate preflight read. Ownership/removal batches run sequentially. The crawler
still lists whole buckets: the 100-path batch size does not bound its complete
invocation. Verify both finalisation/cleanup race orderings and completed replay
before changing these rules; `__tests__/support/attachment-ownership.test.ts`
covers those cases. Rollback must retain tombstones and cannot restore bytes
already removed by storage.

## Invariants

| Rule                                                                                 | Enforcer                                                                        | Test                                                                                                                 |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Only eligible parties are asked, and they lose access when they stop being eligible. | App: `requestEvidenceTx()`, the evidence routes, `attachmentCaseAccess()`.      | `__tests__/support/evidence-route-authz.test.ts`, `__tests__/support/org-filed-subject-and-evidence-parties.test.ts` |
| Recipients never see the case transcript through the evidence page.                  | App: the evidence GET projection; thread access comes only from correspondence. | `__tests__/support/evidence-route-authz.test.ts`                                                                     |
| An evidence request is answered once.                                                | App: compare-and-set on `respondedAt IS NULL AND cancelledAt IS NULL`.          | `__tests__/support/evidence-route-authz.test.ts`                                                                     |
| One request per `(caseId, clientActionId)`.                                          | The database: `@@unique([caseId, clientActionId])`.                             | `__tests__/support/lifecycle-decisions.test.ts`                                                                      |
| An attachment hangs off at most one message or request; size is not negative.        | The database: `support_case_attachment_shape`.                                  | No dedicated test.                                                                                                   |
| A file's first bytes match its type.                                                 | App: `headMatchesMimeType()` at confirm.                                        | `__tests__/support/attachment-verification.test.ts`                                                                  |
| Finalisation and cleanup cannot both own the same pending row.                       | App: conditional completion/tombstone and live-reference readback.              | `__tests__/support/attachment-ownership.test.ts`                                                                     |
| Files are served only through access-checked, 60-second signed links.                | App: `attachmentDownload()`.                                                    | `__tests__/support/route-authz-matrix.test.ts`                                                                       |

The 20-file cap has no dedicated test.

## Where in code

- `lib/support/case-actions.ts`: `requestEvidenceTx()`, `cancelEvidenceTx()`, `evidenceRecipientsByAppointment()`.
- `app/api/support/evidence/route.ts`, `app/api/support/evidence/[requestId]/route.ts`, `lib/support/evidence-scope.ts`.
- `lib/support/attachment-policy.ts`, `lib/support/case-attachments.ts`, `app/api/support/cases/[caseId]/attachments/route.ts`, `app/api/support/attachments/[attachmentId]/route.ts`.

## Deprecated & Superseded Approaches

- **Ticket attachment wrappers and legacy URL signing.** Attachments used to be wrapped per ticket, with stored URLs, aliases and a legacy signing path. They are now `SupportCaseAttachment` rows on the case with private storage metadata, and every download goes through the access-checked route. Test fixtures with the old `support-tickets/` storage prefix are the only trace.
- **No evidence record.** The old ticket and thread tables had no evidence model, so the other party's account could only arrive as messages. The canonical case added `SupportCaseEvidenceRequest`, with its own page and bell, linked to the case but never showing the customer's correspondence.
- **Trusting the declared type, and uploads that ignored note visibility.** Uploads were accepted on the browser's MIME type, without bucket limits, and a staff file attached while writing a private note was visible to the customer. The bucket now enforces size and type, confirmation checks the first bytes, and attachments follow the visibility of the message they belong to.
