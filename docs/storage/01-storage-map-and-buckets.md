---
title: Storage Map and Buckets
type: reference
audience: sde2
status: partial
last-reviewed: 2026-11-29
---

# Storage Map and Buckets

This page lists every place the app keeps files: which store, which bucket, which key shape, who may read the object, and which job cleans it up. The first part is what runs on `dev` today and was read from code on 2026-11-29. The section "Planned: one presigned image path" is **(planned)**. The reasoning for the split between the two stores is in [the files and media decision](../decisions/2026-11-29-files-and-media.md); the picture is in [the high-level design](../start-here/11-files-and-media-hld.md).

## The two stores

Small or public files live in Supabase Storage. Large or privately streamed files live in Cloudflare R2. Session documents and plan materials are small (the cap is 10 MB, `MAX_FILE_BYTES` in `lib/documents/file-policy.ts`), opened rarely and sit next to the database and auth stack, so they use Supabase. Recordings and digital product files are large and read repeatedly, and R2 charges no egress, so they use R2. Each store has one signing helper: `createSignedStorageUrl` in `lib/documents/storage-verify.ts` for Supabase, and `createR2PresignedGetUrl` in `lib/storage/r2-client.ts` for R2.

## The Supabase bucket registry

`lib/storage/bucket-policies.ts` holds one explicit policy per bucket the app provisions. `ensureBucketExists` (`lib/supabase-storage-core.ts`) refuses a bucket that has no entry, so adding a bucket to the registry is the review gate. An existing bucket whose size limit or type list has drifted is brought back to policy. Visibility cannot be overridden by a caller.

| Bucket                | Visibility | Size limit                                           | Types                                                                   | What it holds                                             |
| --------------------- | ---------- | ---------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------- |
| `documents`           | private    | 10 MB (`MAX_FILE_BYTES`)                             | `ALLOWED_FILE_MIME_TYPES` from `lib/documents/file-policy.ts`           | Session documents, plan materials, verification documents |
| `plan-images`         | public     | 5 MB                                                 | JPEG, PNG, WebP                                                         | Plan covers and digital product covers                    |
| `profile-images`      | public     | 2 MB                                                 | JPEG, PNG, WebP                                                         | Avatars and the expert display image                      |
| `organization-images` | public     | 5 MB (the logo route enforces 2 MB, the banner 5 MB) | JPEG, PNG, WebP, SVG                                                    | Organisation logos and banners                            |
| `recordings-previews` | public     | 50 MB                                                | MP4, WebM, JPEG, PNG, WebP                                              | Preview clips and thumbnails of published replays         |
| `support-attachments` | private    | 20 MB (`SUPPORT_ATTACHMENT_MAX_BYTES`)               | `SUPPORT_ATTACHMENT_MIME_TYPES` from `lib/support/attachment-policy.ts` | Evidence on support cases                                 |

The size and type limits are written onto the bucket itself when it is provisioned, so a presigned upload cannot exceed them. The routes and pipelines also check them before they write.

## Buckets that bypass the registry

Four stores are provisioned or named outside `BUCKET_POLICIES`. Each has a reason, and none is covered by the registry's refusal rule.

| Store                                                          | Where it is named                                            | What it holds                                                                                                                   | How it is made                                                                                                                                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Supabase `org-invoices` (private, 25 MB, no type list)         | `lib/storage/private-finance-object.ts`                      | Organisation invoice PDFs, quarterly TDS return CSVs under `compliance/tds/`, monthly GST register CSVs under `compliance/gst/` | `ensurePrivateFinanceBucket` creates it with the admin client on first write. It avoids `ensureBucketExists` because that helper probes with the anonymous client, which cannot answer for a private bucket. |
| Supabase `SUPABASE_DATA_EXPORT_BUCKET` (default `org-exports`) | `scripts/cleanup/process-data-exports.ts`                    | Organisation data export bundles, one JSON object per attempt                                                                   | The app never creates it. The deployment must provide it as private storage. See [data export](../enterprise/40-compliance-and-data/03-data-export.md). Whether it exists is not visible from code.          |
| R2 `R2_BUCKET`                                                 | `lib/storage/r2-client.ts` (`getR2Config`)                   | Session recordings                                                                                                              | Created by the owner in Cloudflare. Not in code.                                                                                                                                                             |
| R2 `R2_DIGITAL_PRODUCTS_BUCKET`                                | `digitalProductsBucket` in `lib/digital-products/storage.ts` | Digital product files                                                                                                           | Created by the owner in Cloudflare. Same credentials as the recordings bucket; a bucket argument on the R2 functions selects it.                                                                             |

## Key conventions

Keys are generated on the server. A client never chooses a key, and a commit route accepts only a path under the prefix the same user was given at presign time.

| Object                     | Store and key                                                                                                                                                         | Written by                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Avatar                     | `profile-images/avatars/<userId>/<uuid>.<ext>`                                                                                                                        | `app/api/user/profile-image` (bytes pass through the handler)                                                        |
| Display image              | `profile-images/display/<userId>/<uuid>.<ext>`                                                                                                                        | `app/api/user/profile-display-image` (handler; no screen calls it today)                                             |
| Plan cover                 | `plan-images/<planType>/<planId>/<uuid>.<ext>`, with `planType` one of `webinar-plans`, `class-plans`, `consultation-plans`, `subscription-plans`, `digital-products` | `app/api/plans/image` (handler)                                                                                      |
| Organisation logo, banner  | `organization-images/logos/<orgId>/…` and `organization-images/banners/<orgId>/…`                                                                                     | `app/api/organizations/[orgId]/branding/[asset]` (handler)                                                           |
| Session document           | `documents/appointments/<appointmentId>/consultant-<profileId>/<uuid>.<ext>` or `…/consultee-<profileId>/…`                                                           | Presigned upload from `app/api/appointments/[appointmentId]/documents/upload-url`, then a commit that verifies bytes |
| Plan material              | `documents/plans/<planType>-plans/<planId>/<uuid>.<ext>`                                                                                                              | Presigned upload through `app/api/plans/shared/materials-handler.ts`                                                 |
| Verification document      | `documents/verification/<userId>/<name>`                                                                                                                              | `app/api/verification/documents` (handler; a multipart POST of up to 10 MB)                                          |
| Recording                  | R2 `recordings/<recordingId>/attempt-<n>.mp4`                                                                                                                         | `transfer-recordings` (`lib/stream/recording-transfer-service.ts`); each attempt has its own key                     |
| Preview clip, thumbnail    | `recordings-previews/<recordingId>/…`                                                                                                                                 | `app/api/stream/recordings/[recordingId]/preview` (handler; no screen calls it today)                                |
| Product file               | R2 `products/<productId>/<lineageId>/<assetId>.<ext>`                                                                                                                 | Browser PUT to a 15-minute presigned URL that signs type, length and `If-None-Match: *`, so a key is written once    |
| Invoice and finance export | `org-invoices/<orgId>/<invoiceId>.pdf`, `org-invoices/compliance/tds/…`, `org-invoices/compliance/gst/…`                                                              | `uploadPrivateFinanceObject`                                                                                         |
| Data export bundle         | `<export bucket>/<orgId>/<jobId>/<claimTimeMs>.json`                                                                                                                  | `scripts/cleanup/process-data-exports.ts`                                                                            |

## Who can read what

| Object                | Who may read it                                                                                                                                                                                   | Enforcer                                                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public image buckets  | Anyone with the URL. The row stores the public URL (`User.image`, `OrgBrandingProfile`, `imageUrl` on plans).                                                                                     | The bucket is public by registry entry; nothing in these buckets needs an access check.                                                                             |
| Session document      | The two parties to the booking, until the row's `keptUntil` date                                                                                                                                  | `authorizeAppointmentDocument` in `lib/documents/file-access.ts`; the route then signs a 60-second link in `serveAuthorizedFile`                                    |
| Plan material         | The plan owner, accepted co-hosts, organisation operators who manage the plan's materials, and learners on a paid or held booking                                                                 | `hostMaterialWhere` and `learnerMaterialWhere` in `lib/plans/material-access.ts`; a 60-second signed redirect                                                       |
| Verification document | The uploader, the profile's owner, and platform staff and admins                                                                                                                                  | `app/api/verification/documents/[documentId]/download` checks the role, then buffers the file through the handler and sets `nosniff`                                |
| Support attachment    | The people the case allows; see [evidence and attachments](../support/04-evidence-and-attachments.md)                                                                                             | `lib/support/case-attachments.ts`; 60-second signed links                                                                                                           |
| Recording             | Viewers admitted by the recording access rules; see [recordings: lifecycle and access](../stream/19-recordings-lifecycle-and-access.md)                                                           | `viewerPlaybackAccess` in `lib/stream/recording-slots.ts`; a presigned R2 GET whose lifetime is `max(4 h, min(24 h, 1 h + 2 × duration))` (`playbackUrlTtlSeconds`) |
| Product file          | The product's owning expert, platform operators, and a buyer with a `SUCCEEDED` purchase                                                                                                          | The download route locks the buyer's purchase row (`FOR UPDATE`), then redirects to a 300-second presigned GET                                                      |
| Finance export        | Admin compliance routes (`app/api/admin/compliance/tds-return`, `gst-register`) and the organisation invoice PDF route (`app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pdf`) | A signed link made on demand from `lib/storage/private-finance-object.ts`                                                                                           |

While a recording is `READY` or `TRANSFERRING`, `getBestRecordingUrl` (`lib/stream/recording-storage.ts`) returns Stream's own signed `recordingUrl`. Older pages claim that clients never receive a raw storage URL; that is not what the code does until the copy to R2 completes. Whether a recording may keep playing from that link before the copy is an open decision, listed in [the files and media decision](../decisions/2026-11-29-files-and-media.md).

## Cleanup jobs that exist today

Every job below is registered in `lib/cron/cleanup-registry.ts` and runs on the one ticker. Intervals come from `lib/cron/schedule.ts`. Until launch the job fleet is paused (see [pausing scheduled jobs before launch](../decisions/2026-11-06-pause-scheduled-jobs-prelaunch.md)), so none of these runs on production yet.

| Job                                     | Interval                                                                                                       | What it does to files                                                                                                                                                                                                                                                                                          |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `purge-deleted-documents`               | Every 60 minutes                                                                                               | Tombstones session documents 90 days after the booking ends (`DOCUMENT_RETENTION_DAYS`) and purges tombstones 7 days later (`DOCUMENT_DELETE_GRACE_DAYS`).                                                                                                                                                     |
| `reconcile-document-storage`            | Every 1,440 minutes                                                                                            | Lists `documents` and `support-attachments`. It deletes an object that no row names once it is older than 7 days, and it flags `AppointmentDocument` rows whose object is missing (`isStorageMissing`). It first probes storage and stops on any listing error, so an outage never looks like an empty bucket. |
| `sweep-verification`                    | Every 1,440 minutes                                                                                            | Deletes verification uploads that were never linked to a submission after 7 days (`UNLINKED_UPLOAD_TTL_DAYS`): the row first, guarded on "still unlinked", then the object.                                                                                                                                    |
| `reconcile-digital-product-storage`     | Every 360 minutes                                                                                              | On R2: deletes superseded versions older than 30 days or older than a lineage's two newest, deletes rejected and abandoned uploads older than a day, and pages through the bucket from a checkpoint deleting objects older than a day that no row names. One Sentry event per run.                             |
| `transfer-recordings`                   | Every 15 minutes                                                                                               | Copies a recording from Stream to R2, one eligible copy per run.                                                                                                                                                                                                                                               |
| `expire-recordings`                     | Three runs a day inside a window starting 00:00 UTC                                                            | Marks recordings past retention `EXPIRED`, then deletes every R2 object under `recordings/<recordingId>/` and the preview objects (`deleteRecordingAssets`).                                                                                                                                                   |
| `process-data-exports` (cleanup script) | Every 10 minutes when an export is waiting, per the [cron reference](../maintenance/04-cron-jobs-reference.md) | Writes and later removes organisation export bundles; an artifact expires 7 days after it is claimed.                                                                                                                                                                                                          |

`reconcile-document-storage` treats a `documents` object as live when an `AppointmentDocument`, `PlanMaterial` or `ProfileVerificationDocument` row names its path. A new prefix inside `documents` must therefore register its rows in the same pull request that writes it, or the sweep deletes the object after 7 days.

The recordings bucket has no orphan sweep today: an object under `recordings/` that no row names (for example the file from a transfer attempt that died) stays until `expire-recordings` lists that recording's prefix. That gap is listed as an activation gate in [recording background worker](../stream/recording-background-worker.md).

## Verified delete

`removeObjects` in `lib/supabase-storage-core.ts` confirms each requested key is gone: it needs a deletion receipt or an explicit `NoSuchKey` answer from a metadata read. Storage's batch delete returns only the objects it removed, so a key missing from the answer is checked again. An ambiguous answer, a missing bucket or a transport failure reports failure, and each caller keeps its own retry rule. A plan material's row is deleted first and the object after; a failure of the second step is reported once to Sentry and leaves an orphan for `reconcile-document-storage` to remove.

## What erasure does to files today

`scrubUser` (`lib/compliance/erasure/scrub-user.ts`) clears `User.image` but does not delete the avatar object from `profile-images`. It does not clear `profileDisplayImage`, and it does not remove verification documents, plan materials or organisation branding. These gaps are closed by the planned erasure fan-out in [the high-level design](../start-here/11-files-and-media-hld.md#erasure-fan-out-over-every-file-store-planned).

## Planned: one presigned image path

**(planned)** Every image upload moves from "bytes through a route handler" to a presigned upload with a byte check at commit. The shared code is a new `image-upload` module under `lib/storage/`, built with its first consumer, the fix for the proxying routes.

- `POST /api/uploads/image/upload-url` and `POST /api/uploads/image/commit` take a body that Zod validates against a closed `target` enum: `AVATAR`, `DISPLAY_IMAGE`, `CONSULTANT_COVER` (arrives with the profile work), `PLAN_COVER` (with `planType` and `planId`; it also serves product covers, as today), `ORG_LOGO` and `ORG_BANNER` (with `orgId`). A table maps each target to its bucket, folder, size cap, type list, authoriser and column writer.
- `createImageUpload(target, ownerId, { mimeType, sizeBytes })` returns `{ path, signedUrl, token }` from Supabase `createSignedUploadUrl` on the private `upload-staging` bucket, for the staged copy of a fresh key in the target's fixed folder. The browser never writes into a public bucket, so no unchecked byte is public and an upload that arrives after an erasure lands only in staging, where no row names it. `commitImageUpload(target, ownerId, path)` refuses an erased owner, range-reads the first 4 KB of the staged object, checks them with `sniffMime` and `declaredMimeMatchesBytes` (`lib/storage/sniff-mime.ts`), checks the stored size against the bucket policy, deletes the staged object on any mismatch, copies a passing object to a fresh public key, and returns that public URL. The reconciler deletes staged objects that no commit claimed once they pass its age threshold (its exact value is set when the job is built).
- The commit writes the column with a conditional update on the previous value. Only after a won write does it delete the staged object and the previous object. Two tabs replacing the same image therefore cannot both win: the loser deletes the public copy it made, keeps its staged object for a retry, and answers `IMAGE_CHANGED`. A fixed per-target folder keeps the layout above unchanged.
- The routes are rate limited the way the routes they replace are.
- The multipart-form `POST` handlers they replace are deleted; each route keeps its `DELETE`. The unauthenticated `GET` in `app/api/user/profile-display-image` goes, and the external-URL `logo` and `bannerImage` fields leave the organisation `PATCH` schema (`app/api/organizations/[orgId]/route.ts`, which accepts any URL today).
- `image/svg+xml` leaves `organization-images` in `bucket-policies.ts` and `ORG_BRANDING_MIME_TO_EXT` in `lib/supabase.ts`. Existing SVG objects stay until replaced.
- Verification documents move to `POST /api/verification/documents/upload-url` plus a commit through `verifyDirectUploadedObject` with the prefix `verification/<userId>/`. The quotas in `lib/verification/documents.ts` stay (40 MB per user, 5 unlinked uploads, 10 documents per request), as does the Serializable admission recheck. Download becomes a `serveAuthorizedFile` redirect instead of a buffered read.
- The private `upload-staging` bucket joins the registry in `lib/storage/bucket-policies.ts` with the image types and the largest image cap, and nothing in it is ever served to a viewer.
- `reconcile-document-storage` gains the public image buckets, each with a resolver from the columns that name its objects. An object that no row names and that is older than 7 days is deleted. The new public bucket `profile-media` joins the registry in the profile pull request, and `Certification.fileStoragePath` joins the referenced set of `documents` in the pull request that adds certificate files.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as API route
    participant P as Postgres
    participant S as Supabase Storage
    B->>A: POST upload-url (target, owner ids, mimeType, sizeBytes)
    A->>P: authorise the target for this caller
    A->>S: createSignedUploadUrl in upload-staging (fixed folder, new name)
    A-->>B: path, signedUrl, token
    B->>S: PUT the bytes into upload-staging
    B->>A: POST commit (target, path)
    A->>S: read the first 4 KB and the stored size of the staged object
    alt bytes or size do not match the target
        A->>S: delete the staged object
        A-->>B: 422 with the reason
    else the bytes match
        A->>S: copy the staged object to a fresh public key
        A->>P: UPDATE the column WHERE it still holds the previous value
        alt the update changed one row
            A->>S: delete the staged object and the previous object
            A-->>B: the public URL
        else the update changed no row
            A->>S: delete the public copy and keep the staged object for a retry
            A-->>B: IMAGE_CHANGED
        end
    end
```

## Where in code

- `lib/storage/bucket-policies.ts`, `lib/supabase-storage-core.ts`, `lib/supabase.ts`: the registry, provisioning, verified delete and the proxying upload helpers.
- `lib/storage/r2-client.ts`: SigV4 requests, presigned GET and PUT, ranged GET, HEAD, list and delete for R2.
- `lib/documents/storage-verify.ts`, `lib/documents/file-download.ts`, `lib/documents/file-access.ts`: byte check at commit, signed links, and the access decision.
- `scripts/cleanup/reconcile-document-storage.ts`, `scripts/cleanup/sweep-verification.ts`, `lib/digital-products/storage-sweep.ts`, `lib/stream/recording-retention.ts`: the sweeps.

## Deprecated & Superseded Approaches

- **A public bucket created from an implicit default.** `ensureBucketExists` once created any unlisted bucket as public with a document type list that no caller had chosen. Visibility, size and types now come only from `lib/storage/bucket-policies.ts`, and an unlisted bucket is refused.
- **World-readable stored URLs for private files.** Early rows kept a public storage URL in `AppointmentDocument.fileUrl` and `PlanMaterial.fileUrl`. Private files are now reached only through an app route that checks access and signs a short link (`Cache-Control: private, no-store`). A reader maps a row to its app route and never renders a stored URL.
- **Deletes through an anonymous client, or trusting a batch answer.** A delete that ignored a short batch answer left blobs behind while reporting success. Storage mutations run on `adminStorage()` and `removeObjects` confirms each key.
- **Buffering a document through a function for download.** Session documents and plan materials now redirect to a 60-second signed URL. Verification documents still buffer, and the planned image path removes that.
- **Trusting the browser's `Content-Type`.** Direct uploads to Supabase let a caller declare any type. `verifyDirectUploadedObject` reads the first 4 KB of the stored object at commit and deletes it on a mismatch. Image uploads do not yet do this; the planned path adds it.
- **An empty-folder and stale-file cleanup.** An earlier page described a daily cleanup of empty folders and a 30-day stale-file rule. No such code exists: Supabase folders are virtual prefixes and cost nothing, and the only deletion rules are the sweeps in the table above.
- **A "storage management strategy" page with a document-review walkthrough.** The upload and review flows it drew are in [documents](../documents/README.md) and [the documents architecture](../documents/01-architecture.md). This page no longer repeats them.
