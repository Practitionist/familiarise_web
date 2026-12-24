---
title: Recording screens and their APIs
type: reference
audience: engineers who change a screen or API that lists recordings
status: live
last-reviewed: 2026-12-24
---

# Recording screens and their APIs

What do the screens show, and which API feeds each one? Every learner and host screen builds its rows from the same [slot rule](03-who-may-watch.md), so a row always plays where it is listed. Each Play click fetches a playback link, and the answer is never cached.

| Screen                                  | Who                              | Feeds it                                                         |
| --------------------------------------- | -------------------------------- | ---------------------------------------------------------------- |
| Recording details page of a booking     | host or learner of the booking   | `GET /api/appointments/[appointmentId]/recordings`               |
| Recordings card on the appointment page | the same                         | the same route                                                   |
| Library, expert and learner             | the signed-in person             | `GET /api/dashboard/{expert,learner}/[id]/recordings`            |
| Library, organisation                   | members                          | `GET /api/organizations/[orgId]/recordings?scope=mine\|everyone` |
| Player                                  | a viewer                         | `GET /api/stream/recordings/[recordingId]`                       |
| Flat list, scoped                       | personal or organisation callers | `GET /api/recordings`                                            |
| Back-office Recordings                  | `recordings.read`                | `GET /api/admin/recordings`                                      |

## The Recording details page

There is one page per booking, `.../appointments/[appointmentId]/recordings`, in the expert, learner and organisation trees. `?slot=<session number>&r=<recordingId>` selects a session and a part. It lists the booking's sessions for the viewer and, for a host, an `uploads` entry for each ended session: the gate an [upload](05-uploaded-recordings.md) would fail now, whether a recording exists, and the host's live upload. If those facts cannot be read, the page still shows the recordings, without upload controls.

The card on the appointment page reads "2 of 4 sessions recorded", shows the latest part with how long it is kept, and links to it.

## The session timeline

The Library and the details page render the same component, `RecordingTimeline`, from rows built by `lib/stream/recording-timeline.ts`. There is one row for each session of the viewer's own booking, numbered and dated by their own schedule. A mentorship is ordered by date, every other booking by session number.

```text
Beginner Class · James Anderson                    Open booking
Your batch 5 Oct – 26 Oct 2026 · 4 sessions
Kept until 1 year after the last session

SESSION          RECORDING                              LENGTH
1 · Mon 5 Oct    Foundations   [Catch-up]                56 min  Play
                   Part 1 of 2                           32 min  Play
                   Part 2 of 2                           24 min  Play
2 · Mon 12 Oct   Upcoming                                  —
```

**Header.** The title is the plan and expert. The second line depends on the booking: a class reads "Your batch 5 Oct – 26 Oct · 4 sessions" ("Batch" for a host), a mentorship "Started 5 Oct · 4 sessions", and the rest show the session's date. One line says how long the recordings are kept: "Available until 30 May 2027", or "Kept while your mentorship is active, then 90 days", or "Kept until 1 year after the last session" for a running class. A row repeats it only when it differs or ends within 30 days.

**States.** A row's badge is `rowBadge` in `lib/stream/recording-copy.ts`.

| Slot state          | Row reads                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `recorded`          | No badge                                                                                                  |
| `shared`            | "From the batch that started 3 Oct"; a host reads "Shared with this batch · from …" ("run" for a webinar) |
| `catch_up`          | "Catch-up · recorded 7 Sep with another batch", dated by that recording, with a note why                  |
| `preparing`         | "Being prepared"                                                                                          |
| `upcoming`          | "Upcoming"                                                                                                |
| `not_recorded`      | "Not recorded"                                                                                            |
| `declined`          | "Not recorded · <name> declined recording", 1:1 only                                                      |
| `removed`           | "Removed by <name> on <date>"; several removers are named without a date                                  |
| `expired`           | "Expired"                                                                                                 |
| `before_you_joined` | "Before you joined"                                                                                       |
| `cancelled`         | "Cancelled", muted: every session of that number was cancelled or moved and nothing was recorded          |

Every past session is listed, then the next upcoming one, then a count of the rest. Parts expand under their row, and Play on the row starts part 1. A removed part stays as "Part 2 of 2 · Removed by …", and the row reads "1 of 2 parts available". Dates use the viewer's display zone, as booking pages do (`useZonedFormat`).

A row always opens the viewer's own booking, even when it plays another batch's recording. A host sees their own batch and any pinned batch's shared rows, never catch-up rows. The Manage sheet opens from the details page; in the expert Library, Manage is a link to it.

## The player

`RecordingPlayerModal` asks for a link when it opens, offers "Next part" within a session and has no download. It offers Retry only for failures a retry can change: server, network, storage, vendor and rate limit. A refusal or a removal shows fixed copy and no Retry. When the video reports an error, or never reaches its metadata, the player fetches a fresh link once and keeps the position. A second failure shows "This video can't be played".

Recording routes answer failures as `{ code, message }` from `lib/documents/file-errors.ts`, and the screens show their own copy for each code. The consent and recording-info routes have their own shapes.

## The Library

- The Library lists bookings that have something to show: a recording, a removal or a decline. A page holds 10 bookings, and `total` counts the ones that render, so pages always match.
- Whether a booking renders is decided in memory over the newest 200 candidate bookings, so someone with more sees the newest 200 that render.
- Cards are ordered by latest session first. Search matches a plan or recording title.
- The organisation's `everyone` scope needs `operations.read` on an active membership. It returns counts and minutes only, and ignores search and person filters, so a match cannot reveal content.
- A Library page seeds its first unfiltered page on the server (`seedLibraryPage`), so the list appears without a second request. A read over 10 seconds logs one `[Library:SLOW_READ]` line.

The flat list (`GET /api/recordings`) returns rows without URLs or object keys. A personal or member scope keeps a thumbnail only on rows the caller could play. Organisation and admin scopes return metadata only.

## Performance

A Library page costs a fixed number of database statements, however many bookings it shows. `loadRecordingViews` reads identity, bookings with sessions, pinned-run sessions, catch-up candidates and retention labels in batches, and the pure slot core then runs over them in memory. The pinned and catch-up reads are skipped when nothing needs them, and a mentorship's renewal chain is walked once per request.

Do not call a per-booking resolver in a loop: every statement crosses from the function to the database, so a page's cost follows its statement count and a loop over bookings times out.

## The back-office Recordings page

`/dashboard/<tree>/recordings` needs `recordings.read`. It shows recordings and upload sessions in one table of 50 rows, uploads first, then recordings, newest first, with the session, the host, when it was recorded or started and its state in plain words. It plays nothing and shows no object key, and links and paths are cut out of stored errors.

| Tab             | Lists                                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Needs attention | `FAILED` recordings; uncopied ones whose Stream copy lapses within 3 days or with 10 of 12 attempts used; uploads rejected in the last 7 days or stalled past expiry |
| All             | Everything, with upload sessions that are live or changed in the last 7 days                                                                                         |

The page opens on Needs attention. Search matches a booking id, a payment or order id, a plan title, or the name or email of someone on the booking. Each read writes one audit row for every organisation with a row in view, before the answer; if that fails, the read fails. The panel for bucket pages the sweep refused is in the [transfer runbook](06-transfer-worker-runbook.md#working-a-refused-bucket-page). For a row that needs attention, follow the [file runbook](../../storage/03-file-runbooks.md#a-recording-shows-as-needing-attention).

## Where in code

- `components/recordings/`, `lib/stream/recording-timeline.ts`, `recording-copy.ts`, `lib/data/recording-library.ts`, `lib/library/`.
- `app/api/appointments/[appointmentId]/recordings/route.ts`, `app/api/recordings/route.ts`, `lib/api/scope/list-recordings.ts`.
- `lib/backoffice/recordings-read.ts`, `recording-states.ts`, `components/dashboard/backoffice/recordings/`, `components/media/MediaPlayer.tsx`.

## Deprecated & Superseded Approaches

- Plan-level and per-profile recording lists (`/api/consultants/:id/recordings` and others), each with its own cross-run rule.
- One Library row per recording part, `RecordingTable`, and `catchUpFrom`, `notice` and `sessionLabel` fields.
- A "processing" state read from rows nothing creates, replaced by `preparing`, derived from the room.
- Resolving the viewer once per booking.
