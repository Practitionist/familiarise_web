---
title: File Runbooks
type: how-to
audience: sde2
status: live
last-reviewed: 2026-11-29
---

# File Runbooks

Four situations an operator meets with files and media, each as steps: what to look at, what it means, what to do, and how to confirm it worked. The buckets and jobs they mention are in [Storage map and buckets](./01-storage-map-and-buckets.md). The mechanisms are in [Browser multipart upload](./02-browser-multipart-upload.md), [Uploaded recordings](../stream/20-uploaded-recordings.md), [Digital products](../digital-products/01-architecture.md) and [DPDP and privacy](../compliance/02-dpdp-and-privacy.md).

Where a step says "the back office", it means the pages under `/dashboard/<tree>/` that `ADMIN` and `STAFF` open (`<tree>` is the back-office tree in the URL). Until the job fleet is resumed at launch, no sweep runs on production, so a step that says "wait for the job" means "run it by hand from System jobs" (`/dashboard/<tree>/system-jobs`).

## A host says their upload is stuck

This is the recording upload (the "Upload a recording" row in the session timeline).

1. Open the back-office Recordings page (`/dashboard/<tree>/recordings`, needs `recordings.read`). Scroll to the second table, which lists upload sessions that are still `OPEN` or `ASSEMBLED` and any that changed in the last 7 days, with purpose, status, uploader, size, expiry and reject reason. Find the host's row. The record behind it is a `MultipartUpload` row (`purpose = SESSION_RECORDING`).
2. Read the status.
   - `OPEN` and the expiry is in the future: the upload is paused, not lost. Ask the host to reopen the session timeline. The row shows "Paused at N%" and Resume sends only the missing parts. The browser needs the same file again.
   - `OPEN` and the expiry has passed: the server refuses new part URLs after `expiresAt`. The next open for that session reaps the expired session on its own (`openRecordingUpload`), so ask the host to start the upload again. To clear the row now, run `expire-recordings` from System jobs; its first arm aborts the session and deletes the partial object.
   - `ASSEMBLED`: the file was joined but nobody verified it. If the session is not expired and has been untouched for 10 minutes, `expire-recordings` verifies it as the uploader and creates the recording. Running that job is the fix.
   - `REJECTED`: the file failed the check. The reject reason is one of `NOT_MP4`, `NO_VIDEO_TRACK`, `UNSUPPORTED_VIDEO_CODEC`, `UNSUPPORTED_AUDIO_CODEC`, `ENCRYPTED`, `MOOV_TOO_LARGE`, `TRUNCATED` or `SIZE_MISMATCH`. Tell the host the fix in the sentence the row already shows (`uploadRejectCopy`): export an H.264 MP4 with AAC audio, or upload again.
   - `ABORTED` with no recording: the host cancelled, the session expired, the user was erased, or the gates failed at verify (the session was cancelled, retention passed, or consent changed).
3. If the host got a refusal when opening the upload rather than a stuck row, match the code:
   - `UPLOAD_IN_PROGRESS` (409): another live upload exists for that session. The response names the caller's own upload when they have one. If it belongs to someone else and is expired, the next open reaps it.
   - `RECORDING_CONSENT_MISSING` or `RECORDING_DECLINED`: a 1:1 session needs a `GRANTED` consent from every learner seat on that meeting, and a session with no room has none. Nothing an operator can do creates that consent.
   - `RECORDING_ATTESTATION_REQUIRED`: a group session needs the host to tick the attestation.
   - `SESSION_OUTCOME_PENDING`: a session with no room is accepted only once its outcome is `OFFLINE` or `HELD`. Wait for the outcome to be decided.
   - `SESSION_NOT_HELD`: the outcome is absent-host, absent-learner or nobody-joined, or the session was cancelled or rescheduled.
   - `RECORDING_UPLOAD_LIMIT`: five uploaded recordings already exist for the session.
   - `RECORDING_RETENTION_PASSED`: the session's recordings would already be deleted.
4. Confirm the fix: the row moves to `DONE`, the Recordings table shows a recording with origin "uploaded", and the host's timeline shows it as a part.

Prevention: a browser that closes after "complete" is covered by the sweep. A preview or production origin missing from the R2 recordings bucket's CORS rule fails the browser's first part upload before any row changes; whether the rule is set is an owner step that cannot be read from code.

## A recording shows as needing attention

1. Open the back-office Recordings page and add the filter `?attention=1`. A row is in "needs attention" for one of three reasons (`needsAttentionWhere` in `lib/backoffice/recordings-read.ts`):
   - the status is `FAILED`;
   - the file is not copied yet (`READY` or `TRANSFERRING`) and Stream's copy expires within 3 days;
   - the file is not copied yet and at least 10 of its 12 copy attempts are used.
2. Read the last copy error shown on the row. Links and paths are cut out of stored errors, and the page shows no object key.
3. Run `transfer-recordings` from System jobs. It copies one eligible recording per run, so repeat for several rows. A copy that keeps failing is the cause to fix, not the job: the troubleshooting page for the vendor side is [Stream troubleshooting](../stream/troubleshooting.md), and the copy mechanics are in [Recordings: lifecycle, retention and access](../stream/19-recordings-lifecycle-and-access.md).
4. If Stream's copy is about to expire and the copy still fails, the recording is lost when Stream's copy lapses. Tell the host, who can upload the session's file instead ([Uploaded recordings](../stream/20-uploaded-recordings.md)).
5. Confirm: the row's status is `AVAILABLE` on R2 storage, and the filter no longer lists it.

## A buyer cannot play a video

1. Ask for the product and the file name. Open the back-office Products page (`/dashboard/<tree>/products`, needs `moderation.manage`) and open the product. The detail page lists every version of every file with its status, MIME type, size, length (`durationSeconds`) and reject reason, plus the product's status and any takedown.
2. Match what the buyer sees to the play route's answer (`app/api/digital-products/[productId]/assets/[assetId]/play/route.ts`):
   - 401: the buyer is not signed in.
   - 403 `NOT_ENTITLED`: the buyer has no `SUCCEEDED` purchase of the product. Open the buyer's payment in the back office and check the purchase status: a full refund or a lost dispute moves it to `REFUNDED`, which ends access by design.
   - 410 `TAKEN_DOWN`: the product was taken down. The detail page shows the reason.
   - 410 `FILE_REMOVED`: the file the link names has no current version because the expert removed it.
   - 409 `NOT_PLAYABLE`: the file is not a video.
   - 429: the buyer hit the download rate limit (about 30 a user per 10 minutes); it clears by itself.
   - 404 `NOT_FOUND`, or a notice that the file is missing: the id names a file with no `VERIFIED` version, for example one that was rejected. Only a `VERIFIED` version is served. The detail page's reject reason says why (for example `VIDEO_UNSUPPORTED_VIDEO_CODEC:hvc1`); the expert must export an H.264 MP4 and replace the file.
3. A missing Download button is not a fault. A video downloads only when the expert turned on "Allow buyers to download the video files"; otherwise the download route answers 403 `VIDEO_DOWNLOAD_DISABLED` to everyone and the buyer plays in the app.
4. If the route answers with a link but the player fails, the cause is the file or the buyer's browser. `MEDIA_UNPLAYABLE` is raised only by the browser. Check that the file has a length on the detail page (a verified video always has one) and ask the buyer to retry; the player fetches a fresh link and resumes if the link expired.
5. If every product upload and play fails with `R2_DIGITAL_PRODUCTS_BUCKET is not configured`, the variable is missing on the host; that is a deployment fix.
6. Confirm: the buyer plays the file, and the first play stamps the purchase's `firstDownloadedAt`, which ends the no-questions refund window (see the refund section of the digital products page).

## An erasure reports files not confirmed deleted

1. Open the back-office Compliance page (`/dashboard/<tree>/compliance`) and find the erasure request. A request whose file deletion failed stays `IN_PROGRESS`, and its `notes` field holds the failure lines. The run also sent one Sentry event (operation `scrubUser.purgeProfileFiles` or `scrubUser.releaseUploads`).
2. Read the line:
   - `profile_files:<bucket>: objects not confirmed deleted — re-run required`: Supabase did not confirm that a key in `profile-images`, `profile-media` or `documents` is gone, or listing the owner's folder failed.
   - `profile_files: folders not resolved — re-run required`: the owner's folders could not be worked out; nothing was deleted.
   - `multipart_uploads: N upload(s) not confirmed deleted from R2`: R2 did not confirm the abort or delete of an unfinished upload. Those sessions stay `ABORTED` rows so the retry can find them.
3. Check the vendor is reachable (Supabase Storage and R2 status), then re-run the request from the Compliance page. The re-run repeats the database step as a no-op and purges by the owner's folders, so it does not depend on a column the first pass cleared (`retryProfileFiles`, `retryErasedUserUploads`).
4. Confirm: the request moves to `COMPLETED`, no `MultipartUpload` row for the user remains (an aborted row is deleted once R2 confirms), and the user's folders are empty in the three Supabase buckets: `avatars/<userId>`, `display/<userId>`, `certifications/<userId>`, `verification/<userId>`, and the `covers/` and `intro/` folders named by the user's consultant profile id.

Prevention: if the vendor was down, nothing was lost, because every failed step leaves the request open. If the same line returns after a re-run with the vendor healthy, an object or an R2 upload is in a state the delete cannot reach; take the key from the Sentry event and delete it by hand through the vendor console, then re-run.

## Deprecated & Superseded Approaches

- **Deleting a stuck upload's row by hand.** The row is a session, not the file. Deleting it leaves the R2 upload and its billed parts behind. Let `expire-recordings` abort it, or ask the host to cancel it.
- **Reading a recording's storage key to debug it.** The back-office pages show no key or link on purpose; playback stays on the audited route.
