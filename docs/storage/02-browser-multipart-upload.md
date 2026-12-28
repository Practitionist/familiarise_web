---
title: Browser Multipart Upload to R2
type: reference
audience: sde2
status: live
last-reviewed: 2026-11-29
---

# Browser Multipart Upload to R2

This page states the rules for sending one large file from a browser straight to Cloudflare R2 in numbered parts, with no file bytes passing through a function. The first consumer is the host recording upload, described in [uploaded recordings](../stream/30-recordings/05-uploaded-recordings.md). The second is any digital product file over 100 MB, whatever the product's category: a product video of up to 2 GB, or another file of up to the 250 MB cap, such as a ZIP archive ([Digital products](../digital-products/01-architecture.md#4-upload-and-verification)). The decision behind it is in [Files and media](../decisions/2026-11-29-files-and-media.md); the buckets are in [Storage map and buckets](./01-storage-map-and-buckets.md); what to do when an upload sticks is in [File runbooks](./03-file-runbooks.md).

Vocabulary: a _part_ is one numbered slice of the file. An _upload id_ is the handle R2 gives a multipart upload when it is created. A _presigned part URL_ is an address the browser can `PUT` one part to, signed by the server for exactly that part number and byte count. To _assemble_ is to ask R2 to join the uploaded parts into one object. A _probe_ is a read of the first and last bytes of the file to learn its container and codecs. A _content fingerprint_ is a SHA-256 hash the browser computes over the file's size (as decimal text) followed by the SHA-256 of every whole part in order; the session stores it so that a resume can only send parts of the same file.

## Why a separate path

A Netlify function takes a request body of at most about 6 MB, times out near 26 seconds at the edge and 60 seconds in the function. A 1.4 GiB recording cannot pass through one. A single presigned `PUT` would carry it, but it restarts from zero on any network drop, which on a 1.4 GiB file is a bad bargain. A multipart upload lets the browser resend only the parts that did not arrive, and lets a host close the laptop and resume the next day.

`lib/storage/r2-client.ts` also holds `streamMultipartToR2`, the server-side copy from Stream to R2 with a 10 MB part size (`R2_MULTIPART_PART_SIZE`). It shares the create, complete and abort calls below, and keeps its own server-side part upload, because it sends bytes from the server. Browser uploads use the functions on this page.

## The pieces

### R2 client functions

`lib/storage/r2-client.ts` exports bucket-taking functions. `bucket` defaults to the recordings bucket; a product session passes the digital products bucket.

| Function                                                                                                  | Does                                                                                                                 |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `createR2MultipartUpload({ key, contentType, bucket? })`                                                  | Starts the upload and returns the upload id.                                                                         |
| `createR2PresignedUploadPartUrl({ key, uploadId, partNumber, contentLength, expiresInSeconds, bucket? })` | Returns a presigned `PUT` URL that signs `content-length`, so the part must be exactly that size.                    |
| `listR2MultipartParts({ key, uploadId, bucket? })`                                                        | Returns `[{ partNumber, size, etag }]` for the parts R2 holds; throws `R2NoSuchUploadError` once the upload is gone. |
| `completeR2MultipartUpload({ key, uploadId, parts, bucket? })`                                            | Joins the parts into the object.                                                                                     |
| `abortR2MultipartUpload({ key, uploadId, bucket? })`                                                      | Discards the upload and its parts.                                                                                   |

### The session row and its server module

`lib/storage/multipart-upload.ts` owns the `MultipartUpload` row: open, presign parts, read status (`describeUpload`), complete (`completeUpload`, a compare-and-swap, "CAS": a write that names the status it expects and requires exactly one row to change), and mark done, rejected or aborted. It is a pure server module. It takes the transaction client `tx` wherever it runs inside a transaction (`settleAssembledUploadTx`, `settleProductAssetUploadTx`, `abortUserUploadsTx`), and it never calls R2 inside a transaction, because the serverless runtime runs with a single database connection (`PG_POOL_MAX=1`) and a network call inside a transaction holds that connection.

One module serves two purposes, and the purpose names the bucket (`bucketOf`): a `SESSION_RECORDING` session lives in the recordings bucket and a `PRODUCT_ASSET` session in the digital products bucket. The recording sweeps read only recording sessions (`findRecordingUploads` adds the purpose to every filter), so a product session is never aborted by the recordings job; the digital products sweep owns those.

The row is a short-lived session. It is never the system of record for a file: the `Recording` row (or the `DigitalProductAsset` row) is.

| Column                        | Meaning                                                                                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `purpose`                     | `SESSION_RECORDING` or `PRODUCT_ASSET`.                                                                                                                                     |
| `status`                      | `OPEN`, `ASSEMBLED`, `DONE`, `REJECTED` or `ABORTED` (see the state machine below).                                                                                         |
| `storageKey` (unique)         | The final R2 key, for example `recordings/<recordingId>/upload-<sessionId>.mp4`.                                                                                            |
| `r2UploadId`                  | The handle R2 returned.                                                                                                                                                     |
| `sizeBytes`, `partSizeBytes`  | What the browser declared; the server checks them against R2's part list at complete.                                                                                       |
| `originalName`                | The file name the uploader chose.                                                                                                                                           |
| `uploadedById`                | The uploader; set null if the user row goes (`onDelete: SetNull`).                                                                                                          |
| `occurrenceId`, `recordingId` | For a recording: the session and the pre-allocated id the `Recording` row will take. A product upload row never carries either (the CHECK `multipart_upload_target_check`). |
| `productAssetId` (unique)     | For a product file: the pending asset row.                                                                                                                                  |
| `rejectReason`                | The closed probe reason, or `SIZE_MISMATCH`, when the session ends `REJECTED`.                                                                                              |
| `contentFingerprint`          | The fingerprint of the file the session was opened with, as 64 lowercase hex characters; null on a row that predates it, which cannot be resumed.                           |
| `expiresAt`                   | 24 hours after open (`SESSION_TTL_MS`). Presigning is refused after it.                                                                                                     |

### The wire contract and the routes

`lib/storage/multipart-contract.ts` holds the part size, the part cap, the Zod schemas for the request and response bodies, and the reject-reason copy (`uploadRejectCopy`). It is client-safe, so the routes and the browser read the same schema. Opening a session and asking for part URLs both carry the content fingerprint (`contentFingerprintSchema`). The routes for a recording session are `POST /api/stream/recordings/uploads` (open), then `POST …/[uploadId]/parts`, `GET …/[uploadId]`, `POST …/[uploadId]/complete`, `POST …/[uploadId]/verify` and `DELETE …/[uploadId]`. The routes for a product file sit beside its asset: `…/assets/[assetId]/upload` (`GET` status for resume, `DELETE` cancel), `…/upload/parts` and `…/upload/complete`. A product file has no verify route of its own: verification is the asset's existing commit route, which also settles the session. A caller reaches only their own session; another user's id answers 404.

### The browser client

`lib/storage/multipart-client.ts` runs in the browser. It slices the file into fixed parts, asks the API for part URLs in batches (at most 20 per request, `MAX_PARTS_PER_PRESIGN`), `PUT`s three parts at a time (`PART_CONCURRENCY`), retries each part up to five times with a growing delay (an expired or mis-signed URL, `403`, is signed again; `408`, `429` and every `5xx` are retried; any other `4xx` from R2 or the upload API ends the part at once as permanent, `PermanentPartError`, because the same bytes would be refused again), reuses a presigned URL for up to 50 minutes, and reports progress. To resume it asks the API which part numbers R2 already holds and sends only the rest. Before it opens or resumes, it reads the whole file in hand once, one part at a time so only one part is in memory, and computes its fingerprint (`fingerprintLocalFile`, built on `fileFingerprint` in `lib/storage/file-fingerprint.ts`). While it reads, the upload row (`components/uploads/UploadRow.tsx`) shows "Checking the file" with a Cancel button, and Cancel stops the read before the next part (and gives back a session this start had opened). The same file picked twice for the same part size is read once. How long the read takes for a 2 GiB file in a browser is unverified. The browser then compares it with the one the session holds (`sameUploadFile`). A file that differs is not sent: the row stays resumable with the message "This file is different from the one this upload was started with. Choose the original file, or cancel and start again." The upload row is not failed, and a renamed copy of the same bytes has the same fingerprint, so it resumes. The server checks again, because the presign route answers `UPLOAD_FILE_MISMATCH` (409) when the fingerprint it is sent is not the session's. The browser never reads or sends ETags (R2's per-part checksums): the server lists the parts at resume and at complete, so the bucket does not have to expose the `ETag` header to the browser.

The part size is 16 MiB (16,777,216 bytes), fixed, with at most 128 parts, which is exactly 2 GiB (2,147,483,648 bytes). The last part may be smaller. R2 requires every non-final part to be the same size, and the sidecar requires a part size of at least 5 MiB (5,242,880 bytes), the minimum R2 accepts.

### The MP4 probe

`lib/storage/mp4-probe.ts` is a pure walker over the boxes of an MP4 (the ISO base media file format). `probeMp4` takes the file size and a `read(start, endInclusive): Promise<Uint8Array>` callback, the same shape as `RangeReader` in `lib/digital-products/zip-inspect.ts`, so the same code runs in the browser over a `File` and on the server over `getR2ObjectRange` or a Supabase signed range read.

- It returns `{ ok: true, videoCodec, audioCodec | null, durationSeconds, width, height, fragmented }` or `{ ok: false, reason }`. The reason is one of a closed set (`MP4_PROBE_REASONS`): `NOT_MP4`, `NO_VIDEO_TRACK`, `UNSUPPORTED_VIDEO_CODEC`, `UNSUPPORTED_AUDIO_CODEC`, `ENCRYPTED`, `MOOV_TOO_LARGE`, `TRUNCATED`. The upload contract adds `SIZE_MISMATCH` for an assembled object whose length is not the declared one.
- It accepts a file whose every video sample entry is `avc1` or `avc3` (H.264) and whose every audio sample entry is `mp4a` (AAC); a file with no audio track is accepted too, and a file with any other audio entry, such as AC-3, is refused as `UNSUPPORTED_AUDIO_CODEC`. It rejects `hvc1` and `hev1` (HEVC), `av01` (AV1), `vp09` (VP9) and the encrypted entries `encv` and `enca`. It reads every sample description of every track, not only the first, and refuses the file when any one is outside the allowed set. It does not parse the AAC object type inside `mp4a`, so a file the browser cannot decode may still pass; the host sees that on playback and can remove the recording.
- It spends a budget of 4,096 boxes inside `moov`; past it the answer is `MOOV_TOO_LARGE`. A file whose index points a last video chunk at or past the end of the file is `TRUNCATED`, and a fragmented file needs a `moof` that adds video samples. A `ftyp` whose brands are all QuickTime (`qt  `) is `NOT_MP4`.
- It reads `ftyp`, then walks the top-level boxes to find `moov`, which may be at the end of the file. It caps `moov` at 32 MiB (`MOOV_MAX_BYTES`) and the walk at 8 ranged reads, and each server caller works under one 15-second deadline. For a recording that single deadline covers the HEAD and every ranged read together (`verifyRecordingUpload`). A ranged read accepts only a `206` answer of at most the length asked for (`getR2ObjectRange`); a full-body answer is refused unread, so a store that ignores the range cannot make the server download the file.
- In the browser it is advisory: it saves a wasted 1.4 GiB upload, and an unreadable file is left to the server. On the server, after the upload, it is authoritative.

### The upload row in the interface

`components/uploads/` holds `UploadDropzone` (drag, click or keyboard; the accepted types and size cap are shown in the hint), `UploadRow` (name, size, a progress bar, a state label and one primary action) and the hooks that drive it (`useMultipartUpload`, `useSingleUpload`). Every uploader uses one set of row states. Small single `PUT` uploads render with the same `UploadRow`.

| State        | Shown as                                                                                   | Action         |
| ------------ | ------------------------------------------------------------------------------------------ | -------------- |
| `queued`     | "Waiting"                                                                                  | Remove         |
| `checking`   | "Checking the file", and while the file itself is read, that a large file can take a while | none           |
| `uploading`  | percent and bytes                                                                          | Pause, Cancel  |
| `resumable`  | "Paused at N%" (after reload, network loss or a pause)                                     | Resume, Cancel |
| `assembling` | "Putting the file together"                                                                | none           |
| `verifying`  | "Checking the video"                                                                       | none           |
| `failed`     | the error and whether retrying can help                                                    | Retry, Remove  |
| `rejected`   | the reason and the fix ("This file is HEVC. Export it as H.264 MP4.")                      | Remove         |
| `done`       | "Uploaded"                                                                                 | Dismiss        |

Three behaviours of the row are worth knowing. Dismiss clears a finished row from the screen and nothing else; the session is already `DONE`. Cancel clears the row only after the server confirms the abort, or answers `UPLOAD_CLOSED` or `NOT_FOUND` (nothing is left to cancel); on any other failure the row stays `resumable` with the error and Cancel stays available, so a failed cancel never hides a live session. Retry on a row restored from an earlier visit reads the session first (the row says "Checking the file" without the note about reading the whole file, because only the session is read): an `OPEN` session goes back to `resumable` and asks for the file, and any other status goes straight to verify. An unmount aborts the browser's own work but leaves the server session alone, so the host can return and resume.

## The session state machine

The five statuses of `MultipartUpload`. An `OPEN` session lives 24 hours from open (`expiresAt`). An `ASSEMBLED` session lives 3 days from the moment it was assembled (`ASSEMBLED_TTL_MS` in `lib/storage/multipart-upload.ts`, measured on the row's `updatedAt`), because the sweep that verifies an abandoned assembled upload runs only in a nightly window and several runs must fit before the file is given up. The same rule applies to a product file, whose asset commit has the 3 days from assembly to verify, and to the path that opens a replacement for a stuck session. `DONE`, `REJECTED` and `ABORTED` are final; the `expire-recordings` sweep deletes a recording session's settled rows a day after they end (and only once R2 confirms the upload and object are gone).

```mermaid
stateDiagram-v2
    [*] --> OPEN: gates pass and the R2 upload is created
    OPEN --> OPEN: parts uploaded, resume after a reload with the same file
    OPEN --> ASSEMBLED: complete, parts checked with ListParts, or a status read or an expiry sweep finds R2 already holds the whole object
    OPEN --> ABORTED: uploader cancels, 24 h expiry, a status read finds R2 holds neither upload nor object, or erasure
    ASSEMBLED --> DONE: probe passes and the Recording is created
    ASSEMBLED --> REJECTED: not MP4, wrong codec, encrypted, or size mismatch
    ASSEMBLED --> ABORTED: gates fail at verify, uploader cancels, 3 days after assembly, or erasure
    DONE --> [*]
    REJECTED --> [*]
    ABORTED --> [*]
```

## The upload sequence

The recording upload as the browser drives it. The routes and the gates that run at open and at verify are in [uploaded recordings](../stream/30-recordings/05-uploaded-recordings.md). A product file follows the same part and complete steps, then calls its asset commit route instead of verify.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as API routes
    participant P as Postgres
    participant R as R2
    participant O as Outbox
    B->>B: probe the file locally (advisory), read the whole file once to compute its content fingerprint ("Checking the file", cancellable)
    B->>A: POST uploads (occurrenceId, originalName, sizeBytes, contentFingerprint, attested)
    A->>P: check the gates
    A->>R: CreateMultipartUpload
    A->>P: insert MultipartUpload as OPEN
    loop until every part is uploaded
        B->>A: POST parts (partNumbers, contentFingerprint)
        A-->>B: presigned PUT URLs with content-length signed, or 409 UPLOAD_FILE_MISMATCH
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
    Note over B,A: On reload, GET returns the uploaded part numbers of an OPEN session (any other status answers an empty list), the browser reads the file whole again and sends the rest only if its fingerprint is the session's
    Note over A,R: A GET that finds R2 has already assembled the object moves the row to ASSEMBLED, and one that finds neither upload nor object moves it to ABORTED
```

## Worked example

Hannah Anderson hosts a class. For session 3 she picks a recording of 1,470,000,000 bytes (about 1.4 GiB). With 16 MiB parts that is 88 parts: 87 full parts of 16,777,216 bytes (1,459,617,792 bytes together) and a last part of 10,382,208 bytes (about 9.9 MiB). The size is under the 2 GiB cap (2,147,483,648 bytes), so the session is accepted.

1. The browser probes the file and finds H.264 video and AAC audio in an MP4 (a file with no audio would pass too). It posts the open request. The API creates the R2 upload, inserts a `MultipartUpload` row as `OPEN` at 20:50 IST with `expiresAt` 24 hours ahead (20:50 IST the next day), and returns its id.
2. The browser asks for URLs for parts 1 to 20, uploads three at a time, and asks for the next batch. At part 61 the laptop loses its network.
3. At 09:40 IST the next morning, 12 hours 50 minutes after open, the host reopens the page. The timeline asks the booking recordings route for the session's live upload. `GET` lists the parts R2 holds (60 of them), which it does only for an `OPEN` session, and the row shows `resumable`, "Paused at 68%". The row has not expired yet. The browser sends parts 61 to 88.
4. The browser calls complete. The server lists the parts: 87 parts of 16,777,216 bytes plus one of 10,382,208 bytes sum to 1,470,000,000 bytes, which equals `sizeBytes`. R2 joins them, and the row moves `OPEN` to `ASSEMBLED`.
5. The browser calls verify. The probe reads `ftyp` and `moov` from R2, passes, and the verify transaction creates the `Recording` and moves the row to `DONE`.

If the host had waited past `expiresAt`, the presign route would have refused, the `expire-recordings` sweep (or the host's next open) would first have settled the upload at R2 (`reconcileExpiredOpenUpload`): R2 still listing it, the job would have aborted it there and listed it again, found no object of the declared size, moved the row to `ABORTED` and deleted the partial object, and she would have started again. Had her complete reached R2 just before the abort, the object would have been found at the declared size and the row kept as `ASSEMBLED` for verify. If R2 had refused the abort or timed out, the row would have stayed `OPEN` for the next run. That R2 decides an abort against a completion in flight is documented vendor behaviour that is unverified here.

## Invariants and their enforcers

| Rule                                                                                                           | Enforcer                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One live upload per session (`OPEN` or `ASSEMBLED`)                                                            | The partial unique index `multipart_upload_one_live_per_occurrence` in `prisma/sql/check-constraints.sql`. The second host gets a 409 naming the live session to resume.                                                                                                                                                                                                                                                                                       |
| A session is 1 byte to 2 GiB, with parts of at least 5 MiB                                                     | The CHECK `multipart_upload_target_check`.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A row targets exactly one thing: a session recording with an occurrence and a recording id, or a product asset | The same CHECK.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Part sizes and the total match what was declared                                                               | `completeUpload` keeps only parts R2 holds at the exact expected length and reports the missing part numbers; the server never trusts the client's list.                                                                                                                                                                                                                                                                                                       |
| A part is exactly the signed byte count                                                                        | `content-length` is signed in each presigned part URL.                                                                                                                                                                                                                                                                                                                                                                                                         |
| Parts are signed only for a request that names the file the session was opened with                            | The presign route compares the request's `contentFingerprint` with the session's and answers `UPLOAD_FILE_MISMATCH`. The browser checks first (`sameUploadFile`) and refuses to send a different file. The fingerprint is a value the request carries, and a presigned part URL binds only the byte count, so a client that repeats the session's fingerprint can still send other bytes of the same lengths; what is kept is decided by the checks at verify. |
| A status read never leaves an `OPEN` session pointing at an upload R2 no longer holds                          | `describeUpload` (which lists parts only for an `OPEN` session; any other status answers an empty list) settles it: `settleVanishedUpload` does a HEAD, moves the row to `ASSEMBLED` when the object is there at the declared size, and to `ABORTED` otherwise (both are compare-and-swap on `OPEN`).                                                                                                                                                          |
| An assembled file has 3 days from assembly to be verified                                                      | `ASSEMBLED_TTL_MS`; `expiredLiveUploadWhere` and `assembledInWindowWhere` apply it to the recordings sweep and, for product files, to the digital products sweep.                                                                                                                                                                                                                                                                                              |
| A storage release cannot run past the run's budget                                                             | `releaseUploadStorage` cuts each R2 abort and delete at 15 seconds or at the caller's deadline, whichever is sooner, and the sweeps start no new session once the budget is spent.                                                                                                                                                                                                                                                                             |
| Complete is safe to repeat or race                                                                             | The CAS `OPEN` to `ASSEMBLED`. If R2 answers `NoSuchUpload` from either call (the part listing or the join), `settleVanishedUpload` does a HEAD and counts the call as success when the object is there with the right size.                                                                                                                                                                                                                                   |
| No presigned part after expiry, and none unless the session is `OPEN`                                          | The parts routes check `expiresAt` and `status`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Only an MP4 with H.264 video and AAC audio, or no audio, is kept                                               | The server probe at verify. On a reject the CAS `ASSEMBLED` to `REJECTED` records the reason and the object is deleted (`rejectUpload`).                                                                                                                                                                                                                                                                                                                       |
| No browser upload's bytes pass through a function, and no R2 call runs inside a transaction                    | Design rule in the root `AGENTS.md`; `multipart-upload.ts` takes `tx` and the R2 calls sit outside the transaction. The server-side copy from Stream (`streamMultipartToR2`, above) is a separate path whose bytes do pass through the `recording-transfer-background` function.                                                                                                                                                                               |
| An abandoned recording session does not leave billed parts behind                                              | The `expire-recordings` sweep aborts expired sessions (after reading an `OPEN` one back from R2); the R2 lifecycle rule (abort incomplete multipart after 3 days) is an owner-set backstop that cannot be verified from code.                                                                                                                                                                                                                                  |
| The row is never the system of record                                                                          | The `Recording` or `DigitalProductAsset` row is created or verified in the verify step; the session row is deleted a day after it ends.                                                                                                                                                                                                                                                                                                                        |

## Edge cases that concern the upload itself

| Case                                                                | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two hosts upload for one session                                    | The partial unique index refuses the second open with a 409 and the live session to resume.                                                                                                                                                                                                                                                                                                                                                                                                   |
| A different file is chosen to resume                                | The row stays `resumable` with the "different file" message; nothing is failed or aborted. The right file, even under another name, resumes it, and Cancel aborts it and its parts.                                                                                                                                                                                                                                                                                                           |
| Abandoned upload                                                    | `expiresAt` refuses presigns. The `expire-recordings` sweep aborts the session, and so does the next open for that session, each only after asking R2 whether the upload completed (a completed object promotes the row to `ASSEMBLED`; an inconclusive answer defers the row). The R2 lifecycle rule is the backstop.                                                                                                                                                                        |
| Complete called twice or racing                                     | One CAS wins. `NoSuchUpload` from either the listing or the join, plus a HEAD hit of the right size, counts as success.                                                                                                                                                                                                                                                                                                                                                                       |
| The client lies about parts or size                                 | The server's part sizes must match the declared size part by part, and `content-length` is signed per part. A final object whose length is not the declared one is rejected as `SIZE_MISMATCH`.                                                                                                                                                                                                                                                                                               |
| Wrong codec (HEVC, AV1), encrypted, or not an MP4                   | The server probe rejects and deletes the object. The browser pre-check warns before any byte is sent.                                                                                                                                                                                                                                                                                                                                                                                         |
| Function limits (6 MB body, about 26 s edge timeout, 60 s function) | No bytes pass through a function. Complete and verify are separate requests. The probe is bounded at 8 ranged reads, a 32 MiB `moov` cap and a 15 s abort signal.                                                                                                                                                                                                                                                                                                                             |
| `PG_POOL_MAX=1`                                                     | Every helper inside a transaction takes `tx`. No R2 or Supabase call runs inside a transaction.                                                                                                                                                                                                                                                                                                                                                                                               |
| R2 CORS and `ETag`                                                  | Parts are listed on the server, so the bucket does not need to expose `ETag`. A preview origin missing from the bucket's CORS rule fails the browser's preflight.                                                                                                                                                                                                                                                                                                                             |
| The job fleet is paused                                             | The happy path needs no job: the interface's resume calls verify. The sweeps also verify a recording upload whose browser closed after complete, so while they are paused that upload waits for its host to come back.                                                                                                                                                                                                                                                                        |
| Erasure of the uploader mid-upload                                  | `scrubUser` moves the user's `OPEN` and `ASSEMBLED` sessions, recordings and product files alike, to `ABORTED` in its transaction, so a later verify CAS matches nothing. After the commit the upload is aborted and the object deleted. A product file whose commit finds its session already aborted is not published: the file stays `PENDING` and the commit answers 409 `UPLOAD_CLOSED`. A repeated cancel retries the storage release, and a row is removed only once storage confirms. |

The cases that concern a recording's meaning (an existing live recording, no `Meeting` row, consent, loss of access, orphaned objects, shared batches) are in [uploaded recordings](../stream/30-recordings/05-uploaded-recordings.md).

## R2 settings only the owner can apply

No pull request can set these; they are done in the Cloudflare dashboard. Whether any of them is set today is not visible from code, so treat each as unverified until the owner confirms it.

1. **CORS on the recordings bucket.** None is known today. Allow method `PUT`, headers `content-type` and `content-length`, and `MaxAgeSeconds` 3600. The allowed origins are production, dev, and the preview origin under test. A preview origin missing from the rule fails the preflight and the upload never starts. The digital products bucket needs a rule for its single and part uploads too; the rule is written out in [Digital products](../digital-products/01-architecture.md#12-setting-up-the-r2-bucket-one-time-done-by-a-human).
2. **Lifecycle on both buckets.** Abort incomplete multipart uploads after 3 days. Add no object-expiry rule: retention is the app's job (`expire-recordings`). An older page said the recordings bucket aborts incomplete uploads after 7 days; that claim could not be checked in code, and the decision sets 3 days.

## Where in code

- `lib/storage/r2-client.ts`: the SigV4 signing, the five multipart functions above, `createR2PresignedGetUrl`, `createR2PresignedPutUrl`, `getR2ObjectRange`, `headR2Object`, `listR2Keys`, `deleteR2Object` and `streamMultipartToR2`.
- `lib/storage/multipart-upload.ts`, `multipart-contract.ts`, `multipart-client.ts`: the session, its wire contract and the browser client.
- `lib/storage/mp4-probe.ts`: the probe. `lib/digital-products/zip-inspect.ts` (`inspectZip`, `RangeReader`) is the model for its read callback.
- `lib/digital-products/storage-sweep.ts` (`deleteOrphanPage`) is the model for the recordings-bucket orphan page in `lib/stream/recording-retention.ts`.

## Deprecated & Superseded Approaches

- **Unexported multipart helpers fixed to one bucket.** The create, complete and abort calls in `lib/storage/r2-client.ts` are the exported bucket-taking ones, and `streamMultipartToR2` uses them. Do not add a second multipart implementation.
- **A 10 MB part size for browser uploads.** `R2_MULTIPART_PART_SIZE` (10 MB) belongs to the server-side copy from Stream. Browser uploads use 16 MiB parts so a 2 GiB file fits in 128 parts.
- **Reading ETags in the browser.** Exposing `ETag` through CORS and echoing it back at complete was rejected: the server lists the parts instead, which also catches a client that lies.
- **Routing recording bytes through a function.** A route that accepted the file body cannot work within the 6 MB body and 60-second limits.
