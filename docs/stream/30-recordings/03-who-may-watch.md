---
title: Who may watch a recording
type: explanation
audience: engineers who change playback, recording lists or recording notices
status: live
last-reviewed: 2026-12-24
---

# Who may watch a recording

Which recording does a person see for each session, and may they play it? One server rule, `lib/stream/recording-slots.ts`, decides both what the lists show and what playback signs, so whatever a list offers plays. Recordings are private by default. They are included with a booking, and nothing is sold per recording.

## Who may play, by session type

| Session                             | Who may play                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 1:1 consultation, mentorship, trial | The two sides of that booking                                                                                 |
| Webinar                             | Attendees of the run; the run the host pinned; catch-up from another run only when the plan shares recordings |
| Class                               | Members of the batch; the pinned batch; catch-up from another batch for sessions theirs lacks                 |

A host here is the plan owner or an accepted co-presenter; an expert whom an organisation assigned to a session, and who is neither, is not one. A platform `ADMIN` may play anything, and every such read is audited before the answer is built. `STAFF` see metadata only, and so does an organisation member with `operations.read` or `catalog.manage` for the organisation's recordings: no URL and no thumbnail, which is a frame of the session. The permissions are `recordings.read` (`ADMIN` and `STAFF`) and `recordings.play` (`ADMIN`), resolved by `lib/stream/recording-operator-access.ts`. An audit row goes to `OrgAuditLog` for a tenant's recording and to `SystemEvent` always. If it cannot be written, the read is not served.

## Shared-run and multi-batch access

A plan has runs (webinars) or batches (classes). Each has one booking with seats and numbered sessions, and each session has one meeting with zero or more recordings. A session's number is `AppointmentOccurrence.ordinal`, which a reschedule keeps, so session 3 of one batch matches session 3 of another. The title comes from the plan's content of that order, or "Session 3".

A learner sees one row for each session of their own booking. The rule is: your own recordings, else the run your host pinned, else, for a session that ended with nothing to play, a catch-up. Other batches never appear as cards of their own.

- **Own recordings** of a session are ordered by the session's start, then by recording time, as "Part 1 of 3". After a voided session and its make-up, the make-up parts are marked.
- **The pinned source** fills any session with nothing of its own, even before the learner's session has taken place. Only copies in our storage are shared, and only the directly pinned run is read: its own pin is never followed. The row reads "From the batch that started 3 Oct".
- **Catch-up** fills a session of the learner's that has ended, was cancelled or was voided with nothing playable, whatever the reason. It takes the same-numbered session of the other run that ended most recently and has something to play, ties broken by booking id. Classes always allow it; webinars only with `shareRecordingsWithAllAttendees`. It is never offered for an upcoming session, so nobody watches ahead of their own batch.

### Source resolution for one slot

```mermaid
flowchart TD
  accTitle: Which recording fills a session row
  accDescr: A late joiner's earlier sessions are hidden. Otherwise the viewer's own recording comes first, then the pinned run, then for an ended session a catch-up, and else the row states why there is nothing.
  S["One session of the viewer's booking"] --> F{"Joined later, and the class hides earlier sessions?"}
  F -- yes --> BJ["Before you joined"]
  F -- no --> O{"Own playable recording?"}
  O -- yes --> REC["Own parts"]
  O -- no --> P{"Pinned run has this session in our storage?"}
  P -- yes --> SH["Shared parts"]
  P -- no --> E{"Own session over?"}
  E -- no --> UP["Upcoming"]
  E -- yes --> W{"Recorded, file still awaited?"}
  W -- yes --> PR["Being prepared"]
  W -- no --> C{"Learner, plan allows, another run has it?"}
  C -- yes --> CU["Catch-up parts"]
  C -- no --> N["Not recorded, declined, removed, expired or cancelled"]
```

**Being prepared** is derived and never stored (`fileAwaited`): the room started a recording, has no `Recording` row, and less than two hours have passed since it closed. The ready event makes the row playable, a failed event makes it "Not recorded", and so do two hours, the age at which the [reconciler](02-storage-and-retention.md#recordings-stream-never-announced) starts looking. A session recorded under an extension is not over until the extension ends. In a 1:1 with an erased party no file is awaited, because one that arrives is discarded.

**Example.** A webinar room closes at 19:00 IST. At 19:05 attendees read "Being prepared", and at 19:12 the file arrives. Had it never come, the row would read "Not recorded" from 21:00.

## The play check

`GET /api/stream/recordings/[recordingId]` asks `viewerPlaybackAccess`, the single-recording form of `playbackAccess`.

```mermaid
flowchart TD
  accTitle: May this person play this recording
  accDescr: An admin or host may play. A learner may play what their booking lists, else what another of their runs lists as catch-up or shared. Otherwise staff and organisation roles get metadata and everyone else is refused.
  R["Recording requested"] --> A{"Platform ADMIN, or host of its booking?"}
  A -- yes --> OK["Return a playback link"]
  A -- no --> P{"Learner of its booking, and their view lists it?"}
  P -- yes --> OK
  P -- no --> X{"Another run of the viewer's lists it as catch-up or shared?"}
  X -- yes --> OK
  X -- no --> L{"Hidden because they joined later?"}
  L -- yes --> R1["403 LATE_JOIN_HIDDEN"]
  L -- no --> M{"STAFF, or organisation metadata role?"}
  M -- yes --> MD["Metadata only"]
  M -- no --> R2["403 FORBIDDEN or OWN_RECORDING_AVAILABLE"]
```

`OWN_RECORDING_AVAILABLE` means the viewer's own run has that session, so another run's recording is not theirs to play. To a viewer an expired recording answers `410 GONE`, and so does one whose Stream copy lapsed before ours existed; staff and organisation roles still read an expired one's metadata. Playback through another run requires an entitled seat on that run, re-checked on every request; nothing else of a pinned run is admitted.

**Playback links** (`getBestRecordingUrl`, `lib/stream/recording-storage.ts`). An `AVAILABLE` recording plays from R2, through a link signed for that request and never stored. Organisation exports strip URLs and keys by an allowlist, and no list or page payload carries an object key, apart from the back office's [refused pages](06-transfer-worker-runbook.md#working-a-refused-bucket-page), which names files that no row owns.

## Seats, refunds and late joiners

A learner on a group run watches while the room's own seat rule admits them. A learner who left keeps the run's recordings while part of their payment is kept (`holdsRecordingSeat`, `lib/stream/recording-seat.ts`).

| Learner on a group run                                       | Room | Recordings |
| ------------------------------------------------------------ | ---- | ---------- |
| Confirmed: payment succeeded, free, or organisation-funded   | yes  | yes        |
| Held, and the capture has settled                            | yes  | yes        |
| Held but still in checkout, or the capture is being returned | no   | no         |
| Confirmed, refunded in part                                  | yes  | yes        |
| Left, part of the payment kept                               | no   | yes        |
| Refunded in full                                             | no   | no         |

A capture that was left to a person counts once staff have recovered it into a confirmed seat.

**A full refund ends playback, 1:1 or group** (`isFullyRefundedPurchase`), and the page says so in one line. A payment still reads `SUCCEEDED` after a refund, so its refunds are subtracted, pending ones included. A free seat with no payment, a seat sponsored in another name and a repurchase keep access. An organisation-paid seat in the learner's name gets no exception. A credit-funded booking loses access when its whole credit is restored, not on a partial return of session credits.

**Late joiners.** With `lateJoinersGetPastRecordings` off, a class hides the sessions that started before the learner's seat joined, on their own batch and on a pinned one. A catch-up or shared slot from another of their runs still plays, so it wins over the refusal. A session is dated by its last live sitting, so a seat that joined between a voided session and its make-up gets both recordings.

### Notices follow playback

The recording-ready and recording-failed bells and emails go to the two sides of a 1:1, or to the live seat holders that playback admits (`getEventAttendeeIds`). Someone in checkout, refunded in full, or on a session hidden from late joiners gets none. A seat paid after the file was ready gets no notice of its own, and finds the recording on the booking's page. A later pass announces it only to people not told before.

## Pinning a source

A host can name another batch or run of the same plan as the source for theirs ("Share recordings from"), so a later batch can follow along before its own sessions. The picker (`RecordingSourcePicker`) appears once another run of the plan has held a session.

- `GET` and `PATCH /api/bookings/{classes,webinars}/[id]/recording-source` are for the plan owner, staff and admins; anyone else gets `404`. A co-presenter cannot set it. The body is `{ sourceId }`, or `null` to clear.
- `setRecordingSource` locks the plan row and writes with one `updateMany` whose `WHERE` repeats the caller's plan and requires another live run of the same plan with a started, uncancelled session. It refuses with `SHARE_SOURCE_SELF`, `SHARE_SOURCE_OTHER_PLAN` or `SHARE_SOURCE_NOT_STARTED`. The CHECKs `class_shared_recordings_not_self` and `webinar_shared_recordings_not_self` back the first.
- Each option reads "Batch that started 3 Oct 2026, 10:00 am", in India time, with the number of sessions it would share. Options that would read the same gain their learner count, then their creation order.
- Sharing never extends retention. When the source expires or is deleted, the slot falls back to the viewer's own state.

**Example.** Hannah Anderson's batch B1 held session 3 on Saturday 17 October 2026 at 10:00 IST and recorded it. Batch B2 holds session 3 a week later, and Hannah pins B1. On Monday 19 October Charlotte Brown, on B2, sees B1's recording in slot 3. From Saturday 24 October, once B2's own recording exists, she sees that one instead. If her seat is refunded, playback refuses her at once.

## Who may rename or delete

`resolveRecordingWriteAccess` (`lib/stream/recording-write-access.ts`) allows the session's assigned expert, the plan owner and accepted co-presenters; a catalog manager of the organisation that owns a webinar or class plan, never of a 1:1; and a platform `ADMIN`. On an organisation's webinar or class plan the expert keeps this only while its active expert, and a co-presenter unless it has suspended them (`mayHostSession`); an upload, a stop and the pinned recording source ask the same. Watching does not change with it. What a delete does is in [storage and retention](02-storage-and-retention.md#removing-a-recording).

## Decisions

### Why an extra session's recording follows its booking

**Decided** 23 December 2026 by the owner. **Enforced by** `withParentPlan` and `governingBooking` (`lib/booking/extra-sessions.ts`).

A free extra session is a booking of its own with one session, linked to its class or mentorship. Learners see it as part of that booking, so its recording obeys it: the plan's recording setting and consent rules, the seat and payments of the parent, and the class's late-joiner setting. The copy of a learner on the extra only marks them busy and opens nothing. An extra's numbering starts at 1 again, so it is never filled from another batch, never fills one and cannot be a pinned source.

**Example.** Charlotte holds a seat in a class whose Extra 1 is recorded. She finds it under "Extra 1" on the class page and in her Library. Extra 1 does not fill anyone's Session 1.

### Why nothing is sold per recording

**Enforced by** there being no purchase model or publish route.

A recording is included with the booking, a host can share a past batch, and every recording follows the retention schedule with no exception for a sold one. A future listing of webinar runs would have to keep these rules: list only a copy that is in our storage, checked at listing and at settlement; never a 1:1; record the host's consent attestation in the same write that lists; serve only metadata on public routes; keep a sold listing from expiring; publish by a conditional write on the file, listing status and preview, answering `409 RECORDING_CHANGED` to the loser; refuse a preview clip without a transcript; and answer a taken slug with `SLUG_TAKEN`.

## Where in code

- `lib/stream/recording-slots.ts`: the slot rule (`buildRecordingView`, `pickSharedSources`, `pickCatchUpSources`, `playbackAccess`, `loadRecordingViews`).
- `lib/stream/recording-seat.ts`, `recording-utils.ts`, `recording-sharing.ts`, `recording-write-access.ts`, `recording-operator-access.ts`.
- `app/api/stream/recordings/[recordingId]/route.ts`, `app/api/bookings/classes/[classId]/recording-source/route.ts` and the webinar route beside it.

## Deprecated & Superseded Approaches

- Plan-wide access, where a seat on any batch played every batch (`recording-attendee-scope.ts`).
- Each other run listed as its own Library card, and lists that applied a cross-run rule of their own.
- "Session N" labels taken from the list of still-joinable sessions.
- A per-recording replay sale (`RecordingPurchase`, preview clips, sold recordings exempt from retention and delete).
- A full refund leaving 1:1 replay access on.
- Extra sessions that were never recorded.
