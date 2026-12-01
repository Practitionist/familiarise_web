---
title: Files and Media — High-Level Design
type: explanation
audience: intern
status: partial
last-reviewed: 2026-11-29
---

# Files and Media — High-Level Design

This page explains where every file in Familiarise lives, how a file gets there, who can open it again, and what happens to it when its owner is erased. You can read it without the code open. It is a design in progress: the storage that exists today is described in the present tense, and everything that is not on `dev` yet carries **(planned)**. Each pull request that builds a piece removes the label from that piece.

Reading time is about 25 minutes. The decisions behind the design, with the alternatives that were rejected, are in [Files and media](../decisions/2026-11-29-files-and-media.md). The depth pages are [Storage map and buckets](../storage/01-storage-map-and-buckets.md), [Browser multipart upload](../storage/02-browser-multipart-upload.md) and [Uploaded recordings](../stream/20-uploaded-recordings.md).

## The storage rule

Small or public files go to Supabase Storage. Large or privately streamed files go to Cloudflare R2. **(planned)** No file bytes pass through a function: every upload goes from the browser straight to storage on a presigned URL, whatever its size. The root `AGENTS.md` already demands this for any binary over 4 MB; the design applies it to all of them so there is one path to understand.

Two reasons sit behind the split. A recording of 1.4 GiB, or a product video, is read again and again, and R2 does not charge for the bytes that leave it. A profile image or a document is small and opened rarely, and Supabase already sits beside the database. The intro video and the consultant cover image are public and appear on pages that are cached, where a link that expires cannot live, and R2 has no public domain, so they go to Supabase too.

## What is a file here

| Asset                                                  | Store and key                                                                       | How it gets in                                                                                   | How it is read                                                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Avatar                                                 | Supabase public `profile-images`, `avatars/<userId>/…`                              | Today: bytes through a route handler. **(planned)** presigned upload plus a byte check at commit | Public URL stored in `User.image`                                                                                      |
| Display image                                          | Supabase public `profile-images`, `display/<userId>/…`                              | Same                                                                                             | Public URL in `User.profileDisplayImage`                                                                               |
| Plan cover, product cover                              | Supabase public `plan-images`, `<planType>/<planId>/…`                              | Same                                                                                             | Public URL                                                                                                             |
| Organisation logo, banner                              | Supabase public `organization-images`, `logos/` or `banners/<orgId>/…`              | Same                                                                                             | Public URL in `OrgBrandingProfile`                                                                                     |
| Consultant cover image **(planned)**                   | Supabase public `profile-media` (new), `covers/<consultantProfileId>/…`             | Presigned upload plus commit                                                                     | Public URL from `ConsultantProfile.coverImagePath`                                                                     |
| Intro video **(planned)** (MP4, up to 50 MB and 120 s) | Supabase public `profile-media`, `intro/<consultantProfileId>/…`                    | Presigned upload plus a commit that runs the MP4 probe                                           | Public URL from `ConsultantProfile.videoIntroPath`                                                                     |
| Certificate file **(planned)**                         | Supabase private `documents`, `certifications/<userId>/<uuid>.<ext>`                | `lib/documents` presign plus `verifyDirectUploadedObject`                                        | A 60-second signed redirect, for the owner and verification staff only                                                 |
| Verification document                                  | Supabase private `documents`, `verification/<userId>/<uuid>.<ext>`                  | Today: a multipart POST through the handler. **(planned)** presigned                             | Today: buffered through the handler. **(planned)** a 60-second signed redirect                                         |
| Session document (`AppointmentDocument`)               | Supabase private `documents`, `appointments/<appointmentId>/…`                      | Presigned upload, unchanged                                                                      | 60-second signed redirect, unchanged                                                                                   |
| Plan material (`PlanMaterial`)                         | Supabase private `documents`, `plans/<planType>-plans/<planId>/…`                   | Presigned upload, unchanged; **(planned)** new scope fields                                      | 60-second signed redirect                                                                                              |
| Recording, live                                        | R2 `R2_BUCKET`, `recordings/<recordingId>/attempt-<n>.mp4`                          | The `transfer-recordings` job copies it from Stream                                              | `GET /api/stream/recordings/[recordingId]` returns a presigned URL valid for `max(4 h, min(24 h, 1 h + 2 × duration))` |
| Recording, uploaded **(planned)**                      | R2 `R2_BUCKET`, `recordings/<recordingId>/upload-<sessionId>.mp4`                   | Browser multipart upload                                                                         | Same as a live recording                                                                                               |
| Product file                                           | R2 `R2_DIGITAL_PRODUCTS_BUCKET`, `products/<productId>/<lineageId>/<assetId>.<ext>` | Up to 100 MB: today's create-only single PUT. **(planned)** larger video: browser multipart      | The download route (a 300-second link), or **(planned)** the play route                                                |

Three kinds of record stay separate on purpose: review threads on session documents (`AppointmentDocument`), product file lineage (`DigitalProductAsset`) and the recording lifecycle (`Recording`). A single "asset" table would need a polymorphic owner and four state machines with different retention, versioning and erasure rules, so it was rejected. The one new shared table is `MultipartUpload`, a short-lived session for an upload in parts. It is never the system of record for a file.

### The surfaces on one map

```mermaid
flowchart LR
    BR["Browser"]
    subgraph API["Routes and server modules"]
        IMG["Image upload routes (planned)"]
        DOC["Document and material routes"]
        REC["Recording routes"]
        PRD["Digital product routes"]
        ERA["Erasure (scrubUser)"]
    end
    subgraph SB["Supabase Storage"]
        PUB["Public buckets: profile-images, plan-images, organization-images, profile-media (planned)"]
        PRV["Private bucket: documents"]
    end
    subgraph R2["Cloudflare R2"]
        RB["Recordings bucket"]
        PB["Digital products bucket"]
    end
    subgraph JOBS["Jobs on the one ticker"]
        J1["reconcile-document-storage"]
        J2["sweep-verification"]
        J3["expire-recordings"]
        J4["transfer-recordings"]
        J5["reconcile-digital-product-storage"]
    end
    BR --> IMG
    BR --> DOC
    BR --> REC
    BR --> PRD
    IMG -- "presigned PUT" --> PUB
    DOC -- "presigned PUT, signed GET" --> PRV
    REC -- "multipart parts (planned), presigned GET" --> RB
    PRD -- "presigned PUT or parts, presigned GET" --> PB
    J4 --> RB
    J3 --> RB
    J1 --> PRV
    J1 --> PUB
    J2 --> PRV
    J5 --> PB
    ERA --> PUB
    ERA --> PRV
    ERA --> RB
    ERA --> PB
```

## Worked example: four files, end to end

The cast comes from the seed data (`prisma/seedFiles/1a-create-users.ts`): Hannah Anderson hosts, Charlotte Brown learns, James Anderson is an expert with a certification and Daniel Brown buys a product. The plan, class and product names are illustrative; the seed does not create the product. All times are India Standard Time (IST, UTC+5:30).

### A host uploads a recording (planned)

Hannah ran session 3 of her class "Intermediate Class" on Sat 17 Oct 2026 at 10:00 IST. The live recording failed. On Sun 18 Oct 2026 at 20:50 IST she opens the session in her timeline and chooses "Upload a recording".

1. She picks an MP4 of 1,470,000,000 bytes (about 1.4 GiB). The browser reads its headers and confirms H.264 video and AAC audio. The class is a group session, so the page asks her to tick "Everyone on this recording was told it was being recorded"; she does.
2. The server checks that she is the plan owner, the plan has recording turned on, the session has ended, no live recording is running, the retention date is still ahead, and fewer than five uploaded recordings exist. It opens an upload session: status `OPEN`, valid until 20:50 IST on Mon 19 Oct 2026.
3. The file is cut into 16 MiB (16,777,216 byte) parts. That is 88 parts: 87 full parts and a last one of 10,382,208 bytes. The browser uploads three parts at a time to R2 on presigned URLs.
4. At part 61 her wifi drops. She closes the laptop. At 09:40 IST on Mon 19 Oct 2026 she reopens the page, the timeline shows "Paused at 68%", and the browser sends parts 61 to 88.
5. Complete: the server lists the parts R2 holds. They sum to 1,470,000,000 bytes, which equals the declared size, so R2 joins them and the session becomes `ASSEMBLED`.
6. Verify: the server reads the start and end of the file from R2, passes it, and in one transaction creates the `Recording` (`AVAILABLE`, on `PLATFORM` storage, marked `UPLOAD`) and marks the session `DONE`. The learners in the class get a "recording ready" notice.

If she had picked a file with HEVC video, step 1 would have warned her before a byte left the laptop, and the server probe in step 6 would have rejected it and deleted the object.

### A learner in another batch watches it through a pinned share (planned)

Hannah's class has a second batch, B2. B1 started Sat 3 Oct 2026. B2's session 3 is on Sat 24 Oct 2026 at 10:00 IST. Hannah chooses "Share recordings from: the batch that started 3 Oct" on B2.

On Mon 19 Oct 2026 Charlotte Brown, who holds a live seat on B2, opens her timeline. Her own session 3 has not taken place, so it has nothing playable. The slot instead offers B1's recording under the label "From the batch that started 3 Oct". When she presses play, the server confirms again that she still has a live seat on B2 and that the recording is the one the slot resolves to, then returns a presigned R2 link. The recording is 90 minutes long, so the link lives for `1 h + 2 × 90 min` = 4 h = 14,400 seconds, which is exactly the 4-hour minimum. If her seat on B2 were refunded the next day, the same request would be refused.

Sharing does not extend B1's retention. When B1's recording reaches its deletion date, Charlotte's slot falls back to her own session's states.

### An expert adds a certificate scan (planned)

James Anderson adds a certification in his profile settings and attaches a scan: a PDF of 2,411,724 bytes (about 2.3 MiB), under the 10 MB (10,485,760 bytes) cap for the `documents` bucket.

1. The browser asks for an upload URL. The server returns a presigned URL for the path `certifications/<James's userId>/<uuid>.pdf` in the private `documents` bucket.
2. The browser sends the file straight to Supabase.
3. The browser calls commit. The server (`verifyDirectUploadedObject`) checks that the path starts with James's own prefix, reads the first 4 KB of the stored object, and confirms the bytes are a PDF, as claimed. A renamed executable would be deleted here.
4. The `Certification` row now holds the path, name, type and size. His public profile shows a "Document on file" badge. The file itself is not public.
5. When James, or a verification reviewer, opens the file, the server checks who is asking, and redirects to a link that works for 60 seconds. Nobody else can open it.

Today a certification has only a link field (`Certification.credentialUrl`). The file upload is new.

### A buyer plays a product video (planned)

Daniel Brown buys an expert's video product for ₹1,500.00 (150,000 paise). Its first video is 640 MiB (671,088,640 bytes) and runs 42 minutes. The expert uploaded it in 40 parts of 16 MiB, because a file over 100 MB goes through the multipart path.

1. Daniel opens his library and presses Play. The server signs the link, then locks his `SUCCEEDED` purchase row before it hands the link over, so a refund that commits first leaves nothing to lock and no link is returned. A link already handed out stays valid until it expires, because a refund does not revoke a signed link. The owner and platform operators are always allowed.
2. If the asset has been replaced, the request resolves to the current version.
3. The server returns a presigned R2 link that is valid for `playbackUrlTtlSeconds(42)`: 1 h + 2 × 42 min = 2 h 24 min, which is under the 4-hour minimum, so the link lives 14,400 seconds. The player refetches the link if it expires mid-way and restores the position.
4. The first play stamps `firstDownloadedAt` on the purchase with a compare-and-swap (so only the first play counts), and writes at most one `streamed` download row per purchase and file per 24 hours.
5. Downloading the file is refused unless the expert turned on "Allow buyers to download the video files". The `nodownload` setting on the player only removes a button. It deters; it does not protect.

The product has no lessons, no progress bar and no quiz. It is a list of files in an order.

## The shared building blocks

Each block is built with its first consumer and never alone, because the repo's dead-code check rejects an unused export.

- **Browser multipart to R2 (planned).** A large file is cut into 16 MiB parts, at most 128 (so 2 GiB). The server hands out one presigned URL per part, the browser sends three at a time and retries, and after a reload it asks the server which parts R2 already has and sends the rest. The server, not the browser, lists the parts and checks their sizes. See [Browser multipart upload](../storage/02-browser-multipart-upload.md).
- **MP4 probe (planned).** A small reader that looks at the boxes at the start and end of an MP4 and reports the video codec, the audio codec, the duration and the size. It runs in the browser to warn early and on the server to decide. Only H.264 video with AAC audio (or no audio) in an MP4 passes; HEVC, AV1, VP9 and encrypted files are refused with a plain reason.
- **Presigned image upload (planned).** Images go to the private `upload-staging` bucket in Supabase on a presigned URL, never into a public bucket. A commit step reads the first 4 KB of the staged object, checks it is really the image type claimed, checks the stored size, and deletes the staged object if either is wrong. It then publishes a copy to the public bucket and writes the profile column only if it still holds the previous value. If that write is lost, it deletes its own copy and keeps the staged object for a retry. After a won write it deletes the staged and the old object. See [Storage map and buckets](../storage/01-storage-map-and-buckets.md#planned-one-presigned-image-path).
- **Upload interface kit (planned).** One drop zone, one row and one hook, with one set of row states (waiting, checking, uploading, paused at N%, putting the file together, checking the video, failed, rejected, uploaded) used by every uploader.
- **Media player (planned).** The body of the recording player moves to a new `MediaPlayer` component under `components/`, which is told how to fetch a fresh link. The refresh and restore-position logic then lives in one place for recordings and product videos.

## The rest of the work, at overview depth

Each item below is **(planned)** and gets its own domain page when it is built.

- **Profile assets.** A consultant cover image, an uploader for the display image, an intro video (MP4, H.264 with AAC, up to 120 seconds and 50 MB) and a certificate file on a certification. The image routes that accept bytes today are replaced; the organisation settings stop accepting an arbitrary logo URL; SVG leaves the organisation image bucket because the app cannot clean it.
- **Plan materials.** A material can belong to the whole offering (today), to one session of every batch, or to one session of one batch. A learner may open it only while they hold a live seat. A host sees a file whose session no longer exists as "Session no longer scheduled", and learners do not see it. Late joiners see every handout; the plan's late-joiner setting governs recordings only.
- **Documents for review.** No redesign. The privacy export gains session document metadata, and the sweeps that clean these files do not run while the job fleet is paused.
- **Digital products.** Video files, a flat list of up to 20 files and 10 GiB per product, up to 2 GiB each. Organisation-owned products, sold with the organisation as the seller and a single organisation earnings party instead of a consultant share. These are the money-touching pull requests and land last.
- **Compliance.** See the next section for erasure. Linked verification documents are deleted 180 days after the decision; the rule is recorded in [data retention windows](../decisions/2026-11-01-data-retention-windows.md) when it lands.
- **Back office.** A products page (status, owner, open reports, takedown) and a recordings page (status, storage type, origin, transfer attempts and last error, live upload sessions).

## Erasure fan-out over every file store (planned)

Erasure (`scrubUser` in `lib/compliance/erasure/scrub-user.ts`) removes a person's data. Today it clears `User.image` but leaves the object in the public bucket, and it does not touch the display image, verification documents, plan materials or organisation branding. The design makes it reach every store.

In the transaction, erasure moves the user's open upload sessions to `ABORTED`, nulls the profile pointers (`profileDisplayImage`, `coverImagePath`, `videoIntroPath` and the certificate file columns), deletes the verification document and plan material rows, and leaves the recordings alone. None of that loses a key, because every key stays named by something that survives the commit. After the commit it deletes the objects, each step returning failure strings for the erasure report. The recording step (`cleanupUserRecordingsOnErasure`) runs here too: it claims each eligible one-to-one recording as `EXPIRED` with a compare-and-swap, deletes its R2 files and its Stream copy, and clears the pointers only once each delete is confirmed. A vendor failure is recorded as a failure string, and the run is reported once to Sentry. A failed vendor delete does not complete the erasure: the request stays in progress, and processing the same erasure again finishes the work.

| Store                                                                   | Cleared in the transaction                                                                                    | What still names the keys afterwards                                                                                                       | Finished by                                                                                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Avatar and display image (`profile-images`)                             | `User.image`, `profileDisplayImage`                                                                           | The folders `avatars/<userId>` and `display/<userId>`; the purge lists them (`purgeProfileFiles`)                                          | A re-run of `scrubUser`                                                                                                                          |
| Cover and intro video (`profile-media`)                                 | `coverImagePath`, `videoIntroPath`                                                                            | The folders `covers/<profileId>` and `intro/<profileId>`; the consultant profile row survives erasure                                      | A re-run of `scrubUser`                                                                                                                          |
| Certificate files, verification documents, plan materials (`documents`) | The certificate columns; the verification document and material rows                                          | The folders `certifications/<userId>`, `verification/<userId>` and the material folder of each plan the user solely owns, named by plan id | A re-run of `scrubUser`                                                                                                                          |
| Upload sessions (R2)                                                    | The row moves to `ABORTED`; it keeps its storage key and R2 upload id                                         | The `ABORTED` row itself                                                                                                                   | A re-run (`retryErasedUserUploads`) releases the storage and deletes the row once R2 confirms; for recordings the recordings sweep does the same |
| Recordings (R2 and Stream)                                              | Nothing. After the commit the row moves to `EXPIRED`; the storage pointers and `streamRecordingId` stay on it | The `EXPIRED` row. The pointers are cleared only after the delete is confirmed; the Stream id stays until the Stream delete is confirmed   | A re-run, and the daily `expire-recordings` sweep                                                                                                |

The retry is the same call. Running `scrubUser` on a user who is already erased takes the retry path (`retryErasedUserVendorCleanup`), which repeats the database step, purges the folders again and releases the aborted uploads. A re-run is started by an operator processing the erasure request again; nothing starts it on a timer, so a stopped run waits for a person.

If nobody re-runs it, the storage reconciler is the backstop. The grace period is an eligibility threshold, not a deadline: an object that no row names becomes eligible for deletion once it is older than the grace period, and the first run that reaches it and does not refuse it deletes it. Guards stop a fault from emptying a bucket:

- **Supabase `documents` and `support-attachments`:** 7 days, and the run aborts if a storage health probe fails.
- **Supabase image buckets (`profile-images`, `plan-images`, `organization-images`, `profile-media`):** 7 days; a bucket where no row names any object, or where more than half the objects look orphaned, is left alone and the run reports why.
- **R2 `recordings/`:** 2 days, one checkpointed page per run, with the same two guards applied to the page.
- **R2 digital products:** 1 day.

The limits are plain. With every component behaving as designed, a file can still outlive the threshold for three reasons: a run refuses the page (the guard that fires when a bucket has no named object, or when more than half the page looks orphaned), the scheduled job fleet is paused before launch, or a failed vendor delete waits for the next retry, which for an erasure request may be an operator processing it again. A guard that refuses leaves its objects until a person looks at the report. The recordings sweep releases only recording upload sessions; an erasure-aborted product file session keeps its row until a re-run, though its object is still swept by the digital products sweep and an unfinished R2 part upload is aborted by the bucket's lifecycle rule (owner step 3 below).

```mermaid
flowchart TD
    E["scrubUser starts"] --> T["Transaction"]
    T --> T1["CAS the user's OPEN and ASSEMBLED upload sessions to ABORTED"]
    T --> T2["Null the profile pointers and certificate columns; delete document and material rows"]
    T1 --> C["Commit"]
    T2 --> C
    C --> A1["Delete avatars/userId and display/userId in profile-images"]
    C --> A2["Delete the cover and the intro video in profile-media"]
    C --> A3["List and delete certifications/userId and verification/userId in documents"]
    C --> A4["Abort the R2 uploads of aborted sessions and delete their objects; keep each row until R2 confirms"]
    C --> A5["List and delete the material folder of each plan the user solely owns"]
    C --> A6["Claim eligible one-to-one recordings EXPIRED, then delete their R2 files and Stream copy; clear the pointers once each delete is confirmed"]
    A1 --> R["Each step returns failure strings for the erasure report"]
    A2 --> R
    A3 --> R
    A4 --> R
    A5 --> R
    A6 --> R
    R --> F{"Did any vendor delete fail?"}
    F -- "Yes" --> RETRY["The request stays in progress; the folders, ABORTED rows and EXPIRED rows still name the keys"]
    RETRY --> RERUN["A re-run of scrubUser finishes the deletes"]
    RERUN --> R
    F -- "No" --> DONE["Erasure complete"]
    RETRY -. "no re-run" .-> REC["The storage reconciler deletes unnamed objects after its grace"]
```

Organisation plans keep their materials, because the organisation owns them. Organisation-owned digital products survive a member's erasure, because the existing scrub filters on the product's consultant owner (`scrubDigitalProductsTx` in `lib/digital-products/erasure.ts`) and an organisation product has none.

Edge case: the process stops between the commit and the first vendor call. Expected: once a retry succeeds (a re-run of the erasure, the daily `expire-recordings` sweep for an `EXPIRED` recording, or a reconciler run that is not refused for an object no row names), every file is deleted by the owner the table above names. The reconciler never selects a recording whose row still names its files. While a guard refuses or the job fleet is paused, each file keeps a named cleanup owner (the folder, the `ABORTED` upload row, the `EXPIRED` recording row, or the refused-page cursor in the reconciler's report) and nothing is silently dropped.

Edge case: a signed upload link was issued before the erasure and is still usable, so an object can land after the purge. The design answers it in three ways: every upload lands in a private staging area that no row references (the `upload-staging` bucket for images; an open multipart session's R2 key for recordings), the commit step refuses a file for an erased owner, and the storage reconciler deletes staged files once they pass its age threshold.

## Invariants in plain English

| Rule                                                                                      | Enforcer                                                                                                                                                  |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An unlisted storage bucket is never created.                                              | `ensureBucketExists` refuses a bucket with no entry in `lib/storage/bucket-policies.ts` (today).                                                          |
| A private file opens only through a short signed link after an access check.              | `serveAuthorizedFile` in `lib/documents/file-download.ts`; each route's authoriser (today).                                                               |
| Only one upload may be live for a session at a time.                                      | The partial unique index `multipart_upload_one_live_per_occurrence` (planned).                                                                            |
| An uploaded recording is only kept if it is H.264 video in an MP4 with AAC audio or none. | The server probe at verify (planned).                                                                                                                     |
| A 1:1 recording upload needs the learner's own consent.                                   | A `GRANTED` `RecordingConsent` row, checked at open and again in the verify transaction (planned).                                                        |
| A group recording upload needs the host's statement that attendees were told.             | `Recording.uploadAttestedAt`, set from the request (planned).                                                                                             |
| A certificate file is readable only by its owner and verification staff.                  | The route's authoriser and a 60-second signed redirect (planned).                                                                                         |
| A refund stops new video playback links; a link already signed keeps its expiry.          | The play route signs the link first, then `recordBuyerAccess` locks the buyer's `SUCCEEDED` purchase (`FOR UPDATE`) and refuses a refunded one (planned). |
| Money-touching pull requests land after the rest.                                         | The build order in the decision record.                                                                                                                   |

## What stays separate and why

- **Elluminar.** A separate product that sells graded learning and issues skill credentials. Familiarise sells live time. A digital product with videos has no modules, lessons, progress tracking, drip release, quizzes or certificates, and no server-side playback position.
- **Three tables, not one.** `AppointmentDocument` (review threads and versions), `DigitalProductAsset` (lineage, replacement, 30-day keep of old versions) and `Recording` (a lifecycle with retention and Stream) differ in retention, versioning and erasure. One table would hold all of their states at once.
- **Replays are share-only.** A recording is part of the booking. A host can pin one batch as the source for another. The per-recording sale code, which no screen reaches, is deleted. Whether a recording may be resold is a consent question that needs counsel first.
- **Video delivery after launch.** Captions, posters, watermarks, adaptive streaming and DRM are later work, not part of this design.

## Steps only the owner can do

These cannot be done by a pull request. The first applies to the database; the rest are settings in vendor dashboards.

1. After each schema pull request, run `npm run db:preflight`, `npm run db:push` and `npm run db:sidecars`. Release the first schema change to `prod` before anyone creates a `VIDEO` product, and the second before an organisation-owned product, because a deployed client fails on an enum value or a null relation it does not know.
2. Set CORS on the R2 recordings bucket (none is known today): method `PUT`, headers `content-type` and `content-length`, `MaxAgeSeconds` 3600, and the origins for production, dev and the preview under test.
3. Set a lifecycle rule on both R2 buckets to abort incomplete multipart uploads after 3 days. Add no object-expiry rule: retention is the app's job.
4. In Supabase, confirm the project's upload limit is at least 50 MB and let the app create the `profile-media` bucket.
5. Confirm the tax code for the `VIDEO` product category with the accountant.
6. At go-live, resume the job fleet (see [pausing scheduled jobs before launch](../decisions/2026-11-06-pause-scheduled-jobs-prelaunch.md)) and run `scripts/stream/ensure-call-type-grants.ts --apply`.

## Glossary

- **Presigned URL.** A time-limited address, signed by the server, that lets a browser write or read one object directly.
- **Multipart upload.** One large file sent as numbered parts that R2 joins at the end.
- **Part.** One numbered slice of a multipart upload. Here: 16 MiB.
- **Probe.** A read of a file's headers to learn what it is without downloading it.
- **CAS (compare and swap).** An update that names the status it expects and requires exactly one row to change, so two racing requests cannot both win.
- **Tombstone.** A row kept after deletion so a later step can finish cleaning up.
- **Batch, run.** One cohort of a class (a batch) or one date of a webinar (a run).
- **Ordinal.** A session's position in its plan: session 3 has ordinal 3.
- **Retention.** How long the platform keeps a file before deleting it.
- **Sweep.** A scheduled pass that repairs or cleans something.

## Deprecated & Superseded Approaches

- **File bytes through a route handler.** The profile image, display image, plan cover, organisation branding and verification routes accept a multipart form today. The presigned path replaces them, and the old `POST` handlers are deleted rather than kept beside the new ones.
- **A raw storage link for a recording before it is copied.** A row that is `READY` or `TRANSFERRING` returns Stream's own signed link. Whether to keep that is an open decision, so do not write documentation that says clients never receive one.
- **A per-recording sale.** The purchase route, the publish and preview routes, the explore pages and the purchase arm of playback access describe a marketplace that no screen reaches. They are deleted by the last pull request in the train.
- **SVG for organisation logos.** The app cannot sanitise SVG, so it is removed from the allow-list; existing objects stay until replaced.
- **A single "storage management" page.** Replaced by the three storage and recording pages named at the top of this one.
