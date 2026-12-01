---
title: Browser Multipart Upload to R2
type: reference
audience: sde2
status: planned
last-reviewed: 2026-11-29
---

# Browser Multipart Upload to R2

Everything on this page is **(planned)**: none of it is on `dev` yet. It states the rules for sending one large file from a browser straight to Cloudflare R2 in numbered parts, with no file bytes passing through a function. The first consumer is the host recording upload, described in [Uploaded recordings](../stream/20-uploaded-recordings.md). The second is a digital product video over 100 MB. The decision behind it is in [Files and media](../decisions/2026-11-29-files-and-media.md); the buckets are in [Storage map and buckets](./01-storage-map-and-buckets.md).

Vocabulary: a _part_ is one numbered slice of the file. An _upload id_ is the handle R2 gives a multipart upload when it is created. A _presigned part URL_ is an address the browser can `PUT` one part to, signed by the server for exactly that part number and byte count. To _assemble_ is to ask R2 to join the uploaded parts into one object. A _probe_ is a read of the first and last bytes of the file to learn its container and codecs.

## Why a new path

A Netlify function takes a request body of at most about 6 MB, times out near 26 seconds at the edge and 60 seconds in the function. A 1.4 GiB recording cannot pass through one. A single presigned `PUT` would carry it, but it restarts from zero on any network drop, which on a 1.4 GiB file is a bad bargain. A multipart upload lets the browser resend only the parts that did not arrive, and lets a host close the laptop and resume the next day.

Today `lib/storage/r2-client.ts` has four multipart functions (`initiateMultipartUpload`, `uploadMultipartPart`, `completeMultipartUpload`, `abortMultipartUpload`). They are not exported, are used only by `streamMultipartToR2` (the server copy from Stream to R2, with a 10 MB part size, `R2_MULTIPART_PART_SIZE`), and are fixed to the default recordings bucket. They send the bytes from the server; they cannot serve a browser upload.

## The pieces

### R2 client functions

**(planned)** `lib/storage/r2-client.ts` gains exported, bucket-taking functions. The existing signing code is reused, and the four internal functions are rewritten on top of the new ones so there is one implementation.

| Function                                                                                                  | Does                                                                                              |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `createR2MultipartUpload({ key, contentType, bucket? })`                                                  | Starts the upload and returns the upload id.                                                      |
| `createR2PresignedUploadPartUrl({ key, uploadId, partNumber, contentLength, expiresInSeconds, bucket? })` | Returns a presigned `PUT` URL that signs `content-length`, so the part must be exactly that size. |
| `listR2MultipartParts({ key, uploadId, bucket? })`                                                        | Returns `[{ partNumber, size, etag }]` for the parts R2 holds.                                    |
| `completeR2MultipartUpload({ key, uploadId, parts, bucket? })`                                            | Joins the parts into the object.                                                                  |
| `abortR2MultipartUpload({ key, uploadId, bucket? })`                                                      | Discards the upload and its parts.                                                                |

### The session row and its server module

**(planned)** The new `multipart-upload` module under `lib/storage/` owns the `MultipartUpload` row: open, presign parts, read status, complete (a compare-and-swap, "CAS": a write that names the status it expects and requires exactly one row to change), and mark done, rejected or aborted. It is a pure server module. It takes the transaction client `tx` wherever it runs inside a transaction, and it never calls R2 inside a transaction, because the serverless runtime runs with a single database connection (`PG_POOL_MAX=1`) and a network call inside a transaction holds that connection.

The row is a short-lived session. It is never the system of record for a file: the `Recording` row (or the `DigitalProductAsset` row) is.

| Column                        | Meaning                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `purpose`                     | `SESSION_RECORDING` or `PRODUCT_ASSET`.                                                                          |
| `status`                      | `OPEN`, `ASSEMBLED`, `DONE`, `REJECTED` or `ABORTED` (see the state machine below).                              |
| `storageKey` (unique)         | The final R2 key, for example `recordings/<recordingId>/upload-<sessionId>.mp4`.                                 |
| `r2UploadId`                  | The handle R2 returned.                                                                                          |
| `sizeBytes`, `partSizeBytes`  | What the browser declared; the server checks them against R2's part list at complete.                            |
| `originalName`                | The file name the host chose.                                                                                    |
| `uploadedById`                | The uploader; set null if the user row goes (`onDelete: SetNull`).                                               |
| `occurrenceId`, `recordingId` | For a recording: the session and the pre-allocated id the `Recording` row will take.                             |
| `productAssetId` (unique)     | For a product file: the pending asset row.                                                                       |
| `rejectReason`                | The closed probe reason when the session ends `REJECTED`.                                                        |
| `contentFingerprint`          | The fingerprint of the file selected at open (see the browser client). Presigning is refused for any other file. |
| `expiresAt`                   | 24 hours after open for a recording. Presigning is refused after it.                                             |

### The browser client

**(planned)** The new `multipart-client` module under `lib/storage/` runs in the browser. It slices the file into fixed parts, asks the API for part URLs in batches (at most 20 per request), `PUT`s three parts at a time with retry and backoff, and reports progress. To resume it asks the API which part numbers R2 already holds and sends only the rest, but only for the file the session was opened with. Before it opens a session or resumes one, it reads the whole file once, one part at a time, and computes a content fingerprint: a SHA-256 over the file size as decimal text followed by the SHA-256 of every part, in order. The open request stores the fingerprint on the session row, and every request for part URLs carries it again. The server refuses part URLs when the two differ (`UPLOAD_FILE_MISMATCH`), so a different file, even of the same size, cannot add parts to the session. The browser never reads or sends ETags (R2's per-part checksums): the server lists the parts at resume and at complete, so the bucket does not have to expose the `ETag` header to the browser.

The part size is 16 MiB (16,777,216 bytes), fixed, with at most 128 parts, which is exactly 2 GiB (2,147,483,648 bytes). The last part may be smaller. R2 requires every non-final part to be the same size, and the sidecar requires a part size of at least 5 MiB (5,242,880 bytes), the minimum R2 accepts.

### The MP4 probe

**(planned)** The new `mp4-probe` module under `lib/storage/` is a pure walker over the boxes of an MP4 (the ISO base media file format). It takes a `read(start, endInclusive): Promise<Uint8Array>` callback, the same shape as `RangeReader` in `lib/digital-products/zip-inspect.ts`, so the same code runs in the browser over a `File` and on the server over `getR2ObjectRange` or a Supabase signed range read.

- It returns `{ ok: true, videoCodec, audioCodec | null, durationSeconds, width, height, fragmented }` or `{ ok: false, reason }`. The reason is one of a closed set: `NOT_MP4`, `NO_VIDEO_TRACK`, `UNSUPPORTED_VIDEO_CODEC`, `UNSUPPORTED_AUDIO_CODEC`, `ENCRYPTED`, `MOOV_TOO_LARGE`, `TRUNCATED`.
- It accepts the sample entries `avc1` and `avc3` (H.264) and `mp4a` (AAC), or no audio. It rejects `hvc1` and `hev1` (HEVC), `av01` (AV1), `vp09` (VP9) and the encrypted entries `encv` and `enca`.
- It reads `ftyp`, then walks the top-level boxes to find `moov`, which may be at the end of the file. It caps `moov` at 32 MiB and the walk at about 8 ranged reads, and the server call carries a 15-second abort signal.
- In the browser it is advisory: it saves a wasted 1.4 GiB upload. On the server, after the upload, it is authoritative.

### The upload row in the interface

**(planned)** `components/uploads/` holds `UploadDropzone` (drag, click or keyboard; the accepted types and size cap are shown in the hint), `UploadRow` (name, size, a progress bar, a state label and one primary action) and `useMultipartUpload` (drives the browser client). Every uploader uses one set of row states. Small single `PUT` uploads keep `putFileWithProgress` from `lib/documents/direct-upload.ts` and render with the same `UploadRow`.

| State        | Shown as                                                              | Action         |
| ------------ | --------------------------------------------------------------------- | -------------- |
| `queued`     | "Waiting"                                                             | Remove         |
| `checking`   | "Checking the file"                                                   | none           |
| `uploading`  | percent and bytes                                                     | Pause, Cancel  |
| `resumable`  | "Paused at N%" (after reload, network loss or a pause)                | Resume, Cancel |
| `assembling` | "Putting the file together"                                           | none           |
| `verifying`  | "Checking the video"                                                  | none           |
| `failed`     | the error and whether retrying can help                               | Retry, Remove  |
| `rejected`   | the reason and the fix ("This file is HEVC. Export it as H.264 MP4.") | Remove         |
| `done`       | "Uploaded"                                                            | none           |

## The session state machine

**(planned)** The five statuses of `MultipartUpload`. `DONE`, `REJECTED` and `ABORTED` are final; the sweep deletes those rows a day after they end.

```mermaid
stateDiagram-v2
    [*] --> OPEN: gates pass and the R2 upload is created
    OPEN --> OPEN: parts uploaded, resume after a reload
    OPEN --> ASSEMBLED: complete, parts checked with ListParts
    OPEN --> ABORTED: host cancels, 24 h expiry, or erasure
    ASSEMBLED --> DONE: probe passes and the Recording is created
    ASSEMBLED --> REJECTED: not MP4, wrong codec, encrypted, or size mismatch
    ASSEMBLED --> ABORTED: gates fail at verify, or erasure
    DONE --> [*]
    REJECTED --> [*]
    ABORTED --> [*]
```

## The upload sequence

**(planned)** The recording upload as the browser drives it. The routes and the gates that run at open and at verify are in [Uploaded recordings](../stream/20-uploaded-recordings.md#the-host-upload).

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as API routes
    participant P as Postgres
    participant R as R2
    participant O as Outbox
    B->>B: probe the file locally (advisory)
    B->>A: POST uploads (occurrenceId, originalName, sizeBytes, attested)
    A->>P: check the gates
    A->>R: CreateMultipartUpload
    A->>P: insert MultipartUpload as OPEN
    loop until every part is uploaded
        B->>A: POST parts (partNumbers)
        A-->>B: presigned PUT URLs with content-length signed
        B->>R: PUT part, three in parallel, retry with backoff
    end
    B->>A: POST complete
    A->>R: ListParts then CompleteMultipartUpload
    A->>P: CAS OPEN to ASSEMBLED
    B->>A: POST verify
    A->>R: HEAD, then ranged reads of ftyp and moov
    A->>P: one transaction that locks the appointment, rechecks the gates, ensures the Meeting, creates the Recording and CASes to DONE
    A-->>B: the recording id
    A->>O: stage the recording-ready notifications after commit
    Note over B,A: On reload, GET returns the uploaded part numbers and the browser sends the rest
```

## Worked example

Hannah Anderson hosts a class. For session 3 she picks a recording of 1,470,000,000 bytes (about 1.4 GiB). With 16 MiB parts that is 88 parts: 87 full parts of 16,777,216 bytes (1,459,617,792 bytes together) and a last part of 10,382,208 bytes (about 9.9 MiB). The size is under the 2 GiB cap (2,147,483,648 bytes), so the session is accepted.

1. The browser probes the file and finds H.264 video and AAC audio in an MP4. It posts the open request. The API creates the R2 upload, inserts a `MultipartUpload` row as `OPEN` at 20:50 IST with `expiresAt` 24 hours ahead (20:50 IST the next day), and returns its id.
2. The browser asks for URLs for parts 1 to 20, uploads three at a time, and asks for the next batch. At part 61 the laptop loses its network.
3. At 09:40 IST the next morning, 12 hours 50 minutes after open, the host reopens the page. The timeline asks the API for the session's live upload. `GET` lists the parts R2 holds (60 of them), and the row shows `resumable`, "Paused at 68%". The row has not expired yet. The browser sends parts 61 to 88.
4. The browser calls complete. The server lists the parts: 87 parts of 16,777,216 bytes plus one of 10,382,208 bytes sum to 1,470,000,000 bytes, which equals `sizeBytes`. R2 joins them, and the row moves `OPEN` to `ASSEMBLED`.
5. The browser calls verify. The probe reads `ftyp` and `moov` from R2, passes, and the verify transaction creates the `Recording` and moves the row to `DONE`.

If the host had waited past `expiresAt`, the presign route would have refused, the `expire-recordings` arm would have moved the row to `ABORTED` and deleted the partial object, and she would have started again.

## Invariants and their enforcers

| Rule                                                                                                           | Enforcer                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One live upload per session (`OPEN` or `ASSEMBLED`)                                                            | The partial unique index `multipart_upload_one_live_per_occurrence` in `prisma/sql/check-constraints.sql`. The second host gets a 409 naming the live session to resume.                                    |
| A session is 1 byte to 2 GiB, with parts of at least 5 MiB                                                     | The CHECK `multipart_upload_target_check`.                                                                                                                                                                  |
| A row targets exactly one thing: a session recording with an occurrence and a recording id, or a product asset | The same CHECK.                                                                                                                                                                                             |
| Part sizes and the total match what was declared                                                               | The complete route compares the sizes from `listR2MultipartParts` with `partSizeBytes` and `sizeBytes`; the server never trusts the client's list.                                                          |
| A part is exactly the signed byte count                                                                        | `content-length` is signed in each presigned part URL.                                                                                                                                                      |
| Parts are signed only for the file the session was opened with                                                 | The parts route compares the request's content fingerprint with the one stored on the session at open and answers `UPLOAD_FILE_MISMATCH`; the browser checks first and refuses to send a different file.    |
| Complete is safe to repeat or race                                                                             | The CAS `OPEN` to `ASSEMBLED`. If R2 answers `NoSuchUpload` to the part listing or to the complete call, the route does a HEAD and counts the call as success when the object is there with the right size. |
| No presigned part after expiry, and none unless the session is `OPEN`                                          | The parts route checks `expiresAt` and `status`.                                                                                                                                                            |
| Only an H.264 and AAC MP4 is kept                                                                              | The server probe at verify. On a reject the CAS `ASSEMBLED` to `REJECTED` records the reason and the object is deleted.                                                                                     |
| No file bytes pass through a function, and no R2 call runs inside a transaction                                | Design rule in the root `AGENTS.md`; the new `multipart-upload` module under `lib/storage/` takes `tx` and the R2 calls sit outside the transaction.                                                        |
| An abandoned session does not leave billed parts behind                                                        | The `expire-recordings` arm aborts expired sessions; the R2 lifecycle rule (abort incomplete multipart after 3 days) is the backstop.                                                                       |
| The row is never the system of record                                                                          | The `Recording` or `DigitalProductAsset` row is created in the verify step; the session row is deleted a day after it ends.                                                                                 |

## Edge cases that concern the upload itself

| Case                                                                | What happens                                                                                                                                                                                        |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two hosts upload for one session                                    | The partial unique index refuses the second open with a 409 and the live session to resume.                                                                                                         |
| Abandoned upload                                                    | `expiresAt` refuses presigns. The `expire-recordings` arm aborts the session. The R2 lifecycle rule is the backstop.                                                                                |
| Complete called twice or racing                                     | One CAS wins. `NoSuchUpload` plus a HEAD hit of the right size counts as success.                                                                                                                   |
| The client lies about parts or size                                 | The server's part sizes must sum to `sizeBytes`, and `content-length` is signed per part.                                                                                                           |
| Wrong codec (HEVC, AV1), encrypted, or not an MP4                   | The server probe rejects and deletes the object. The browser pre-check warns before any byte is sent.                                                                                               |
| Function limits (6 MB body, about 26 s edge timeout, 60 s function) | No bytes pass through a function. Complete and verify are separate requests. The probe is bounded at about 8 ranged reads, a 32 MiB `moov` cap and a 15 s abort signal.                             |
| `PG_POOL_MAX=1`                                                     | Every helper inside a transaction takes `tx`. No R2 or Supabase call runs inside a transaction.                                                                                                     |
| R2 CORS and `ETag`                                                  | Parts are listed on the server, so the bucket does not need to expose `ETag`. A preview origin missing from the bucket's CORS rule fails the browser's preflight.                                   |
| The job fleet is paused                                             | The happy path needs no job: the interface's resume calls verify. Sweeps only clean up.                                                                                                             |
| Erasure of the uploader mid-upload                                  | `scrubUser` moves the user's `OPEN` and `ASSEMBLED` sessions to `ABORTED` in its transaction, so a later verify CAS matches nothing. After the commit the upload is aborted and the object deleted. |

The cases that concern a recording's meaning (an existing live recording, no `Meeting` row, consent, loss of access, orphaned objects, shared batches) are in [Uploaded recordings](../stream/20-uploaded-recordings.md#edge-cases).

## R2 settings only the owner can apply

**(planned)** No pull request can set these; they are done in the Cloudflare dashboard. Whether any of them is set today is not visible from code.

1. **CORS on the recordings bucket.** None is known today. Allow method `PUT`, headers `content-type` and `content-length`, and `MaxAgeSeconds` 3600. The allowed origins are production, dev, and the preview origin under test. A preview origin missing from the rule fails the preflight and the upload never starts. The digital products bucket needs the same rule before video uploads go to it.
2. **Lifecycle on both buckets.** Abort incomplete multipart uploads after 3 days. Add no object-expiry rule: retention is the app's job (`expire-recordings`). An older page says the recordings bucket aborts incomplete uploads after 7 days; that claim could not be checked in code, and this design sets 3 days.

## Where in code

- `lib/storage/r2-client.ts` today holds the SigV4 signing, `createR2PresignedGetUrl`, `createR2PresignedPutUrl`, `getR2ObjectRange`, `headR2Object`, `listR2Keys`, `deleteR2Object` and `streamMultipartToR2`. The planned functions land beside them.
- `lib/digital-products/zip-inspect.ts` (`inspectZip`, `RangeReader`) is the model for the probe.
- `lib/digital-products/storage-sweep.ts` (`deleteOrphanPage`) is the model for the recordings-bucket orphan page.

## Deprecated & Superseded Approaches

- **Unexported multipart helpers fixed to one bucket.** The four internal functions in `lib/storage/r2-client.ts` are rewritten on top of the new exported ones. Do not add a second multipart implementation.
- **A 10 MB part size for browser uploads.** `R2_MULTIPART_PART_SIZE` (10 MB) belongs to the server-side copy from Stream. Browser uploads use 16 MiB parts so a 2 GiB file fits in 128 parts.
- **Reading ETags in the browser.** Exposing `ETag` through CORS and echoing it back at complete was rejected: the server lists the parts instead, which also catches a client that lies.
- **Routing recording bytes through a function.** A route that accepted the file body cannot work within the 6 MB body and 60-second limits.
