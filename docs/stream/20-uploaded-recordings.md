---
title: Uploaded Recordings and Host-Pinned Batch Sharing
type: reference
audience: sde2
status: planned
last-reviewed: 2026-11-29
---

# 20. Uploaded Recordings and Host-Pinned Batch Sharing

> How a host adds a recording to a finished session by uploading an MP4 from the browser, the gates that decide whether the upload may happen, the transaction that turns the file into a `Recording`, the sweeps that clean up after it, and how a host can pin one batch's recordings as the source for another batch. Everything on this page is **(planned)** unless a sentence says it is how `dev` works today. The generic upload mechanism is in [Browser multipart upload](../storage/02-browser-multipart-upload.md). The live recording lifecycle, retention and the existing access rules are in [19. Recordings: Lifecycle, Retention and Access](./19-recordings-lifecycle-and-access.md). The decision is in [Files and media](../decisions/2026-11-29-files-and-media.md).

## What exists today

Read from code on `dev` on 2026-11-29.

- A host starts and stops a recording by hand inside the call (`app/api/stream/recordings/start` and `stop`). Stream's webhooks then create a `Recording` row as `READY`, and `transfer-recordings` copies the file to R2 and sets `AVAILABLE` on `PLATFORM` storage.
- `Recording.meetingId` is required. A `Meeting` row is created lazily on the first room visit (`createDbMeeting` in `actions/stream/meetings/meeting.action.ts`), so a session held off the platform has none.
- Consent: a 1:1 session uses an opt-out regime (a learner may decline in the lobby) and a group session uses an acknowledgement (`consentRegimeFor` in `lib/stream/recording-consent.ts`). A decision is a `RecordingConsent` row, one per person per meeting, with the value `GRANTED` or `DECLINED`.
- Retention: 90 days for 1:1 sessions and trials, 90 days after the end of a subscription, and 365 days for webinars and classes (`RECORDING_RETENTION_SCHEDULE` in `lib/stream/recording-retention-schedule.ts`). An organisation can only shorten these (`recordingRetentionDeadline` in `lib/stream/recording-retention.ts`).
- Access: `viewerPlaybackAccess` and `catchUpPlaybackAccess` in `lib/stream/recording-slots.ts`. A class always offers automatic catch-up from another batch (`sharesAcrossRuns`); a webinar does so only when `shareRecordingsWithAllAttendees` is on. The rule is: same plan, same `AppointmentOccurrence.ordinal`, and only when the viewer's own session has ended with nothing playable.
- Nothing in the app lets a host add a recording after the fact. A session that was not recorded live, or whose live recording failed, stays without one.

Vocabulary: a _session_ here is one `AppointmentOccurrence`. A _batch_ is one `Class`; a _run_ is one `Webinar`. The _ordinal_ is the session's position in the plan (session 3). A _probe_ is the read of the file's headers described in the multipart page. A _CAS_ ("compare and swap") is an update that names the status it expects and requires exactly one row to change.

## The host upload

**(planned)** The routes live under `app/api/stream/recordings/uploads/`. `[id]` is the id of the upload session (`MultipartUpload`).

| Route                 | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /`              | Authorises and applies the gates, calls `createR2MultipartUpload`, and inserts an `OPEN` session with a pre-allocated `recordingId` and the key `recordings/<recordingId>/upload-<sessionId>.mp4`. `expiresAt` is 24 hours from now. The body is `{ occurrenceId, originalName, sizeBytes, contentFingerprint, attested }`, where the fingerprint is the browser's whole-file fingerprint described in [Browser multipart upload](../storage/02-browser-multipart-upload.md#the-browser-client). |
| `POST /[id]/parts`    | Presigns up to 20 part URLs, each valid for 1 hour, for the requested part numbers. Refuses after `expiresAt`, when the session is not `OPEN`, or when the request's fingerprint differs from the session's (`UPLOAD_FILE_MISMATCH`).                                                                                                                                                                                                                                                            |
| `GET /[id]`           | Returns the session status. Only an `OPEN` session lists the uploaded part numbers from `listR2MultipartParts` (`describeUpload`), so the browser can resume; any other status is answered with no part list, because R2 no longer holds the upload id once it has been completed.                                                                                                                                                                                                               |
| `POST /[id]/complete` | Lists the parts. The sizes must sum to `sizeBytes` and every non-final part must equal `partSizeBytes`. Calls `completeR2MultipartUpload`, then CASes `OPEN` to `ASSEMBLED`. If R2 answers `NoSuchUpload` to the part listing or to the complete call (`completeUpload`), it does a HEAD and goes on when the object is there with the right size (a replayed complete whose first answer was lost).                                                                                             |
| `POST /[id]/verify`   | HEAD plus `probeMp4` over `getR2ObjectRange`. On a reject it CASes `ASSEMBLED` to `REJECTED` with the reason and deletes the object. On a pass it runs the verify transaction below.                                                                                                                                                                                                                                                                                                             |
| `DELETE /[id]`        | CASes `OPEN` or `ASSEMBLED` to `ABORTED`, aborts the R2 upload and deletes the object.                                                                                                                                                                                                                                                                                                                                                                                                           |

The sequence of calls the browser makes is in [Browser multipart upload](../storage/02-browser-multipart-upload.md#the-upload-sequence).

In the interface, `components/recordings/RecordingTimeline.tsx` shows a host "Upload a recording" on an ended session. The upload row is backed by the server, so it survives a reload: on mount the timeline asks for the session's live upload and shows it as `resumable`. If the session already has a recording, a confirmation explains that the upload is added as another part. For a group session a checkbox carries the attestation: "Everyone on this recording was told it was being recorded". For a 1:1 session without consent the button is replaced by a one-line reason.

## Gates

**(planned)** The gates are checked when the upload opens and read again on `tx` at verify, under the appointment lock, so a host who loses access or a session that is cancelled in between cannot complete an upload.

1. **Who may upload.** The caller passes the same ownership check as starting a live recording: `getMeetingOwnershipInfo` in `lib/stream/recording-utils.ts`, which accepts the plan owner, the consultant assigned to the session and an accepted co-presenter. Crew cannot (`isAppointmentOwner` counts presenter roles only).
2. **The plan allows recording.** The plan has `recordingEnabled`.
3. **The session has ended.** The occurrence's end time is in the past and the occurrence is not deleted or cancelled.
4. **No live recording is running.** `Meeting.isRecording` is false, when a `Meeting` exists.
5. **Retention has not passed.** `recordingRetentionDeadline` for the session is still in the future.
6. **At most 5 uploaded recordings per session.** The count is of `Recording` rows with `origin = UPLOAD` on the meeting, plus the live sessions.
7. **Consent.** A 1:1 session (consultation, subscription or trial) needs a `GRANTED` `RecordingConsent` for the learner on that meeting. A webinar or class needs `attested: true` in the request. Both are described next.

### The consent gate

A recording for enrolled learners and a recording that is resold or shown to others are different purposes. Group sessions already tell attendees they will be recorded (the acknowledgement regime), so the host attests that this was done. A 1:1 session has a real opt-out, so the learner's own row is the proof. If a 1:1 session has no `Meeting` row, there is no consent row, and the upload is refused with a reason that says the learner must have agreed to recording in the session lobby.

```mermaid
flowchart TD
    S["Host opens an upload for an ended session"] --> K{"What kind of session?"}
    K -- "Webinar or class" --> A{"Is attested true?"}
    A -- "Yes" --> G["Gate passes. uploadAttestedAt is stored at verify"]
    A -- "No" --> NA["Refused: the host must attest"]
    K -- "1:1 consultation, subscription or trial" --> M{"Does a Meeting row exist?"}
    M -- "No" --> NM["Refused: the learner must have agreed to recording in the lobby"]
    M -- "Yes" --> C{"Is the learner's RecordingConsent GRANTED?"}
    C -- "Yes" --> G2["Gate passes"]
    C -- "No, declined or never decided" --> NC["Refused"]
```

Worked example: James Anderson held a 1:1 consultation with Daniel Brown on Mon 23 Nov 2026 at 10:00 IST and the live recording failed. Daniel had pressed "I agree" in the lobby, so a `GRANTED` row exists for the meeting. James opens an upload on Tue 24 Nov 2026 at 09:15 IST: gates 1 to 7 pass and the session opens. Had Daniel never decided, or declined, the button would show the reason instead. Had the call never happened on the platform, there would be no `Meeting` row and no consent row, and the upload would be refused.

## The verify transaction

**(planned)** One `prisma.$transaction`, every helper taking `tx`, and no R2 call inside it (the R2 probe runs before it opens).

1. Lock the appointment row.
2. Re-check the gates.
3. Find or create the `Meeting` for the occurrence through a helper extracted from `createDbMeeting`, using the canonical call id for that occurrence. The extraction is needed because `createDbMeeting` also checks that the caller is entitled to join the room, which a host adding a recording afterwards is not doing.
4. Create the `Recording` with the pre-allocated id: `status AVAILABLE`, `storageType PLATFORM`, `origin UPLOAD`, `storagePath` set to the session key, `recordingUrl` empty, `recordedAt` set to the occurrence start, `durationInMinutes` from the probe, `fileSize`, `resolution`, `codec`, `uploadedById`, `uploadAttestedAt` for groups, and `transferredAt` set to now.
5. CAS the session `ASSEMBLED` to `DONE`. If it matches nothing, abort the transaction: erasure or a cancel moved the session to `ABORTED` first.

After the commit, stage the "recording ready" notifications through `stageAndSendRecordingReadyNotifications` in `lib/stream/recording-handlers.ts`, the helper the live path already uses.

Nothing else changes for playback, retention, host delete or erasure. They key on `storagePath` and `storageType`, and `deleteRecordingAssets` already removes every object under `recordings/<id>/`. The `Recording` row needs three new columns for this work: `origin` (`STREAM` by default, or `UPLOAD`), `uploadedById` and `uploadAttestedAt`.

## Lifecycle

**(planned)** The upload session moves through `OPEN`, `ASSEMBLED` and then either ends or becomes a recording. From that point the recording follows the existing path to `EXPIRED`. The session's `DONE` and the recording's `AVAILABLE` are written in the same transaction.

```mermaid
stateDiagram-v2
    [*] --> OPEN: host opens an upload
    OPEN --> OPEN: parts uploaded, resume after a reload
    OPEN --> ASSEMBLED: complete
    OPEN --> ABORTED: host cancels, 24 h expiry, or erasure
    ASSEMBLED --> REJECTED: probe rejects and the object is deleted
    ASSEMBLED --> ABORTED: gates fail at verify, or erasure
    ASSEMBLED --> AVAILABLE: verify transaction creates the Recording
    AVAILABLE --> EXPIRED: retention, host delete, or erasure
    REJECTED --> [*]
    ABORTED --> [*]
    EXPIRED --> [*]
```

An uploaded recording is shown like any other part. When a session has several recordings they are ordered by the occurrence's start, then by `recordedAt`, and labelled "Part 1 of 3" (existing numbering in `lib/stream/recording-slots.ts`).

## Sweeps

**(planned)** Both sweeps run inside the existing `expire-recordings` job, in `lib/stream/recording-retention.ts`. No ticker target is added. Each run reports at most one Sentry event.

1. **Upload sessions.** A session that is `OPEN` or `ASSEMBLED` and past `expiresAt` is CASed to `ABORTED`, then its R2 upload is aborted and its object deleted. A session that is `ASSEMBLED`, not yet expired and older than 10 minutes gets the same verify the route runs, so a browser that closed after complete still produces its recording. Rows in `DONE`, `REJECTED` or `ABORTED` older than a day are deleted.
2. **Recordings-bucket orphan page.** Modelled on `deleteOrphanPage` in `lib/digital-products/storage-sweep.ts`: one page per run, resumed from a checkpoint (`readJobCheckpoint`). It deletes an object under `recordings/` that is older than 2 days and that no `Recording.storagePath` names, no `OPEN` or `ASSEMBLED` `MultipartUpload.storageKey` names, and no `TRANSFERRING` recording's current attempt key names. This gives an orphaned transfer attempt file a durable owner, which is the open item "account for unpublished and superseded attempt objects" in [the background worker's activation gates](./recording-background-worker.md).

Until the job fleet is resumed at launch ([pausing scheduled jobs before launch](../decisions/2026-11-06-pause-scheduled-jobs-prelaunch.md)), neither sweep runs. The happy path does not need them: the interface's resume calls verify.

## Host-pinned batch sharing

**(planned)** A host can say "this batch watches that batch's recordings". It exists so a later batch can follow along with an earlier one before its own sessions have taken place.

- **The setting.** On a class batch (`Class`) or a webinar run (`Webinar`) the host picks "Share recordings from" another batch or run of the same plan. A `PATCH` on the existing batch or run management route, or a small new route, checks under the plan row lock that both belong to the same plan and that the caller manages the plan, then writes `sharedRecordingsFromId`. A database CHECK (`class_shared_recordings_not_self`, `webinar_shared_recordings_not_self`) refuses a batch that points at itself.
- **The view.** `buildRecordingView` in `lib/stream/recording-slots.ts` gains a slot source called `shared`. For each of the viewer's sessions it offers the pinned batch's recordings at the same ordinal whenever the viewer's own session has nothing playable, including before that session has taken place. The label in the timeline is "From the batch that started 3 Oct".
- **The access rule.** `viewerPlaybackAccess` admits exactly the recordings a `shared` slot resolves to, for a viewer with a live seat on the pinning batch. The seat is checked on every request.
- **Retention.** Sharing never extends the source recording's retention. When the source expires, the slot falls back to the viewer's own states.
- **Order of sources.** The viewer's own recording comes first, then the pinned source, then automatic catch-up.

```mermaid
flowchart TD
    V["Viewer's slot for session N"] --> O{"Does the viewer's own session have a playable recording?"}
    O -- "Yes" --> OWN["Source is own: the viewer's own recording plays"]
    O -- "No" --> P{"Does the viewer's batch pin a source, with a playable recording at session N, and does the viewer hold a live seat on the pinning batch?"}
    P -- "Yes" --> SH["Source is shared: From the batch that started 3 Oct"]
    P -- "No" --> C{"Does automatic catch-up apply: the plan shares across runs, the own session has ended with nothing playable, and another batch has a recording?"}
    C -- "Yes" --> CU["Source is catch_up: the existing rule"]
    C -- "No" --> ST["The viewer's own state: upcoming, processing, not_recorded, declined, removed, expired, before_you_joined or cancelled"]
```

Worked example: Hannah Anderson runs the class "Intermediate Class" in two batches. Batch B1 started Sat 3 Oct 2026 and held session 3 on Sat 17 Oct 2026 at 10:00 IST; it is recorded. Batch B2 holds session 3 on Sat 24 Oct 2026 at 10:00 IST. Hannah pins B1 as the source for B2. On Mon 19 Oct 2026 Charlotte Brown, who has a live seat on B2, opens her timeline. Her session 3 has not taken place and has nothing playable, so the slot shows B1's recording with the label "From the batch that started 3 Oct". On Sat 24 Oct 2026 B2 holds its own session 3 and records it. From then on Charlotte's own recording is the first source and the pinned one is no longer offered for that slot. If B1's recording passes its retention date, the slot goes back to Charlotte's own states, and if her seat on B2 is refunded, the playback route refuses her at once.

## Edge cases

| Case                                                       | Enforcer                                                                                                                                                                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The session already has, or later gets, a live recording   | The upload is another part, ordered by start then `recordedAt` (the existing part numbering). The interface warns first.                                                                                                                        |
| An upload is started while a live recording is running     | Refused on `Meeting.isRecording`.                                                                                                                                                                                                               |
| No `Meeting` row                                           | The verify transaction finds or creates it on `tx`. A late-created `Meeting` with no Stream call must not be picked up by `lib/meetings/reconcile-orphaned-sessions.ts` or by attendance settlement; tests must prove it.                       |
| A 1:1 learner declined or never decided                    | Open and verify both require a `GRANTED` row.                                                                                                                                                                                                   |
| Group consent                                              | The host's attestation is stored in `uploadAttestedAt`, and the plan must have `recordingEnabled`.                                                                                                                                              |
| Erasure of the uploader mid-upload                         | `scrubUser` CASes the user's sessions to `ABORTED` in its transaction, so the verify CAS matches nothing. After the commit the upload is aborted and the object deleted.                                                                        |
| The host loses access between open and verify              | The gates are re-read on `tx` at verify.                                                                                                                                                                                                        |
| The link expires during playback                           | The player refetches on error and restores the position (`savedTimeRef` in `components/recordings/RecordingPlayerModal.tsx`). The refresh logic moves into a new `MediaPlayer` component under `components/` when the product video work lands. |
| An object is orphaned after a crash                        | The recordings-bucket orphan page.                                                                                                                                                                                                              |
| The job fleet is paused                                    | The happy path needs no job; the interface's resume calls verify.                                                                                                                                                                               |
| The pinned source's recording expires or is deleted        | The slot falls back to the viewer's own states. Sharing never extends retention.                                                                                                                                                                |
| A host pins a batch of another plan                        | The route check under the plan row lock, and the not-self CHECK for a self-pin.                                                                                                                                                                 |
| The pinning batch's viewer has a seat released or refunded | `viewerPlaybackAccess` requires a live seat on every request.                                                                                                                                                                                   |

The cases about the upload mechanism itself (two hosts, abandoned uploads, a replayed complete, a lying client, a wrong codec, function limits, CORS) are in [Browser multipart upload](../storage/02-browser-multipart-upload.md#edge-cases-that-concern-the-upload-itself).

## What this page does not decide

- Whether a recording may play from Stream's own link before it is copied to R2. `getBestRecordingUrl` in `lib/stream/recording-storage.ts` returns Stream's signed `recordingUrl` while a row is `READY` or `TRANSFERRING`, so the older claim that clients never receive a raw storage URL is wrong today. The decision is open and is listed in [the files and media decision](../decisions/2026-11-29-files-and-media.md); an uploaded recording is `AVAILABLE` from the start and never takes that path.
- Whether a recording that is resold may be listed. Replays are share-only; the per-recording sale code is deleted by a later money pull request, and `recordings-marketplace.md` then shrinks to a deprecated entry here.

## Where in code

- `lib/stream/recording-slots.ts`: `viewerPlaybackAccess`, `catchUpPlaybackAccess`, `buildRecordingView`.
- `lib/stream/recording-retention.ts`: `recordingRetentionDeadline`, `expireRecordings`.
- `lib/stream/recording-utils.ts`: `getMeetingOwnershipInfo`, `isAppointmentOwner`.
- `lib/stream/recording-consent.ts`: `consentRegimeFor`, `recordRecordingConsent`, `getRecordingBlock`.
- `lib/stream/recording-storage.ts`: `deleteRecordingAssets`, `playbackUrlTtlSeconds`.
- `lib/storage/r2-client.ts`, plus the planned `multipart-upload` and `mp4-probe` modules beside it in `lib/storage/`.

## Deprecated & Superseded Approaches

- **A per-recording sale as the way to reach a recording.** A buyer can reach a replay through a `RecordingPurchase`, and `viewerPlaybackAccess` has an arm for it today. Replays become share-only, so the purchase arm, the publish and preview routes and the sold-recording exemption in retention are deleted by a later pull request. Do not extend them. The five invariants of the marketplace page stay as requirements for a later webinar listing.
- **Treating "the host was in the call" as consent to upload.** A live recording is gated by the lobby consent. An upload is gated again, because it happens later and by a different request: a 1:1 needs the learner's `GRANTED` row, a group needs the host's attestation.
- **Reusing `createDbMeeting` for a late upload.** It checks entitlement to the room. The upload path uses a helper extracted from it that only finds or creates the `Meeting` row.
