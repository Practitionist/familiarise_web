---
title: Privacy, retention and legal hold
type: reference
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-26
---

# Privacy, retention and legal hold

This page answers one question: what do export, erasure, the evidence purge and a legal hold each guarantee for support data?

Support holds complaints, evidence, files and phone numbers. Four mechanisms govern them:

- **Export** gives a person a copy of their own support record.
- **Erasure** clears a deleted account's words from cases and keeps the facts other people rely on.
- **The evidence purge** deletes a case's files 1 year after it closes and its free text 3 years after.
- **A legal hold** stops the purge for one case.

What the law asks for, and the rest of the platform's data, is in [data privacy](../compliance/02-dpdp-and-privacy.md).

## Data export

`GET /api/user/privacy/export` gives a signed-in person a JSON file, which is never cached. `readSupportExport()` in `lib/support/privacy-export.ts` adds the support part:

| Key                       | Holds                                                                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportTickets`          | Cases about them or filed by them. A case an organisation filed about them is only a summary. The callback phone appears only if they filed the case                             |
| `supportGrievances`       | Those of the cases that are grievances or privacy complaints                                                                                                                     |
| `supportMessages`         | The messages they wrote, never internal notes                                                                                                                                    |
| `supportEvidenceRequests` | What they were asked for and what they answered                                                                                                                                  |
| `supportAttachments`      | Details of files they uploaded, never the contents or a link                                                                                                                     |
| `supportRatings`          | Their ratings of support                                                                                                                                                         |
| `supportChatAccess`       | Staff access to their booking chats: date, kind, expiry, end and why it ended. The person whose case it is also sees its reference and the basis. Never who, and never a message |
| `supportExportComplete`   | False when a list was cut at 20,000 rows (`EXPORT_MAX_ROWS`)                                                                                                                     |

**Chat access follows the notice.** A grant is listed only after its [review notice](06-chat-access-and-intervention.md#ending-the-sweep-and-the-review-notice) went out. If staff withheld the notice for any grant on the case, none of that case's grants is listed, so the file never says more than the person was told. Someone who did not file the case, such as the person reported, sees that access happened, but not whose case it was or why.

## Erasure

Other people's records point at support rows, so an account with support history is not deleted outright. `supportRetainedHistoryCount()` in `lib/support/erasure.ts` counts that history, and any at all sends the account to the scrub.

```mermaid
flowchart TD
  accTitle: What an erasure does to support data
  accDescr: An account with support or moderation history is scrubbed, not deleted. Its text is replaced, unconfirmed uploads are removed, confirmed files wait for the purge, and an undecided report keeps its words until staff decide it.
  E["Account is erased"] --> H{"Support or moderation<br/>history?"}
  H -->|"none, and nothing else<br/>must be kept"| D["Account row deleted"]
  H -->|yes| S["Scrub, one transaction"]
  S --> T["Their words become<br/>'[erased]'"]
  S --> F{"Their uploads"}
  F -->|"never confirmed"| U["Tombstoned, object<br/>removed after 7 days"]
  F -->|confirmed| C["Renamed, file stays<br/>until the purge"]
  S --> R{"Reports they filed"}
  R -->|decided| RD["Words cleared"]
  R -->|undecided| RU["Kept, and cleared<br/>by the decision"]
```

**What counts as history:** a case about them or filed by them (every case has events, so any case counts), evidence they were asked for or asked for as staff, files they uploaded, decisions, refund recommendations and chat grants they made as staff, and moderation actions on a report they filed or that names them.

**What the scrub replaces** (`scrubSupportPiiTx()`, inside the erasure's own transaction):

| Data                   | Result                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| Their cases            | Title "Erased support case", description `[erased]`, callback and outside contact details cleared  |
| Messages               | `[erased]` for those they wrote, and for unsigned customer messages on their personal cases        |
| Evidence               | `[erased]` for their answers, and for the questions they asked as staff                            |
| Attachments            | Name becomes `[erased]`                                                                            |
| Reports they filed     | Once decided: reason becomes `[erased]`, description and quoted message cleared                    |
| Reports that name them | The quoted message is cleared                                                                      |
| Moderation actions     | The notes on those reports are cleared. Category, target, status, times and the action itself stay |

**What stays.** Decisions with their explanations stay, because the database keeps them unchanged (`support_case_decision_immutable`). The chat-access log is append-only, so its rows stay as written. Confirmed files wait for the purge, so an erasure never removes evidence from a case that is open, recently closed, disputed or on hold.

**An erased person gets no new upload.** The upload route locks the person's `User` row first (`lockUnerasedUserTx()`). A request already in flight either waits for the erasure and gets 404, or commits first and is then tombstoned by it, so its later confirmation gets 409. Staff and the other side of the case can still add evidence, and the purge governs those files too.

## The evidence purge

`purgeExpiredSupportEvidence()` in `lib/support/evidence-retention.ts` is an arm of the [SLA sweep](07-sla-sweep.md#4-evidence-purge). It purges at most 5 cases a run, the text stage before the files stage and the oldest close first. It reads up to four times that many, so cases whose files cannot be removed do not hold every place.

Look for what restarts the clocks: a reopen, because they run from the latest close.

```mermaid
stateDiagram-v2
  accTitle: The retention clocks of a case
  accDescr: A closed case loses its files after one year and its text after three. Reopening it stops the clocks until its next close, and a hold blocks either stage.
  state "Closed, whole" as Whole
  state "Closed, files gone" as NoFiles
  state "Closed, text gone" as NoText
  [*] --> Whole: closed
  Whole --> NoFiles: 1 year after the latest close
  NoFiles --> NoText: 3 years after the latest close
  Whole --> Reopened: staff, undecided only
  NoFiles --> Reopened: staff, undecided only
  NoText --> Reopened: staff, undecided only
  Reopened --> Whole: closed again, clocks restart
```

| Stage   | When    | What goes                                       | Audit row (`EVIDENCE_PURGED`)   |
| ------- | ------- | ----------------------------------------------- | ------------------------------- |
| `FILES` | 1 year  | Every live file. The text stays                 | `FILES` and the number of files |
| `TEXT`  | 3 years | Every live file and the free text, listed below | `TEXT` and the number of files  |

Years are calendar years in UTC. A case past both dates is purged whole, in one transaction. A stage is due while its content is still there, not while an audit row is missing, so files and text added after a reopen go one and three years after the next close.

**A case is left alone** (`purgeEligibleWhere()`) while any of these holds:

- it has a legal hold;
- an appeal of one of its decisions is open, or closed too recently; for an appeal, while its original case is. In effect the clock is the latest close of the two;
- a **live chargeback** reaches it: through its booking, a linked payment, booking or refund, or a refund recommendation on that payment.

With 2,000 or more live chargebacks the arm purges nothing in that run and records an error, because its list of protected cases might be incomplete.

**One case at a time.** The transaction locks the case row and checks again. A legal hold placed just before is respected, and one placed during the purge waits for it. Files are deleted in batches of 100 and each must be confirmed gone. If one is not, nothing is written, the run reports `file(s) not confirmed deleted`, and a later run starts that case again. The text and the attachment rows change only after that.

**The text stage removes** the title (it becomes "Support case"), the description, callback and outside contact details, the body and metadata of every message, internal notes included, evidence questions and answers, attachment names, and the notes on ordinary events.

**It keeps** the reference, status, dates, category and ids, the decisions, recommendations, holds and money links, the rating, attachment rows with their storage path, and the notes on events that are a record: holds, recommendations, decisions, legal holds, purges and chat access. The privacy policy states the periods and what is kept (`app/(pages)/privacy/page.tsx`).

**Example.** Daniel's case closes on Monday 5 October 2026. Its two files are due on 5 October 2027 and its text on 5 October 2029; the next runs after those dates remove them. _What if_ he appeals and the appeal closes on 1 March 2027? The files of both cases are then due on 1 March 2028. _What if_ his bank raises a chargeback on the payment in September 2027? Nothing is purged while it is live.

### Why files go after one year and text after three

**Enforced by** `RETENTION_YEARS` and `purgeEligibleWhere()`.

The privacy copy promises deletion, so a job has to do it. The periods were set to one and three years so that the record outlasts the two years in which a consumer can file a complaint.

| Considered                                    | Why not                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Purge inside the storage reconciliation job   | The purge needs the case's row lock and a confirmed delete. That job only removes objects whose rows are already gone |
| Purge files and text together, after 180 days | The first version did. The record has to outlast a consumer complaint                                                 |

## Legal hold

An admin places or lifts a legal hold with `PATCH /api/support/cases/[caseId]` and `legalHold: true` or `false`. Anyone else gets `403 FORBIDDEN`. It sets or clears `legalHoldAt` and writes `LEGAL_HOLD_CHANGED` with the note. A closed case takes this change without being reopened.

The steps are in [the runbook](12-runbooks.md#placing-or-lifting-a-legal-hold), and a purge that fails is in [failed evidence purge](12-runbooks.md#failed-evidence-purge).

## Where in code

- `lib/support/privacy-export.ts`, `app/api/user/privacy/export/route.ts`.
- `lib/support/erasure.ts`, called by `lib/compliance/erasure/scrub-user.ts` and `account-removal.ts`.
- `lib/support/evidence-retention.ts`, `removeObjects()` in `lib/supabase-storage-core.ts`, `scripts/cleanup/reconcile-document-storage.ts`.
- Tests: `__tests__/support/evidence-retention.test.ts`, `__tests__/compliance/support-privacy-export.test.ts`, `support-erasure.test.ts`, `__tests__/db/support-attachment-after-erasure.db.test.ts`.

## Deprecated & Superseded Approaches

- An old purge removed files and text together, so its audit rows name no stage.
- A case once counted as purged for good after its first purge, so content added after a reopen stayed. The purge now looks at what is there.
- Deleting an account with support history once failed on the restricting foreign keys. It now takes the scrub.
- The export key `supportTickets` keeps its old name and holds cases.
