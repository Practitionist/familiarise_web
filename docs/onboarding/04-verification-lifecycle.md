---
title: Verification lifecycle
type: explanation
audience: engineers changing uploads, submissions, staff review or what an unverified expert may do
status: live
last-reviewed: 2026-12-24
---

# Verification lifecycle

How does a document become a decision, and what does verification gate? An expert is listed and bookable only once platform staff have verified their identity and credentials. An expert uploads documents, files a request, and staff approve it, reject it or ask for more.

## Two statuses

| Column                             | Values                                                         | Meaning                                              |
| ---------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------- |
| `ExpertProfile.verificationStatus` | `PENDING_VERIFICATION`, `UNDER_REVIEW`, `VERIFIED`, `REJECTED` | The profile's public standing. Reads gate on it      |
| `ExpertProfileVerification.status` | `PENDING`, `NEEDS_INFO`, `APPROVED`, `REJECTED`, `SUPERSEDED`  | One row per submission. The open one is in the queue |

First the profile. Look for how a request for more information sends it back.

```mermaid
stateDiagram-v2
  accTitle: Profile verification status
  accDescr: A submission moves a profile to under review. A decision makes it verified, rejected or pending again. A moderation action can reject a verified profile, and a rejected profile can submit again.
  [*] --> PENDING_VERIFICATION
  PENDING_VERIFICATION --> UNDER_REVIEW: submit
  REJECTED --> UNDER_REVIEW: submit again
  UNDER_REVIEW --> VERIFIED: approved
  UNDER_REVIEW --> REJECTED: rejected
  UNDER_REVIEW --> PENDING_VERIFICATION: needs info
  PENDING_VERIFICATION --> VERIFIED: unanswered request approved
  PENDING_VERIFICATION --> REJECTED: rejected or 14 days
  VERIFIED --> REJECTED: moderation reject
```

Then one request. Look for the two automatic moves on an unanswered one.

```mermaid
stateDiagram-v2
  accTitle: Verification request status
  accDescr: A new request is pending. Staff approve, reject or ask for information. An unanswered question gets a reminder on day seven and is rejected on day fourteen. Filing again supersedes the open request.
  [*] --> PENDING: submit
  PENDING --> APPROVED: staff
  PENDING --> REJECTED: staff
  PENDING --> NEEDS_INFO: staff, at most 3 rounds
  NEEDS_INFO --> APPROVED: staff
  NEEDS_INFO --> REJECTED: staff, or day 14
  NEEDS_INFO --> SUPERSEDED: expert files again
  note right of NEEDS_INFO
    Day 7: one reminder
  end note
```

## Documents

A document is uploaded straight to storage in two calls, then exists as a `ProfileVerificationDocument` row that no request owns yet. Look for the two places the limits are checked.

```mermaid
sequenceDiagram
  accTitle: Uploading a verification document
  accDescr: The browser asks for a signed staging link, uploads, then commits. The commit checks the bytes, copies the file to a new private key and inserts a row only if the quota still holds.
  participant B as Browser
  participant A as API
  participant S as Storage
  participant D as Database
  B->>A: upload-url (type, size)
  A->>D: allowed to upload, within limits?
  A-->>B: signed staging link
  B->>S: PUT the file
  B->>A: commit
  A->>S: claim copy, check first bytes and size
  alt wrong content
    A->>S: delete the staged file
    A-->>B: refused
  else good
    A->>S: copy to a new private key
    A->>D: recheck limits and insert, Serializable
    alt over a limit
      A->>S: delete both copies
      A-->>B: QUOTA_EXCEEDED or TOO_MANY_OUTSTANDING
    else
      A-->>B: document id
    end
  end
```

| Rule                                                                                             | Enforced by                                                     |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| Who may upload: an expert profile holder, or a person still onboarding or adding the expert side | `canUploadVerificationDoc` (403)                                |
| PDF, PNG, JPEG or WebP, at most 10 MB, and the bytes must match                                  | The body schema, then `verifyDirectUploadedObject` on the claim |
| 40 MB per user over all their rows                                                               | `decideUploadAdmission`, before the link and again at commit    |
| 5 uploads waiting to be submitted                                                                | The same                                                        |
| A submission names at most 10 documents (carried-over ones are not counted)                      | The submit body schema                                          |
| 10 upload links and 20 commits a minute                                                          | The rate limiters                                               |

The commit accepts only a key under the caller's own `verification/<userId>/` folder. A commit repeated for an upload the row already holds returns that row before any storage call. A write whose outcome is unknown keeps both copies, so a retry finds the row or publishes again. Where the files sit among all stores is in [files and media](../start-here/11-files-and-media-hld.md).

**Opening a document.** `GET /api/verification/documents/[id]/download` answers the uploader, the expert who owns the request, `ADMIN` and `STAFF` with a 60-second signed redirect, and anyone else with 404. `?disposition=inline` opens a PDF or image in place; other types are always attachments, on the storage origin, so a stored file cannot run on the application's origin. Rows store no URL: links are built when the row is read.

**Removing one.** The uploader may delete a document that is unlinked, or on a `PENDING` or `NEEDS_INFO` request. For a document with no `uploadedByUserId`, the request's profile owner counts as the owner. The owner's delete removes the file first and answers 502 if storage fails. The sweep removes unlinked uploads after 7 days, and the documents of an approved or rejected request 180 days after the decision.

### Why each document has its own row from the upload

**Enforced by** `uploadedByUserId` on the row and the ownership condition when a request links it.

The row is the unit of ownership: it can be counted against a quota, deleted by its owner, swept when abandoned and purged on erasure. Minting rows from the client's description at submission was rejected, because a submission could then name files nobody owns.

| Column             | Why it is there                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `verificationId`   | Nullable: an upload exists before its request, which is when the wizard uploads. Null means not submitted              |
| `uploadedByUserId` | The owner, and what the 40 MB sum reads (indexed). Nullable only for old rows with no owner, which cannot be re-linked |
| `linkedAt`         | When a submission attached it; with `uploadedAt` it shows how long uploads wait                                        |
| `issue`            | The reason code for an invalid document, so the expert's fix list is fixed sentences and a re-file carries the rest    |

Deleting a request deletes its linked documents, and erasing the uploader takes their uploads. `OTHER` is the reason code for free text; one that keeps recurring under it deserves its own code. `ExpertProfileVerification.reminderSentAt` stamps the day-7 reminder so it is sent once.

**Example.** Hannah uploads three 8 MB scans on Monday 11 January 2027 and submits them that evening. A fourth and a fifth of 10 MB each would take her past 40 MB, so the fifth is refused with `QUOTA_EXCEEDED` until she removes one.

## Submitting

`submitVerificationRequest()` (`lib/verification/submit-request.ts`) is the only writer, for onboarding completion, `POST /api/verification/submit` and `/resubmit`. All steps run in one Serializable transaction with retry, so any refusal leaves nothing behind.

| Step          | What happens                                                                                       | Refusal                     |
| ------------- | -------------------------------------------------------------------------------------------------- | --------------------------- |
| Claim         | A conditional update moves the profile from `PENDING_VERIFICATION` or `REJECTED` to `UNDER_REVIEW` | `NOT_SUBMITTABLE` (409)     |
| Supersede     | The open request becomes `SUPERSEDED` and a new `PENDING` one is created; history only grows       |                             |
| Link          | The listed documents are attached where the caller uploaded them and nothing owns them yet         | `DOCUMENTS_NOT_OWNED` (403) |
| Carry over    | On a re-file, documents staff did not flag move to the new request                                 |                             |
| Need evidence | A request with no document is refused                                                              | `NO_DOCUMENTS` (400)        |

`/resubmit` is only for a `REJECTED` profile. Both routes refuse a back-office account and are limited to 10 an hour per user. The staff bells for a new application are written in the same transaction, so the queue item and its notice exist together; sending them happens after the response. If onboarding cannot file, the profile stays as it was and the expert submits from Settings.

## Deciding

`reviewVerificationTx()` (`lib/verification/review.ts`) is the only writer, behind `PATCH /api/admin/verification/[verificationId]`, an audited door for `users.verify` (`ADMIN` and `STAFF`) that needs a reason for the log. The decision, the document marks, the profile status, the completion score, the expert's bell, the email and the audit row commit in one Serializable transaction. What the reviewer sees and sends is in [the back office](../dashboard/information-architecture.md).

| Decision     | Request      | Profile                |
| ------------ | ------------ | ---------------------- |
| `APPROVED`   | `APPROVED`   | `VERIFIED`             |
| `REJECTED`   | `REJECTED`   | `REJECTED`             |
| `NEEDS_INFO` | `NEEDS_INFO` | `PENDING_VERIFICATION` |

After the commit the expert's public pages are purged and the notices are sent.

| Refusal                                | When                                                                                           |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `ALREADY_DECIDED` (409)                | The row is `APPROVED` or `REJECTED`, or `NEEDS_INFO` is asked again                            |
| `ROUND_CAP` (409)                      | The expert has answered three requests for information, so the next must be final              |
| `INVALID_BODY` (400)                   | A document is marked invalid without a reason code; the writer checks again (`ISSUE_REQUIRED`) |
| `NO_DOCUMENTS` (409)                   | Approving a request with no document                                                           |
| `NOT_FOUND`, `DOCUMENT_NOT_ON_REQUEST` | The request or a marked document is not there                                                  |

A round is a request since the last `APPROVED` or `REJECTED` one that was reviewed and then answered. Reason codes are `UNCLEAR_SCAN`, `EXPIRED`, `NAME_MISMATCH`, `MISSING_PAGE`, `WRONG_TYPE` and `OTHER`, and the expert reads a fixed sentence for each (`lib/labels/verification-labels.ts`). The bell names the decision, including `NEEDS_INFO`, although the profile reads `PENDING_VERIFICATION`, so it cannot hide the question.

**Example.** On Tuesday 12 January 2027 at 10:00 IST staff mark one of Hannah's scans `EXPIRED` and ask for more. Her profile returns to `PENDING_VERIFICATION`. On Thursday she uploads a new scan and submits: the old request becomes `SUPERSEDED`, the two unflagged scans move to the new one, and that is one round. Had she not answered, the sweep would have reminded her on Wednesday 20 January and rejected the request on Wednesday 27 January.

### Why one request is one row and the loop is capped

**Enforced by** `countAnsweredRounds` and `MAX_NEEDS_INFO_ROUNDS`.

A row per submission keeps what was seen and said at each step. Updating a request in place was rejected, along with separate writers for onboarding, submit and resubmit: two concurrent calls could make two open requests. The cap ends a back-and-forth that would otherwise hold an application open indefinitely.

## The daily sweep

The `sweep-verification` job runs daily at 03:20 UTC, 08:50 IST (`scripts/cleanup/sweep-verification.ts`). It does five things, each safe to repeat.

| Work                                       | Selects                                                           | Window   |
| ------------------------------------------ | ----------------------------------------------------------------- | -------- |
| Delete unlinked uploads                    | `verificationId` null                                             | 7 days   |
| Delete decided documents                   | `APPROVED` or `REJECTED`, `reviewedAt` and `updatedAt` both older | 180 days |
| Remind                                     | `NEEDS_INFO`, no reminder yet                                     | Day 7    |
| Close                                      | `NEEDS_INFO`, rejected with a reason the expert can act on        | Day 14   |
| Delete unsubmitted and declined blog files | The same two windows                                              |          |

- **Row first, then the file.** The delete repeats the selecting condition, so a document that was linked meanwhile keeps both row and file. Each commit publishes its own key, so no other row names it. A file that storage does not confirm gone is counted and left for the storage reconciler.
- **Bounds.** At most 200 reminders and 200 closures a run, five pages of 100 per deletion, and the deletions stop starting rows after half the run's budget, so reminders and closures always run. All failures of a run make one Sentry event.
- **The job** is `sweep-verification`; running it by hand is under [manual runs](../jobs/03-job-machinery-catalog.md#7-manual-runs). It imports `@/lib/supabase-storage-core`, because the other storage module's `server-only` breaks a bare Node run.
- **Reminders and closes** commit with their notices, so a stamp can never silence a reminder that was not written. The close keeps the reviewer's `reviewedAt`, which is why the 180-day window also reads `updatedAt`.

**Example.** A request approved on 1 March 2027 keeps its documents until 28 August. One asked for more on 1 March and closed on 15 March keeps them until 11 September. Nothing needs them afterwards: booking checks read the profile status, and the review pages show the request with no documents.

## What verification gates

An unverified expert may build plans and set hours, so they can be booked the moment they are verified, but nobody else sees or buys those plans. One predicate decides what is public: `isPublicExpertProfile`, verified and not deleted, with its query form `publicExpertProfileWhere` (`lib/profiles/public-profile.ts`).

| Surface             | For an unverified expert                                                                                  | Enforced by                                      |
| ------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Booking doors       | Checkout, its in-lock re-read, trials, one-to-one requests and pay links answer `409 EXPERT_NOT_VERIFIED` | `assertExpertVerified`, `assertExpertStandsInTx` |
| Unpaid approvals    | An unpaid request cannot be approved; a captured payment is still placed                                  | `assertUnpaidApprovalVerified`                   |
| Plan lists          | Left out of the public and organisation lists; the owner still sees their own one-to-one plans            | `buildPlanWhereClause`, `oneOnOnePlanListWhere`  |
| Plan pages          | 404 to everyone but the owner                                                                             | `isPlanViewable`                                 |
| Organisation roster | The admin reads "Waiting for verification" and gets no status                                             | `memberExpertOf`                                 |

A moderation reject sets the profile to `REJECTED`, so the same gates apply at once: paid sessions still run, and the expert's unpaid sales end. That flow, and why the platform refuses to sell for an unverified expert, is in [offerings](../booking/02-event-types-and-validation.md), section 6.

## Where in code

- `lib/verification/`: `document-upload.ts`, `documents.ts`, `submit-request.ts`, `review.ts`, `review-route.ts`, `notify-admins.ts`
- Routes: `app/api/verification/`, `app/api/admin/verification/`
- Sweep: `scripts/cleanup/sweep-verification.ts`
- Gates: `lib/profiles/public-profile.ts`, `lib/booking/{booking-rule-error,expert-standing,approval-verification,unverified-expert-notices}.ts`
- Tests: `__tests__/verification/`, `__tests__/cleanup/sweep-verification-documents.test.ts`, `__tests__/db/booking/unverified-expert-doors.db.test.ts`

## Deprecated & Superseded Approaches

- Uploads from the wizard that created no row, and submissions linking any document id they were given.
- A stored signed URL on each document, which expired before staff opened it.
- The sweep deleting the file before the row, or counting other rows before deleting a file.
- Keeping a decided request's documents for as long as the account.
