---
title: Uploaded recordings
type: explanation
audience: engineers who change the host's recording upload
status: live
last-reviewed: 2026-12-24
---

# Uploaded recordings

How does a host add a file to a finished session? A session held off the platform, or whose live recording failed, can still have a recording: the host uploads an MP4 from the browser. It becomes another part of the session, a `Recording` on the same `Meeting` with `origin = UPLOAD`, and from then on it is played, kept, deleted and erased like any other. The part mechanism, the file check and resuming are in [browser multipart upload](../../storage/02-browser-multipart-upload.md).

## The host upload

The routes are under `/api/stream/recordings/uploads`. Each needs a signed-in user with an expert profile, and a route that names an upload finds it by id and uploader together, so another host's id reads as `404`.

| Call                        | What it does                                                                                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /`                    | Runs the gates, creates the R2 upload and an `OPEN` session with its recording id already chosen (`201`)                                                                     |
| `POST /[uploadId]/parts`    | Signs up to 20 part URLs, each valid for one hour, for the opening file only (`409 UPLOAD_FILE_MISMATCH`). `UPLOAD_CLOSED` unless `OPEN`, `UPLOAD_EXPIRED` after `expiresAt` |
| `GET /[uploadId]`           | Returns the status and the parts R2 holds, so the browser can resume, and settles an upload R2 lost                                                                          |
| `POST /[uploadId]/complete` | Checks every part is present at its exact length, assembles the file, moves the session to `ASSEMBLED`                                                                       |
| `POST /[uploadId]/verify`   | Checks the file, runs the gates again and creates the recording                                                                                                              |
| `DELETE /[uploadId]`        | Cancels: the session becomes `ABORTED` and the upload and object are discarded                                                                                               |

A file is at most 2 GiB, and must be an MP4 with H.264 video and AAC audio, or no audio. On the details page, an ended session shows "Upload a recording", or one line saying why it cannot. The upload row is backed by the server, so it survives a reload. If the session already has a recording, a confirmation says that the file is added as another part.

## The gates

`uploadGateRefusal` (`lib/stream/recording-upload.ts`) runs when the upload opens and again inside the verify transaction, so a host who loses access, or a session cancelled in between, cannot complete one. The first gate that fails answers.

```mermaid
flowchart TD
  accTitle: Gates of a recording upload
  accDescr: The caller must host the session, the plan must record, the session must have been held and ended, consent or attestation must be in place, the room or outcome must be settled, and no other recording work, limit or retention rule may block.
  A["Open an upload"] --> B{"Host of the session, and the plan records?"}
  B -- no --> B1["FORBIDDEN or RECORDING_NOT_ENABLED"]
  B -- yes --> C{"Session held and ended?"}
  C -- no --> C1["SESSION_NOT_HELD or SESSION_NOT_ENDED"]
  C -- yes --> D{"1:1?"}
  D -- "no, group" --> E{"Host attests?"}
  E -- no --> E1["RECORDING_ATTESTATION_REQUIRED"]
  D -- yes --> F{"Every needed person said yes?"}
  F -- no --> F1["CONSENT_MISSING, DECLINED or OUTCOME_PENDING"]
  E -- yes --> G{"Room, or outcome OFFLINE or HELD?"}
  F -- yes --> G
  G -- no --> G1["SESSION_OUTCOME_PENDING"]
  G -- yes --> H{"Free to add one?"}
  H -- no --> H1["In progress, limit or retention"]
  H -- yes --> OK["Upload opens"]
```

| Gate                 | Rule                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Who                  | The plan owner, the session's assigned expert or an accepted co-presenter. Speaking crew cannot                                               |
| Held                 | Not deleted, tentative or host-cancelled, not `CANCELLED` or `RESCHEDULED`, and no `HOST_ABSENT`, `LEARNER_ABSENT` or `NOBODY_JOINED` outcome |
| Live recording       | `Meeting.isRecording` is false (`RECORDING_IN_PROGRESS`)                                                                                      |
| One upload at a time | `409 UPLOAD_IN_PROGRESS`, with the caller's own upload id. Backed by the partial unique index `multipart_upload_one_live_per_occurrence`      |
| Limit                | 5 uploaded recordings a session; one that was removed frees its place (`RECORDING_UPLOAD_LIMIT`)                                              |
| Retention            | The session's [deadline](02-storage-and-retention.md#retention) has not passed (`RECORDING_RETENTION_PASSED`)                                 |

### Consent for an upload

| Session          | What is needed                                                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webinar or class | The host ticks "Everyone on this recording was told it was being recorded". `uploadAttestedAt` stores when                                                 |
| 1:1              | A current yes from every live learner seat on that meeting, and no learner's no. A second host needs one too if the stored attendance shows they took part |

Uploading is the uploader's own yes. Until attendance is stored, a second host's missing yes answers `SESSION_OUTCOME_PENDING`. A 1:1 with no meeting has no consent row, so it is refused.

A group file may come from any tool and show anyone, so the host vouches for it. In a 1:1 each person's own answer is the proof ([consent](01-consent-and-control.md)). Having been in the call is not consent: the upload happens later, by another request.

**Example.** James Anderson held a consultation with Daniel Brown on Monday 23 November 2026 at 10:00 IST, and the live recording failed. Daniel had chosen "Allow recording" in the lobby. On Tuesday at 09:15 IST James opens an upload and the gates pass. Had Daniel declined or not answered, the button would show the reason instead.

### Why an upload never leaves a room for the sweeps to act on

**Enforced by** `findOrCreateOccurrenceMeetingTx` and the roomless-outcome gate.

A session that never opened a room takes an upload only once its outcome is `OFFLINE` or `HELD`. A room created for an undecided session would change how the outcome sweep classifies it, and an outcome moves money. The room created for an upload is born ended and already settled, so the orphan reconciler, attendance settlement and the outcome sweep never treat it as live. Creating it through the join path was rejected, because that path checks the caller's right to enter the room.

## Verify

`POST /[uploadId]/verify` reads the file's size and header first, outside any transaction, within 15 seconds. A wrong size or a failed check rejects the session and deletes the object; a read that fails leaves the session `ASSEMBLED` and answers `503`. A file that passes goes into one transaction:

1. Lock the appointment row, and stop if a concurrent verify already finished.
2. Run the gates again. A refusal aborts the session and releases its storage.
3. Find or create the meeting.
4. Create the `AVAILABLE`, `PLATFORM` recording, dated at the session's start, with the duration read from the file.
5. Move the session `ASSEMBLED` to `DONE` by compare-and-set. If it moved meanwhile, such as by an erasure, everything rolls back.

After the commit the ready notices go out through the live path's claims, so a repeated verify sends nothing new.

## The upload session

```mermaid
stateDiagram-v2
  accTitle: States of a recording upload session
  accDescr: An open session becomes assembled when its parts are joined, then done when verified. It can be rejected by the file check or aborted by cancel, expiry, refusal or erasure.
  [*] --> OPEN: gates pass
  OPEN --> ASSEMBLED: complete
  OPEN --> ABORTED: cancel, 24 hours, erasure
  ASSEMBLED --> DONE: verify creates the recording
  ASSEMBLED --> REJECTED: file check fails
  ASSEMBLED --> ABORTED: cancel, refusal, 3 days, erasure
  DONE --> [*]
  REJECTED --> [*]
  ABORTED --> [*]
```

A browser that goes away after assembling is covered by the `expire-recordings` sweep, which after 10 minutes runs the verify as the uploader ([the recordings sweep](../../storage/01-storage-map-and-buckets.md#the-recordings-sweep)). When a sweep closes a session, by expiry, rejection or refusal, the uploader gets one bell and one email naming the file and the reason. A verify the host runs, and the cleanup an open does on the way, tell nobody, because the host is on the page.

Opening an upload also clears an expired session that is the only thing in the way. An `OPEN` one is first settled at R2: it is kept if R2 in fact completed it, or could not say, and the open then answers `UPLOAD_IN_PROGRESS`.

## Edge cases

| Case                                                     | What happens                                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| The session already has, or later gets, a live recording | The upload is another part, ordered by the session's start and then `recordedAt`                |
| A different file is chosen to resume                     | The browser refuses it, and so does the parts route. The same bytes under another name resume   |
| The host loses access between open and verify            | The gates are read again inside the transaction                                                 |
| Erasure of the uploader mid-upload                       | Their sessions are aborted in the erasure transaction, so the verify rolls back; objects follow |
| The browser and the sweep verify at once                 | The recording id is chosen in advance, so the second create fails and counts as done            |
| An object is left behind by a crash                      | The sweep's bucket page deletes it                                                              |
| The job fleet is paused                                  | The normal path needs no job, because the page's resume calls verify                            |

## Where in code

- `lib/stream/recording-upload.ts`: `uploadGateRefusal`, `openRecordingUpload`, `verifyRecordingUpload`, `loadUploadSlots`.
- `lib/stream/recording-upload-contract.ts`, `recording-upload-route.ts`, `app/api/stream/recordings/uploads/`.
- `lib/storage/multipart-upload.ts`, `multipart-contract.ts`, `mp4-probe.ts`, `upload-closed-notice.ts`, `lib/meetings/occurrence-meeting.ts`.
- `components/recordings/RecordingUpload.tsx`.

## Deprecated & Superseded Approaches

- A per-recording purchase as a way to reach a recording.
- Treating the host's presence in the call as consent to upload.
- Reusing `createDbMeeting` for a late upload, or a plain find-or-create that a sweep could classify and move money on.
