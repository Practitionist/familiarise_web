---
title: File Runbooks
type: how-to
audience: sde2
status: live
last-reviewed: 2026-11-29
---

# File Runbooks

Five situations an operator meets with files and media, each as steps: what to look at, what it means, what to do, and how to confirm it worked. The buckets and jobs they mention are in [Storage map and buckets](./01-storage-map-and-buckets.md). The mechanisms are in [Browser multipart upload](./02-browser-multipart-upload.md), [Uploaded recordings](../stream/20-uploaded-recordings.md), [Digital products](../digital-products/01-architecture.md) and [DPDP and privacy](../compliance/02-dpdp-and-privacy.md).

Where a step says "the back office", it means the pages under `/dashboard/<tree>/` that `ADMIN` and `STAFF` open (`<tree>` is the back-office tree in the URL). Until the job fleet is resumed at launch, no sweep runs on production, so a step that says "wait for the job" means "run it by hand from System jobs" (`/dashboard/<tree>/system-jobs`).

## A host says their upload is stuck

This is the recording upload (the "Upload a recording" row in the session timeline).

1. Open the back-office Recordings page (`/dashboard/<tree>/recordings`, needs `recordings.read`). Below the recordings table are two lists of upload sessions: live ones (`OPEN` or `ASSEMBLED`, oldest first) and ones that settled in the last 7 days, each paged on its own and narrowed by the purpose filter (session recording or product file). Each row shows purpose, status, uploader, size, expiry and reject reason. Find the host's row. The record behind it is a `MultipartUpload` row (`purpose = SESSION_RECORDING`).
2. Read the status.
   - `OPEN` and the expiry is in the future: the upload is paused, not lost. Ask the host to reopen the session timeline. The row shows "Paused at N%" and Resume sends only the missing parts. The browser needs the same file again: it reads the whole file it is given (the row shows "Checking the file" with a Cancel button; a 2 GiB file takes a while, and how long is unverified) and compares its content fingerprint, a SHA-256 over the size and the SHA-256 of every whole part, with the session's. A different file, or the same file with a single changed byte anywhere in it, leaves the row resumable with the message "This file is different from the one this upload was started with. Choose the original file, or cancel and start again." The upload is not failed, so nothing is lost: a renamed copy of the same bytes resumes, and the host can instead press Cancel to abort the session and its parts and start again with the new file. The same message appears for a product file. A row that predates the fingerprint holds none and cannot be resumed; ask the host to cancel and start again.
   - `OPEN` and the expiry has passed: the server refuses new part URLs after `expiresAt`. The next open for that session reaps the expired session on its own (`openRecordingUpload`), so ask the host to start the upload again. To clear the row now, run `expire-recordings` from System jobs; its first arm asks R2 about the upload first. If R2 finished the upload after all, the row becomes `ASSEMBLED` instead and is verified on a later run (the host's next open answers `UPLOAD_IN_PROGRESS` and the browser verifies it). If R2 could not be reached, the run reports one failure line and leaves the row for the next run. Otherwise it aborts the session and deletes the partial object.
   - `ASSEMBLED`: the file was joined but nobody verified it. An assembled upload has 3 days from the moment it was assembled (not from when the upload opened). Within them the fix has two routes, tried in this order.
     1. Ask the host to reopen the session's page. The timeline loads the live assembled session and verifies it on its own (`finish` in `components/uploads/useMultipartUpload.ts`), and the row shows "verifying" and then the recording.
     2. If the host cannot be reached, run `expire-recordings` from System jobs. The run is queued: the route answers 202 "Queued for processing. Check execution history for completion", so the page does not show the outcome. Read the outcome in the job's execution history, then open the target row on the Recordings page. The recovery arm takes only the 10 oldest assembled rows per run (`DEFAULT_EXPIRE_LIMIT` in `lib/stream/recording-retention.ts`, ordered by `updatedAt`, capped at 25), and it takes a row only once it has been untouched for 10 minutes, so one run can miss the row. Run the job again until the row has moved.

     After the 3 days the job aborts the session and deletes the object, and the host starts again. A product file has the same 3 days from assembly to be verified by its seller's commit; the digital products sweep leaves it alone until then. A commit that finds its session already cancelled or aborted leaves the product file `PENDING` and answers 409 `UPLOAD_CLOSED`.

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
4. Confirm the fix by reading the row, not the job's answer: it is `DONE`, the Recordings table shows a recording with origin "uploaded", and the host's timeline shows it as a part. A row still `ASSEMBLED` after a job run means the run did not reach it; repeat step 2.

Prevention: a browser that closes after "complete" is covered by the sweep. A preview or production origin missing from the R2 recordings bucket's CORS rule fails the browser's first part upload before any row changes; whether the rule is set is an owner step that cannot be read from code.

## The recordings sweep reports a refused page

The `expire-recordings` sweep reads one page of up to 200 keys under `recordings/` each run and deletes objects older than 2 days that no row names. It refuses to delete anything from a page when no row names any key on it, or when more than half of it would go, because both look like a fault in the row lookup and not like orphans. The run then reports an unfinished page, and the sweep keeps that page's cursor (the newest 20 are kept) so a person can look.

1. Open the back-office Recordings page (`/dashboard/<tree>/recordings`, needs `recordings.read`). A panel for refused pages appears only while at least one cursor is kept; it lists each page's files that the sweep would have deleted, with the key, the time it was last modified and its age. Anyone who may read the Recordings page can see this list.
2. Decide whether the files are really unowned. A page refused for "no row names any key" can mean a fault in the row lookup rather than orphans. Check a few keys against the recording rows before deleting anything: a key shaped `recordings/<recordingId>/...` whose recording exists on the Recordings table is not an orphan. If the cause is a fault, fix that first and the cursor clears by itself when the sweep next reaches that page and finds it clean.
3. To delete, an administrator (the delete needs the `systemJobs.manage` permission, which is narrower than reading) selects the files and confirms with a reason. The reason is kept in the audit log with every key, as one `OpsActionLog` row. The server does not trust the list on screen: for each selected key it re-reads the page from the bucket and the recording rows and skips a key that is outside `recordings/` (`OUTSIDE_PREFIX`), is no longer on that page (`NOT_LISTED`), is under 2 days old (`TOO_YOUNG`) or is now named by a row (`NAMED`). A key it ran out of time for (`OUT_OF_TIME`) is skipped, not lost; repeat the delete. If the sweep has since cleared the page, the request is refused with `PAGE_NOT_REFUSED` and the list should be reloaded.
4. Confirm: the result line reads "Deleted X, skipped Y, failed Z", and a failed key is also reported once to Sentry for the action. Reload the panel. The page stays listed until the sweep reaches it again and finds it clean.

If the panel cannot be used (the app cannot reach R2, or no administrator can sign in), the manual fallback is [Working a refused bucket page](../stream/recording-background-worker.md#working-a-refused-bucket-page): read the cursor from the newest `expire-recordings` execution, confirm the environment's R2 bucket, recheck each key against the three row lookups, delete only confirmed keys and keep the evidence. The panel stays the primary procedure.

What could not be verified from code: the real answers of R2 to the listing and delete calls. The runbook follows `lib/backoffice/refused-orphan-pages.ts` and its route `app/api/admin/recordings/refused-orphan-pages/route.ts`.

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
   - `profile_files:<bucket>: objects not confirmed deleted — re-run required`: Supabase did not confirm that a key in `profile-images`, `profile-media`, `documents` or the private `upload-staging` (the owner's staged, never-committed uploads) is gone, or listing the owner's folder failed.
   - `profile_files: folders not resolved — re-run required`: the owner's folders could not be worked out; nothing was deleted.
   - `multipart_uploads: N upload(s) not confirmed deleted from R2`: R2 did not confirm the abort or delete of an unfinished upload. Those sessions stay `ABORTED` rows so the retry can find them.
3. Check the vendor is reachable (Supabase Storage and R2 status), then re-run the request from the Compliance page. The re-run repeats the database step as a no-op and purges by the owner's folders, so it does not depend on a column the first pass cleared (`retryProfileFiles`, `retryErasedUserUploads`).
4. Confirm from the request, not from the upload table. The route (`app/api/admin/erasure-requests/[id]/process/route.ts`) sets `COMPLETED` with `completedAt` only when no vendor failure was recorded; otherwise the request stays `IN_PROGRESS` and `notes` lists the failures, so a `COMPLETED` request with `completedAt` set is the completion signal and a request that stays `IN_PROGRESS` needs another re-run once its `notes` line is understood.
5. Some `MultipartUpload` rows legitimately remain after a `COMPLETED` request. `ABORTED` rows stay until R2 confirms the abort and a later pass removes them. `DONE` rows stay for recordings and product files that were retained (`uploadedById` is set to null; an organisation's product survives its uploader). Do not treat these as a failure.
6. To spot-check the files, look at the four buckets the purge lists: `profile-images` (`avatars/<userId>`, `display/<userId>`), `profile-media` (`covers/` and `intro/` named by the user's consultant profile id), `documents` (`certifications/<userId>` with its per-certification sub-folders, `verification/<userId>`, departing plans) and the private `upload-staging` (the staged copies of those folders). The first three should be empty; a staged file that landed after the purge is expected until it is 24 hours old (see below).

A signed upload link issued before the erasure can still be used for its 2-hour life, after the request is `COMPLETED`. Every upload link for a folder the purge lists signs into the private `upload-staging` bucket, so a late PUT lands only there, and every commit into those folders refuses an erased owner, so a staged file cannot become a live one. The staging arm of the storage reconciler (`reconcile-document-storage`, daily at 03:05 UTC) deletes staged files older than 24 hours by listing the bucket. There is no per-user re-purge. Booking documents are not in the erasure purge because erasure does not purge their folders.

`COMPLETED` on the erasure request means the purge at processing time recorded no vendor failure; it is not confirmation that post-grant storage cleanup has finished. The 24 hours is an eligibility threshold, not a deadline. A staged file goes at the first run that reaches it after it turned 24 hours old, and these delay it: a run that cannot list the bucket deletes nothing, a run takes at most 500 stale objects, a delete Storage does not confirm stays for the next run, and a paused job fleet runs nothing. A request started before the link expired can also finish its upload later; the same sweep takes it once it is old enough. To check outstanding work, read the last `reconcile-document-storage` run in System jobs: `uploadStaging.listed` is the bucket's object count, `deleted` is what the run removed, and a non-null `refused` (also one Sentry warning per run, `reconcile-document-storage.staging`) means stale objects were left; the registry summary shows `stagedUploadsDeleted`. For one erased user, list their staged folders in `upload-staging`: `profile-images/avatars/<userId>`, `profile-images/display/<userId>`, `profile-media/covers/<consultantProfileId>`, `profile-media/intro/<consultantProfileId>`, `documents/certifications/<userId>` (and its per-certification folders), `documents/verification/<userId>` and `documents/plans/<type>-plans/<planId>`. Anything there older than 24 hours is overdue; run `reconcile-document-storage` from System jobs and read its result. What was not verified from code: how long a signed upload link really lives at the vendor, and whether Supabase lets a request started before expiry finish after it.

Prevention: if the vendor was down, nothing was lost, because every failed step leaves the request open. If the same line returns after a re-run with the vendor healthy, an object or an R2 upload is in a state the delete cannot reach; take the key from the Sentry event and delete it by hand through the vendor console, then re-run.

## Deprecated & Superseded Approaches

- **Deleting a stuck upload's row by hand.** The row is a session, not the file. Deleting it leaves the R2 upload and its billed parts behind. Let `expire-recordings` abort it, or ask the host to cancel it.
- **Reading a recording's storage key to debug it.** The back-office pages show no key or link on purpose; playback stays on the audited route.
