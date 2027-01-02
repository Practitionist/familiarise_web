---
title: Recording storage and retention
type: explanation
audience: engineers who change how a recording file is stored, kept or deleted
status: live
last-reviewed: 2026-12-24
---

# Recording storage and retention

Where does a recording file live, how long is it kept, and how is it deleted? Stream records the call and keeps its own copy for 14 days. A job copies the file into our private Cloudflare R2 bucket, which is the only long-term store. Every recording has a deadline once its booking is over. Who may play one is in [who may watch](03-who-may-watch.md).

## The recording row

A `Recording` row hangs off a `Meeting`, which belongs to one session. A call can produce several rows, for example after a restarted recording or a split at two hours, and a host may record a session nobody booked. Starting and stopping write only the `Meeting` flags, so the first row appears with Stream's ready or failed event.

```mermaid
stateDiagram-v2
  accTitle: States of a recording
  accDescr: A row is created ready, failed or, for an upload, available. A copy moves it through transferring to available. Retention, a lapsed copy or a removal expires it.
  [*] --> READY: ready event
  [*] --> FAILED: failed event
  [*] --> AVAILABLE: verified upload
  FAILED --> READY: a later ready event
  READY --> TRANSFERRING: copy claimed
  TRANSFERRING --> AVAILABLE: copy verified
  TRANSFERRING --> READY: error or dead worker
  READY --> EXPIRED: copy lapsed or retention
  AVAILABLE --> EXPIRED: retention
  EXPIRED --> [*]
```

A removal (a host delete, a no, an erasure) can expire a row in any state, and a copy then running loses its claim. Retention skips a row while it is being copied. Every transition is a conditional write on the status it read.

| Move                                 | Enforcer                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| Ready or failed event                | `lib/stream/recording-handlers.ts`                                             |
| `READY`, `TRANSFERRING`, `AVAILABLE` | `lib/stream/recording-transfer-service.ts`                                     |
| Lapsed copy and retention            | `expireLapsedCopies` and `expireGroup` in `lib/stream/recording-retention.ts`  |
| Removal by a person                  | `DELETE /api/stream/recordings/[recordingId]`, `recording-decline.ts`, erasure |

Two database guards hold the row honest. `Recording_storage_check` (`prisma/migrations/0_baseline_04_booking_guards`) requires an object path on a `PLATFORM` row unless it is `EXPIRED`, and lets only a `PLATFORM` row be `AVAILABLE`. The unique index on `streamRecordingId` lets one Stream file have one row. `RECORDING` and `PROCESSING` exist in the enum but are never written, and a failed copy never lands in `FAILED`: only `call.recording_failed` does.

| Where the bytes are | How long                         | Key or source                                                                                                          |
| ------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Stream              | 14 days from the recording's end | `recordingUrl`, with `streamUrlExpiresAt`                                                                              |
| R2                  | Until retention or removal       | `recordings/<recordingId>/attempt-<n>.mp4`, or `upload-<sessionId>.mp4` for a [host upload](05-uploaded-recordings.md) |

## When Stream reports a file

The webhook route verifies, stores and then handles each event ([webhooks and jobs](../40-platform/03-webhooks-and-jobs.md)). Stream retries, so each handler is safe to run twice.

- **Ready** creates the `READY` row and copies nothing. It adopts a row that already has the file name, and promotes a `FAILED` row by compare-and-set. It finds the meeting by call id, or by the session inside the id, so a file from before a reopen still binds.
- **Failed** reuses or creates one `FAILED` row per call. Stream sends no reason.
- **Unknown meeting.** A ready event for none is marked permanent and dead-lettered. The reconciler below finds it if the meeting appears.
- **Removed before it had a name.** If a row was deleted or erased before Stream named its file, the file name is stamped onto that row, which stays `EXPIRED`, and Stream's copy is deleted.
- **Notices** go out only for a live row, and each person gets each bell and email once, claimed in `IdempotencyRecord` for 30 days. If a ready notice cannot be staged, the event fails and its retry sends it. Who is told follows [playback](03-who-may-watch.md#notices-follow-playback).

### Files that must not exist

Before a ready file is stored, `recordingDiscardReason` (`lib/stream/recording-decline.ts`) discards it in two cases, both for 1:1 sessions only: a learner declined at or before the recording ended ([consent](01-consent-and-control.md#why-a-learners-no-in-a-11-stops-the-recording-and-discards-it)), or the learner or expert has been erased. The discard expires any row, deletes Stream's copy and any stored object, and is safe to retry. A host's no never discards. If no row carries the file name, the copy is deleted directly, and a refusal fails the event so that it is retried.

## Copying to R2

`transfer-recordings` runs every 15 minutes and copies at most one recording, the one whose Stream copy lapses soonest. The diagram shows one copy.

```mermaid
sequenceDiagram
  accTitle: Copying a recording to R2
  accDescr: The job claims a ready row, streams Stream's copy into an attempt key in R2, checks the stored size and publishes the row. A failure returns it to ready.
  participant J as transfer-recordings
  participant DB as Postgres
  participant S as Stream
  participant R2 as R2
  J->>DB: claim READY row, TRANSFERRING, attempts plus 1
  J->>S: download the file
  J->>R2: multipart upload to attempt key
  J->>R2: HEAD, compare sizes
  alt sizes match
    J->>DB: AVAILABLE, PLATFORM, transferredAt
    J->>R2: delete earlier attempt objects
  else any failure
    J->>DB: READY again, last error kept
  end
```

| Rule         | Value                                                                                                                                   |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Eligible     | `READY`, on Stream, its copy not lapsed, backoff elapsed                                                                                |
| Backoff      | 15 minutes, 1 hour, 6 hours, then 24 hours, up to `MAX_TRANSFER_ATTEMPTS` = 12                                                          |
| Source       | HTTPS from an allow-listed Stream or S3 host, no redirects                                                                              |
| Limits       | 12 minutes and 20 GiB per copy                                                                                                          |
| Verified     | The stored size equals the bytes streamed, and the source length when it sends one. `transferredAt` is written only then                |
| Attempt keys | A late worker can publish, release or delete only its own attempt                                                                       |
| Dead worker  | A `TRANSFERRING` claim older than 15 minutes goes back to `READY`, keeping its backoff                                                  |
| Alarm        | A copy that lapses within 72 hours, or has used three attempts, is reported: one Sentry message a run, each recording once in six hours |

A recording whose copy never succeeds is lost when Stream's copy lapses. What to do about the alarm is in the [transfer runbook](06-transfer-worker-runbook.md).

## Recordings Stream never announced

`reconcile-orphaned-recordings` runs three times a night. It takes meetings whose recording started between 14 days and 2 hours ago, 25 a run, and lists each at Stream. It includes meetings that already have some rows, because one segment can be missing. It creates what is missing and sends the notices, and it counts older meetings with no row as unrecoverable.

A person can also press Sync in their Library (`POST /api/stream/recordings/sync`). It reads that person's meetings of the last 30 days, 25 per identity (expert and learner) a call with a cursor, asks Stream about at most 10 at once, and sends no notice. A learner's meeting is included only while a payment for it is not fully refunded. The limit is three calls in five minutes.

## Retention

One platform schedule applies (`lib/stream/recording-retention-schedule.ts`).

| Session                   | Deleted after                                                  |
| ------------------------- | -------------------------------------------------------------- |
| 1:1 consultation or trial | 90 days after the session                                      |
| Mentorship                | 90 days after it ends, renewals included (kept while active)   |
| Webinar                   | 365 days after the session                                     |
| Class                     | 365 days after the class's last session                        |
| Extra session             | By its class's or mentorship's rule, never earlier than itself |

An organisation can only shorten this (`Organization.streamRecordingRetentionDays`), counted from the date recorded. A limit covers the bookings that carry the organisation's tag and every session on a plan it owns, whoever paid, so a learner's private booking on a host's or hybrid's plan follows that organisation. When a sponsor and a host both set one, the shorter counts (`shortestOrgLimit`). The limit is read from the organisation each time and never stored on a recording, so a change reaches existing recordings at the next run. Example: Asha pays ₹2,000 herself for a session on a plan of LearnPro, which keeps recordings 30 days; hers goes after 30 days, not 90. No recording is exempt. A cancelled, rejected or expired booking keeps its recordings for its parties until the same date; a released or refunded seat loses access, because playback checks the seat on every request. A row whose booking cannot be resolved is kept 90 days from the recording.

`expire-recordings` runs at 00:05, 01:05 and 02:05 UTC under a Postgres lease. In order, it settles lapsed Stream copies, expires due rows, retries the deletion of expired rows' files, deletes transferred Stream copies, sweeps [upload sessions and the bucket](../../storage/01-storage-map-and-buckets.md#the-recordings-sweep), and warns of coming expiry. Each recording step handles 10 rows a run and rotates through the rest by a saved cursor. Organisation rows are expired with an audit row in the same transaction.

- **Lapsed copy.** A `READY` row past `streamUrlExpiresAt` is re-listed at Stream. If the file is still there, the row is refreshed. It expires as `COPY_LAPSED` only when Stream says that the call or file is gone, or when it was recorded more than 15 days ago. A failed read leaves it for the next run.
- **Expiry.** Every object under `recordings/<id>/` is deleted, abandoned attempts included (100 keys a pass), and Stream's copy. Pointers are cleared only after deletion is confirmed, so a failure is retried.
- **A week's notice.** A recording due within 7 days rings the people of its booking who can still play it, and emails the host. Learners get the bell only, and co-presenters get neither. It is claimed per recording and deadline, so it goes once, and again only if the deadline moves. A consultation that ended on 1 March 2027 expires on 30 May, and the run on 23 May warns both sides.
- **One Sentry warning a run** covers everything that failed.

A hard delete of an untouched offering removes its rows by cascade and then deletes their objects after the commit. A deactivated organisation's recordings are purged by [the wind-down job](../10-chat/03-access-revocation.md#organisation-wind-down-completion).

## Deleting Stream's copy after the R2 copy

Stream's copy of a personal recording has no use once ours is verified. A day after `transferredAt`, the expiry job deletes it (`deleteTransferredStreamCopies`), then clears `recordingUrl`, which marks the row done. Rows copied more than 15 days ago are past Stream's own retention and are skipped. A call or file Stream does not know counts as deleted.

## Removing a recording

Every way of making a recording unplayable writes `EXPIRED` with `removedAt`, and usually a `removalReason`, so a learner can be told why.

| `removalReason`  | Written when                                                            | The session then reads                                      |
| ---------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------- |
| `EXPERT_DELETED` | The session's host or an accepted co-host deletes it                    | "Removed by" the expert, until its retention date           |
| `ORG_ACTION`     | A catalog manager of the organisation that owns a webinar or class plan | "Removed by" the organisation, until its retention date     |
| `SUPPORT_ACTION` | A platform `ADMIN` deletes it                                           | "Removed by Familiarise support", until its retention date  |
| `DECLINED`       | The 1:1 discard above                                                   | "Declined recording"                                        |
| `RETENTION`      | The deadline passes                                                     | "Expired"                                                   |
| `COPY_LAPSED`    | Stream's copy was gone before ours existed                              | "Expired"                                                   |
| none             | Account erasure                                                         | "Expired"; "Declined recording" when the learner was erased |

A session that was recorded never reads "Not recorded" because of a removal. With several parts, a removed part keeps its own "Part 2 of 2, Removed by …" row.

**A delete by a person** claims the status it read, so two requests cannot both win; a loser gets `409 RECORDING_CHANGED`, and a repeat gets `410 GONE`. The learners' bell and email naming the remover are staged in the same transaction; an email that fails to render is dropped and never stops the delete. The answer is `200` once the row is `EXPIRED`; the files are then deleted on a best-effort basis, and the expiry job finishes anything left.

**Erasure** covers 1:1 recordings. It claims each row as `EXPIRED` before deleting, deletes Stream's copy and every stored object, and clears the pointers only while they still match. A copy running at the same time then either loses its claim and deletes its own object, or published first and its object is the one deleted. It also deletes whatever Stream still lists on every call of the person's 1:1 sessions of the last 15 days, files no row names included, and withdraws the consents they had granted. Any unconfirmed deletion leaves the erasure to be run again ([erasure runbook](../../storage/03-file-runbooks.md#an-erasure-reports-files-not-confirmed-deleted)). Group recordings stay with their run.

## Decisions

### Why the file is pulled into R2 instead of pushed by Stream

**Enforced by** `transfer-recordings` and `Recording_storage_check`.

Stream documents no retry when a push to our storage fails, so a failed push loses the recording. With a pull, Stream's copy stays as the source for every retry for 14 days, and nothing counts until the stored size is checked. R2 is the only store: the real danger is a copy job that does not run, and a second path would double what can fail.

| Considered                                       | Why not                                                       |
| ------------------------------------------------ | ------------------------------------------------------------- |
| Stream's external storage push                   | No retry or verification under our control                    |
| A Supabase or other fallback copy                | Doubles the failure surface                                   |
| Leave Stream's copy to expire after 14 days      | Personal data sits at a vendor for days after we hold our own |
| Delete Stream's copy as soon as ours is verified | For one day it is a second source if our object turns out bad |

**Example.** Grace Anderson's session ends at 17:12 IST on Tuesday 3 November 2026 and is copied at 17:30. Stream would keep its copy until 17 November. The run at 05:35 IST on Thursday 5 November deletes it, 12 days earlier.

## Where in code

- `lib/stream/recording-handlers.ts`, `recording-decline.ts`, `recording-service.ts`.
- `lib/stream/recording-transfer-service.ts`, `recording-storage.ts`, `recording-stream-delete.ts`.
- `lib/stream/recording-retention.ts`, `recording-expiry-notice.ts`, `recording-removal-notice.ts`.
- `scripts/stream/reconcile-orphaned-recordings.ts`, `app/api/stream/recordings/`, `lib/compliance/erasure/scrub-user.ts`, `lib/booking/offering-delete.ts`.
- R2 is configured by `R2_S3_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.

## Deprecated & Superseded Approaches

- Recordings in Supabase Storage, per-plan storage tiers (`STREAM_ONLY`, `PERMANENT`) and a manual transfer route.
- A copy started from the ready event, and one shared `composite.mp4` key across retries, which a stalled worker could delete from under a newer one.
- Erasure that chose a file before expiring the row, so a concurrent copy escaped it.
- Expiring every lapsed `READY` row with one blanket update, even when Stream could not be asked.
- Deleting only the R2 object, which left Stream's copy playable.
- A 30-day limit on the "Removed" notice, after which a recorded session looked unrecorded.
