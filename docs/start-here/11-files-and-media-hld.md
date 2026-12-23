---
title: Files and Media — High-Level Design
type: explanation
audience: intern
status: live
last-reviewed: 2026-11-29
---

# Files and Media — High-Level Design

This page explains where every file in Familiarise lives, how a file gets there, who can open it again, and what happens to it when its owner is erased. You can read it without the code open. Everything on it describes the code as it is built. One thing is decided but not built: the open question of playing a recording from Stream's own link before the copy to R2. It is labelled **(planned)** in the section "What is decided but not built".

Reading time is about 25 minutes. The decisions behind the design, with the alternatives that were rejected and the places where building changed a decided rule, are in [Files and media](../decisions/2026-11-29-files-and-media.md). The depth pages are [Storage map and buckets](../storage/01-storage-map-and-buckets.md), [Browser multipart upload](../storage/02-browser-multipart-upload.md), [Uploaded recordings](../stream/20-uploaded-recordings.md) and the operator steps in [File runbooks](../storage/03-file-runbooks.md). The domain pages are [Session documents and plan materials](../documents/README.md), [Digital products](../digital-products/01-architecture.md), [Recordings: lifecycle, retention and access](../stream/19-recordings-lifecycle-and-access.md), [Onboarding system reference](../onboarding/01-system-reference.md) (certificate files and profile media) and [DPDP and privacy](../compliance/02-dpdp-and-privacy.md).

## The storage rule

Small or public files go to Supabase Storage. Large or privately streamed files go to Cloudflare R2. No uploaded file's bytes pass through a function for any file store on this page: every upload goes from the browser straight to storage on a presigned URL, whatever its size. The root `AGENTS.md` demands this for any binary over 4 MB; the build applies it to all of them so there is one path to understand. The commit step that follows every upload reads the stored object, not the request, so what the server trusts is what is actually in storage. The one server-side byte path is not an upload: the `transfer-recordings` job copies a live recording from Stream to R2 in the `recording-transfer-background` background function, streaming Stream's response into an R2 multipart upload (`streamMultipartToR2` in `lib/storage/r2-client.ts`), so those bytes do pass through that function and count against its runtime and bandwidth. One exception sits outside this system: a dispute evidence upload (`app/api/payments/disputes`) still receives its file in the request body. It is not part of the files and media work.

Two reasons sit behind the split. A recording of 1.4 GiB, or a product video, is read again and again, and R2 does not charge for the bytes that leave it. A profile image or a document is small and opened rarely, and Supabase already sits beside the database. The intro video and the consultant cover image are public and appear on pages that are cached, where a link that expires cannot live, and R2 has no public domain, so they go to Supabase too.

## What is a file here

| Asset                                    | Store and key                                                                          | How it gets in                                                                                                                                                                                                     | How it is read                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Avatar                                   | Supabase public `profile-images`, `avatars/<userId>/…`                                 | Presigned upload into the private `upload-staging` bucket, a byte check at commit, then a copy to a fresh public key, `avatars/<userId>/<grantUuid>.<commitUuid>.<ext>` (`createImageUpload`, `commitImageUpload`) | Public URL stored in `User.image`                                                                                      |
| Display image                            | Supabase public `profile-images`, `display/<userId>/…`                                 | Same, with an uploader in the profile settings                                                                                                                                                                     | Public URL in `User.profileDisplayImage`                                                                               |
| Plan cover, product cover                | Supabase public `plan-images`, `<planType>/<planId>/…`                                 | Same                                                                                                                                                                                                               | Public URL                                                                                                             |
| Organisation logo, banner                | Supabase public `organization-images`, `logos/` or `banners/<orgId>/…`                 | Same; JPEG, PNG and WebP only, and a logo is at most 2 MB                                                                                                                                                          | Public URL in `OrgBrandingProfile`                                                                                     |
| Consultant cover image                   | Supabase public `profile-media`, `covers/<consultantProfileId>/…`                      | Same, target `CONSULTANT_COVER`, at most 5 MB                                                                                                                                                                      | Public URL in `ConsultantProfile.coverImagePath`                                                                       |
| Intro video (MP4, up to 50 MB and 120 s) | Supabase public `profile-media`, `intro/<consultantProfileId>/…`                       | Presigned upload into `upload-staging`, a commit that runs the MP4 probe on the staged object and copies it to a fresh public key (`commitIntroVideo`)                                                             | Public URL in `ConsultantProfile.videoIntroPath`                                                                       |
| Certificate file                         | Supabase private `documents`, `certifications/<userId>/<certificationId>/<uuid>.<ext>` | Presigned upload into `upload-staging`, then `verifyDirectUploadedObject` on the staged object and a copy to a fresh key (`commitCertificateFile`)                                                                 | A 60-second signed redirect for the owner and ADMIN or STAFF only                                                      |
| Verification document                    | Supabase private `documents`, `verification/<userId>/<uuid>.<ext>`                     | Presigned upload into `upload-staging`, then a commit that copies to a fresh key under a Serializable admission check (`commitVerificationUpload`)                                                                 | A 60-second signed redirect for the uploader, the owning expert, and ADMIN or STAFF                                    |
| Session document (`AppointmentDocument`) | Supabase private `documents`, `appointments/<appointmentId>/…`                         | Presigned upload into `upload-staging`, a commit that copies the checked object to a fresh key                                                                                                                     | 60-second signed redirect                                                                                              |
| Plan material (`PlanMaterial`)           | Supabase private `documents`, `plans/<planType>-plans/<planId>/…`                      | Presigned upload into `upload-staging` and a commit to a fresh key (`handleUploadMaterial`); a material may be scoped to one session or one session of one batch                                                   | 60-second signed redirect                                                                                              |
| Recording, live                          | R2 `R2_BUCKET`, `recordings/<recordingId>/attempt-<n>.mp4`                             | The `transfer-recordings` job copies it from Stream                                                                                                                                                                | `GET /api/stream/recordings/[recordingId]` returns a presigned URL valid for `max(4 h, min(24 h, 1 h + 2 × duration))` |
| Recording, uploaded                      | R2 `R2_BUCKET`, `recordings/<recordingId>/upload-<sessionId>.mp4`                      | Browser multipart upload                                                                                                                                                                                           | Same as a live recording                                                                                               |
| Product file                             | R2 `R2_DIGITAL_PRODUCTS_BUCKET`, `products/<productId>/<lineageId>/<assetId>.<ext>`    | Up to 100 MB: one create-only PUT. Over 100 MB, of any category: browser multipart in 16 MiB parts, up to 2 GiB                                                                                                    | The download route (a 300-second link) or, for a video, the play route (a link scaled to the video's length)           |

Three kinds of record stay separate on purpose: review threads on session documents (`AppointmentDocument`), product file lineage (`DigitalProductAsset`) and the recording lifecycle (`Recording`). A single "asset" table would need a polymorphic owner and four state machines with different retention, versioning and erasure rules, so it was rejected. The one shared table is `MultipartUpload`, a short-lived session for an upload in parts. It is never the system of record for a file.

### The surfaces on one map

```mermaid
flowchart LR
    BR["Browser"]
    subgraph API["Routes and server modules"]
        IMG["Image upload routes: api/uploads/image"]
        PRO["Profile media routes: intro video, certificate file, verification documents"]
        DOC["Document and material routes"]
        REC["Recording routes: uploads, playback, recording source"]
        PRD["Digital product routes: assets, play, download"]
        ERA["Erasure (scrubUser)"]
    end
    subgraph SB["Supabase Storage"]
        PUB["Public buckets: profile-images, plan-images, organization-images, profile-media"]
        PRV["Private buckets: documents, upload-staging"]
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
    BR --> PRO
    BR --> DOC
    BR --> REC
    BR --> PRD
    IMG -- "commit: checked copy" --> PUB
    IMG -- "presigned PUT to upload-staging" --> PRV
    PRO -- "intro video commit: checked copy to profile-media" --> PUB
    PRO -- "intro video presigned PUT to upload-staging" --> PRV
    PRO -- "presigned PUT, signed GET" --> PRV
    DOC -- "presigned PUT, signed GET" --> PRV
    REC -- "multipart parts, presigned GET" --> RB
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

The first and last names come from the lists in `prisma/seedFiles/1a-create-users.ts`. The pairings, the plan, class and product names, and every amount are illustrative; the seed does not create them. Hannah Anderson hosts, Charlotte Brown learns, James Anderson is an expert with a certification and Daniel Brown buys a product. All times are India Standard Time (IST, UTC+5:30).

### A host uploads a recording

Hannah ran session 3 of her class "Intermediate Class" on Sat 17 Oct 2026 at 10:00 IST. The live recording failed. On Sun 18 Oct 2026 at 20:50 IST she opens the session in her timeline (`components/recordings/RecordingTimeline.tsx`) and chooses "Upload a recording".

1. She picks an MP4 of 1,470,000,000 bytes (about 1.4 GiB). The browser reads its headers (`probeLocalFile`) and confirms H.264 video and AAC audio (a file with no audio track passes too). The class is a group session, so the page asks her to tick "Everyone on this recording was told it was being recorded"; she does.
2. The browser computes the file's content fingerprint (a SHA-256 over the size and the SHA-256 of every whole part; the row shows "Checking the file" with a Cancel button while the browser reads all 1.4 GiB once) and calls `POST /api/stream/recordings/uploads` with it. The server (`openRecordingUpload`) checks that she is the plan owner, the plan has recording turned on, the session has ended and was held, the session has a room (or an `OFFLINE` or `HELD` outcome), no live recording is running, no other upload is open for the session, fewer than five uploaded recordings exist, and the retention date is still ahead. It opens an upload session that stores the fingerprint: status `OPEN`, valid until 20:50 IST on Mon 19 Oct 2026.
3. The file is cut into 16 MiB (16,777,216 byte) parts. That is 88 parts: 87 full parts and a last one of 10,382,208 bytes. The browser uploads three parts at a time to R2 on presigned URLs.
4. At part 61 her wifi drops. She closes the laptop. At 09:40 IST on Mon 19 Oct 2026 she reopens the page. The booking recordings route (`GET /api/appointments/[appointmentId]/recordings`) returns her live upload for the session, the timeline shows "Paused at 68%" (60 of 88 parts). She picks the file again; the browser reads it whole once more ("Checking the file" again, cancellable) and the fingerprint matches the session's, so it sends parts 61 to 88. Had she picked a different file, the server would have refused to sign any part (`UPLOAD_FILE_MISMATCH`) and the row would have stayed paused with a message asking for the original file; a copy of the same bytes under another name would have resumed.
5. Complete (`POST …/uploads/[uploadId]/complete`): the server lists the parts R2 holds. Their sizes sum to 1,470,000,000 bytes, which equals the declared size, so R2 joins them and the session becomes `ASSEMBLED`. From now the file has 3 days to be verified. If her browser had closed here, the nightly `expire-recordings` sweep would try the same verify for her while the job fleet is running (it is paused before launch), and past the 3 days that sweep aborts the upload instead.
6. Verify (`POST …/uploads/[uploadId]/verify`): the server reads the start and end of the file from R2, passes it, and in one transaction (`verifyRecordingUpload`) re-checks the gates, creates the `Recording` (`AVAILABLE`, on `PLATFORM` storage, origin `UPLOAD`) and marks the session `DONE`. The learners in the class get a "recording ready" notice.

If she had picked a file with HEVC video, step 1 would have warned her before a byte left the laptop, and the server probe in step 6 would have rejected it and deleted the object.

### A learner in another batch watches it through a pinned share

Hannah's class has a second batch, B2. B1 started Sat 3 Oct 2026. B2's session 3 is on Sat 24 Oct 2026 at 10:00 IST. Hannah chooses "Share recordings from: Batch that started 3 Oct 2026, 10:00 am" on B2. The picker calls `PATCH /api/bookings/classes/[classId]/recording-source`, which is allowed because B1 has already held a session and belongs to the same plan.

On Mon 19 Oct 2026 Charlotte Brown, who holds a live seat on B2, opens her timeline. Her own session 3 has not taken place, so it has nothing playable. The slot instead offers B1's recording, the one Hannah uploaded above, under the label "From the batch that started 3 Oct". When she presses play, the server confirms again that she still has a live seat on B2 and that the recording is the one the slot resolves to (`viewerPlaybackAccess`), then returns a presigned R2 link. The recording is 90 minutes long, so the link lives for `1 h + 2 × 90 min` = 4 h = 14,400 seconds, which is exactly the 4-hour minimum. If her seat on B2 were refunded the next day, the same request would be refused.

Sharing does not extend B1's retention. When B1's recording reaches its deletion date, Charlotte's slot falls back to her own session's states.

### An expert adds a certificate scan

James Anderson adds a certification in his profile settings and attaches a scan: a PDF of 2,411,724 bytes (about 2.3 MiB), under the 10 MB (10,485,760 bytes) cap for the `documents` bucket.

1. The browser calls `POST /api/user/certifications/[id]/file/upload-url`. The server (`createCertificateUpload`) checks the certification is James's own and mints a grant key, `certifications/<James's userId>/<certificationId>/<grantUuid>.pdf`. It returns a presigned URL for that key in the private `upload-staging` bucket, where it is stored as `documents/certifications/<James's userId>/<certificationId>/<grantUuid>.pdf` (`signStagedUpload`). Nothing is signed into `documents` itself.
2. The browser sends the file straight to Supabase, to the staging bucket.
3. The browser calls `…/file/commit` with the grant key. The server (`commitCertificateFile`) first refuses an erased owner, then looks up James's own certification. If the row already holds a key of this grant, the commit is a replay and is answered from the row before any storage call. Otherwise the key must be a grant key in that certification's own folder (anything else is `INVALID_INPUT`). The server then copies the staged object to a private claim and reads the claim, not the staged object: its size and first 4 KB must agree with the PDF type James claimed (`verifyDirectUploadedObject` through `withStagedClaim`), and a renamed executable is deleted from staging here. A passing claim is copied to the destination key `certifications/<James's userId>/<certificationId>/<grantUuid>.<commitUuid>.pdf` in `documents`, and the claim is deleted.
4. The row swap writes the path, name, type and size only if the row still held the previous path. A swap that matches no row, because another commit won, deletes only the copy made in step 3, keeps the staged object, and answers `SUPERSEDED` (409) unless the row now holds this grant, which is answered as a replay. So `SUPERSEDED` is decided at the swap, after the bytes were checked, not before any byte is read. After a won swap the staged object and James's previous file are deleted. His public profile shows a "Document on file" badge. The file itself is not public.
5. When James, or an ADMIN or STAFF reviewer, opens `GET /api/user/certifications/[id]/file`, the server (`authorizeCertificateFile`) checks who is asking and redirects to a link that works for 60 seconds. Nobody else can open it. A request with no sign-in is answered 401 by the middleware, and a signed-in stranger gets 404.

Before this, a certification had only a link field (`Certification.credentialUrl`). The link field still exists.

### A buyer plays a product video

Daniel Brown buys an expert's video product for ₹1,500.00 (150,000 paise). Its first video is 640 MiB (671,088,640 bytes) and runs 42 minutes. The expert uploaded it in 40 parts of 16 MiB, because a file over 100 MB goes through the multipart path.

1. Daniel opens his library and presses Play. The play route (`GET /api/digital-products/[productId]/assets/[assetId]/play`) locks his `SUCCEEDED` purchase row in the transaction that records the access (`recordBuyerAccess`), so a refund that commits first leaves nothing to lock and plays nothing. The owner and platform operators are always allowed.
2. If the asset has been replaced, the request resolves to the current version.
3. The server returns a presigned R2 link that is valid for `playbackUrlTtlSeconds(42)`: 1 h + 2 × 42 min = 2 h 24 min, which is under the 4-hour minimum, so the link lives 14,400 seconds. The player (`components/media/MediaPlayer.tsx`) fetches a fresh link if it expires mid-way and restores the position.
4. The server signs the link first, then stamps `firstDownloadedAt` on the purchase with a compare-and-swap (so only the first play counts, and a signing failure leaves the refund window open), and writes at most one `streamed` download row per purchase and file per 24 hours.
5. Downloading the file is refused, for everyone, unless the expert turned on "Allow buyers to download the video files". The `nodownload` setting on the player only removes a button. It deters; it does not protect.

The product has no lessons, no progress bar and no quiz. It is a list of files in an order.

## The shared building blocks

Each block landed with its first consumer and never alone, because the repo's dead-code check rejects an unused export.

- **Browser multipart to R2.** A large file is cut into 16 MiB parts, at most 128 (so 2 GiB). The server hands out one presigned URL per part (`presignUploadParts` in `lib/storage/multipart-upload.ts`), the browser (`lib/storage/multipart-client.ts`) sends three at a time and retries each part up to five times, and after a reload it asks the server which parts R2 already has and sends the rest, provided the file it holds has the content fingerprint the session was opened with. The server, not the browser, lists the parts and checks their sizes, and a status read settles an upload that R2 already assembled or no longer holds. An expired `OPEN` session is settled at R2 before it is reaped (`reconcileExpiredOpenUpload`): an upload R2 still lists is aborted and listed again, an object at the declared size keeps the session as `ASSEMBLED`, no object reaps it, and any refused abort, remaining listing, error or timeout leaves it `OPEN` for the next run. The recordings sweep, the open route and the product sweep share that one answer. See [Browser multipart upload](../storage/02-browser-multipart-upload.md).
- **MP4 probe.** `probeMp4` in `lib/storage/mp4-probe.ts` looks at the boxes at the start and end of an MP4 and reports the video codec, the audio codec, the duration and the size. It runs in the browser to warn early and on the server to decide. A file passes only when every video track is H.264 (`avc1` or `avc3`) and every audio track is AAC (`mp4a`); a file with no audio track passes too, and a file with any other audio codec, such as AC-3, is refused. HEVC, AV1, VP9, QuickTime movies and encrypted files are refused with a plain reason. The probe reads every sample description of every track within a budget of 4,096 boxes inside `moov`, and it refuses an index whose last video chunk lies past the end of the file as truncated.
- **Presigned image upload.** `lib/storage/image-upload.ts` mints a signed upload URL for a fresh key in a fixed folder of the private `upload-staging` bucket, so no unchecked byte is ever public. Its commit step copies the staged object to a private claim in the staging bucket (`withStagedClaim` in `lib/storage/upload-staging.ts`), so the bytes that are checked are the bytes that are published: it reads the first 4 KB of the claim, checks it is really the image type claimed, checks the stored size, and deletes the staged object if either is wrong. It then copies the claim to a fresh public key, `<folder>/<grantUuid>.<commitUuid>.<ext>`, so the name of a replaced object is never current again and no cache or old link can serve a replaced image under a live name. A commit whose grant uuid the row already holds is a replay and is answered from the row before any storage call. Any error from the copy keeps the staged object for a retry, and the claim is deleted when the attempt ends. The commit then writes the profile column only if it still holds the previous value (`settlePublishedWrite`). A won write deletes the staged copy and, afterwards, the old object. A commit that loses the swap deletes only the public copy it made and keeps the staged object, because a retry of the same grant may have just won. A commit refused by its own checks inside the write (an erased owner) deletes both. Any other error leaves the write's outcome unknown, so both copies stay for a retry of the grant or the bucket's orphan sweep, and the public copy is never deleted while the row may name it. A signed upload link cannot replace an existing object, but it lives about two hours, so after its staged object is deleted the same link can upload different bytes to the same key; that is why the claim, not the staged key, is what gets checked and published. Removing an image clears the column first and then deletes the object (`removeImage`), so a failed delete leaves an object for the orphan sweep, never a column that names a deleted file. The intro video (`commitIntroVideo`) follows the same order. `reconcile-document-storage` removes any staged object older than 24 hours. The intro video follows the same steps with the MP4 probe in place of the first-bytes check. Every private upload stages the same way: the certificate file, the verification document, plan and session materials and booking documents are uploaded to `upload-staging` and committed to a fresh key, so no row ever names an upload key and a committed key is never named again once it is retired. See [Storage map and buckets](../storage/01-storage-map-and-buckets.md#the-presigned-image-path).
- **Upload interface kit.** `components/uploads/` holds one drop zone, one row and the hooks, with one set of row states (waiting, checking, uploading, paused at N%, putting the file together, checking the video, failed, rejected, uploaded) used by every uploader.
- **Lost answers and slow links.** A commit can save its row and lose its answer. The commit routes answer a repeated grant with the stored result, so the upload clients send a commit once more with the same grant after no answer or a `5xx` (`sendCommit` in `lib/documents/direct-upload.ts`; the verification client does the same). The image client does not, because an image commit answers a replayed grant with `IMAGE_ALREADY_COMMITTED` and no URL, so a resend could not recover the result. The verification commit answers a replay of its own grant before it counts the quota, so a resend is never refused for a limit its first send already used. A browser `PUT` to storage carries a timeout of 60 seconds plus the file's size at 64 KB a second (`putFileWithProgress`), so a stalled link fails instead of hanging.
- **Media player.** `components/media/MediaPlayer.tsx` is told how to fetch a fresh link. The refresh and restore-position logic lives there once, for recordings and product videos.

## The rest of the work, at overview depth

- **Profile assets.** A consultant cover image, an uploader for the display image, an intro video (MP4, H.264 with AAC or no audio, up to 120 seconds and 50 MB) and a certificate file on a certification. The image routes that once accepted bytes keep only their `DELETE`; the organisation settings no longer accept an arbitrary logo URL; SVG left the organisation image bucket because the app cannot clean it. Details: [onboarding system reference](../onboarding/01-system-reference.md#certificate-files-and-profile-media).
- **Plan materials.** A material can belong to the whole offering, to one session of every batch, or to one session of one batch. A learner may open it only while they hold a live seat on the right batch. A host sees a file whose session no longer exists as "Session no longer scheduled", and learners do not see it in the booking view. A batch of the wrong plan kind (a webinar run on a class plan, or the reverse) is refused with `MATERIAL_SCOPE_INVALID`, by the list route as well as the commit; a commit refused for its scope deletes only the copy it made and keeps the staged object, so a corrected retry of the same grant can commit. A make-up session that shares an ordinal with the cancelled original shows the live occurrence's files (`attendedOccurrenceId` in `lib/plans/booking-materials.ts`). Late joiners see every handout; the plan's late-joiner setting governs recordings only. Details: [documents](../documents/README.md).
- **Documents for review.** No redesign. The privacy export gains session document metadata (`lib/compliance/privacy-files-export.ts`), and the sweeps that clean these files do not run while the job fleet is paused.
- **Digital products.** Video files, a flat list of up to 20 files and 10 GiB per product, up to 2 GiB each. Organisation-owned products, sold with the organisation as the seller and a single organisation earnings party instead of a consultant share. Details: [digital products](../digital-products/01-architecture.md).
- **Compliance.** Linked verification documents are deleted 180 days after an `APPROVED` or `REJECTED` decision, recorded in [data retention windows](../decisions/2026-11-01-data-retention-windows.md). See the next section for erasure.
- **Back office.** The Products tab of Moderation with a decision page per product (status, owner, open reports, takedown) and a Recordings page (status, storage type, origin, transfer attempts and last error, live upload sessions). [File runbooks](../storage/03-file-runbooks.md) say when to open each.

## Erasure fan-out over every file store

Erasure (`scrubUser` in `lib/compliance/erasure/scrub-user.ts`) removes a person's data. It reaches every store on this page.

In the transaction, erasure moves the user's open upload sessions to `ABORTED` (`abortUserUploadsTx`), nulls the pointers (`User.image`, `profileDisplayImage`, `coverImagePath` and `videoIntroPath`), and deletes the rows that named the user's certificates and verification documents and the materials of plans that leave with the user (`scrubProfileFilesTx`). After the commit it deletes the objects: `purgeProfileFiles` deletes the paths the transaction collected and lists the owner's folders, the staged ones first: the staged folders in the private `upload-staging` bucket (an image or video that was uploaded but never committed), then `avatars/<userId>`, `display/<userId>`, `covers/<id>`, `intro/<id>`, `certifications/<userId>`, including each certification's sub-folder, `verification/<userId>`, the leaving plans' folders, and `<planType>/<planId>` for the cover of each of their own plans and products, whose column it clears first), so a retry never depends on a column the first pass cleared. The order is `PURGE_BUCKETS` in `lib/compliance/erasure/profile-files.ts`: once the owner's staged folders are empty, an image or intro-video commit still in flight has no source to copy, and a copy it made earlier is in the public listing that follows. A staged folder that cannot be emptied adds its failure line and the public folders are purged anyway; the request stays `IN_PROGRESS`, and the re-run empties the staged folders again before the public ones. The folder layout is built and parsed in `lib/storage/profile-folders.ts`. `releaseErasedUserUploads` aborts the R2 uploads and deletes their objects, in the bucket of each session's purpose (a recording session in the recordings bucket, a product file session in the products bucket). Recordings are handled after the commit as well (`cleanupUserRecordingsOnErasure`): each one-to-one recording the user was a party to is moved to `EXPIRED` by compare-and-swap, and only then are its files deleted, the R2 object under `recordings/<recordingId>/` and Stream's copy; the row's storage pointers are cleared only once both deletes are confirmed. Each step returns failure strings for the erasure report. A failed vendor delete leaves the request `IN_PROGRESS` with the failure in its notes, so the run is retried; the pointers are already gone, so the retry does not forget what to delete.

Erasure moves each of these stores through the same two steps, drawn below. The table says what the transaction clears and what keeps naming the keys until the delete is confirmed.

| Store                                                                   | Cleared in the transaction                                                                              | What still names the keys afterwards                                                                                                                                                  | Finished by                                                                                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Avatar and display image (`profile-images`)                             | `User.image`, `profileDisplayImage`                                                                     | The folders `avatars/<userId>` and `display/<userId>`, and their staged copies in `upload-staging`; the purge lists them (`purgeProfileFiles`)                                        | A re-run of `scrubUser`                                                                                                                          |
| Cover and intro video (`profile-media`)                                 | `coverImagePath`, `videoIntroPath`                                                                      | The folders `covers/<profileId>` and `intro/<profileId>`, and their staged copies in `upload-staging`; the consultant profile row survives erasure                                    | A re-run of `scrubUser`                                                                                                                          |
| Plan and product covers (`plan-images`)                                 | Nothing; `imageUrl` and `coverImagePath` are cleared after the commit, on every pass (`takeDownCovers`) | The folders `<planType>/<planId>` of the plans and products the person owns, and their staged copies in `upload-staging`                                                              | A re-run of `scrubUser`                                                                                                                          |
| Certificate files, verification documents, plan materials (`documents`) | The certificate columns; the verification document and material rows                                    | The folders `certifications/<userId>` (and the sub-folder of each certification), `verification/<userId>` and the material folder of each plan the user solely owns, named by plan id | A re-run of `scrubUser`                                                                                                                          |
| Upload sessions (R2)                                                    | The row moves to `ABORTED`; it keeps its storage key and R2 upload id                                   | The `ABORTED` row itself                                                                                                                                                              | A re-run (`retryErasedUserUploads`) releases the storage and deletes the row once R2 confirms; for recordings the recordings sweep does the same |
| Recordings (R2 and Stream)                                              | Nothing; the expiry runs after the commit (`cleanupUserRecordingsOnErasure`)                            | The `EXPIRED` row. The pointers are cleared only after the delete is confirmed; the Stream id stays until the Stream delete is confirmed                                              | A re-run, and the daily `expire-recordings` sweep (the retention worker owns every `EXPIRED` row that still names files)                         |

The retry is the same call. Running `scrubUser` on a user who is already erased takes the retry path (`retryErasedUserVendorCleanup`), which repeats the database step, purges the folders again and releases the aborted uploads, a product file session in the products bucket included. The retry sweep (`drain-vendor-revocations`, every 30 minutes) starts it for the request's `STORAGE` step, and an operator can start it by processing the request again.

A signed upload link issued before erasure can still be used for its 2-hour life. The request therefore stays `IN_PROGRESS` for three hours (`LATE_WRITE_WINDOW_MS`, `lib/compliance/erasure/storage-hold.ts`), and the sweep then purges everything once more and completes the request only if nothing is left. Three mechanisms keep a late upload harmless meanwhile. Every upload link for a folder the purge lists signs into the private `upload-staging` bucket, never into the public or `documents` bucket, so a late PUT lands only in staging, where no row or column names it. Every commit into one of those folders refuses an erased owner and removes its own copies (`isUnerasedUser` and `lockUnerasedUserTx` in `lib/compliance/erasure/live-owner.ts`; the image commit answers `FORBIDDEN`), so a staged file cannot become a live one. And the staging arm of the storage reconciler (`reconcile-document-storage`, daily at 03:05 UTC) lists `upload-staging` and deletes staged files older than 24 hours. The staged uploads of the user's session documents are purged too, by the folder of each of their 1:1 bookings.

`COMPLETED` on the erasure request means a purge that began three hours after the scrub found every folder, recording prefix and Stream call empty. The reconciler's 24-hour rule is only a backstop for staged files in general (see [file runbooks](../storage/03-file-runbooks.md#an-erasure-reports-files-not-confirmed-deleted)).

To confirm that a public copy of an erased user's image or intro video is gone, list that owner's four public folders; they should be empty. A copy that a commit made across both the staged delete and the public listing is caught by the purge that closes the request. It is a fresh key that no row names and that nobody was given, and as a second line the daily `reconcile-document-storage` run deletes it at any age because its owner is erased and none of the owner's own columns (`User.image`, `profileDisplayImage`, `ConsultantProfile.coverImagePath`, `videoIntroPath`) names it (`erasedOwnerPaths`). That deletion is independent of the bucket-wide refusals described below: it reads only the erased owners in the listing, never the set of all referenced objects, so it works in a bucket that no row names and it is not blocked by a refusal for the ordinary orphans. The run result shows the count as `erasedOwnerDeleted` for the bucket and `imageErasedOwnerDeleted` in the summary. If reading the owners fails, no erased-owner object is deleted that run and the failure is reported, while the ordinary orphan sweep still runs. The private `documents` bucket has no such fast path, so a document copy left the same way waits the 7 days. How Supabase orders a copy against a listing is unverified here.

If nobody re-runs it, the storage reconciler is the backstop. The grace period is an eligibility threshold, not a deadline: an object that no row names becomes eligible for deletion once it is older than the grace period, and the first run that reaches it and does not refuse it deletes it. Guards stop a fault from emptying a bucket:

- **Supabase `documents` and `support-attachments`:** 7 days, and the run aborts if a storage health probe fails.
- **Supabase image buckets (`profile-images`, `plan-images`, `organization-images`, `profile-media`):** 7 days, except that an unreferenced object in an erased owner's `avatars`, `display`, `covers` or `intro` folder goes at any age (`erasedOwnerDeleted` in the run result); a live owner's orphan and an owner the sweep cannot resolve keep the 7 days. The two refusals for the ordinary orphans (no row names any object in the bucket, or more than half the remaining objects look orphaned) leave those orphans alone and the run reports why; they neither block nor count the erased-owner deletions, so one run can report both `erasedOwnerDeleted` and a refusal for the same bucket. A public image bucket that was never created is treated as empty. The `documents` bucket keeps the 7 days.
- **R2 `recordings/`:** 2 days, one checkpointed page per run, with the same two guards applied to the page.
- **Supabase `upload-staging` (private):** an object becomes eligible once it is older than 24 hours, and a run deletes at most 500, so an upload that was never committed can stay longer than a day when the fleet is paused, a run refuses, or more than 500 are stale.
- **R2 digital products:** 1 day. The same sweep aborts an erased creator's superseded file whose upload session is unfinished, once R2 confirms the abort.

The limits are plain. With every component behaving as designed, a file can still outlive the threshold for three reasons: a run refuses the page (the guard that fires when a bucket or page has no named object, or when more than half of its old objects look orphaned), the scheduled job fleet is paused before launch, or a failed vendor delete waits for the next retry, which for an erasure request may be an operator processing it again. A guard that refuses leaves its objects until a person looks at the report. The recordings sweep releases only recording upload sessions; an erasure-aborted product file session keeps its row until a re-run, though its object is still swept by the digital products sweep and an unfinished R2 part upload is aborted by the bucket's lifecycle rule (owner step 3 below).

```mermaid
flowchart TD
    E["scrubUser starts"] --> T["Transaction"]
    T --> T1["CAS the user's OPEN and ASSEMBLED upload sessions to ABORTED"]
    T --> T2["Null image, profileDisplayImage, coverImagePath, videoIntroPath and the certificate file columns"]
    T --> T3["Delete verification document rows and the rows of materials of plans that leave"]
    T1 --> C["Commit"]
    T2 --> C
    T3 --> C
    C --> RC["Expire the user's eligible one-to-one recordings, then delete their R2 files and Stream's copy"]
    C --> S["First: empty the owner's staged folders in upload-staging"]
    C --> A4["Abort the R2 uploads of aborted sessions and delete their objects; keep each row until R2 confirms"]
    S --> A1["Then delete avatars/userId and display/userId in profile-images"]
    S --> A2["Then delete the cover and the intro video in profile-media, and the covers of their own plans and products in plan-images"]
    S --> A3["Then delete certificate files, verification documents and leaving plans' materials in documents"]
    A1 --> R["Each step returns failure strings for the erasure report"]
    A2 --> R
    A3 --> R
    A4 --> R
    RC --> R
    R --> F{"Did any vendor delete fail?"}
    F -- "Yes" --> RETRY["The request stays IN_PROGRESS; the folders, ABORTED rows and EXPIRED rows still name the keys"]
    RETRY --> RERUN["A re-run of scrubUser finishes the deletes"]
    RERUN --> R
    F -- "No" --> DONE["Erasure complete"]
    DONE --> LATE["A late upload lands only in upload-staging; a commit by an erased owner is refused; the reconciler deletes staged files older than 24 hours"]
    RETRY -. "no re-run" .-> REC["The storage reconciler deletes unnamed objects after its grace, and at once in an erased owner's public image folder"]
    RETRY -. "no re-run" .-> RET["expire-recordings deletes the files of an EXPIRED recording row that still names them"]
```

A plan's materials leave with the user only when the plan is personal (no organisation owns it, and no material is tagged with an organisation), has no pending or accepted co-host, and no booking would still let a learner open its materials (`NO_LEARNER_ENTITLED` in `lib/plans/material-access.ts`). Organisation plans keep their materials. The covers of the person's own plans and products always leave, because a cover can be a portrait; an organisation's cover, or the cover of a plan that shares a material with one, stays. Organisation-owned digital products survive a member's erasure, because the scrub filters on the product's consultant owner (`scrubDigitalProductsTx` in `lib/digital-products/erasure.ts`) and an organisation product has none. Erasure no longer touches a recording listing, because there is none.

Edge case: the process stops between the commit and the first vendor call. Expected: every file is finished by the owner the table above names. A re-run of the erasure finishes the folders and the `ABORTED` upload rows. The retention worker (`expire-recordings`, `cleanExpiredAssets` in `lib/stream/recording-retention.ts`) finishes the files of an `EXPIRED` recording row. The storage reconciler (`reconcile-document-storage`) only takes objects that no row names, once they pass the grace period (at once in an erased owner's public image folder). The reconciler never selects a recording whose row still names its files. While a guard refuses or the job fleet is paused, each file keeps a named cleanup owner (the folder, the `ABORTED` upload row, the `EXPIRED` recording row, or the refused-page cursor in the reconciler's report) and nothing is silently dropped.

Edge case: a signed upload link was issued before the erasure and is still usable, so an object can land after the purge. The design answers it in three ways: every upload lands in a private staging area that no row references (the `upload-staging` bucket for images; an open multipart session's R2 key for recordings), the commit step refuses a file for an erased owner, and the storage reconciler deletes staged files once they pass its age threshold.

## Invariants in plain English

| Rule                                                                                                                                                             | Enforcer                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An unlisted storage bucket is never created.                                                                                                                     | `ensureBucketExists` refuses a bucket with no entry in `lib/storage/bucket-policies.ts`.                                                                                                |
| A private file opens only through a short signed link after an access check.                                                                                     | `serveAuthorizedFile` in `lib/documents/file-download.ts`; each route's authoriser in `lib/documents/file-access.ts`.                                                                   |
| An image is kept only if its first bytes match its type and its size fits the target.                                                                            | `commitImageUpload` deletes the staged object on a mismatch.                                                                                                                            |
| An unchecked upload is never served publicly.                                                                                                                    | Images and intro videos land in the private `upload-staging` bucket; only the commit copies a checked claim to the public bucket (`claim.publish()` from `withStagedClaim`).            |
| A resumed upload sends parts of the same file it was opened with.                                                                                                | The session's content fingerprint, compared by the browser (`sameUploadFile`) and by the presign route (`UPLOAD_FILE_MISMATCH`).                                                        |
| An assembled upload has 3 days from assembly to be verified.                                                                                                     | `ASSEMBLED_TTL_MS` in `lib/storage/multipart-upload.ts`, applied by the recordings and digital products sweeps.                                                                         |
| Only one upload may be live for a session at a time.                                                                                                             | The partial unique index `multipart_upload_one_live_per_occurrence` in `prisma/sql/check-constraints.sql`.                                                                              |
| An uploaded recording is only kept if its video is H.264 and its audio is AAC or absent, in an MP4.                                                              | The server probe at verify (`verifyRecordingUpload`, `probeMp4`).                                                                                                                       |
| A 1:1 recording upload needs the learner's own consent.                                                                                                          | A `GRANTED` `RecordingConsent` row from every learner seat, checked at open and again in the verify transaction (`uploadGateRefusal`).                                                  |
| A group recording upload needs the host's statement that attendees were told.                                                                                    | `attested: true` in the open request, stored as `Recording.uploadAttestedAt`.                                                                                                           |
| A certificate file is readable only by its owner and verification staff.                                                                                         | `authorizeCertificateFile` and a 60-second signed redirect.                                                                                                                             |
| A new video playback link is refused once the purchase is refunded; a link already signed works until it expires.                                                | The play route's `FOR UPDATE` lock on the buyer's `SUCCEEDED` purchase; the link's lifetime is `playbackUrlTtlSeconds`, at least 4 hours.                                               |
| A pinned recording source is another run of the same plan that has held a session.                                                                               | `setRecordingSource` writes under the plan row lock with the source rule in the update's own `where`; the CHECKs refuse a self-pin.                                                     |
| An object in `documents` or `support-attachments` that no row names is deleted after 7 days, but never in bulk. One the database records as deleted always goes. | `planPrivateBucketSweep` puts the unnamed files to `orphanPageRefusal`, without the deleted ones.                                                                                       |
| An object in a public image bucket that no row names is deleted after 7 days, but never in bulk. An erased owner's unreferenced object goes at once.             | `planImageBucketSweep` refuses a bucket where no row names any object, or where more than half the other objects look orphaned. `erasedOwnerPaths` is separate and has no such refusal. |
| Linked verification documents are deleted 180 days after the decision.                                                                                           | `decidedDocumentWhere` in `scripts/cleanup/sweep-verification.ts`.                                                                                                                      |

## What stays separate and why

- **Elluminar.** A separate product that sells graded learning and issues skill credentials. Familiarise sells live time. A digital product with videos has no modules, lessons, progress tracking, drip release, quizzes or certificates, and no server-side playback position.
- **Three tables, not one.** `AppointmentDocument` (review threads and versions), `DigitalProductAsset` (lineage, replacement, 30-day keep of old versions) and `Recording` (a lifecycle with retention and Stream) differ in retention, versioning and erasure. One table would hold all of their states at once.
- **Replays are share-only.** A recording is part of the booking. A host can pin one batch as the source for another. The per-recording sale code is deleted. Whether a recording may be resold is a consent question that needs counsel first.
- **Video delivery after launch.** Captions, posters, watermarks, adaptive streaming and DRM are later work, not part of this system.

## What is decided but not built

- **(planned) Whether a recording may play from Stream's own link before the copy to R2.** `getBestRecordingUrl` returns Stream's signed URL while a row is `READY` or `TRANSFERRING`. The decision is open and tracked in the decision record.

## Steps only the owner can do

These cannot be done by a pull request, and none of them can be seen from code. Treat each as unverified until the owner confirms it.

1. The files schema (multipart uploads, session materials, profile media, product video and batch sharing) is in `dev` and was applied to the database on 1 December 2026; both projects were rebuilt from the migration history on 12 December 2026 and carry it. The product-owner schema (organisation-owned products) arrives as a migration with its pull request and reaches each project when the owner runs `db-migrate.yml`. Release the files schema to `prod` before anyone creates a `VIDEO` product, and the product-owner schema before an organisation-owned product, because a deployed client fails on an enum value or a null relation it does not know.
2. Set CORS on the R2 recordings bucket (none is known today): method `PUT`, headers `content-type` and `content-length`, `MaxAgeSeconds` 3600, and the origins for production, dev and the preview under test. The digital products bucket needs a rule for video parts too; its page lists the rule it needs.
3. Set a lifecycle rule on both R2 buckets to abort incomplete multipart uploads after 3 days. Add no object-expiry rule: retention is the app's job.
4. In Supabase, confirm the project's upload limit is at least 50 MB and let the app create the `profile-media` and `upload-staging` buckets. Nothing new is needed in a dashboard for staging: the app creates the private bucket on first use.
5. Confirm the tax code for the `VIDEO` product category with the accountant. The repo uses the code of the other non-text categories until then (`DIGITAL_PRODUCT_SAC_CODES`).
6. At go-live, resume the job fleet (see [pausing scheduled jobs before launch](../decisions/2026-11-06-pause-scheduled-jobs-prelaunch.md)). No client role may list or start a recording on Stream; which grants the live app still holds, and the run that removes them, are in [Stream setup](../stream/02-setup-configuration.md).

## Glossary

- **Presigned URL.** A time-limited address, signed by the server, that lets a browser write or read one object directly.
- **Multipart upload.** One large file sent as numbered parts that R2 joins at the end.
- **Part.** One numbered slice of a multipart upload. Here: 16 MiB.
- **Probe.** A read of a file's headers to learn what it is without downloading it.
- **Content fingerprint.** A SHA-256 over a file's size and the SHA-256 of every whole part, in order. The browser reads the whole file once before an upload opens and once before a resume; a multipart session stores the result so a resume can only send the same file, and a file that differs in any byte, including one in the middle, is refused.
- **Staging.** The private `upload-staging` bucket, where an image or intro video waits until its commit has checked the bytes.
- **CAS (compare and swap).** An update that names the status it expects and requires exactly one row to change, so two racing requests cannot both win.
- **Batch, run.** One cohort of a class (a batch) or one date of a webinar (a run).
- **Ordinal.** A session's position in its plan: session 3 has ordinal 3.
- **Retention.** How long the platform keeps a file before deleting it.
- **Sweep.** A scheduled pass that repairs or cleans something.
- **Orphan.** A stored object that no database row names.

## Deprecated & Superseded Approaches

- **File bytes through a route handler.** The profile image, display image, plan cover, organisation branding and verification routes once accepted a multipart form. The presigned path replaced them, and the old `POST` handlers are deleted; each route keeps its `DELETE`.
- **A raw storage link for a recording before it is copied.** A row that is `READY` or `TRANSFERRING` returns Stream's own signed link. Do not write documentation that says clients never receive one.
- **A per-recording sale.** The purchase route, the publish and preview routes, the explore pages and the purchase arm of playback access described a marketplace that no screen reached. They are deleted.
- **SVG and external URLs for organisation logos.** The app cannot sanitise SVG, so it left the allow-list; existing objects stay until replaced. The organisation `PATCH` no longer takes a `logo` or `bannerImage` URL.
- **A single "storage management" page.** Replaced by the three storage and recording pages named at the top of this one.
