---
title: Uploaded Recordings and Host-Pinned Batch Sharing
type: reference
audience: sde2
status: live
last-reviewed: 2026-11-29
---

# 20. Uploaded Recordings and Host-Pinned Batch Sharing

> How a host adds a recording to a finished session by uploading an MP4 from the browser, the gates that decide whether the upload may happen, the transaction that turns the file into a `Recording`, the sweeps that clean up after it, and how a host can pin one batch's recordings as the source for another batch. The generic upload mechanism is in [Browser multipart upload](../storage/02-browser-multipart-upload.md). The live recording lifecycle, retention and the access rules, including the slot-source diagram for batch sharing, are in [19. Recordings: Lifecycle, Retention and Access](./19-recordings-lifecycle-and-access.md). The decision is in [Files and media](../decisions/2026-11-29-files-and-media.md). What to do when an upload sticks is in [File runbooks](../storage/03-file-runbooks.md).

## How a recording gets here, and where an upload fits

- A host starts and stops a live recording by hand inside the call (`app/api/stream/recordings/start` and `stop`). Stream's webhooks then create a `Recording` row as `READY`, and `transfer-recordings` copies the file to R2 and sets `AVAILABLE` on `PLATFORM` storage.
- `Recording.meetingId` is required. A `Meeting` row is created lazily on the first room visit (`createDbMeeting` in `actions/stream/meetings/meeting.action.ts`), so a session held off the platform has none.
- Consent: nobody is recorded without their own yes ([decision](../decisions/2026-12-22-recording-consent-opt-in.md)). An answer is a `RecordingConsent` row, one per person per meeting, `GRANTED` or `DECLINED`, and only an answer to the current notice version counts as a yes.
- Retention: 90 days for 1:1 sessions and trials, 90 days after the end of a subscription, and 365 days for webinars and classes (`RECORDING_RETENTION_SCHEDULE` in `lib/stream/recording-retention-schedule.ts`). An organisation can only shorten these (`recordingRetentionDeadline` in `lib/stream/recording-retention.ts`).
- A host who held a session off the platform, or whose live recording failed, can add the recording afterwards by uploading it. The upload becomes another part of the session: a `Recording` row on the same `Meeting` with `origin = UPLOAD`, which then follows the same playback, retention, host delete and erasure paths as a live recording.

Vocabulary: a _session_ here is one `AppointmentOccurrence`. A _batch_ is one `Class`; a _run_ is one `Webinar`. The _ordinal_ is the session's position in the plan (session 3). A _probe_ is the read of the file's headers described in the multipart page. A _CAS_ ("compare and swap") is an update that names the status it expects and requires exactly one row to change.

## The host upload

The routes live under `app/api/stream/recordings/uploads/`. `[uploadId]` is the id of the upload session (`MultipartUpload`). Every route needs a signed-in user with a consultant profile and is rate limited by `streamApiLimiter` (`authorizeUploadCaller` in `lib/stream/recording-upload-route.ts`). A route that names a session finds it by id and uploader together, so another host's id answers 404.

| Route                       | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /`                    | Applies the gates (`openRecordingUpload`), calls `createR2MultipartUpload`, and inserts an `OPEN` session with a pre-allocated `recordingId` and the key `recordings/<recordingId>/upload-<sessionId>.mp4`. `expiresAt` is 24 hours from now. The body is `{ occurrenceId, originalName, sizeBytes, contentFingerprint, attested }`, with `sizeBytes` a whole number of bytes from 1 to 2 GiB (2,147,483,648) and `contentFingerprint` the browser's SHA-256, as lowercase hex, over the file's size as decimal text followed by the raw 32-byte SHA-256 of every part in order, parts cut at `partSizeBytes` (`fileFingerprint` in `lib/storage/file-fingerprint.ts`); the session stores it. It answers 201 with the session. |
| `POST /[uploadId]/parts`    | Presigns up to 20 part URLs, each valid for 1 hour, for the requested part numbers. The body carries the file's `contentFingerprint`. Refuses with `UPLOAD_CLOSED` when the session is not `OPEN`, with `UPLOAD_EXPIRED` after `expiresAt`, and with `UPLOAD_FILE_MISMATCH` (409) when the fingerprint is not the one the session was opened with, so a resume can only send parts of the same file.                                                                                                                                                                                                                                                                                                                            |
| `GET /[uploadId]`           | Returns the session status and the uploaded part numbers from `listR2MultipartParts`, so the browser can resume. It also settles a session whose R2 upload is gone: when R2 already assembled the object at the declared size, the row moves `OPEN` to `ASSEMBLED`; when it holds neither the upload nor the object, the row moves to `ABORTED`.                                                                                                                                                                                                                                                                                                                                                                                |
| `POST /[uploadId]/complete` | Lists the parts. Every part must be present at its exact length. Calls `completeR2MultipartUpload`, then CASes `OPEN` to `ASSEMBLED`. If R2 answers `NoSuchUpload`, it does a HEAD and goes on when the object is there with the right size (a replayed complete).                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /[uploadId]/verify`   | HEAD plus `probeMp4` over `getR2ObjectRange`. A length that is not the declared one, or a probe reject, CASes `ASSEMBLED` to `REJECTED` with the reason and deletes the object. On a pass it runs the verify transaction below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `DELETE /[uploadId]`        | CASes `OPEN` or `ASSEMBLED` to `ABORTED`, aborts the R2 upload and deletes the object.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

There is no separate route that lists a host's live upload. The booking recordings route (`GET /api/appointments/[appointmentId]/recordings`) returns, to a host, an `uploads` array with one entry per ended session: the ordinal, the occurrence id, the consent regime, the refusal an open would get now (or null), whether the session already has a recording, and the caller's own live upload id (`loadUploadSlots`).

Opening an upload also reaps an expired live session for that occurrence inline: when the only thing blocking the open is a session past its `expiresAt`, `openRecordingUpload` aborts it (`reapExpiredUpload`) and goes on. Before it reaps an `OPEN` session it settles the upload at R2 (`reconcileExpiredOpenUpload`): an upload R2 still lists is aborted there and listed again, and only then is the object looked up. An object at the declared size moves the row to `ASSEMBLED` and nothing is deleted, so the open answers `UPLOAD_IN_PROGRESS` and the browser drives verify. No object, once R2 no longer holds the upload, means the session is reaped. A refused abort, a listing that still shows parts, any other vendor answer or a timeout is inconclusive: nothing is reaped, the row stays `OPEN` and the open answers `UPLOAD_IN_PROGRESS` rather than delete on doubt. The same call serves the sweep ([Recording transfer background worker](./recording-background-worker.md)). A failed R2 release leaves the row `ABORTED` for the sweep to retry.

The sequence of calls the browser makes is in [Browser multipart upload](../storage/02-browser-multipart-upload.md#the-upload-sequence).

In the interface, `components/recordings/RecordingTimeline.tsx` shows a host "Upload a recording" on an ended session (`components/recordings/RecordingUpload.tsx`). The upload row is backed by the server, so it survives a reload: on mount the timeline reads the booking's `uploads` entry and shows the caller's live upload as `resumable`. If the session already has a recording, a confirmation explains that the upload is added as another part. For a group session a checkbox carries the attestation: "Everyone on this recording was told it was being recorded". For a session the gates refuse, the button is replaced by a one-line reason.

## Gates

The gates are checked when the upload opens and read again on `tx` at verify, under the appointment lock, so a host who loses access or a session that is cancelled in between cannot complete an upload. `uploadGateRefusal` in `lib/stream/recording-upload.ts` answers the first gate the session fails, in this order.

1. **Who may upload** (`FORBIDDEN`). The caller passes the same ownership check as starting a live recording: `getMeetingOwnershipInfo` in `lib/stream/recording-utils.ts`, which accepts the plan owner, the consultant assigned to the session and an accepted co-presenter. Crew cannot.
2. **The plan allows recording** (`RECORDING_NOT_ENABLED`). The plan has `recordingEnabled`.
3. **The session was held** (`SESSION_NOT_HELD`). The occurrence is not deleted, tentative or host-cancelled, its booking is not deleted, its completion status is not `CANCELLED` or `RESCHEDULED`, and its outcome is not `HOST_ABSENT`, `LEARNER_ABSENT` or `NOBODY_JOINED`.
4. **The session has ended** (`SESSION_NOT_ENDED`). Its end time is in the past.
5. **Consent** (`RECORDING_CONSENT_MISSING`, `RECORDING_DECLINED`, `RECORDING_ATTESTATION_REQUIRED`). Described next.
6. **A room, or a decided outcome** (`SESSION_OUTCOME_PENDING`). A session that never opened a meeting room takes an upload only once its outcome is `OFFLINE` or `HELD`. A room created now would change how the outcome sweep classifies an undecided session, and an outcome moves money, so an undecided session is refused until its outcome is set.
7. **No live recording is running** (`RECORDING_IN_PROGRESS`). `Meeting.isRecording` is false, when a `Meeting` exists.
8. **No other upload is live** (`UPLOAD_IN_PROGRESS`, answered 409 with the caller's own upload id when they have one). The partial unique index `multipart_upload_one_live_per_occurrence` backs it.
9. **At most 5 uploaded recordings per session** (`RECORDING_UPLOAD_LIMIT`). The count is of `Recording` rows with `origin = UPLOAD` on the meeting; live recordings do not count toward it.
10. **Retention has not passed** (`RECORDING_RETENTION_PASSED`). `recordingRetentionDeadline` for the session, through `sessionRetentionDeadline`, is still in the future.

### The consent gate

A recording for enrolled learners and a recording that is resold or shown to others are different purposes. A group file may come from any tool and show anyone, so the host attests that everyone on it was told. In a 1:1 session each person's own row is the proof. For a 1:1 session (consultation, subscription or trial) every live learner seat on the booking must have a `GRANTED` `RecordingConsent` for the current notice version on that meeting (`consentRefusal`, the same rule a live start uses), and a `DECLINED` row from a learner refuses the upload. A second host (the plan's owner when an organisation assigned another expert, or the reverse) needs a yes too when `MeetingPresence` shows they took part; while that record is not stored yet, the answer is `SESSION_OUTCOME_PENDING`. The uploader's own yes is the upload. If a 1:1 session has no `Meeting` row, there is no consent row, and the upload is refused with a reason that says who must have allowed recording in the session.

```mermaid
flowchart TD
    S["Host opens an upload for an ended, held session"] --> K{"What kind of session?"}
    K -- "Webinar or class" --> A{"Is attested true?"}
    A -- "Yes" --> G["Gate passes. uploadAttestedAt is stored at verify"]
    A -- "No" --> NA["Refused: the host must attest"]
    K -- "1:1 consultation, subscription or trial" --> M{"Does a Meeting row exist?"}
    M -- "No" --> NM["Refused: the learner must have agreed to recording in the lobby"]
    M -- "Yes" --> D{"Has a learner DECLINED?"}
    D -- "Yes" --> ND["Refused: declined"]
    D -- "No" --> C{"Does every live learner seat hold a GRANTED RecordingConsent?"}
    C -- "Yes" --> H{"Did another host take part without a yes?"}
    H -- "No" --> G2["Gate passes"]
    H -- "Yes" --> NC
    C -- "No, never decided" --> NC["Refused"]
```

Worked example: James Anderson held a 1:1 consultation with Daniel Brown on Mon 23 Nov 2026 at 10:00 IST and the live recording failed. Daniel had pressed "Allow recording" in the lobby, so a `GRANTED` row exists for the meeting. James opens an upload on Tue 24 Nov 2026 at 09:15 IST: the gates pass and the session opens. Had Daniel never decided, or declined, the button would show the reason instead. Had the call never happened on the platform, there would be no `Meeting` row and no consent row, and the upload would be refused.

## The verify transaction

`verifyRecordingUpload` first reads the object (a HEAD, then `probeMp4` over ranged reads, all under one 15-second deadline; a ranged read accepts only a `206` answer of at most the length asked for, so a full-body answer is refused) outside any transaction, then runs one `prisma.$transaction` with every helper taking `tx`.

1. Lock the appointment row (`lockAppointment`).
2. Re-check the gates. If any now refuses, CAS the session `ASSEMBLED` to `ABORTED` and release its R2 storage after the commit.
3. Find or create the `Meeting` for the occurrence (`findOrCreateOccurrenceMeeting` in `lib/meetings/occurrence-meeting.ts`), using the canonical call id for that occurrence (`canonicalCallId`). The helper only finds or creates the row; `createDbMeeting` also checks that the caller is entitled to join the room, which a host adding a recording afterwards is not doing. A `Meeting` created here is born ended (`endedReason` `stream_not_found`, `endedAt` the occurrence's end) and already settled (`attendanceSettledAt` set), so the orphan reconciler, attendance settlement and the outcome sweep do not treat it as a live room.
4. Create the `Recording` with the pre-allocated id: `status AVAILABLE`, `storageType PLATFORM`, `origin UPLOAD`, `storagePath` set to the session key, `recordingUrl` empty, `recordedAt` set to the occurrence start, `durationInMinutes` from the probe, `fileSize`, `resolution`, `codec` `h264`, `uploadedById`, `uploadAttestedAt` for a group session (the time the upload was opened, `MultipartUpload.createdAt`), and `transferredAt` set to now.
5. CAS the session `ASSEMBLED` to `DONE`. If it matches nothing, abort the transaction: erasure or a cancel moved the session to `ABORTED` first.

After the commit, `stageAndSendRecordingReadyNotifications` in `lib/stream/recording-handlers.ts`, the helper the live path already uses, stages the "recording ready" notices. Its per-recipient claims make a repeat silent, so a second verify of a `DONE` session sends nothing new.

Nothing else changes for playback, retention, host delete or erasure. They key on `storagePath` and `storageType`, and `deleteRecordingAssets` already removes every object under `recordings/<id>/`. The `Recording` row carries three columns for this: `origin` (`STREAM` by default, or `UPLOAD`), `uploadedById` and `uploadAttestedAt`.

## Lifecycle

The upload session moves through `OPEN` (24 hours from open) and `ASSEMBLED` (3 days from assembly, the time the sweep has to verify an upload whose browser went away), then either ends or becomes a recording. From that point the recording follows the existing path to `EXPIRED`. The session's `DONE` and the recording's `AVAILABLE` are written in the same transaction.

```mermaid
stateDiagram-v2
    [*] --> OPEN: host opens an upload
    OPEN --> OPEN: parts uploaded, resume after a reload with the same file
    OPEN --> ASSEMBLED: complete, or a status read or an expiry sweep finds R2 already assembled it
    OPEN --> ABORTED: host cancels, 24 h expiry, a status read finds R2 holds nothing, or erasure
    ASSEMBLED --> REJECTED: probe rejects and the object is deleted
    ASSEMBLED --> ABORTED: gates fail at verify, host cancels, 3 days after assembly, or erasure
    ASSEMBLED --> AVAILABLE: verify transaction creates the Recording
    AVAILABLE --> EXPIRED: retention, host delete, or erasure
    REJECTED --> [*]
    ABORTED --> [*]
    EXPIRED --> [*]
```

An uploaded recording is shown like any other part. When a session has several recordings they are ordered by the occurrence's start, then by `recordedAt`, and labelled "Part 1 of 3" (existing numbering in `lib/stream/recording-slots.ts`).

## Sweeps

The sweeps run inside the existing `expire-recordings` job, in `lib/stream/recording-retention.ts` (`sweepRecordingStorage`). No ticker target was added, and the job's registry entry stays always-run, because no database probe can see a bucket. The four arms, their guards and their reporting are described once, in [Storage map and buckets](../storage/01-storage-map-and-buckets.md#the-recordings-sweep): expired upload sessions (an `OPEN` one past 24 hours, settled at R2 first and kept when R2 completed it; an `ASSEMBLED` one more than 3 days past assembly), assembled uploads nobody verified (verified by the sweep as the uploader after 10 minutes), settled upload rows, and one checkpointed page of the recordings bucket that deletes an unnamed object older than 2 days. The page has two guards: it deletes nothing when no row names any key on it, and nothing when more than half of the keys older than two days would go. A page the guards refuse keeps its cursor in the job's checkpoint, and staff see its unowned files on the back-office Recordings page; an administrator deletes the ones they select after the server re-checks each key ([runbook](../storage/03-file-runbooks.md#the-recordings-sweep-reports-a-refused-page)). Every release of storage in these arms is bounded: each R2 call is cut at 15 seconds or at the run's deadline, and no new row starts once the 10-minute run budget is spent. The page gives an orphaned transfer attempt file a durable owner, which was the open item "account for unpublished and superseded attempt objects" in [the background worker's activation gates](./recording-background-worker.md).

**The uploader is told when a sweep closes their upload.** When the expired-upload arm CASes a session to `ABORTED`, or the unverified-upload arm's verify (`verifyRecordingUpload` with `notifyUploader`) CASes it to `REJECTED` (the probe or size refused the file) or to `ABORTED` (a gate refused it on the re-read under the lock, or a room was recording), the same transaction stages one `upload-closed` bell and one `UPLOAD_EXPIRED` or `UPLOAD_REJECTED` email to the session's uploader (`stageRecordingUploadClosedNotice`, `lib/storage/upload-closed-notice.ts`), naming the file, the session and, for a rejection or a refusal, the reason (one sentence per refusal code in `REFUSAL_REASONS`). The CAS matches once, so each session is told once; the open route's inline reap and the browser's own verify tell nobody, because the uploader is on the page. The relays send the rows.

Until the job fleet is resumed at launch ([pausing scheduled jobs before launch](../decisions/2026-11-06-pause-scheduled-jobs-prelaunch.md)), none of the sweeps runs. The happy path does not need them: the interface's resume calls verify.

## Host-pinned batch sharing

A host can say "this batch watches that batch's recordings". It exists so a later batch can follow along with an earlier one before its own sessions have taken place. How a slot resolves among its own recording, the pinned source and automatic catch-up is drawn in [19, source resolution for one slot](./19-recordings-lifecycle-and-access.md#source-resolution-for-one-slot).

- **The setting.** On a class batch (`Class`) or a webinar run (`Webinar`) the host picks "Share recordings from" another batch or run of the same plan (`components/recordings/RecordingSourcePicker.tsx`). Each option reads "Batch that started 3 Oct 2026, 10:00 am" ("Run that started …" for a webinar), in India time, followed by how many sessions it would share. When two options would still read the same, the picker appends each one's live learner count and then its creation order, so two runs of one plan are never confused (the rule is in [Recordings: lifecycle, retention and access](./19-recordings-lifecycle-and-access.md#source-resolution-for-one-slot)). `PATCH /api/bookings/classes/[classId]/recording-source` and `PATCH /api/bookings/webinars/[webinarId]/recording-source`, a sub-route beside the batch routes, take `{ sourceId: string | null }`; `GET` on the same path returns the pin and the options. `setRecordingSource` in `lib/stream/recording-sharing.ts` is the only writer. It takes the plan row lock, and writes with an update whose own `where` carries the caller's plan predicate and the source rule (another live run of the same plan with a session that has started and was not cancelled or moved), then requires one changed row. The caller must be the plan owner, or `ADMIN` or `STAFF`; an accepted co-host cannot set it. A refusal is `SHARE_SOURCE_SELF`, `SHARE_SOURCE_OTHER_PLAN` or `SHARE_SOURCE_NOT_STARTED`. The CHECKs `class_shared_recordings_not_self` and `webinar_shared_recordings_not_self` back the self rule.
- **The view.** `buildRecordingView` in `lib/stream/recording-slots.ts` has a slot source called `shared`. For each of the viewer's sessions it offers the pinned run's recordings at the same ordinal whenever the viewer's own session has nothing playable, including before that session has taken place. The label in the timeline is "From the batch that started 3 Oct". Only a recording that is `AVAILABLE` on `PLATFORM` storage is shared, uploads included, and only the directly pinned run is read: its own pin is never followed.
- **Late joiners.** The rules are the ones that apply to catch-up: a slot before a late joiner's floor stays "Before you joined" unless the plan sets `lateJoinersGetPastRecordings`.
- **The access rule.** `viewerPlaybackAccess` admits exactly the recordings a `shared` slot resolves to, for a viewer with a live seat on the pinning batch. The seat is checked on every request.
- **Retention.** Sharing never extends the source recording's retention. When the source expires, the slot falls back to the viewer's own states.
- **Order of sources.** The viewer's own recording comes first, then the pinned source, then automatic catch-up.

Worked example: Hannah Anderson runs the class "Intermediate Class" in two batches. Batch B1 started Sat 3 Oct 2026 and held session 3 on Sat 17 Oct 2026 at 10:00 IST; it is recorded. Batch B2 holds session 3 on Sat 24 Oct 2026 at 10:00 IST. Hannah pins B1 as the source for B2. On Mon 19 Oct 2026 Charlotte Brown, who has a live seat on B2, opens her timeline. Her session 3 has not taken place and has nothing playable, so the slot shows B1's recording with the label "From the batch that started 3 Oct". On Sat 24 Oct 2026 B2 holds its own session 3 and records it. From then on Charlotte's own recording is the first source and the pinned one is no longer offered for that slot. If B1's recording passes its retention date, the slot goes back to Charlotte's own states, and if her seat on B2 is refunded, the playback route refuses her at once.

## Edge cases

| Case                                                       | Enforcer                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The session already has, or later gets, a live recording   | The upload is another part, ordered by start then `recordedAt` (the existing part numbering). The interface warns first.                                                                                                                                                       |
| An upload is started while a live recording is running     | Refused on `Meeting.isRecording`.                                                                                                                                                                                                                                              |
| No `Meeting` row                                           | An upload is accepted only when the outcome is `OFFLINE` or `HELD`; the verify transaction then creates a `Meeting` that is born ended and settled, so the orphan reconciler (`lib/meetings/reconcile-orphaned-sessions.ts`) and attendance settlement have nothing to act on. |
| A 1:1 learner declined or never decided                    | Open and verify both require a `GRANTED` row from every learner seat and no `DECLINED` row.                                                                                                                                                                                    |
| Group consent                                              | The host's attestation is stored in `uploadAttestedAt`, and the plan must have `recordingEnabled`.                                                                                                                                                                             |
| A different file is chosen to resume                       | The presign route answers `UPLOAD_FILE_MISMATCH` and the browser refuses first; the row stays resumable, not failed, and the same bytes under another name resume.                                                                                                             |
| Erasure of the uploader mid-upload                         | `scrubUser` CASes the user's sessions to `ABORTED` in its transaction, so the verify CAS matches nothing and the transaction rolls back the Recording. After the commit the upload is aborted and the object deleted.                                                          |
| The host loses access between open and verify              | The gates are re-read on `tx` at verify.                                                                                                                                                                                                                                       |
| The link expires during playback                           | The player refetches on error and restores the position (`components/media/MediaPlayer.tsx`, used by `RecordingPlayerModal`).                                                                                                                                                  |
| An object is orphaned after a crash                        | The recordings-bucket orphan page.                                                                                                                                                                                                                                             |
| The job fleet is paused                                    | The happy path needs no job; the interface's resume calls verify.                                                                                                                                                                                                              |
| Two verifies race (the browser and the sweep)              | The pre-allocated recording id is a primary key, so the second create fails; the sweep treats the unique violation as "already done".                                                                                                                                          |
| The pinned source's recording expires or is deleted        | The slot falls back to the viewer's own states. Sharing never extends retention.                                                                                                                                                                                               |
| A host pins a batch of another plan                        | The update's own `where`, which carries the source rule, under the plan row lock; the not-self CHECK for a self-pin.                                                                                                                                                           |
| The pinning batch's viewer has a seat released or refunded | `viewerPlaybackAccess` requires a live seat on every request.                                                                                                                                                                                                                  |

The cases about the upload mechanism itself (two hosts, abandoned uploads, a replayed complete, a lying client, a wrong codec, function limits, CORS) are in [Browser multipart upload](../storage/02-browser-multipart-upload.md#edge-cases-that-concern-the-upload-itself).

## What this page does not decide

- Whether a recording may play from Stream's own link before it is copied to R2. `getBestRecordingUrl` in `lib/stream/recording-storage.ts` returns Stream's signed `recordingUrl` while a row is `READY` or `TRANSFERRING`, so the older claim that clients never receive a raw storage URL is wrong. The decision is open and is listed in [the files and media decision](../decisions/2026-11-29-files-and-media.md); an uploaded recording is `AVAILABLE` from the start and never takes that path.
- Whether a recording may be resold. Replays are share-only; the per-recording sale code is deleted, and the invariants a later webinar listing must keep are in the deprecated entry of [19](./19-recordings-lifecycle-and-access.md).

## Where in code

- `lib/stream/recording-upload.ts`: `uploadGateRefusal`, `openRecordingUpload`, `verifyRecordingUpload`, `loadUploadSlots`. `lib/stream/recording-upload-contract.ts` and `recording-upload-route.ts`: the body schemas and the caller check.
- `lib/stream/recording-slots.ts`: `viewerPlaybackAccess`, `crossRunPlaybackAccess`, `sharedOrdinals`, `pickSharedSources`, `buildRecordingView`. `lib/stream/recording-sharing.ts` and `recording-sharing-contract.ts`: the pin.
- `lib/stream/recording-retention.ts`: `recordingRetentionDeadline`, `sessionRetentionDeadline`, `expireRecordings`, `sweepRecordingStorage`.
- `lib/stream/recording-utils.ts`: `getMeetingOwnershipInfo`. `lib/stream/recording-consent.ts`: `consentRegimeFor`, `consentRefusal`.
- `lib/stream/recording-storage.ts`: `deleteRecordingAssets`, `playbackUrlTtlSeconds`. `lib/meetings/occurrence-meeting.ts`: `findOrCreateOccurrenceMeeting`.
- `lib/storage/multipart-upload.ts`, `multipart-client.ts`, `mp4-probe.ts` and `r2-client.ts`: the upload mechanism.

## Deprecated & Superseded Approaches

- **A per-recording sale as the way to reach a recording.** A buyer could reach a replay through a `RecordingPurchase`, and `viewerPlaybackAccess` had an arm for it. Replays are share-only, so the purchase arm, the publish and preview routes and the sold-recording exemption in retention are deleted. Do not extend them. The listing, preview and purchase columns and the `RecordingPurchase` model are dropped from the schema.
- **Treating "the host was in the call" as consent to upload.** A live recording is gated by the lobby consent. An upload is gated again, because it happens later and by a different request: a 1:1 needs every learner's `GRANTED` row, a group needs the host's attestation.
- **Reusing `createDbMeeting` for a late upload.** It checks entitlement to the room. The upload path uses a helper extracted from it that only finds or creates the `Meeting` row, born ended and settled.
- **A find-or-create `Meeting` that a sweep could act on.** A plain find-or-create would be classified by the outcome sweep and could move money; the outcome gate and the born-settled room replace it.
