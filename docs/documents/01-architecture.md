# 01 — Threaded Document Review & Storage Architecture

This page holds the invariants behind the upload pipeline and the review thread. The product overview, API contract and retention rules are in the [documents README](./README.md). The wider picture of file storage is in the [Files and media high-level design](../start-here/11-files-and-media-hld.md), and the bucket map and sweeps are in [storage map and buckets](../storage/01-storage-map-and-buckets.md).

## 1. Data Model & Threading Invariants

Every deliverable uploaded to an `Appointment` is persisted in `AppointmentDocument` (`prisma/schema.prisma`):

- **Root Thread Row**: `rootDocumentId = null`, `responseToDocumentId = null`, `versionNo = 1`.
- **Child Revision / Reply Row**: `rootDocumentId = <root.id>`, `responseToDocumentId = <target.id>`, and the next `versionNo`. A thread holds at most 10 live learner versions; expert replies do not count, so `versionNo` can exceed 10.
- **Role Tag (`uploadedByRole`)**:
  - `LEARNER`: Learner submission awaiting expert review (`reviewStatus` starts at `PENDING`).
  - `EXPERT`: Expert reply or shared file. The row is stored `APPROVED`, and every reader ignores that value.
- **Thread status**: derived by `lib/documents/thread-view.ts` from the highest-`versionNo` live learner row, and `SHARED` when the root is an expert file. The stored `REJECTED` value reads as the thread status `NOT_ACCEPTED`.

```mermaid
stateDiagram-v2
    [*] --> PENDING: Learner uploads v1
    PENDING --> IN_REVIEW: Expert starts review
    IN_REVIEW --> PENDING: Expert releases the review
    PENDING --> APPROVED: Expert approves
    PENDING --> NEEDS_REVISION: Expert requests edits
    PENDING --> REJECTED: Expert rejects
    IN_REVIEW --> APPROVED: Expert approves
    IN_REVIEW --> NEEDS_REVISION: Expert requests edits
    IN_REVIEW --> REJECTED: Expert rejects
    NEEDS_REVISION --> PENDING: Learner uploads v(N+1)
    NEEDS_REVISION --> IN_REVIEW: Expert resumes review
    NEEDS_REVISION --> APPROVED: Expert approves
    NEEDS_REVISION --> REJECTED: Expert rejects
    APPROVED --> [*]
    REJECTED --> [*]
```

---

## 2. Two-Phase Direct Upload & Serialized Slot Reservation

Under serverless connection pooling (`PG_POOL_MAX=1`), holding a database transaction open while uploading binary payloads would starve concurrent requests. Uploads are strictly separated into network transfer followed by a fast serialized database reservation:

```mermaid
sequenceDiagram
    participant Browser
    participant API as Next.js API
    participant DB as PostgreSQL (PG_POOL_MAX=1)
    participant SB as Supabase Storage (private)

    Browser->>API: 1. POST /documents/upload-url (originalName, mimeType, fileSize, parentDocumentId)
    API->>DB: Resolve party, confirmed booking, window and thread slot (non-locking read)
    API->>SB: createSignedUploadUrl(upload-staging, documents/appointments/{aptId}/consultee-{profileId}/{uuid}.{ext})
    API-->>Browser: { uploadUrl, storagePath, mimeType }

    Browser->>SB: 2. PUT binary payload to staging (with XHR progress events)
    SB-->>Browser: 200 OK

    Browser->>API: 3. POST /documents { storagePath, originalName, mimeType, fileSize, description, parentDocumentId }
    API->>DB: Replay lookup: a live row whose key starts with the grant uuid answers 200
    API->>SB: Copy the staged object to a private claim {uuid}.claim-{attemptUuid}.{ext} in staging
    API->>SB: verifyDirectUploadedObject on the claim (4 KB range magic-byte header check)
    API->>SB: Copy the claim to documents under {uuid}.{commitUuid}.{ext}, then delete the claim
    API->>DB: BEGIN + SELECT 1 FROM "Appointment" WHERE id = $1 FOR UPDATE
    API->>DB: Replay lookup again, re-resolve party on tx, repeat the checks, allocate the slot + INSERT with the fresh key
    API->>DB: COMMIT
    API->>SB: Delete the staged object
    API-->>Browser: 201 Created (200 when the replay found the first attempt's row)
```

An expert's reply file takes the same first two steps, but its row is written by the review route in the same transaction as the status change, so the commit route refuses an expert `parentDocumentId`.

### Core Server Invariants

1. **`PG_POOL_MAX=1` Transaction Discipline**:
   - Every database query inside `commitDocumentUpload` (`lib/documents/upload-pipeline.ts`) and `resolveDocumentThreadSlot` (`lib/documents/document-review.ts`) uses the transaction client `tx` exclusively.
   - A commit replayed after a lost response finds the first attempt's row by its grant uuid inside the locked transaction and returns it with 200; it never inserts a duplicate. Each commit publishes a checked claim of the staged object to its own fresh key, so a refused commit or review reply deletes only its staged object and its own copy (`settlePublishedWrite` with `DOCUMENT_WRITE_REFUSALS`); on `STORAGE_UNAVAILABLE`, a write of unknown outcome or a rate-limited commit the staged object is kept for the retry, and after a write of unknown outcome the fresh copy is kept too. A retried approve or reject with no reply file replays 200 instead of conflicting, unless a newer learner version supersedes it. When two purged rows share a path, the last one removed deletes the object.
   - A unique-violation on `(thread, versionNo)` is retried up to twice by `withVersionConflictRetry`. Storage-path conflicts are never retried: they mean another writer already committed that object.
   - Reads enforce `keptUntil` (`file-access.ts`, `workspace.ts`); a tombstoned-but-not-yet-purged file answers `NOT_FOUND` instead of surfacing, and the Documents library hides threads past `keptUntil` through the shared `isPastRetention` (`document-dates.ts`).
2. **Compare-and-Swap (`CAS-in-WHERE`) State Transitions**:
   - The review route (`POST .../:docId/review`) and soft deletion (`DELETE`) execute atomic `updateMany` transitions whose `WHERE` carries the expected prior state and the "no newer live learner version" guard.
   - Soft deletion sets `deletedAt`, `deletedById` and `removalReason = USER_REQUEST` (a learner may withdraw only while `reviewStatus = PENDING` and no newer version exists; an expert may delete only an own shared root). Physical object cleanup occurs after the grace window in `purge-deleted-documents`, whose run cap counts attempts rather than successes and which keeps an object while another row references its path.
3. **Magic-Byte Inspection (`lib/documents/storage-verify.ts`)**:
   - Inspects the first 4,096 bytes of every uploaded object via HTTP `Range: bytes=0-4095`.
   - Unconditionally rejects binary executables (`MZ` PE, `\x7FELF`, shebang) even if renamed to `.pdf` or `.png`.
   - Verifies header signatures for `%PDF-`, PNG, JPEG (declared only as `image/jpeg`; `image/jpg` is not in the policy), GIF, RIFF/WebP, OLE2 Compound Document (`.doc`, `.xls`, `.ppt`), OOXML ZIP (`PK\x03\x04` for `.docx`, `.xlsx`, `.pptx`), and UTF-8 text or CSV without null bytes, each against the declared type from `lib/documents/file-policy.ts`.

---

## 3. Grouped, Session-Paged Libraries

The documents library pages by **session** (appointment), not by file, so a multi-version thread is never split across a page boundary. `readDocumentLibrary` (`lib/data/document-library.ts`) reads the newest 500 candidate appointments in one statement with their live rows (`threadRowSelect`), drops what retention, status, search or a missing party hides, sorts and pages the rest in memory (ten per page), and builds the same `ThreadView` objects as the workspace. `toLibraryThread` (`lib/library/document-threads.ts`) turns each into one `LibraryDocument` row carrying `latest`, `versionCount` and `versions[]` newest first, so a library `files` entry is a thread, never a single version. The library does not cap versions: it reads every live version of a thread, so the derived status always reflects the newest one. A read takes the viewer's readable plan materials, the candidates and their parties' names once each, and computes the person facet with one user query. Plan materials for a booking's consultation or mentorship plan are a separate per-group `materials` array, listed under its documents and without versions. Threads sort needs-you first, then by the latest update, then by id; the workspace and the library share this one order (`compareThreadOrder`, `compareLibraryThreads`).

The recordings library returns one session-timeline row per session of the viewer's own booking, with its `state`, `parts[]` and `removedParts[]`, plus a per-booking `timeline` header summary (`lib/data/recording-library.ts`, `lib/stream/recording-timeline.ts`). The booking's Recordings page renders the same timeline, so a row in the Library always plays there; see [who may watch a recording](../stream/30-recordings/03-who-may-watch.md). It builds each booking's view with the shared slot core (`recordingViewerOf`, `catchUpOrdinals`, `pickCatchUpSources`, `buildRecordingView`) fed by the batched `loadRecordingViews`. Whether a booking renders is decided in memory over its newest 200 candidate bookings, and sort, organise and pagination cover only the groups that render. A hosted webinar or class is named by its number of learners.

All six library routes run inside `timedLibraryRead` (`lib/library/timed-read.ts`), which logs once over 10 s or while still running at 20 s. All six library pages seed page 1 on the server when the URL has no filters; an operator inspecting another profile fetches on the client.

- **Personal libraries**: `GET /api/dashboard/{expert,learner}/[profileId]/documents`, resolved by `lib/library/personal-library-route.ts`.
- **Organisation library**: `GET /api/organizations/[orgId]/documents?scope=mine|everyone`; the `everyone` scope returns counts only.
- **UI**: `LibraryBrowser` renders one `DocumentBookingCard` per booking; a thread unfolds into its versions with who added each, when, its status and the review note, the newest one awaiting the viewer starts unfolded, and "Review" or "Upload new version" opens the booking's Documents page at `?thread=`. One rule places a thread under a status filter and words its row chip: `libraryBucket` in `lib/documents/thread-copy.ts` picks Your turn, the waiting status, Done or Shared, and `libraryChip` labels the row with that filter's words while the thread is open and with its outcome ("Approved", "Not accepted", "Shared") once it is done. The words are the viewer's side (learner: "Waiting for review", "Your turn"; expert: "Waiting for learner", "Your turn"; mixed or organisation views list both waiting words), so a learner's in-review row reads "Waiting for review". Every date renders in the booking pages' display zone.

## 4. Error Model

Document, material, recording, organisation-material and admin or staff document routes answer failures with `{ code, message }` from `lib/documents/file-errors.ts` (for example `REMOVAL_NOT_REQUESTED`, `SUPPORT_UNAVAILABLE`, `RECORDING_DECLINED`). The removal-request route returns `removal.supportThreadId`; if the support thread cannot be raised it withdraws the request with a conditional `updateMany` and answers 503 `SUPPORT_UNAVAILABLE`. The middleware answers a signed-out API call with a coded 401 `{ code, message }`, and file routes write one log line per unhandled error because previews send Sentry only 10% of errors other than uncaught Next server errors. `MEDIA_UNPLAYABLE` is raised by the player after one failed retry. The replay purchase route, the meeting recording-consent and recording-info routes and the verification routes keep their older shapes.

## 5. Plan-Material Scopes, Caps and Missing Objects

A `PlanMaterial` row is scoped by `sessionOrdinal` and an optional `classId` or `webinarId` (whole offering, one session of every batch, one session of one batch; the product rules and the access flowchart are in the [README](./README.md#plan-materials)).

```mermaid
sequenceDiagram
    participant Browser
    participant API as Next.js API
    participant DB as PostgreSQL
    participant SB as Supabase Storage (private)

    Browser->>API: POST /plans/classes/:planId/materials/upload-url { file, scope }
    API->>DB: assertScopeOnPlan (early answer, no lock)
    API->>SB: createSignedUploadUrl(plans/class-plans/{planId}/{name})
    API-->>Browser: { uploadUrl, storagePath, mimeType }
    Browser->>SB: PUT binary payload
    Browser->>API: POST /plans/classes/:planId/materials { storagePath, ..., scope }
    API->>DB: Replay lookup by storagePath (200 on a match)
    API->>SB: verifyDirectUploadedObject
    API->>DB: BEGIN + SELECT 1 FROM "ClassPlan" WHERE id = $1 FOR UPDATE
    API->>DB: Replay lookup, assertScopeOnPlan on tx, count the scope's rows, INSERT with order = max + 1
    API->>DB: COMMIT
    API-->>Browser: 201 Created, or 400 / 409 with the object discarded
```

### Invariants

1. **One lock, every check on `tx`.** The commit, a scope move (`PATCH` with `scope`) and a replace that carries a scope take `lockPlanRowForUpdate` and then run `assertScopeOnPlan` and the cap count on the transaction client. The batch check puts the plan in the same `where` (`{ id: classId, classPlanId: planId, deletedAt: null }`) and requires exactly one row; a webinar run is checked the same way against `webinarPlanId`. The database backs the check: a batch-scoped material names its batch through a composite foreign key on `(classId, classPlanId)` (and `(webinarId, webinarPlanId)` for a run) to the batch's `@@unique([id, classPlanId])`, so a batch of another plan cannot be written even by a path that skips the app check, and a refused write answers `MATERIAL_SCOPE_INVALID` (`scopeKeyRefusal` in `app/api/plans/shared/materials-handler.ts`). Whether the key holds against a real Postgres is unverified here; the unit test throws a constructed Prisma error.
2. **Caps per scope.** The count is over one scope's rows only: 25 for the whole offering, 10 for each session scope, where a scope is the triple (ordinal, batch or every batch). Two concurrent commits into a scope holding 9 files serialize on the plan row, so one takes the tenth slot and the other answers `SESSION_MATERIAL_LIMIT_REACHED` (database-tier test `__tests__/db/session-materials.db.test.ts`). A move counts the destination scope without the moving row.
3. **Session count.** A class plan's sessions are `ClassPlan.totalSessions`; a webinar run is one session (`WEBINAR_SESSION_COUNT`). A commit or move past the count answers `MATERIAL_SCOPE_INVALID`. When a host lowers `totalSessions`, rows past the new count stay: `readBookingMaterials` leaves them out for learners and returns them to hosts with `scheduled: false`, and `authorizePlanMaterial` refuses a learner's direct open of them with `NOT_FOUND`; both decide with `sessionNoLongerScheduled`.
4. **Order within a scope.** A new or moved file takes `max(order) + 1` of its scope, and `PUT .../materials/order` takes one scope and the exact ids of that scope.
5. **Missing objects.** The `documents` pass of `scripts/cleanup/reconcile-document-storage.ts` reads `PlanMaterial` rows beside `AppointmentDocument` rows: a row whose path is absent from the listing gets `isStorageMissing = true`, and a flagged row whose object is listed again is cleared. Flags are written in one `updateMany` per table and direction, and the run reports once. `authorizePlanMaterial` (`lib/documents/file-access.ts`) answers `STORAGE_MISSING` only after the reader check passed, and a verified replace clears the flag.

---

## Deprecated & Superseded Approaches

> [!WARNING]
> **Do NOT re-introduce these patterns.**

1. **Duplicate Upload Pipelines Across Expert & Learner Routes**: Previously, `app/api/appointments/[appointmentId]/documents/route.ts` and a separate `.../documents/expert/route.ts` each duplicated 150+ lines of parsing, MIME validation, `FOR UPDATE` retry loops, and orphan rollback cleanup. All shared upload orchestration now resides in `lib/documents/upload-pipeline.ts`, and an expert's reply goes through the review route.
2. **Separate Single and Bulk Review Routes**: Previously, a single-document `PATCH` and `POST /api/documents/bulk-review` duplicated deep nested Prisma selects to resolve notification targets. Both routes are deleted; `POST .../:docId/review` is the only review path, and `lib/documents/document-notify.ts` resolves notification targets.
3. **Uploads to the key the row references**: The browser once uploaded to the final `documents` key, so a refused commit's purge could delete an object another commit's row used, and `discardRefusedUpload` counted rows before deleting. Uploads now stage and each commit publishes to a fresh key; the counting guard is deleted.
4. **Preflight-Only Version Cap Checks**: Earlier versions checked the version cap only during `/upload-url` preflight, permitting concurrent requests to race past it during commit. `resolveDocumentThreadSlot` now enforces the learner gate and the caps inside the `FOR UPDATE` critical section.
5. **Root-Thread Pagination Helpers**: `buildRootThreadStatusWhere` and `readLearnerDocuments` paged root threads for each dashboard separately. They are replaced by the session-paged `readDocumentLibrary`.
6. **Flat Root-Only Library Rows**: Library `files` once held one row per thread root with the latest version's status, which hid version history. They are replaced by `LibraryDocument` threads with `versions[]`.
7. **`lib/stream/late-join-recordings.ts` and `RecordingTable`**: The late-join helper and the flat recordings table. The late-join rule now lives in the recordings loader, and `RecordingTimeline` renders both the library and the booking page.
8. **`LIBRARY_DOC_STATUS_LABEL` and `formatLibraryDate`**: A fixed status-label map and a fixed-zone date formatter. Status filter options now come from `libraryStatusLabel`, and dates from `useLibraryDay`; delete any import of the old names.
