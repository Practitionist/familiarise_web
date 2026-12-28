---
title: Files and Media — High-Level Design
type: explanation
audience: intern
status: live
last-reviewed: 2026-12-24
---

# Files and Media — High-Level Design

Where every file lives, how it gets there, who can open it again, and what happens to it when its owner is erased. The reasons and the rejected alternatives are in [the files and media decision](../decisions/2026-11-29-files-and-media.md). The depth is in [storage map and buckets](../storage/01-storage-map-and-buckets.md), [multipart upload](../storage/02-browser-multipart-upload.md), [file runbooks](../storage/03-file-runbooks.md) and [uploaded recordings](../stream/30-recordings/05-uploaded-recordings.md).

## The storage rule

Small or public files go to **Supabase Storage**. Large or privately streamed files go to **Cloudflare R2**. No uploaded file's bytes pass through a function: the browser writes straight to storage on a **presigned URL** (a time-limited, signed address), whatever the size. A commit step then reads the stored object, not the request, so the server trusts what is really there. The `documents` bucket and the public image buckets are only ever written by that commit.

The split has two reasons. A recording or product video is large and read again and again, and R2 charges nothing for bytes leaving it. A profile image or document is small and Supabase sits beside the database; public images and the intro video also sit on cached pages, where an expiring link cannot live and R2 has no public domain.

Two bytes paths are not uploads. The `transfer-recordings` job streams a recording from Stream to R2 inside a background function, so its bytes count against that function's running time and bandwidth. A dispute evidence upload (`app/api/payments/disputes`) still arrives in the request body.

## What is a file here

| Asset                                                                    | Store and key                                                                                                                               | Read by                                               |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Avatar, display image                                                    | public `profile-images`, `avatars/<userId>/`, `display/<userId>/`                                                                           | public URL                                            |
| Plan and product covers                                                  | public `plan-images`, `<planType>/<planId>/`                                                                                                | public URL                                            |
| Organisation logo (2 MB), banner                                         | public `organization-images`; JPEG, PNG, WebP only                                                                                          | public URL                                            |
| Expert cover (5 MB), intro video (MP4, 50 MB, 120 s)                     | public `profile-media`, `covers/`, `intro/<expertProfileId>/`                                                                               | public URL                                            |
| Certificate file, verification document, session document, plan material | private `documents` (10 MB), each under its own folder                                                                                      | a 60-second signed redirect after an access check     |
| Support evidence, blog article files                                     | private `support-attachments`, `blog-submissions`                                                                                           | signed links after an access check                    |
| Recording (live or uploaded)                                             | R2 `R2_BUCKET`, `recordings/<recordingId>/`                                                                                                 | presigned URL, 4 to 24 hours by length                |
| Digital product file                                                     | R2 `R2_DIGITAL_PRODUCTS_BUCKET`, `products/<productId>/<lineageId>/`                                                                        | download link 300 s; video play link scaled to length |
| Invoice PDFs, tax CSVs, organisation data exports                        | private finance and export buckets, outside the registry ([map](../storage/01-storage-map-and-buckets.md#buckets-that-bypass-the-registry)) | server routes only                                    |

Review threads (`AppointmentDocument`), product file lineage (`DigitalProductAsset`) and the recording lifecycle (`Recording`) keep separate tables. The one shared table is `MultipartUpload`, a short-lived upload session that is never the record of a file.

### The surfaces on one map

Look for the only two stores, and that the browser writes to them directly.

```mermaid
flowchart LR
  accTitle: Where files go
  accDescr: The browser uploads directly to Supabase staging or to R2. Commit routes copy checked bytes into private or public buckets. Scheduled jobs and erasure read and clean the same stores.
  BR["Browser"] -->|"presigned PUT"| ST["Supabase<br/>upload-staging"]
  BR -->|"multipart or PUT"| R2[("R2: recordings,<br/>digital products")]
  API["Commit and<br/>access routes"] --> ST
  API -->|"checked copy"| PUB["Public image<br/>and media buckets"]
  API -->|"checked copy"| PRV["Private documents,<br/>blog submissions"]
  API -->|"signed link"| R2
  BR -->|"presigned PUT<br/>support evidence"| SUP["support-attachments"]
  JOBS["Sweeps and<br/>transfer job"] --> R2
  JOBS --> ST
  JOBS --> PRV
  JOBS --> PUB
  ERA["Erasure"] --> PUB
  ERA --> PRV
  ERA --> R2
```

## Worked example: four files, end to end

Hannah Anderson hosts, Charlotte Brown learns, James Anderson is an expert and Daniel Brown buys a product. The names come from the seed lists; the classes, products and amounts are illustrative. All times are IST.

### A host uploads a recording

Hannah's session 3 of "Intermediate Class" ran on Saturday 17 October 2026 at 10:00 and the live recording failed. On Sunday at 20:50 she picks "Upload a recording".

| Step            | What happens                                                                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Check locally   | The browser reads the MP4 headers (H.264 video, AAC or no audio). She ticks "Everyone on this recording was told it was being recorded".                                                                     |
| Open            | The browser computes a **content fingerprint** (SHA-256 over the size and every part) and the server checks the gates, then opens a session (`OPEN`, 24 hours).                                              |
| Send            | 1,470,000,000 bytes is 88 parts of 16 MiB (the last 10,382,208 bytes), three at a time.                                                                                                                      |
| Drop and resume | Her wifi fails after part 60. On Monday 09:40 the page shows "Paused at 68%". She picks the file again; the fingerprint matches and parts 61 to 88 go. A different file is refused (`UPLOAD_FILE_MISMATCH`). |
| Complete        | The server lists the parts, checks the sizes add up, and R2 joins them (`ASSEMBLED`). She has 3 days to verify.                                                                                              |
| Verify          | The server probes the file, re-checks the gates, creates the `Recording` (`AVAILABLE`, origin `UPLOAD`), marks the session `DONE` and tells the learners.                                                    |

If her browser closed after Complete, the `expire-recordings` sweep verifies it (while jobs are running). A HEVC file is refused twice: by the browser and by the server probe, which deletes the object.

### A learner in another batch watches through a pinned share

Hannah's second batch B2 has its session 3 on Saturday 24 October. She pins the first batch B1 as its recording source. On Monday 19 October Charlotte, who holds a live seat on B2, sees B1's recording labelled "From the batch that started 3 Oct". Play re-checks her seat and returns a link; for a 90-minute recording it lives 4 hours (`1 h + 2 × 90 min`, at least 4 h). A refunded seat would be refused. Sharing does not extend B1's retention.

### An expert adds a certificate scan

James attaches a 2,411,724-byte PDF to a certification.

1. The route checks the certification is his and signs an upload into the private `upload-staging` bucket, never into `documents`.
2. Commit copies the staged object to a private **claim** and checks the claim: real PDF, right size. A renamed executable is deleted.
3. The claim is copied to a fresh key `certifications/<userId>/<certificationId>/<grant>.<commit>.pdf`.
4. The row is written only if it still holds the previous path (compare-and-swap, CAS). A lost race deletes only the new copy and answers 409 `SUPERSEDED`.
5. Only James, an ADMIN or STAFF can open it, through a 60-second signed redirect. His public profile shows only "Document on file".

### A buyer plays a product video

Daniel pays ₹1,500.00 (150,000 paise) for a product whose first video is 640 MiB and 42 minutes, uploaded in 40 parts. Play locks his `SUCCEEDED` purchase row, so a refund that commits first leaves nothing to play; the link lives 4 hours. The server signs the link, then stamps `firstDownloadedAt` once (a signing failure leaves the refund window open). Downloading is refused unless the seller allowed it; the player's `nodownload` button only deters.

## The shared building blocks

- **Multipart to R2.** 16 MiB parts, at most 128 (2 GiB); a resume sends only what R2 lacks. An expired `OPEN` session is settled at R2 before it is reaped ([protocol](../storage/02-browser-multipart-upload.md)).
- **MP4 probe.** Passes only H.264 video and AAC or no audio; HEVC, AV1, VP9, QuickTime, encrypted and truncated files are refused. It runs in the browser to warn and on the server to decide.
- **Staged upload.** Every unchecked byte waits in private `upload-staging`. The commit checks a claim, publishes a **fresh key** so an old link never names a new file, and swaps the column by CAS. A signed link lives about two hours and can be reused after its object is gone, so the staged key is never trusted ([rules](../storage/01-storage-map-and-buckets.md#the-presigned-image-path)).
- **Upload kit and player.** One drop zone and row for every uploader; `MediaPlayer` refetches an expired link and keeps the position. A commit whose answer was lost is resent once (not for images).
- **Other limits.** A video product holds up to 20 files, 2 GiB each, 10 GiB together; other products 250 MB each, 1 GiB together ([digital products](../digital-products/01-architecture.md)). Plan materials can belong to the offering, one session, or one session of one batch ([documents](../documents/README.md)).

## Erasure fan-out over every file store

Erasure (`scrubUser`) reaches every store. In its transaction it moves the person's open upload sessions to `ABORTED`, nulls the image and video pointers and deletes certificate, verification and leaving-plan material rows. After the commit it deletes the objects. Look for how a failure loops back: what still names a file is what a re-run uses.

```mermaid
flowchart TD
  accTitle: Erasure fan-out over files
  accDescr: The scrub transaction aborts uploads, nulls pointers and deletes rows, then deletes recordings, documents, product files and folders, staging first. A failure keeps the request in progress for a re-run.
  T["Transaction: abort uploads,<br/>null pointers, delete rows"] --> C["Commit"]
  C --> REC["Expire 1:1 recordings,<br/>delete R2 and Stream copies"]
  C --> DOC["Session documents"]
  C --> PRD["Creator's product files,<br/>aborted uploads"]
  C --> STG["Folders: upload-staging first,<br/>then images, media, documents, blog"]
  REC --> F{"Any delete failed?"}
  DOC --> F
  PRD --> F
  STG --> F
  F -->|yes| IP["Request stays IN_PROGRESS"]
  IP --> RE["A re-run finishes the deletes"]
  F -->|no| W["Wait 3 hours for late writes,<br/>purge again"]
  W --> DONE["COMPLETED"]
```

| Store                                                | Cleared in the transaction                  | What still names the files                                             | Finished by                                                                      |
| ---------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Avatar, display image, cover, intro video            | the URL columns                             | the owner's folders, and their staged copies                           | a re-run of `scrubUser`                                                          |
| Plan and product covers                              | nothing; cleared after the commit each pass | the folders of the plans and products they own                         | a re-run                                                                         |
| Certificates, verification documents, plan materials | the columns and rows                        | `certifications/`, `verification/` and each leaving plan's folder      | a re-run                                                                         |
| Session documents                                    | nothing                                     | the document rows, tombstoned first and purged after                   | a re-run                                                                         |
| Blog article files                                   | nothing                                     | `articles/<userId>/`                                                   | a re-run                                                                         |
| Upload sessions (R2)                                 | row moves to `ABORTED`                      | the `ABORTED` row, which keeps its key                                 | a re-run; for recording sessions also the recordings sweep                       |
| Recordings (R2 and Stream)                           | nothing                                     | the `EXPIRED` row; pointers clear only once both deletes are confirmed | a re-run, and the daily `expire-recordings`                                      |
| Support evidence                                     | names replaced with "[erased]"              | the case                                                               | the [evidence purge](05-support-system-design.md#8-the-sweep-and-what-it-purges) |

A re-run is the same call, and it also covers a process that stopped after the commit; the retry sweep `drain-vendor-revocations` starts it for the request's `STORAGE` step, and an operator can process the request again. A signed link issued before erasure stays usable for about two hours, so the request stays `IN_PROGRESS` for three (`LATE_WRITE_WINDOW_MS`) and completes only when a later purge finds everything empty. Late writes stay harmless: they land only in staging, every commit refuses an erased owner, and the storage reconciler deletes staged files older than 24 hours.

A plan's materials leave only when it is personal, has no co-host and no booking still lets a learner open them; organisation plans, organisation branding and organisation-owned products are never touched. The person's own covers always leave, since a cover can be a portrait.

If nobody re-runs, the reconciler is the backstop, with these grace periods: 7 days for `documents`, attachments, blog and image buckets (an erased owner's public image goes at once), 24 hours for staging (at most 500 per run), 2 days for recordings, 1 day for product files. A grace period makes a file eligible, it is not a deadline, and each sweep refuses to delete when no row names anything or more than half of the old objects look orphaned. A file can therefore outlive its grace when a run refuses, the job fleet is paused, or a delete waits for a retry ([sweep guards](../storage/01-storage-map-and-buckets.md#cleanup-jobs), [runbook](../storage/03-file-runbooks.md#an-erasure-reports-files-not-confirmed-deleted)).

## Invariants in plain English

| Rule                                                                                  | Enforced by                                                    |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| An unlisted bucket is never created                                                   | `ensureBucketExists`, `lib/storage/bucket-policies.ts`         |
| A private file opens only after an access check, by a short signed link               | `serveAuthorizedFile`, each route's authoriser                 |
| An unchecked upload is never served publicly                                          | staging bucket and `claim.publish()`                           |
| An image is kept only if its bytes match its type and its size fits                   | `commitImageUpload`                                            |
| A resume sends the same file it was opened with                                       | the content fingerprint (`UPLOAD_FILE_MISMATCH`)               |
| One live upload per session; an assembled one has 3 days                              | `multipart_upload_one_live_per_occurrence`, `ASSEMBLED_TTL_MS` |
| An uploaded recording is H.264 with AAC or no audio                                   | the server probe at verify                                     |
| A 1:1 upload needs every learner's consent; a group upload needs the host's statement | `uploadGateRefusal`, `uploadAttestedAt`                        |
| A refunded purchase gets no new video link; a signed one works until it expires       | the play route's `FOR UPDATE` lock                             |
| A pinned source is another batch or run of the same plan that has held a session      | `setRecordingSource` under the plan row lock, self-pin CHECKs  |
| Linked verification documents are deleted 180 days after the decision                 | `sweep-verification`                                           |

## What stays separate and why

- **Elluminar** is a separate product for graded learning and skill credentials. A video product here has no modules, progress, quizzes or certificates.
- **Replays are share-only.** A recording is part of the booking; a host may share one batch's with another. Selling a recording that shows learners is a consent question that needs counsel first.
- **Privacy export** carries metadata for session files, blog submissions and product purchases, never the files. The back office has a product review page and a Recordings page ([runbooks](../storage/03-file-runbooks.md)).
- **Later work:** captions, posters, watermarks, adaptive streaming and DRM.
- **Not verified:** how Supabase orders a copy against a folder listing, so an erasure purge may miss a file that is being copied at that moment.
- **Undecided:** whether a recording should keep playing from Stream's own link before the R2 copy, which `getBestRecordingUrl` does today while a row is `READY` or `TRANSFERRING`.

## Steps only the owner can do

None of these can be seen from code, so treat each as unconfirmed.

1. Confirm production runs the release that reads `VIDEO` products and organisation-owned products before creating either. An older release fails when it reads an enum value or an empty relation it does not know. Both databases were built from the migration history on 12 December 2026, which carries the schema.
2. Set CORS on the R2 recordings bucket: method `PUT`, headers `content-type` and `content-length`, `MaxAgeSeconds` 3600, and the production, dev and preview origins. The products bucket needs its own rule ([setup](../digital-products/01-architecture.md#12-setting-up-the-r2-bucket-one-time-done-by-a-human)).
3. Set a lifecycle rule on both R2 buckets to abort incomplete multipart uploads after 3 days. Add no expiry rule: retention is the app's job.
4. Confirm Supabase's upload limit is at least 50 MB; the app creates `profile-media` and `upload-staging` itself.
5. Confirm the tax code for the `VIDEO` category with the accountant (the repo uses `998439`, `DIGITAL_PRODUCT_SAC_CODES`).
6. At go-live, confirm the [job fleet](../jobs/08-monitoring-and-tracing-failures.md#why-the-production-job-fleet-was-paused-before-launch) is running, and confirm no client role may list or start a Stream recording ([Stream setup](../stream/02-setup-configuration.md)).

## Glossary

- **Presigned URL.** A time-limited address that lets a browser write or read one object.
- **Multipart upload.** A large file sent as numbered parts that R2 joins at the end.
- **Probe.** A read of a file's headers to learn what it is.
- **Staging and claim.** The private bucket where uploads wait, and the private copy the server checks before publishing.
- **CAS (compare-and-swap).** An update that names the value it expects and must change exactly one row.
- **Batch, run.** One cohort of a class, or one date of a webinar.
- **Retention.** How long the platform keeps a file.
- **Orphan.** A stored object that no row names.

## Where in code

- `lib/storage/bucket-policies.ts`, `lib/storage/image-upload.ts`, `lib/storage/upload-staging.ts`
- `lib/storage/multipart-upload.ts`, `lib/storage/mp4-probe.ts`, `lib/storage/r2-client.ts`
- `lib/compliance/erasure/scrub-user.ts`, `lib/compliance/erasure/profile-files.ts`, `lib/compliance/erasure/storage-hold.ts`
- `lib/digital-products/erasure.ts`, `lib/stream/recording-retention.ts`, `lib/stream/recording-storage.ts`
- `scripts/cleanup/reconcile-document-storage.ts`, `scripts/cleanup/sweep-verification.ts`

## Deprecated & Superseded Approaches

- **File bytes through a route handler.** The image, branding and verification routes once took a multipart form; only their `DELETE` remains.
- **A per-recording sale** (purchase, publish and preview routes, explore pages) was deleted.
- **SVG and external logo URLs** for organisations are refused: the app cannot sanitise SVG.
- **A single "storage management" page** was replaced by the storage and recording pages named at the top.
