---
title: Evidence requests and attachments
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-26
---

# Evidence requests and attachments

This page answers one question: who can be asked for evidence, and how is a file checked and served?

When a customer complains about a session, staff usually need the other side's account. An **evidence request** asks one person who delivered the booking a private question with a deadline. They answer once, on their own page, and never see the customer's conversation. **Attachments** are files added to a case or to an answer. They live in a private bucket and are served only through short-lived links.

## Who can be asked

`evidenceRecipientsByAppointment()` in `lib/support/case-actions.ts` lists the people who may be asked about the case's booking. A case with no booking has nobody to ask, and a banned user is never listed.

| Person                               | Condition                                                                                                                                                                     |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An expert on the booking             | Their seat is `CONFIRMED` or `ATTENDED`                                                                                                                                       |
| The plan's expert                    | Always, for any kind of plan                                                                                                                                                  |
| A co-presenter of a webinar or class | An `ACCEPTED` collaborator of tier `PRESENTER`. Crew never answers for a session                                                                                              |
| An operator of the host organisation | An `ACTIVE` `OWNER`, `MAINTAINER`, `MANAGER` or `SUPPORT` member, where the organisation hosts through a captured payment. A failed or abandoned payment makes nobody a party |

Chat access uses the same list of delivering people (`deliveringPartiesByAppointment()` in `lib/support/evidence-parties.ts`).

Being asked never opens the case. The recipient learns that a case exists, and sees its decisions, but not its messages. A collaborator or an organisation's operator who is only asked for evidence sees only their own question and answer ([scopes](09-org-scopes-and-visibility.md)).

## The life of a request

Look for the ways a request can end without an answer.

```mermaid
stateDiagram-v2
  accTitle: States of an evidence request
  accDescr: A request waits for an answer, becomes overdue, and can still be answered late. Staff may cancel it, and resolving the case closes it to answers until the case is reopened.
  state "Closed to answers" as Shut
  [*] --> Waiting: staff ask, dueAt set
  Waiting --> Answered: answer in time
  Waiting --> Overdue: dueAt passes
  Overdue --> Answered: answer, marked late
  Waiting --> Cancelled: staff cancel
  Overdue --> Cancelled: staff cancel
  Waiting --> Shut: case resolved
  Overdue --> Shut: case resolved
  Shut --> Waiting: case reopened
  Answered --> [*]
  Cancelled --> [*]
```

"Overdue" and "closed to answers" are read from `dueAt` and the case; only the answer and the cancel are stored.

| Step    | Rule                                                                                                                                                                                                         | Refusal                                                                                                                                                                                           |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask     | Due at the time staff choose, or 48 hours from now, and never later than the case's statutory deadline. Writes `EVIDENCE_REQUESTED` and bells the recipient with a link to `/dashboard/evidence/<requestId>` | 400 `INVALID_RECIPIENT`; 409 `DEADLINE_PASSED` when that time is already past, because the case needs review now; 409 `IDEMPOTENCY_KEY_REUSED` for a repeated key with another person or question |
| Overdue | The [sweep](07-sla-sweep.md#8-overdue-evidence) bells the operator who asked, once. An overdue request also allows a [chat intervention](06-chat-access-and-intervention.md#intervention-join-post-leave)    |                                                                                                                                                                                                   |
| Answer  | One answer of 1 to 10,000 characters, at most 5 submissions an hour. A late one is accepted and marked late. Bells the assignee, or the operator who asked if nobody is assigned                             | 409 when the request is answered or cancelled, or the case is resolved or has just changed; 403 when the person is no longer on the list above                                                    |
| Cancel  | Only an unanswered request. Writes `EVIDENCE_CANCELLED` with the reason                                                                                                                                      | 409 `CONFLICT`                                                                                                                                                                                    |
| Decide  | Each recipient whose request was not cancelled gets a bell to their own evidence page, and [may appeal](03-decisions-appeals-and-supersede.md#appeals). That appeal is always personal                       |                                                                                                                                                                                                   |

An answer is stored once because two compare-and-sets must both match: the case's `updatedAt`, and `respondedAt` and `cancelledAt` still empty. A repeat with the same `clientTurnId` gets the first answer's time back. The timeline event is `VISIBILITY_CHANGED` with the note "Evidence received".

**What the recipient sees.** `GET /api/support/evidence/[requestId]` returns the question, the due date, their own answer, whether the case is closed, each decision's outcome and `appealUntil`, and the booking's title, start and organisation. A person who is not the recipient, or is no longer on the list, gets 404. `GET /api/support/evidence` lists up to 100 of the caller's own requests; with an `organizationId` it keeps the bookings that organisation sponsors or hosts.

**Example.** Priya Anderson's case about Hannah Anderson's session is received on Monday 11 January 2027 at 10:05 IST, so its statutory deadline is Monday 18 January, 10:05. Maria Brown (staff) asks Hannah at 10:40, and the answer is due on Wednesday 13 January at 10:40. Hannah answers at 12:00 that day: it is accepted and marked late. Had Maria asked on Sunday 17 January at 18:00, the answer would be due on Monday at 10:05, not two days later.

## Attachments

| Rule     | Value                                                                                                                                                                            | Where                                                 |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Bucket   | `support-attachments`, private. Storage itself enforces the size and the types on a direct upload                                                                                | `ensureSupportEvidenceBucket()`                       |
| Types    | PDF, JPEG, PNG, WebP, plain text, Word (`.docx`)                                                                                                                                 | `SUPPORT_ATTACHMENT_MIME_TYPES`                       |
| Size     | 20 MiB a file                                                                                                                                                                    | `SUPPORT_ATTACHMENT_MAX_BYTES`                        |
| Content  | The stored size and type must equal the declared ones, and the first 512 bytes must match the type's signature. Text must hold no control characters except tabs and line breaks | `headMatchesMimeType()`                               |
| Count    | 20 files per person per case: confirmed ones, and unconfirmed ones from the last 24 hours                                                                                        | `app/api/support/cases/[caseId]/attachments/route.ts` |
| Rate     | 10 uploads started per minute per person                                                                                                                                         | `documentUploadLimiter`                               |
| Path     | `support-cases/<caseId>/<attachmentId>`, made by the server and unique                                                                                                           | the same route                                        |
| Download | A redirect to a signed link that lasts 60 seconds, marked `private, no-store`                                                                                                    | `attachmentDownload()`                                |

**Who may upload and read.** Staff, and anyone who can correspond on the case. A file on an evidence request is for its recipient while they are still on the list above, and for staff. A customer may attach only to their own public message, and never sees a file on an internal note. Nothing is accepted on a closed case or on an answered or cancelled request (409). An erased person cannot start an upload.

**Withdrawing.** The uploader may withdraw a file only while it is unconfirmed and the case is neither decided nor closed. Submitted evidence stays with the case (409). Confirmed files are deleted only by [the evidence purge](08-privacy-and-retention.md#the-evidence-purge). [Erasure](08-privacy-and-retention.md#erasure) removes only the person's unconfirmed uploads.

### Finalisation and cleanup ownership

A database row exists before the upload link is issued, and it is the row, not the bytes, that both sides fight for. Look for the two conditional writes: whichever lands first decides whether the file is evidence or rubbish.

```mermaid
sequenceDiagram
  accTitle: Upload, confirm and the cleanup race
  accDescr: The uploader gets a signed link, uploads directly and confirms. The server checks the file and completes the row only if it is still pending. The cleanup job tombstones an expired pending row with the same condition, so only one of them wins.
  autonumber
  participant U as Uploader
  participant A as App
  participant DB as Postgres
  participant ST as Storage
  participant J as Daily cleanup
  U->>A: POST name, type, size
  A->>DB: count, then pending row
  A-->>U: signed upload link
  U->>ST: upload the bytes
  U->>A: PUT confirm
  A->>ST: read size, type, first 512 bytes
  alt the file does not match
    A->>DB: tombstone if still pending
    A->>ST: remove, only after winning
    A-->>U: 400
  else confirm lands first
    A->>DB: completedAt if still pending
    A-->>U: 200
    J->>DB: row is live, file kept
  else cleanup lands first
    J->>DB: tombstone if still pending
    A->>DB: completedAt matches no row
    A-->>U: 409, upload again
    J->>ST: remove the bytes
  end
```

| Case                                          | What happens                                                                                                                                    |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Confirm repeated after success                | 200 again, even if the case or request has closed since                                                                                         |
| The case or request closed before the confirm | 409. The transaction reads both again, because the first check ran before it                                                                    |
| The file cannot be read yet                   | 503, and the row stays pending: confirm again. Not having read a file is not a mismatch                                                         |
| Nothing was uploaded                          | 409, "Finish uploading the file before confirming it"                                                                                           |
| Storage fails to remove a file                | The tombstone stays, so no confirm can revive the file. A later cleanup removes it, once the object is seven days old. The person uploads again |

The cleanup is `reconcile-document-storage`, once a day ([private bucket sweep](../storage/01-storage-map-and-buckets.md#the-private-bucket-sweep)). It keeps every file whose row is confirmed, or is pending for less than 24 hours. A file whose row is tombstoned or was never confirmed goes once the object is seven days old. It lists the whole bucket, then claims rows and removes files in batches of 100, one batch at a time, and reads the live rows again before each batch. So a file confirmed after the listing is kept.

When you change this code, test both orders of the race and the repeated confirm (`__tests__/support/attachment-ownership.test.ts`). A tombstone must never be cleared, not even when a release is rolled back: the bytes may already be gone.

## Rules and what enforces them

| Rule                                                                       | Enforcer                                                                          | Test                                                                         |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Only a listed person is asked, answers or uploads evidence                 | App: `requestEvidenceTx()`, the evidence routes, `attachmentCaseAccess()`         | `__tests__/support/evidence-route-authz.test.ts`, `evidence-parties.test.ts` |
| A recipient never gets the customer's messages                             | App: the evidence route returns a fixed set of fields                             | `__tests__/support/evidence-route-authz.test.ts`                             |
| A request is answered once                                                 | App: compare-and-set on the case and the request                                  |                                                                              |
| One request per `(caseId, clientActionId)`                                 | Database: unique index                                                            | `__tests__/support/lifecycle-decisions.test.ts`                              |
| A file belongs to at most one message or request; its size is not negative | Database: `support_case_attachment_shape` in `0_baseline_10_support_trust_guards` |                                                                              |
| A file's first bytes match its type                                        | App: `headMatchesMimeType()` at confirm                                           | `__tests__/support/attachment-verification.test.ts`                          |
| A confirm and the cleanup never both win                                   | App: conditional writes on `completedAt` and `deletedAt`                          | `__tests__/support/attachment-ownership.test.ts`                             |
| A file is served only after an access check                                | App: `attachmentDownload()`                                                       | `__tests__/support/route-authz-matrix.test.ts`                               |

## Where in code

- `lib/support/case-actions.ts`: `requestEvidenceTx()`, `cancelEvidenceTx()`, `evidenceRecipientsByAppointment()`.
- `lib/support/evidence-parties.ts`, `evidence-scope.ts`, `attachment-policy.ts`, `case-attachments.ts`.
- `app/api/support/evidence/`, `app/api/support/cases/[caseId]/attachments/route.ts`, `app/api/support/attachments/[attachmentId]/route.ts`.
- `scripts/cleanup/reconcile-document-storage.ts`: `claimSupportOrphanPaths()`.

## Deprecated & Superseded Approaches

- Attachments were wrapped per ticket with stored URLs. Test fixtures with the storage prefix `support-tickets/` are the only trace.
- The other side's account could arrive only as messages, before evidence requests existed.
- An upload was accepted on the browser's word for its type, and a file on a private note was visible to the customer.
