# 19. Recordings: Lifecycle, Retention and Access

> How a session recording moves from Stream to our private R2 bucket, how long it lives, and who may watch which recording when a plan has several runs or batches. [13. Recording Webhooks](./13-recording-webhooks.md) covers the webhook handlers, transfer internals and API routes; this document covers the lifecycle as a whole, the retention rules and the shared-run access model. Decisions are in [the ADR](../decisions/2026-10-12-session-documents-and-recordings.md). Session documents are in [documents/README](../documents/README.md). How a host uploads a recording to a finished session, and how the pin that feeds the `shared` slot source is set, is in [20. Uploaded recordings](./20-uploaded-recordings.md); where every file lives is in the [Files and media high-level design](../start-here/11-files-and-media-hld.md).

## Lifecycle

A recording is a `Recording` row hanging off a `Meeting`, which hangs off one `AppointmentOccurrence`. The host starts it by hand after the consent gate. Stream stores the file for 14 days, and the platform keeps it only if `transfer-recordings` copies it into R2 before that copy lapses. The Netlify ticker dispatches the existing background worker every 15 minutes, with one eligible copy per invocation. A copy that remains blocked or fails through its source deadline is still lost after 14 days; `expire-recordings` marks `COPY_LAPSED` only after confirmed absence under its retention rules. See the transfer notes below for the separate admission, completion and expiry-risk signals.

```mermaid
stateDiagram-v2
    [*] --> READY: call.recording_ready
    [*] --> FAILED: call.recording_failed
    FAILED --> READY: call.recording_ready
    [*] --> AVAILABLE: host upload

    READY --> TRANSFERRING: transfer claim (CAS READY)
    TRANSFERRING --> AVAILABLE: size-verified R2 copy (CAS TRANSFERRING)
    TRANSFERRING --> READY: transfer error or cancel

    READY --> EXPIRED: Stream confirms its copy is gone (COPY_LAPSED)
    AVAILABLE --> AVAILABLE: Stream copy deleted a day after the copy
    AVAILABLE --> EXPIRED: retention deadline (RETENTION)
    EXPIRED --> [*]: stored assets deleted
    FAILED --> [*]
```

Each transition has one enforcer, and every write is a conditional `updateMany` on the prior status.

| Transition                                        | Enforcer                                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `FAILED` to `READY`                               | `handleRecordingReady` in `lib/stream/recording-handlers.ts`, CAS on `FAILED`                               |
| `READY` to `TRANSFERRING` to `AVAILABLE`          | `lib/stream/recording-transfer-service.ts`; `transferredAt` is written only after a HEAD size check matches |
| `READY` to `EXPIRED` (`COPY_LAPSED`)              | `expireLapsedCopies` in `lib/stream/recording-retention.ts`                                                 |
| Stream copy deleted on `AVAILABLE`                | `deleteTransferredStreamCopies` in the same file, which clears `recordingUrl`                               |
| `AVAILABLE` or `READY` to `EXPIRED` (`RETENTION`) | `expireGroup` in the same file, CAS on `retainableWhere`                                                    |
| Any live status to `EXPIRED` by a person          | `DELETE /api/stream/recordings/:id`, the decline discard and erasure                                        |

Starting or stopping a recording writes the `Meeting` flags only; the first `Recording` row appears with Stream's ready or failed event. The enum values `RECORDING` and `PROCESSING` are never written. A failed copy never lands in `FAILED`; every transfer failure returns the row to `READY` so the next run retries it. `FAILED` is reached only through `call.recording_failed`.

### The removal tombstone

Every path that makes a recording unplayable writes `EXPIRED` together with two nullable `Recording` columns, `removedAt` and `removalReason` (`RecordingRemovalReason`), so attendees can tell why a session has nothing to play. The migration is additive and nullable.

| `removalReason`  | Written by                                                                                                                                                 | What the slot shows                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `EXPERT_DELETED` | `DELETE /api/stream/recordings/:id` by the session host or an accepted co-host, which also notifies the booking's learners (`recording-removal-notice.ts`) | "Removed by the expert on 5 Oct." until the recording's retention date, then the expired text.          |
| `SUPPORT_ACTION` | The same route when a platform `ADMIN` or support operator removes the recording through an operator grant                                                 | "Removed by Familiarise support on 5 Oct." until the recording's retention date, then the expired text. |
| `RETENTION`      | `expire-recordings` when the platform or organisation deadline passes                                                                                      | "The recording's retention period has ended."                                                           |
| `DECLINED`       | The 1:1 decline discard (`recording-decline.ts`)                                                                                                           | "No recording: a participant chose not to be recorded."                                                 |
| `ORG_ACTION`     | The same route when an organisation's catalog manager removes a recording of a webinar or class plan the organisation owns                                 | "Removed by <organisation name> on 5 Oct." until the recording's retention date, then the expired text. |
| `COPY_LAPSED`    | `expire-recordings` for a `READY` row whose Stream link lapsed before the R2 copy                                                                          | "The recording's retention period has ended."                                                           |

The notice lasts as long as the booking's recordings would have been kept (`tombstoneVisible` in `lib/stream/recording-slots.ts`): a retention label with a date ends it on that date, and a label that keeps recordings while the plan is active, or forever, never ends it. After that the slot reads as `expired`. A session that was recorded never reads "Not recorded": that text is only for a session where nothing was ever recorded.

The removal notice commits with the removal: the bell and the email are staged in the transaction that sets the row `EXPIRED` and attempted after it (`prepareRecordingRemovedNotice` and `stageRecordingRemovedNotice`, `lib/stream/recording-removal-notice.ts`). It names the actual remover (the host's name, the organisation, or "Familiarise support"). An email that fails to render is dropped and never stops the delete. The delete's compare-and-set on the row's status lets one request win, and a repeat finds the row `EXPIRED` and answers `410`, so learners are told once. The bell is keyed on the recording (`recording.removed:<recordingId>`), so two removed parts that share a title ring twice.

When a session has several parts and one is removed, that part shows as its own "Part 2 of 2 · Removed by the expert on 11 Oct 2026" row in its slot, and the remaining parts keep their k-of-n numbers.

The tombstone row keeps no media: the object, preview folder (clip and thumbnail) and Stream's copy are deleted by the same flow that wrote it (or retried by `expire-recordings`).

**The delete is a claim on the status it read.** The conditional `EXPIRED` write requires the status the route read (`app/api/stream/recordings/[recordingId]/route.ts`), so a status that moved in between makes the write match zero rows and the route answers `RECORDING_CHANGED`. Nothing is sold, so no recording is protected from its host's delete.

**Delete answers 200 once the tombstone is written.** `DELETE /api/stream/recordings/:id` returns 200 after the conditional `EXPIRED` write. It also deletes Stream's copy for that segment; a failure there is logged and leaves `streamRecordingId` in place so the row can be retried. The removal notice, the asset purge and the pointer clear that follow are best-effort, and anything left over is finished by the expiry sweep. A storage object that is already missing counts as deleted, so a retry never fails on it. A `DELETE` on a recording that is already `EXPIRED` answers `GONE` and writes nothing, so a repeat never re-stamps `removedAt` or notifies the learners twice. The manage sheet re-reads the list after any failure.

**The `Recording_storage_check` constraint matches `prisma/sql/check-constraints.sql`.** An active `PLATFORM` row needs a `storagePath`, and an `EXPIRED` platform row may have a null `storagePath` once its object is gone. The constraint is named `Recording_storage_check`; the listing arm went with the replay-sale columns.

### Erasure during an in-flight transfer

`scrubUser` first claims each eligible 1:1 recording with one `updateManyAndReturn` that repeats the eligibility predicate, writes `EXPIRED`, stamps `removedAt` at the claim and returns the row's current R2 path and Stream ids. It then deletes Stream's copy and every stored asset (object, preview folder with the thumbnail) for exactly those identities, and throws on any failure so the pointers stay on the row for the retry. Only after both deletions succeed does it clear the pointers, the thumbnail and `streamRecordingId` with a conditional update whose `WHERE` carries `EXPIRED` and the returned identities, keeping any earlier `removedAt`. The claim covers `FAILED` rows as well as live ones, because a late `recording_ready` could otherwise promote them; a row that is already `EXPIRED` is claimed again only to finish clearing its pointers. Storage-vendor failures during an erasure run are reported once per run, not once per object. Group recordings stay with their run; the user's granted recording consents are withdrawn.

If a transfer publishes before this write, erasure deletes the returned current
object. If erasure wins first, the transfer's `TRANSFERRING` publication CAS
loses and the transfer attempts to remove its own unpublished key. After
confirmed deletion, erasure clears pointers only while they still match the
returned identities and the row remains `EXPIRED`. Vendor failure leaves those
pointers on the expired row. If the expiry sweep clears the same pointers while
erasure is deleting the assets, erasure accepts that already-cleared `EXPIRED`
row (both storage pointers and `streamRecordingId` null); any pointer still set
reports an unfinished cleanup.

Another `scrubUser` call actively retries eligible expired rows that still
hold an R2 path, a preview path or a `streamRecordingId`. Repeated vendor
failure keeps the admin request `IN_PROGRESS` with HTTP 202; the request can complete after deletion is confirmed and the pointers
are cleared. These retries preserve removal timestamps. The existing
`expire-recordings` entry also selects expired rows with asset pointers
independently of the normal retention deadline, providing a fallback when
that entry runs. The ticker queues the `expire-recordings` background slices at 00:05, 01:05 and 02:05 UTC; recording transfer is independently queued every 15 minutes. Both currently require Netlify as active cron host.

An unpublished attempt whose transfer cleanup fails has no recorded storage
pointer. That separate orphan-cleanup gap remains open; the erasure claim and
the expiry scan cannot recover a key that was never published.

## Webhook, R2 copy and playback

The webhook only records that a file exists. The copy is a separate, retried job, and playback links are minted per request, never stored.

```mermaid
sequenceDiagram
    autonumber
    participant ST as Stream
    participant WH as POST /api/stream/webhooks
    participant DB as Postgres
    participant TR as transfer-recordings job
    participant R2 as R2 recordings bucket
    actor V as Viewer
    participant PB as GET /api/stream/recordings/:id
    ST->>WH: call.recording_ready (signed)
    WH->>DB: dedupe on sha256(rawBody), upsert Recording READY, STREAM_S3, streamUrlExpiresAt end plus 14 days
    TR->>DB: claim READY row, CAS READY to TRANSFERRING
    TR->>ST: stream the file from the recording URL
    TR->>R2: multipart upload, 10 MB parts, attempt-scoped key
    TR->>R2: HeadObject, compare stored size with bytes streamed
    TR->>DB: CAS TRANSFERRING to AVAILABLE, storageType PLATFORM, storagePath
    V->>PB: Watch
    PB->>DB: access rule (host, party, slot rule)
    PB->>R2: presign GET for the recording length (4 to 24 hours)
    PB-->>V: playbackUrl, never stored
```

`transfer-recordings` is configured on the Netlify ticker every 15 minutes (:00/:15/:30/:45 UTC), dispatching `recording-transfer-background.mts`. The six-hour Actions step is removed. The cleanup route and staff run door queue the same worker and return 202 for admission only; successful environment-scoped `SystemJobExecution` completion is the health evidence (45-minute absence budget). The fail-closed 15-minute lease admits one copy at a time. Every claim consumes an attempt, including a later crash; stale reclaim preserves it. Exact claim CAS and attempt-specific R2 keys prevent a late worker from publishing or deleting a newer copy. Future-expiring READY Stream sources within 72 hours of expiry or with at least three attempts enter a bounded aggregate alarm. A conditional claim throttles each recording to six hours, excludes expired sources and preserves its transfer retry timestamp. Retryable copy failure leaves READY and retains backoff. See the [background worker runbook](recording-background-worker.md) for deployment evidence and recovery; configured cadence is not proof of deployed progress.

- A host may record a session nobody booked, and a call can produce several recordings (a restarted recording, a dropped and rejoined call, a 2-hour split), so one session can have several `Recording` rows.
- In a 1:1 session, a participant's decline before the recording's end discards the recording from Stream and expires any row, so no playable copy exists. The decline needs no `session_id` from the webhook: it stamps the filename onto one expired row so `expire-recordings` can retry Stream's copy, or, when no row can carry it, deletes the copy directly through `deleteStreamRecordingCopy` and fails loudly if that does not succeed.
- A `recording_ready` for a row that was erased or host-deleted before Stream named its file never revives it. `absorbIntoErasedRecording` (`lib/stream/recording-handlers.ts`) stamps the filename onto one such `EXPIRED` row (`removedAt` set, no filename, no transfer), which stays `EXPIRED`, and deletes Stream's copy; a failed delete leaves the filename on the row for `expire-recordings`. A ready notice for a row that is already `EXPIRED` is logged and ignored.

## Retention rules

One platform schedule applies, evaluated by the daily `expire-recordings` job (`lib/stream/recording-retention.ts`).

| Session type              | Deleted after                                               |
| ------------------------- | ----------------------------------------------------------- |
| 1:1 consultation or trial | 90 days after the session                                   |
| Mentorship                | 90 days after the mentorship ends (kept while it is active) |
| Webinar                   | 365 days after the session                                  |
| Class                     | 365 days after the class's final session                    |

- An organisation can shorten retention for org-scoped recordings (`Organization.streamRecordingRetentionDays`); the effective deadline is the earlier of the two. No recording is exempt: every live row has a deadline once its session, mentorship or class has ended.
- Expiry deletes every R2 object under `recordings/<id>/` (listed with `listR2Keys`, so abandoned transfer attempts go too, up to 100 keys per run, with a longer listing finished next run), the preview clip and the thumbnail, marks the row `EXPIRED`, and (org-scoped) writes an audit row.
- **A week's notice before expiry.** The last arm of each `expire-recordings` run reads one page (25) of recordings that will be due within `RECORDING_EXPIRY_NOTICE_DAYS` (7), resuming from the checkpoint's `expiring` cursor, and tells at most the run's `limit` of them. For a recording whose deadline is still ahead and inside the week, `stageRecordingExpiringNotice` (`lib/stream/recording-expiry-notice.ts`) stages a `recording-expiring` bell to those of the recording-ready audience (`getEventAttendeeIds`: both sides of a 1:1, a group's entitled seat holders) whom the playback route's own rule (`viewerPlaybackAccess` in `lib/stream/recording-slots.ts`, asked for this recording's run and session) still lets play it, so a fully refunded learner or a late joiner whose seat hides that session is not told, and a `RECORDING_EXPIRING` email to the host only, the live `EXPERT` rows among them; learners get the bell and no email, and co-presenters, whom the recording-ready notice does not reach, get neither. The bell is claimed once per recording and deadline in an `IdempotencyRecord` (scope `stream.recording-expiring`) in the transaction that stages it, and each email once per recipient, so the cursor passing the recording again tells nobody twice; a deadline that moves (a mentorship renewed) is a new notice. Example: a consultation that ended on 1 March expires on 30 May; the run on 23 May rings both sides and emails the expert "can be watched until 30 May 2027".
- **A lapsed copy expires only on Stream's word.** A `READY` row whose Stream link lapsed before the R2 copy is re-listed from Stream, ten rows per default slice (explicit limits clamp to 1–25) and at most 10 calls at a time (`mapBounded` in `lib/stream/batch.ts`). A listing that still holds the file refreshes the link; a 404 for the call, or a listing without the file, expires the row as `COPY_LAPSED`, and its holders get `410`. A failed read (a 429, an outage or an open circuit breaker) leaves the row `READY` for the next run and counts as a failure. A row recorded more than 15 days ago is past Stream's 14-day retention, so it expires without asking. For example, if Stream answers 429 for three of 40 lapsed rows, those three stay `READY`, the run reports `failed: 3`, and the next rotating slice asks again.
- **One report per run.** `RecordingService.getCallRecordingsFromStream` returns a `listed`, `call-not-found` or `unavailable` result and never reports to Sentry itself. `expire-recordings` collects every failed row and sends one warning at the end of the run, so a Stream outage costs one Sentry event a day rather than one per row.
- **Cancelled bookings.** A cancelled, rejected or expired booking keeps its recordings watchable by the parties until their retention date, exactly like its documents. Released or refunded seats lose access, because playback checks the seat on every request. Recording surfaces show "Available until <date>" or "Kept while the booking is active" (`retentionText` in `lib/stream/recording-copy.ts`). A trial is a single 1:1 session, so it is kept 90 days after the session whatever it later converted into.
- **Hard delete.** Only untouched offerings can be hard-deleted. The database cascade removes the `Meeting` and `Recording` rows, so `lib/booking/offering-delete.ts` selects each recording's `storagePath` with `tx` before the guarded delete and, after the transaction commits, calls `deleteRecordingAssets` best effort, reporting failures once per request. No sweeper is added.

### Deleting Stream's copy after the R2 copy

Stream keeps its own copy of every recording for 14 days. Once our R2 copy is verified there is no reason to leave a second, vendor-held copy of a personal recording, so the daily `expire-recordings` run deletes it (`deleteTransferredStreamCopies` in `lib/stream/recording-retention.ts`).

- **Which rows.** An `AVAILABLE` `PLATFORM` row with a `storagePath`, a `streamRecordingId`, a non-empty `recordingUrl`, and a `transferredAt` at least 24 hours old and less than 15 days old. Up to 50 rows a run, at most 10 Stream calls at a time.
- **Why the R2 copy is trustworthy.** The transfer writes `transferredAt` only after `HeadObject` returns a size equal to the bytes streamed, so a row in this arm has a verified object.
- **Why 24 hours.** For one day after the copy, Stream's copy remains a second source if the R2 object turns out to be bad, and the daily cadence means the delete actually lands between 24 and 48 hours after the copy. Stream would otherwise hold the copy for about 12 more days.
- **How it is marked.** `deleteStreamRecordingCopy` (`lib/stream/recording-stream-delete.ts`) treats a call Stream does not know, or a filename its listing lacks, as already gone. On success the run clears `recordingUrl` with a CAS on the row's status and its previous URL. Playback of an `AVAILABLE` row reads only `storagePath`, so the cleared URL changes nothing a viewer sees, and the next run no longer selects the row. A failed delete keeps the URL, counts as a failure, and is retried the next day.
- **Older rows.** A row transferred more than 15 days ago is past Stream's own retention and is not selected, so the arm never spends calls on copies Stream already removed.

## Plans, runs, batches and sessions

A group offering has layers, and recordings hang off the bottom one.

1. The **plan** is the listing a learner buys. `WebinarPlan` carries `shareRecordingsWithAllAttendees`; `ClassPlan` carries the curriculum, `totalSessions` and the late-join controls `lateJoinUntilSession` and `lateJoinersGetPastRecordings`.
2. The **run** (webinar) or **batch** (class) is one scheduled delivery of the plan, with exactly one wrapper `Appointment` (`webinarId` and `classId` are unique). Seats are `AppointmentParticipant` rows.
3. The **session** is an `AppointmentOccurrence`. `ordinal` is its 1-based position in the programme, inherited by a reschedule replacement and unique among live rows per appointment (partial index in `prisma/sql/check-constraints.sql`). A voided session keeps its ordinal history while its make-up is owed.
4. The **call** is a `Meeting`, one per occurrence.
5. The **recording** is a `Recording` with `meetingId`. A meeting has many recordings.

```mermaid
erDiagram
  %% ClassBatch is the Prisma `Class` model; "Class" is a reserved word in Mermaid ER diagrams
  WebinarPlan ||--o{ Webinar : "runs"
  ClassPlan ||--o{ ClassBatch : "batches"
  ClassPlan ||--o{ ClassContent : "curriculum by order"
  Webinar ||--o| Appointment : "webinarId unique"
  ClassBatch ||--o| Appointment : "classId unique"
  Appointment ||--o{ AppointmentParticipant : "seats"
  Appointment ||--o{ AppointmentOccurrence : "sessions by ordinal"
  AppointmentOccurrence ||--o| Meeting : "one call per session"
  Meeting ||--o{ Recording : "one or more parts"
  WebinarPlan {
    boolean shareRecordingsWithAllAttendees
  }
  ClassPlan {
    int totalSessions
    int lateJoinUntilSession
    boolean lateJoinersGetPastRecordings
  }
  AppointmentOccurrence {
    int ordinal
    datetime startsAt
    datetime endsAt
    enum completionStatus
  }
  Recording {
    datetime recordedAt
    int durationInMinutes
    enum status
    datetime removedAt "nullable tombstone"
    enum removalReason "EXPERT_DELETED, RETENTION, DECLINED, COPY_LAPSED, SUPPORT_ACTION, ORG_ACTION"
  }
```

No curriculum-position column is needed: `AppointmentOccurrence.ordinal` is the position, and `ClassContent.order` or `MentorshipContent.order` supplies the slot title. Content order is not constrained to be contiguous or unique, so the title is best-effort and falls back to "Session k". A batch is labelled by its start date ("Batch that started 3 Oct"); no label column exists.

## Shared-run and multi-batch access

A class plan runs batches B1, B2 and B3, each with sessions 1 to N, and any session may have several recordings. A learner holds a seat in B2 only. The rule is: **your own batch, plus what your batch is missing, from the batch your host pinned or else by catch-up.**

1. **Own batch by slot.** The learner's recordings are organised by their own batch's sessions in `AppointmentOccurrence.ordinal` order, as "Session 1 · <ClassContent title> · 3 Oct" through "Session N". Other batches never appear as separate cards, and there is no "Other batches" browser.
2. **Several recordings of one session** are ordered by the occurrence's `startsAt`, then by `recordedAt` ascending, and labelled "Part 1 of 3", "Part 2 of 3". A single recording gets no part label. When a slot's parts come from a voided session and its make-up, the make-up parts carry a "Make-up · 10 Oct" marker. The player offers "Next part".
3. **The pinned source.** A host can pin another batch or run of the same plan as the recording source of a batch (`Class.sharedRecordingsFromId`) or run (`Webinar.sharedRecordingsFromId`). A slot with nothing playable of its own then shows the pinned run's recordings of the same `ordinal`, labelled "From the batch that started 3 Oct" ("the run that started" for a webinar), **including before the learner's own session has taken place**. It is the `shared` state.
   - Only a recording copied to our own storage is shared (`AVAILABLE` on `PLATFORM`, uploads included); a copy still on Stream's storage, an expired or removed recording, or a pinned run that has none at that ordinal leaves the slot to catch-up and then its own state.
   - Only the directly pinned run is read: a pin on the pinned run is never followed.
   - Late-join rules apply as they do to catch-up: a slot before the learner's late-join floor stays "Before you joined" unless the plan sets `lateJoinersGetPastRecordings`.
   - The pin is read by the slot rule only; retention never reads it, so a shared recording expires on its own schedule and the slot falls back.
   - A host of the pinning batch sees the same shared slots, marked "Shared with this batch · from the batch that started 3 Oct".
4. **Catch-up.** A slot whose own occurrence has ended (or was cancelled or voided) with **no playable recording** shows the same-ordinal recording from the most recent other batch, labelled "From the batch that started 3 Oct".
   - Classes: always. Webinars: only when `shareRecordingsWithAllAttendees` is on.
   - Never for an upcoming slot, so a later batch cannot watch ahead of its own cohort.
   - Never before the learner's late-join floor unless the plan sets `lateJoinersGetPastRecordings`.
   - Missing one's own live session is not a reason for catch-up: if the learner's batch recorded it, they watch that recording.
   - The candidate batch is the one whose same-ordinal session ended most recently and has a playable recording; ties break on batch id so the choice is deterministic.
5. **One server rule** decides both what the list shows and what playback signs, so whatever the list offers plays. Catch-up and shared playback take precedence over the late-join refusal: a learner whose seat on the source batch came late can still play the catch-up that their other batch offers, and the source batch's late-join rule applies only when no catch-up covers the session. Catch-up and shared playback are exact: they play only the recordings the viewer's catch-up or shared slot lists, and the viewer's seat on their own run is re-checked on every request.
6. **"Session details" always opens the learner's own booking**, focused on the slot (`.../appointments/<ownAppointmentId>/recordings?slot=<k>`). Hosts and co-hosts open their batch's appointment.

### Source resolution for one slot

```mermaid
flowchart TD
  S[A session slot of the viewer's own run] --> F{Learner, before the late-join floor, plan hides past recordings?}
  F -- yes --> BJ[before_you_joined]
  F -- no --> O{Own playable recording?}
  O -- yes --> REC[recorded: own parts]
  O -- no --> P{Run has a pin, and the pinned run's same ordinal has an AVAILABLE PLATFORM recording?}
  P -- yes --> SH[shared: the pinned run's parts, held or not]
  P -- no --> E{Own session ended?}
  E -- no --> UP[upcoming]
  E -- yes --> W{Room recorded, no row yet, under two hours since it closed?}
  W -- yes --> PR[preparing]
  W -- no --> C{Learner, plan allows catch-up, another run's same ordinal ended with a playable recording?}
  C -- yes --> CU[catch_up: the most recently ended such run]
  C -- no --> OWN[not_recorded, declined, removed, expired or cancelled]
```

`sharedOrdinals` and `pickSharedSources` pick the shared slots; `readSharedRows` reads the pinned runs' sessions for a whole page in one query, issued only when a booking on the page has a pin, and filters their recordings to `AVAILABLE` on `PLATFORM` in the query itself.

### Why an extra session's recording follows its class

A free extra session is a booking of its own with one session, linked to its class by `extraOf`. Learners think of it as part of the class, so its recording obeys the class in everything (owner decision, 23 December 2026):

- **Recording** needs the class's `recordingEnabled` and the usual answers. The start, stop and info routes read the plan through `RECORDING_PLANS_INCLUDE` (`lib/stream/recording-plans.ts`) and `withParentPlan` (`lib/booking/extra-sessions.ts`). Uploads pass the same gates.
- **Who watches** is decided by the seat and payments on the class. The learner's copy on the extra only marks them busy, so it opens nothing. A later joiner sees an extra that ran before they joined only while the class's `lateJoinersGetPastRecordings` is on, read at each view.
- **No other batch.** An extra's number starts at 1 again, so Extra 1 and Session 1 share a number. An extra is never filled from another batch, never fills one, and cannot be a pinned source.
- **Where people find it.** "Recording" beside the extra on the class page, a card titled "Extra N" under the class's name in the Library, and the ready notice. Its recordings page leads back to the class.

**Setting the pin.** `PATCH /api/bookings/classes/:classId/recording-source` and `PATCH /api/bookings/webinars/:webinarId/recording-source` take `{ sourceId: string | null }` (`recordingSourceBodySchema` in `lib/stream/recording-sharing-contract.ts`); `GET` on the same path returns `{ sourceId, options }`, each option labelled by its start date, year and time in India time ("Batch that started 3 Oct 2026, 10:00 am", "Run that started …" for a webinar) with the number of sessions it would share, newest first and in creation order (then by id) when two started at the same minute. When two or more options would read the same, `loadRecordingSource` gives each of them a `discriminator` that the picker appends: its live learner seats (`liveLearnerSeat()`, "· 12 learners"), and if they still match, its creation order among them ("· created first", "· created second", up to "fifth", then "· created #6"). `setRecordingSource` (`lib/stream/recording-sharing.ts`) runs in one transaction on `tx`: it reads the target under the plan predicate of the batch and run update routes (the plan owner, or `ADMIN`/`STAFF`; anyone else gets `404`), takes the plan row lock (`SELECT … FOR UPDATE` on `ClassPlan` or `WebinarPlan`), and writes with `updateMany` whose `where` carries the same plan predicate and requires the source to be another live run of the same plan with a session that has started and was not cancelled or moved; it requires `count === 1`. A refusal answers `SHARE_SOURCE_SELF`, `SHARE_SOURCE_OTHER_PLAN` or `SHARE_SOURCE_NOT_STARTED` (all `409`). The `class_shared_recordings_not_self` and `webinar_shared_recordings_not_self` CHECKs in `prisma/sql/check-constraints.sql` back the self rule. A chain may be set but is never followed. The host's picker, "Share recordings from", sits on the batch's or run's Recordings page (`RecordingSourcePicker`) and is shown only when the plan has another run that has held a session.

The rule lives in `lib/stream/recording-slots.ts` as one pure core and one batched loader:

- **Pure core.** `recordingViewerOf` decides the viewer's role (hosts and 1:1 learners are matched by profile id), `sharedOrdinals` and `pickSharedSources` choose which sessions the pinned run fills, `catchUpOrdinals` and `pickCatchUpSources` which need a catch-up and from which run, and `buildRecordingView` turns the loaded rows into slots. None of them touch the database.
- **Batched loader.** `loadRecordingViews` reads identity, bookings with their sessions, late-join floors, pinned-run sessions, catch-up candidates and retention labels once per request for any number of bookings.
- **Being prepared.** Stream sends the file some time after the session ends. Until then the learner, the host and an organisation's member read "Being prepared" on the session's row and on the booking's recordings card. The state is derived and never stored (`fileAwaited` in `lib/stream/recording-slots.ts`): the room started a recording (`Meeting.recordingStartedAt`), it has no `Recording` row, and less than two hours have passed since the room closed (`endedAt`, else the booked end with any extension, `resolveRoomEndsAt`). An extended room that is still open is not over, so no state of an ended session shows during the extension. It ends by itself: the ready event makes the row "recorded"; a failed event writes a `FAILED` row, so it reads "Not recorded" at once; a declined 1:1 reads "declined recording"; a 1:1 with an erased party reads "Not recorded", because a file that still arrives is discarded; and at two hours it reads "Not recorded". The limit is `RECORDING_OVERDUE_MS` (`lib/stream/recording-utils.ts`), the same age at which `reconcile-orphaned-recordings` starts to look for a missing file; Stream publishes no figure. If that daily pass finds the file later, the row becomes recorded. No catch-up is offered while a file is awaited, since the session was recorded; a pinned source still fills the slot. Example: a webinar room closes at 19:00. At 19:05 attendees read "Being prepared", at 19:12 the file arrives and they can watch. Had it never come, the row would read "Not recorded" from 21:00.
- **Shared by every caller.** The library, the per-appointment recordings route and page, and playback access (`crossRunPlaybackAccess`, `viewerPlaybackAccess`) all call the same core, so the list and playback cannot disagree. Each slot is in exactly one state: `recorded`, `shared`, `catch_up`, `upcoming`, `preparing`, `not_recorded`, `declined`, `removed`, `expired`, `before_you_joined` or `cancelled`. A slot that is `not_recorded`, `declined`, `removed` or `expired` also carries a `missingReason`, and a `catch_up` or `shared` slot keeps the reason its own session has nothing to play (none when it has not been held).

### Who may rename or delete

Rename and delete follow the session-content rule (`resolveRecordingWriteAccess` in `lib/stream/recording-write-access.ts`):

- The session host or an accepted co-host may act.
- An organisation's catalog managers may act only on a webinar or class plan that the organisation owns, never on a 1:1 consultation, mentorship or trial. The removal is written as `ORG_ACTION`, the Removed row and the attendee notice name the organisation.
- Operators act through their own grant and write `SUPPORT_ACTION`.

### The access check

The playback route keeps its existing order (operator, host, own party) and replaces the plan-wide arm with the slot-aware rule.

```mermaid
flowchart TD
  R[Recording requested] --> H{Host, co-host or operator?}
  H -- yes --> OK[Sign and return playback URL]
  H -- no --> P{Party to the recording's own appointment?}
  P -- yes --> LJ{Hidden by late-join floor?}
  LJ -- yes --> CU{Another run of the plan offers a catch-up?}
  CU -- yes --> OK
  CU -- no --> NO[403 LATE_JOIN_HIDDEN]
  LJ -- no --> OK
  P -- no --> SEAT{Viewer holds an entitled seat on another run of the same plan that may list it? any run when the plan allows catch-up, else a run that pinned this one}
  SEAT -- no --> NO2[403 FORBIDDEN]
  SEAT -- yes --> SLOT{That run's same-ordinal slot is catch_up or shared and lists this recording?}
  SLOT -- yes --> OK
  SLOT -- no --> LJ2{Slot before the viewer's late-join floor?}
  LJ2 -- yes --> NO
  LJ2 -- no --> NO3[403 OWN_RECORDING_AVAILABLE]
```

**The shared access rule.** A recording of the pinned run plays for a viewer only while the viewer holds an entitled seat on the pinning run (`holdsRecordingSeat`, the same rule catch-up uses, and not refunded out of that run in full), read again on every request, and only when that run's slot of the recording's own `ordinal` is `shared` and lists the recording. Nothing else of the pinned run is admitted: another session's recording, a recording on Stream's storage, or any recording once the slot falls back. Organisation and staff roles still get metadata only.

The slot query is one indexed walk: plan, then the viewer's seat appointments on that plan, then the live occurrence with the same `ordinal` (served by the partial unique index), then its meeting's playable recordings. It runs on the global client outside any transaction, so the single-connection pool rule is not involved.

### A B2 learner's catch-up playback from B1

```mermaid
sequenceDiagram
    autonumber
    actor L as B2 learner
    participant P as Recording details page (B2 appointment)
    participant API as GET appointment recordings
    participant DB as Postgres
    participant PB as GET stream recording
    participant R2 as Recordings bucket
    L->>P: Open Recordings for the B2 booking
    P->>API: GET slots
    API->>DB: B2 occurrences by ordinal with meetings and playable recordings
    API->>DB: for ended slots with none, same ordinal in other batches of the plan
    API-->>P: slot 2 catch_up from batch started 1 Sep with parts
    L->>P: Watch slot 2
    P->>PB: GET recording from B1
    PB->>DB: not a B1 party, class plan allows cross-run
    PB->>DB: viewer holds entitled B2 seat, B2 slot 2 ended with no playable recording, not before the join floor
    PB->>R2: presign for the recording length (4 to 24 h)
    PB-->>P: playbackUrl
    Note over P: Session details link stays on the B2 appointment
```

### Who may play, by session type

| Session type                        | Who may play                                                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1:1 consultation, mentorship, trial | Only that appointment's participants. Never plan-wide, never sellable.                                                                           |
| Webinar                             | Attendees the room admits to that run; the pinned run's recordings; catch-up from another run only when the plan shares recordings.              |
| Class                               | Enrolled members of the batch; the pinned batch's recordings; catch-up from another batch for sessions their batch lacks; late-join rules apply. |

The owner and accepted co-presenters always have access, a platform `ADMIN` has full access (audited), `STAFF` and organisation roles see metadata only. Every link is minted by the access-checked playback route (`getBestRecordingUrl` in `lib/stream/recording-storage.ts`): a `READY` or `TRANSFERRING` recording plays from Stream's own signed link until it is copied, and after that every link is a short-lived presigned R2 link. No list or page payload carries a recording's object key; the one exception is the back-office refused-pages panel, which lists recordings-bucket objects that no row names (see [the refused-page how-to](#the-recordings-sweep-reports-a-refused-page)).

**A full refund revokes playback, 1:1 or group.** A learner's Recordings page says so in one line under who can watch (`REFUND_ENDS_RECORDING_ACCESS`, `lib/stream/recording-copy.ts`). `PaymentStatus` has no `REFUNDED` value, so a fully refunded payment still reads `SUCCEEDED`. `loadRecordingViews` reads the viewer's own succeeded payments for the booking with their refunds and passes `paymentRevoked` (`isFullyRefundedPurchase` in `lib/payments/utils/refund-balance.ts`) to `recordingViewerOf`: a learner whose every bought payment for the booking is fully refunded is no longer a viewer, whether a 1:1 learner or a group learner whose seat still reads confirmed, so neither the list, catch-up, a shared slot nor playback signs a link. A partial refund keeps access, and so do a free seat with no payment row, a seat sponsored in another user's name and a repurchase (one payment refunded, another not). A seat paid by an organisation in the learner's name gets no exception: reversed in full, it is unpaid whoever paid, and loses playback. A credit-funded payment (amount 0 with a free-credit intent, `isFreeCreditIntent`) revokes on one `SUCCEEDED` or `PENDING` whole credit restoration; an ops return of some sessions' credit (a ₹0 refund whose metadata source is `free-credit-partial`, `isPartialCreditReturn`) never revokes, except that the stage that gives back the last consumed credit is written as a whole restoration (`free-credit`), so a seat whose credit came back in several stages loses playback on the last one, as one whole return would, and a `FAILED` or `CANCELLED` restoration moved no value and revokes nothing. The recordings list shows a recording's thumbnail exactly when that viewer could play it: for the participant scopes (`personal`, `orgMember`) `listRecordingsScoped` asks `playbackAccess` in `lib/stream/recording-slots.ts`, the batched form of the rule `viewerPlaybackAccess` applies to one recording, so a refund and a seat on another run whose catch-up or shared slot lists the recording decide the thumbnail as they decide playback; a row the viewer cannot play is still listed, without its thumbnail. The organisation and staff scopes (`org`, `all`) of the same query receive metadata only, from `recordingMetadataSelect`; only the participant scopes use the wider `recordingParticipantSelect`, so the one field list depends on the viewer's scope. A link signed before a refund keeps working until it expires (`playbackUrlTtlSeconds`, at least 4 hours); the refund stops new links. The recording-ready and recording-failed notices leave such a seat holder out.

**Recordings follow the same seat rule as the room.** A learner on a webinar or class plays the run's recordings while the room's own predicate (`paidParticipant`, `lib/booking/participants.ts`) admits their seat: confirmed with a succeeded payment or none, or held on a capture that settled and is not being returned. A learner who left a run keeps its recordings while part of their payment is kept: `holdsRecordingSeat` (`lib/stream/recording-seat.ts`) then counts a succeeded payment that is not returned in full and is not a capture going back (`captureMarker`). A capture left to a person keeps its marker after staff recover it into a booking, so it counts only when the seat's history shows a confirmation (`SEAT_CONFIRMED`). The Recordings library, the list's previews and shared-webinar rows, catch-up, shared slots, playback links and the notices all follow it. A 1:1 follows the booking's two sides, and an operator's grant does not depend on a seat.

| Learner on a group run                                    | Room | Recordings |
| --------------------------------------------------------- | ---- | ---------- |
| Confirmed, payment succeeded, free or organisation-funded | yes  | yes        |
| Held, capture settled                                     | yes  | yes        |
| Held, still in checkout, or the capture is going back     | no   | no         |
| Confirmed, refunded in part                               | yes  | yes        |
| Left, part of the payment kept                            | no   | yes        |
| Refunded in full                                          | no   | no         |

**Notices follow playback.** The recording-ready and recording-failed bells and emails go to the live seat holders whom playback lets in (`getEventAttendeeIds` in `lib/stream/recording-utils.ts`). Playback and the notices ask the same function, `holdsRecordingSeat` (`lib/stream/recording-seat.ts`), whether a group learner's seat or own payment opens the run, and the same refund rule, so three kinds of seat get no notice: one still in checkout, one refunded in full, and, on a class that keeps past sessions from late joiners, one the session's slot is hidden from. The slot is dated by its last live session (`slotSession` and `slotHiddenFrom`, shared with playback), so a seat that joined after a voided session and before its make-up is told of both recordings. A 1:1 tells its two sides. A seat paid after the recording became ready gets no notice of its own: the recording is already listed on the booking's Recordings page when the seat is confirmed. If a later pass announces the same recording again (a retried webhook, or `reconcile-orphaned-recordings`, which re-reads a session for 14 days), only the people not told before are told. Example: Asha has paid and Ravi is in checkout when a webinar's recording becomes ready at 19:10. Asha is told. Ravi pays at 19:20 and sees the recording on his booking; the next daily pass tells Ravi once and does not ring Asha again.

## The Recording details page

One route per appointment serves 1:1, multi-session and catch-up cases: `.../appointments/[appointmentId]/recordings`, with `?slot=<ordinal>&r=<recordingId>` selecting a slot and part. Routes exist in the expert, learner and organisation trees. The appointment hub shows a snapshot card (sessions recorded of total, latest, "Kept until") that links here. Playback links are minted by each Play click and never cached.

### The session timeline

The Library and the booking's Recordings page render the same component, `RecordingTimeline`, for every booking type. The rows come from the pure `lib/stream/recording-timeline.ts` (`timelineRows`, `timelineOf`, `truncateUpcoming`, `rowRetention`) over the slot core, so a row in the Library always plays on the booking page.

```
Beginner Class · Ananya Anderson                    Open booking →
Your batch 5 Oct – 26 Oct 2026 · 4 sessions
Recordings available until 28 Sept 2027

SESSION          RECORDING                              LENGTH
1 · Mon 5 Oct    Foundations and vocabulary            56 min  ▶ Play
                 [Catch-up · recorded 7 Sept, other batch]
  ⌄ 2 parts      ▶ Part 1 of 2                          32 min
                 ▶ Part 2 of 2                          24 min
2 · Mon 12 Oct   Workshop: your first end-to-end build 55 min  ▶ Play
                 [Catch-up · recorded 14 Sept, other batch]
3 · Mon 19 Oct   Upcoming                                 —
4 · Mon 26 Oct   Upcoming                                 —
```

**Card header.**

- The title reads "<plan> · <expert>", with "Open booking" on the right.
- The subline depends on the booking type: a class reads "Your batch <start> – <end> · n sessions" for a learner and "Batch <start> – <end> · n sessions" for a host, a mentorship reads "Started <date> · n sessions", and a consultation, trial or webinar shows the session date (`timelineSubline`).
- The header carries one retention line, phrased by type (`retentionText`): "Available until <date>", "Kept while your mentorship is active, then 90 days" ("Kept while the mentorship is active, then 90 days" for a host), or for a running class "Kept until 1 year after the last session".
- A row shows its own retention only when it differs from the header or ends within 30 days (`rowRetention`).

**Rows.** There is one row per session of the viewer's own booking, in session order. The columns are Session (number and the viewer's own date), Recording (title plus a state badge), Length and Play. Parts expand under the same columns, and Play on the parent row starts part 1. A removed part appears as a "Part k of n · Removed by … on <date>" row among its siblings. When every part of a session is gone, the session row reads "Removed by <name> on <date>" for a single remover. When different people removed the parts, it names all of them without a date, for example "Removed by LearnPro Academy and Angela Anderson", and each part row keeps its own remover and date.

**States.** A row's badge comes from `rowBadge` in `lib/stream/recording-copy.ts`.

| State             | Badge                                                                                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recorded          | None                                                                                                                                                                                                                                                                        |
| Shared            | "From the batch that started <date>"; a host reads "Shared with this batch · from the batch that started <date>" ("run" for a webinar)                                                                                                                                      |
| Catch-up          | "Catch-up · recorded <source session date> with another batch" (or "run"), with a tooltip explaining that the viewer's own session wasn't recorded                                                                                                                          |
| Removed           | "Removed by <expert name> on <date>", "Removed by <organisation name> on <date>" for `ORG_ACTION`, or "Removed by Familiarise support on <date>" for `SUPPORT_ACTION`; several removers are listed by name with no date ("Removed by LearnPro Academy and Angela Anderson") |
| Cancelled         | "Cancelled" (every session of that ordinal was cancelled or moved and nothing was recorded); the row is muted                                                                                                                                                               |
| Declined          | "Not recorded · <name> declined recording" (1:1 only)                                                                                                                                                                                                                       |
| Being prepared    | "Being prepared" (the room recorded, its file has not arrived)                                                                                                                                                                                                              |
| Not recorded      | "Not recorded"                                                                                                                                                                                                                                                              |
| Upcoming          | "Upcoming"                                                                                                                                                                                                                                                                  |
| Before you joined | "Before you joined"                                                                                                                                                                                                                                                         |
| Expired           | "Expired"                                                                                                                                                                                                                                                                   |

**Upcoming sessions.** The timeline lists every past session, then the next upcoming one, then "<n> more upcoming sessions" (`moreUpcoming`).

**By booking type.**

| Booking type        | Rows                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Consultation, trial | One row                                                                                                                        |
| Mentorship          | Many rows, one per session; the header says "Started <date>"                                                                   |
| Webinar             | The run's session; a shared row from a pinned run; a catch-up row only when the plan shares recordings                         |
| Class               | Shared rows from a pinned batch, catch-up rows always when the viewer's batch lacks the session, plus "Before you joined" rows |

**Card order and display zone.** Cards are ordered by latest session, the booking whose sessions run latest first. Every time and date on the Library and the booking page, including date-only values such as retention dates, is formatted in the same display zone as the booking pages (`useZonedFormat`).

**Parts.** A collapsed row with removed parts reads "k of n parts available". On a multi-part session Play names the part ("Play part 1"), and the player shows its metadata in the same formats as the rows.

**Catch-up dates.** A catch-up is dated by the source session's own recording (`slot.source.recordedAt`), not by the start of the source batch or run.

**Hosts.** A host sees their own batch with no catch-up rows, and the pinned batch's shared rows with their marker. In the expert Library the per-row Manage is a link to the booking's Recordings page, shown only on a session that still has a part; the manage sheet itself (`RecordingManageSheet`) opens from the booking page.

"Play" opens the player modal (`RecordingPlayerModal`), which mints the playback link on open and offers "Next part" within a session; there is no download action. The player offers Retry only for failures a retry can change (server, network, storage, vendor or rate-limit errors); access refusals and removals show no Retry. The Library paginates by booking, and other batches never appear as groups.

```ts
type Slot = {
  ordinal: number;
  title: string; // ClassContent/MentorshipContent title or "Session k"
  startsAt: string;
  state:
    | "recorded"
    | "shared"
    | "catch_up"
    | "upcoming"
    | "not_recorded"
    | "declined"
    | "removed"
    | "expired"
    | "before_you_joined"
    | "cancelled";
  missingReason: "not_recorded" | "declined" | "removed" | "expired" | null;
  removedAt: string | null; // when the session's recording was removed
  removedBy: "expert" | "support" | "org" | null;
  removers: ("expert" | "support" | "org")[]; // every distinct remover, first remover first
  declinedBy: string | null; // 1:1 only
  source:
    | { kind: "own" }
    | { kind: "catch_up" | "shared"; batchLabel: string; recordedAt: string } // recordedAt: the source session's recording
    | null;
  parts: {
    recordingId: string;
    title: string;
    partNo: number;
    partCount: number; // "Part k of n" only when partCount > 1
    recordedAt: string;
    durationInMinutes: number;
    makeUp: boolean;
    keptUntil:
      { kind: "DATE"; until: string } | { kind: "WHILE_ACTIVE" } | null;
    manageable: boolean; // hosts only: a part of the host's own run
  }[];
  removedParts: {
    partNo: number;
    partCount: number;
    title: string;
    removedAt: string | null;
    removedBy: "expert" | "support" | "org" | null;
  }[];
};
```

| Method and path                                                 | Response                                                                                                                                                                                            |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/appointments/:id/recordings`                          | `{ appointmentId, kind, title, batchLabel, viewerRole, audience, sharedAcrossRuns, instanceId, slots: Slot[] }`; `audience` is `one_to_one`, `run` or `batch`; `instanceId` is the Class or Webinar |
| `GET /api/stream/recordings/:recordingId`                       | Playback URL minted per request under the slot rule; metadata also carries `removedAt` and `removalReason`                                                                                          |
| `PATCH`, `DELETE /api/stream/recordings/:recordingId`           | Rename and delete follow the session-content rule (see below); `DELETE` writes `EXPERT_DELETED`, `ORG_ACTION` for an organisation, or `SUPPORT_ACTION` for an operator                              |
| `GET /api/dashboard/{expert,learner}/:profileId/recordings`     | `LibraryPage`: `{ groups: { session, files, timeline, summary? }[], total, page, pageSize, facets? }`; see the library response below                                                               |
| `GET /api/organizations/:orgId/recordings?scope=mine\|everyone` | The same `LibraryPage`; `everyone` needs `operations.read` and returns counts only                                                                                                                  |

**The library response.** Each group is one booking. `session` carries the booking's identity, `sessionCount`, `expertName` and `counterpartName`, and `timeline` carries the header summary: `{ sessionCount, firstSessionAt, lastSessionAt, retention, moreUpcoming }`, where `retention` is a date, "while active", or the running-subscription or running-class phrasing. `files` holds one `LibraryRecording` per session shown:

```ts
type LibraryRecording = {
  id: string; // "<appointmentId>:slot-<ordinal>"
  title: string;
  slotOrdinal: number | null;
  sessionAt: string; // the viewer's own session date
  state:
    | "recorded"
    | "shared"
    | "catch_up"
    | "removed"
    | "declined"
    | "not_recorded"
    | "expired"
    | "upcoming"
    | "before_you_joined"
    | "cancelled";
  durationInMinutes: number;
  catchUp: { from: "batch" | "run"; recordedAt: string } | null;
  shared: { from: string; unit: "batch" | "run"; host: boolean } | null; // from: "the batch that started 3 Oct"
  removed: { at: string | null; by: string[] } | null; // every distinct remover, by name
  declinedBy: string | null;
  keptUntil: RetentionLabel | null;
  parts: {
    id: string;
    title: string;
    partLabel: string | null;
    recordedAt: string;
    durationInMinutes: number;
    keptUntil: RetentionLabel | null;
  }[];
  removedParts: {
    partNo: number;
    partCount: number;
    removedAt: string | null;
    removedBy: string; // the expert, the organisation or Familiarise support, by name
  }[];
};
```

The slot view carries the expert and 1:1 learner names, read once per page, so the Library does not read them separately.

The library builds each booking's view with the same core as its Recording details page, so a row there always plays there. `loadRecordingViews` reads the newest 200 candidate bookings, decides in memory which of them render, and paginates only the groups that render, so `total` and `pages` always match what the pages show. The 200 bound applies to candidate bookings, not to rendered groups: a viewer with more than 200 candidate bookings sees the newest 200 that render. The catch-up query admits only ended runs of sharing plans that have a playable recording. The organisation `everyone` view sums recordings in one read.

All six library routes (documents and recordings, for expert, learner and organisation) run their read inside `timedLibraryRead` (`lib/library/timed-read.ts`), which logs one `[Library:SLOW_READ]` line when a read takes longer than 10 s, or while it is still running at 20 s, whichever comes first, and never more than once per read.

When the URL carries no filters, each of the six library pages seeds page 1 on the server (`seedLibraryPage` in `lib/library/library-seed.ts`) so the list renders without a client round trip. A filtered URL, and an operator inspecting another profile, fetch on the client. The earlier plan-level and per-profile recording list routes no longer exist.

The recording playback, manage, start, stop and sync routes and the recording lists answer failures with the shared `{ code, message }` body from `lib/documents/file-errors.ts` (for example `OWN_RECORDING_AVAILABLE`, `LATE_JOIN_HIDDEN`, `GONE`, `RATE_LIMITED`, `RECORDING_CONSENT_MISSING` with a `waiting` count when a start waits for someone's yes, `RECORDING_DECLINED` after a no in a 1:1, `RECORDING_IN_PROGRESS`, `RECORDING_NOT_IN_PROGRESS`, `RECORDING_NOT_ENABLED`, `RECORDING_CHANGED` and `SERVER_ERROR`), and in-call controls show the code's fixed copy rather than server text. The meeting recording-consent and recording-info routes keep their own error shapes. The codes are described in [documents/README](../documents/README.md#typed-error-model-and-copy).

**Player failures.** `MEDIA_UNPLAYABLE` is raised only by the browser. The shared player inside `RecordingPlayerModal` (`components/media/MediaPlayer.tsx`) reloads the video on each retry even when the URL is unchanged, treats a source that never reaches its metadata as a failure, and shows "This video can't be played" after one failed retry. File routes write one function-log line per unhandled error, because previews send Sentry only 10% of errors other than uncaught Next server errors. Signed-out API calls receive a coded 401 `{ code, message }` from the middleware.

### Performance

- **Statement budget.** A library page costs a fixed number of statements, independent of how many bookings it shows, because the loader batches every relation arm. It skips arms for booking kinds that are not on the page, and retention labels walk each mentorship renewal chain once per call.
- **Round-trip cost.** With `PG_POOL_MAX=1` every statement is serial, and one round trip costs about 95 ms from the function to the database, so cost tracks statement count rather than query speed. The per-booking loop this loader replaced issued about 495 statements for one learner's page (about 20 s locally, and a gateway timeout on the deploy preview), while the batched loader issues about 40.
- **Late-join floor.** The loader reads a learner's late-join floor from the seat row it already loads, takes the booking kinds from the library's candidates, and skips host-only and catch-up relations the viewer cannot use.
- **Pattern.** Do not call a per-booking resolver in a loop. Load every input for the page in one batched read, then run the pure core over the rows in memory. Catch-up playback access likewise reuses the loaded views and plays a recording only when its id is among the parts the learner's catch-up slot lists, with no further read.

## The back-office Recordings page

`/dashboard/<tree>/recordings` (`recordings.read`, so `ADMIN` and `STAFF`) shows recordings and upload sessions as one table, 50 rows to a page (`components/dashboard/backoffice/recordings/RecordingsPage.tsx`). The rows come from `GET /api/admin/recordings?tab=needs-attention|all&q=…&page=…` (`readRecordingList` in `lib/backoffice/recordings-read.ts`): upload sessions first, newest first, then recordings, newest first, with one page window running across both. Each row shows four things: the session (the plan title linked to the booking's page, the kind and the date; an upload also names its file, and a product file's upload reads "No session"), the host (the session's expert for a recording, whoever uploaded it for an upload), when it was recorded or the upload started, and the state. The state is the stored status in plain words (`recordingState` in `lib/backoffice/recording-states.ts`, for example "Saved" for `AVAILABLE` and "Uploading" for `OPEN`), then why the row needs a person or why the recording was removed, then the stored copy error or reject reason.

The tab, the search and the page are in the URL (`?tab`, `?q`, `?page`). There are two tabs: **Needs attention**, which the page opens on, and **All**. A recording needs attention (`needsAttentionWhere`) when it is `FAILED`, when it is `READY` or `TRANSFERRING` and Stream's copy expires within 3 days, or when it is not yet copied and at least 10 of its 12 copy attempts are used. An upload needs attention (`uploadNeedsAttentionWhere`) when it was `REJECTED` in the last 7 days, or is still `OPEN` or `ASSEMBLED` past its expiry. On either tab an upload session is listed only while it is live (`OPEN` or `ASSEMBLED`) or changed in the last 7 days (`listedUploadWhere`). The search matches a booking id, the `pay_` or `order_` id of a payment on the booking, a plan title, or the name or email of someone on the booking (`searchWhere` in `lib/data/staff-appointment-filters.ts`); an upload for a product has no session, so a search never lists it.

The page plays nothing and shows no recording's object key or link; stored errors have links and paths cut out (`redactLocations`). Each read of the list is audited before the route answers, and a failed audit write fails the read with a 500: `auditOperatorRecordingAccess` takes the distinct organisations of the rows in view (a recording's, a session-recording upload's booking, and a product-file upload's product through `productAsset.product.organizationId`) and writes one `OrgAuditLog` row per organisation in one `createMany` (`STREAM_RECORDING_ACCESSED`, details `view: "list"`, `surface: "backoffice.recordings"`, no recording id), plus one "read recording metadata" event to the platform trail. A page with no organisation's row, for example only an expert's own product files, writes only the platform event. The refused-pages panel is not a tenant's data and writes no tenant row. Playback stays on the audited route. The one exception to "no key" is the refused-pages panel below, which lists bucket objects that no row names.

### The recordings sweep reports a refused page

The `expire-recordings` sweep deletes nothing on a bucket page where no row names any key, or where more than half of the objects older than two days would go, and keeps that page's start cursor in its checkpoint (`refusedOrphanPages`). While the checkpoint holds one, the Recordings page shows the panel "Bucket pages the sweep refused" (`RefusedOrphanPagesPanel`, served by `GET /api/admin/recordings/refused-orphan-pages`). For each refused page, three at a time and newest first, it re-lists the page from R2 and shows how many keys it holds, how many a row names, and each object that is more than two days old and named by no row, with its last-modified time and age.

1. Before deleting, check what the files are. `recordings/<id>/attempt-<n>.mp4` is a copy attempt of recording `<id>` and `recordings/<id>/upload-<session>.mp4` an uploaded file. If the panel lists files of a recording the table above shows as live, stop and escalate: the guard may have caught a database fault rather than abandoned files.
2. Only an admin (`systemJobs.manage`) can delete; staff see the same list without the delete control. Select the files and choose **Delete selected**. The confirmation states the count, says the deletion is permanent and asks for a reason for the audit log.
3. The server (`deleteReviewedOrphans` in `lib/backoffice/refused-orphan-pages.ts`) refuses the request when the sweep no longer refuses the page. Otherwise it re-checks every key at delete time: under `recordings/`, still on the page's listing, more than two days old by that listing and named by no row (`namedRecordingKeys`, the sweep's own check). It deletes only the keys that pass and skips the rest with their reason; a key whose object R2 reports already gone at delete time is skipped as `ALREADY_GONE`, never counted as deleted. Before the first delete it writes one `OpsActionLog` row (`recordingOrphans.delete`, surface `systemJobs.manage`) with the actor, the page as its target, the reason and `after: { status: "REQUESTED", requestedKeys }`, the keys that passed; if that write fails, nothing is deleted and the request answers an error. After the deletes it tries to settle the same row (same id, only while it is still `REQUESTED`) to `SUCCEEDED`, or `FAILED` with the refusal code, adding the counts and the deleted, skipped and failed keys, each failed key with its storage error. A failed settle is paged to Sentry and the request still answers the outcome, so the row stays `REQUESTED`; a process that stops mid-delete leaves it the same way. A `REQUESTED` row therefore records what was about to be deleted, not whether any of it was. The response carries the counts and the keys, but a failed key only by name: the storage error text stays in the audit row and the one Sentry warning raised when any delete failed.

The panel then shows the deleted, skipped and failed counts and reloads. The route never edits the checkpoint. The sweep drops a cursor only when its walk through the bucket lists a page from that exact cursor again and does not refuse it, or when it falls outside the 20 newest refusals the checkpoint keeps (`REFUSED_ORPHAN_PAGES_KEPT` in `lib/stream/recording-retention.ts`). Its walk lists one page a run from where it last stopped, so after files earlier in the bucket change it may never start a page at that cursor again; a cleared page can stay on the panel until 20 newer refusals push it out. When the panel cannot be used, the manual fallback is in [Working a refused bucket page](./recording-background-worker.md#working-a-refused-bucket-page).

## Replays are included with the booking

Nothing is sold per recording. A learner watches the recordings of the booking they hold, the host can pin a past batch or run of the same plan as a source ([shared-run access](#shared-run-and-multi-batch-access)), and every recording follows the retention schedule above with no exemption. The listing, preview, consent-attestation and purchase columns and the `RecordingPurchase` model are dropped from the schema.

## Storage

Recordings live in the private R2 bucket and are served by per-request presigned links of 4 to 24 hours by recording length, so long sessions never expire mid-watch. Billed partial parts from a killed copy or an abandoned browser upload are bounded by an R2 lifecycle rule that aborts incomplete multipart uploads after 3 days; whether that rule is set cannot be seen from code, so it is an owner step (see [browser multipart upload](../storage/02-browser-multipart-upload.md#r2-settings-only-the-owner-can-apply)). An object no row names is deleted by the recordings-bucket page of `expire-recordings`. Hosts can also upload a recording of an ended session straight to this bucket ([20. Uploaded recordings](./20-uploaded-recordings.md)). The public `recordings-previews` bucket keeps its registry entry (`lib/storage/bucket-policies.ts`) only until the replay-sale columns are dropped; nothing writes to it. Documents and plan materials live in the private Supabase `documents` bucket, whose type list comes from `lib/documents/file-policy.ts`. The reasoning for the split (object size, egress cost, per-plan upload caps, one signing helper per store) is in [documents/README](../documents/README.md#storage-supabase-for-documents-r2-for-recordings) and [storage map and buckets](../storage/01-storage-map-and-buckets.md).

## References

- Design: [#2111](https://github.com/Practitionist/familiarise_web/issues/2111). Recordings follow-up: [#2084](https://github.com/Practitionist/familiarise_web/issues/2084). Cleanup: [#2112](https://github.com/Practitionist/familiarise_web/issues/2112).
- Earlier storage and visibility decision: [recording storage, retention and visibility](../decisions/2026-10-09-recording-storage-retention-visibility.md).

---

## Deprecated & Superseded Approaches

- **A "Being prepared" row read from a recording status.** The slot state `processing` was read from `RECORDING` or `PROCESSING` rows that nothing creates. Superseded by the `preparing` state, derived from the room.
- **`resolveRecordingViewer` and `readRecordingSlots`.** They resolved the viewer and read slots once per booking, so a learner page issued hundreds of serial statements and hit the platform timeout. Superseded by the pure core plus `loadRecordingViews`; delete any remaining caller.

- **Plan-wide class access.** A viewer with an entitled seat on any batch could play every batch of a class plan (`lib/stream/recording-attendee-scope.ts`, applied in the playback route), and the webinar arm let one share flag widen access to every run. Superseded by the slot-aware catch-up rule; delete the plan-wide arm.
- **Each other run as its own library card.** The learner resources route listed other runs and batches as separate cards linked to appointments the learner could not open, tripling lists for multi-batch plans. Superseded by one grouped list of the learner's own slots with catch-up rows.
- **Three different cross-run rules.** The list, the learner API (pinned to the own batch) and playback disagreed. Superseded by one rule shared by all three.
- **"Session N" labels from the still-joinable list.** Past recordings never matched a session, so labels were wrong or missing. Superseded by `AppointmentOccurrence.ordinal` and "Part k of n".
- **Per-plan storage tiers and the manual transfer route, and Supabase as a recording destination.** Replaced by automatic R2 transfer and one platform retention schedule (see [13](./13-recording-webhooks.md)).
- **Plan-level and per-profile recording lists.** `/api/consultants/:id/recordings`, `/api/consultees/:id/recordings` and `/api/plans/{classes,webinars}/:id/recordings` each applied their own cross-run rule. They are deleted along with `lib/stream/session-recordings.ts` and `lib/stream/recording-attendee-scope.ts`.
- **A re-check after unpublishing.** The delete route used to re-read purchases once after unpublishing, which a purchase landing after that read still beat. Superseded by a purchase predicate in the `EXPIRED` claim, which went with the replay sale.
- **Recording objects surviving a hard delete.** The cascade removed rows but not R2 objects. Superseded by post-commit asset deletion.
- **Erasure deleting a selected snapshot before expiring the row.** A concurrent transfer could publish a new pointer that erasure then cleared without deleting its object. Superseded by conditional expiration that returns the current pointers before vendor deletion.
- **A 30-day limit on the expert-removal notice.** The notice used to turn into "Not recorded" 30 days after the delete, so a recorded session looked unrecorded. Superseded by the retention-date rule; delete any `TOMBSTONE_DAYS` constant.
- **One library row per recording part, with the part's session label.** Superseded by one row per session that expands into its parts.
- **`lib/stream/late-join-recordings.ts`.** A separate late-join helper. The late-join rule now lives in the `loadRecordingViews` loader and the slot core; delete any import of the old module.
- **`RecordingTable` and per-row `catchUpFrom`, `notice` and `sessionLabel` fields.** The Library's flat session table and its text fields. Superseded by `RecordingTimeline` and the `LibraryRecording` state fields.
- **Catch-up dated by the source batch's start.** Superseded by the source session's own recording date.
- **A trial kept as long as its converted mentorship.** Superseded by the 1:1 rule: 90 days after the session.
- **Deleting only the R2 object and the preview clip.** The row was marked `EXPIRED` while Stream's copy stayed playable for up to 14 days and the thumbnail stayed public. Superseded by `lib/stream/recording-stream-delete.ts` and a purge that clears the thumbnail; the row keeps its Stream ids until the vendor confirms.
- **A full refund leaving 1:1 replay access on.** Entitlement was matched by profile id alone. Superseded by `paymentRevoked`; a partially refunded booking keeps access. The recordings list (`lib/api/scope/list-recordings.ts`) applies the same `isFullyRefundedPurchase` predicate and returns no thumbnail for such a booking. It read `paymentIntent` so the credit-funded case was caught too. Superseded by `playbackAccess`, because that predicate looked only at the recording's own run while playback also counts the viewer's seats on other runs.
- **Expiring every lapsed `READY` row.** One blanket `updateMany` expired a row even when its Stream lookup had failed, and 200 lookups ran at once, which is what produced the 429s. Superseded by bounded lookups and expiry on a confirmed absence only.
- **Leaving Stream's copy until its own 14-day expiry.** Superseded by the Stream-copy arm above.
- **Per-recording replay sale.** A host could list one recording with a price, copy and preview clip; buyers paid through a `recording_purchase` Razorpay order, and a sold or published recording was exempt from retention and from its host's delete. Publishing closed first, then the purchase route, the public library, the capture rail and the exemptions were deleted: recordings are included with the booking and a host can share a past batch instead. A future webinar-run listing must keep the old invariants: list only a copy that is durably ours (`AVAILABLE` on `PLATFORM`, `isDurablyOurs`), checked at listing and again at settlement; list only webinar and class recordings, never a 1:1; write the host's consent attestation in the same update that lists; serve listing metadata only on public routes, with playback only from the access-checked route; and keep a sold listing from expiring. Its publish must be a conditional write on the validated storage pointer, listing status and preview fields that answers `409 RECORDING_CHANGED` when it loses, must refuse a preview clip without a text transcript, and must map a slug clash (`P2002`) to `SLUG_TAKEN`.
- **Extra sessions left unrecorded.** The first release refused to record an extra, because the consent rules were being rewritten. Superseded by the rule above; delete any `!appointment.extraOf` check on the recording setting.
