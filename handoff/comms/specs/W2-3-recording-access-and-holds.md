# W2-3 Recording access and holds — build spec

Status: draft for the owner's review. Nothing in the repository was changed. No database, no Stream write, no email was touched.
Read on 2026-12-19 at commit `c26912aae` (branch `claude/modest-babbage-4yhwd1`).

## 0. One correction before anything else

The brief says recordings are copied to Supabase Storage. They are not. Full recordings live in a private **Cloudflare R2** bucket (`lib/stream/recording-storage.ts:1`, `lib/storage/r2-client.ts:289`). Documents live in Supabase Storage. Everything below is about R2. The 4 MB rule in `AGENTS.md` §2.5 is still met in spirit: the browser fetches the file straight from the bucket with a presigned link, and no recording byte passes through a Netlify function (`lib/stream/recording-storage.ts:63-78`).

## 0.1 Owner decisions this spec is built on (not reopened)

1. Playback waits for **our** copy. Nobody ever plays from Stream's link.
2. Recording consent is opt-in and fails closed. The consent design is in the sibling spec W2-2. This spec only lists what it needs from W2-2 (section 3.8).
3. A recording tied to a booking with an open dispute, refund case or support case is not deleted by retention until the hold ends.
4. An unpaid held seat gets no recording email. Only paid seats, by the recording's access rule.
5. An erased person's data is removed. A host's erasure waits until a just-ended group session is classified. Retention windows are in the compliance skill.

---

## 1. Facts from code

### 1.1 The life of a recording

States are `RECORDING`, `PROCESSING`, `READY`, `TRANSFERRING`, `AVAILABLE`, `FAILED`, `EXPIRED` (`prisma/schema.prisma:5943-5951`). Storage is `STREAM_S3` (Stream's copy, 14 days) or `PLATFORM` (our bucket) (`prisma/schema.prisma:5938-5941`).

| Step | What happens | Who writes it | Compare-and-set? |
| --- | --- | --- | --- |
| Host presses Record | Meeting flag set, placeholder may be created | `handleRecordingStarted`, `lib/stream/recording-handlers.ts:222-297` | Yes, `meeting.updateMany` on the flag (`:268`) |
| `call.recording_stopped` | `RECORDING` to `PROCESSING` | `handleRecordingStopped`, `recording-handlers.ts:339-347` | Yes, `WHERE status = RECORDING` |
| `call.recording_ready` | Row created or promoted to `READY`, `storageType STREAM_S3`, `recordingUrl` = Stream's signed link, `streamUrlExpiresAt` = end + 14 days | `handleRecordingReady` `:740-835`, `createReadyRecordingOrAdoptRace` `:630-668`, `resolveReadyRecordingRecord` `:670-735` | Create is guarded by the unique `streamRecordingId`; promotion is `updateManyAndReturn WHERE status IN PRE_READY` (`:714-731`) |
| Ready notice | Bell and email to seat holders, **at `READY`, before our copy exists** | `stageAndSendRecordingReadyNotifications`, `recording-handlers.ts:457-538`, called at `:829`; also from sync (`recording-service.ts:499`) and upload verify (`recording-upload.ts:459`) | At-most-once per recipient through `IdempotencyRecord` claims |
| Copy claim | `READY` to `TRANSFERRING`, attempt +1 | `claimForTransfer`, `lib/stream/recording-transfer-service.ts:144-168` | Yes |
| Copy done | `TRANSFERRING` to `AVAILABLE`, `PLATFORM`, `storagePath`, `transferredAt` after a size check | `transferRecording`, `recording-transfer-service.ts:299-345` | Yes, on the exact claim (`claimedWhere`, `:171-178`) |
| Copy failed | back to `READY` | `recordTransferFailure`, `:181-192` | Yes |
| Stream reports failure | `FAILED`, failure notice | `handleRecordingFailed`, `recording-handlers.ts:931-990` | Yes |
| Stream copy lapsed before our copy | `READY` to `EXPIRED`, `COPY_LAPSED` | `expireLapsedCopies`, `lib/stream/recording-retention.ts:446-513` | Yes |
| Retention | `READY`/`AVAILABLE` to `EXPIRED`, `RETENTION` | `expireGroup`, `recording-retention.ts:734-778` | Yes, `retainableWhere` (`:102-104`) |
| Host, organisation or support delete | any live status to `EXPIRED` | `DELETE /api/stream/recordings/:id`, `app/api/stream/recordings/[recordingId]/route.ts:338-353` | Yes, `WHERE status = <status read>` |
| 1:1 decline | discard, `DECLINED` | `lib/stream/recording-decline.ts` | Yes |
| Erasure of a 1:1 party | `EXPIRED`, `removedAt` (no `removalReason`) | `purgeSingleUserRecordingOnErasure`, `lib/compliance/erasure/scrub-user.ts:559-631` | Yes |

The copy job runs on the Netlify ticker every 15 minutes (`lib/cron/schedule.ts:73,132,295`) through `netlify/functions/recording-transfer-background.mts:8-19`. **It copies at most one recording per run, soonest-expiring first** (`recording-transfer-service.ts:547`, "Copy at most one retry-eligible recording"). That is at most 96 copies a day, and the newest recording is copied last.

### 1.2 Who may play today, and where the rule lives

The main rule is in `lib/stream/recording-slots.ts`:

- `recordingViewerOf` (`:379-403`): host if the viewer's expert profile is the plan owner or an **accepted presenter** collaborator of the plan (`:187-190`, `:307-317`); learner if the 1:1 learner, or a group seat holder; nobody if every bought payment is fully refunded (`paymentRevoked`).
- A group seat counts when the seat is `CONFIRMED` or `ATTENDED`, **or** the viewer has any `SUCCEEDED` payment on the booking that is not fully refunded (`:41`, `:1311-1316`, `isPaymentEntitled` in `lib/payments/utils/refund-balance.ts:38-43`).
- `playbackAccess` / `viewerPlaybackAccess` (`:1558-1623`) add catch-up and shared-run access.
- `PLAYABLE` is `READY`, `TRANSFERRING`, `AVAILABLE` (`:30-34`). So a recording still on Stream is listed and played.

The playback route (`app/api/stream/recordings/[recordingId]/route.ts:105-135`) checks: platform `ADMIN` plays (audited); then the rule above; then `STAFF` and organisation members with `operations.read` or `catalog.manage` get metadata only (`:81-94`). It then calls `getBestRecordingUrl` (`:204`), which returns **Stream's own link for `READY` or `TRANSFERRING`** (`lib/stream/recording-storage.ts:97-103`) and a presigned R2 link for `AVAILABLE`.

The same question is answered in **four other places**, each differently:

| Surface | Code | Rule it uses | Differs how |
| --- | --- | --- | --- |
| Ready and failed notices | `getEventAttendeeIds`, `lib/stream/recording-utils.ts:185-236` | `liveParticipant()` = `HELD`, `CONFIRMED`, `ATTENDED` (`lib/booking/participants.ts:205-209,261-268`), minus fully refunded | Includes an **unpaid `HELD` seat**; ignores the late-join floor |
| Expiry notice | `lib/stream/recording-expiry-notice.ts:28-58` | the ready audience, then filtered by `viewerPlaybackAccess` | Correct, but expensive per user |
| Removal notice | `lib/stream/recording-removal-notice.ts:19-38` | seats `CONFIRMED`/`ATTENDED` | No refund check |
| Learner sync | `RecordingService` consultee sync, `lib/stream/recording-service.ts:640-676` | `payments.some(isPaymentEntitled)` | Misses credit-funded refunds (`isFullyRefundedPurchase` handles those) and free seats |
| Rename and delete | `resolveRecordingWriteAccess`, `lib/stream/recording-write-access.ts:18-50` | reuses `recordingViewerOf` | Fine |

### 1.3 How long a recording is kept, and what deletes it

- 1:1 and trial: 90 days after the session. Subscription: 90 days after it ends. Webinar: 365 days after the session. Class: 365 days after its last session (`lib/stream/recording-retention-schedule.ts:2-9`, `recording-retention.ts:126-148`).
- An organisation may shorten this, down to 7 days (`recording-retention.ts:70`, `150-157`; set in `app/api/organizations/[orgId]/route.ts:120,471`).
- `expire-recordings` runs at 00:05, 01:05, 02:05 UTC (`docs/stream/19-recordings-lifecycle-and-access.md:87`). It scans due rows (`dueScanWhere`, `:515-565`), checks each deadline (`isDue`, `:567-586`), and expires them with `expireGroup` (`:734-778`).
- **Nothing in retention, in the delete route or in erasure reads disputes, refunds or support cases** (no match for `dispute` in `recording-retention.ts`; the delete route claims on status alone, `route.ts:338-340`).
- A week before the deadline, learners who may still play get a bell and the host gets an email (`recording-expiry-notice.ts`).

### 1.4 What happens on each event

| Event | Effect on recordings today | Evidence |
| --- | --- | --- |
| Booking cancelled, rejected, expired | Parties keep playback until the retention date | `docs/stream/19-...md:142`; rule does not read booking status |
| Full refund | Learner loses playback, list, notices | `recording-slots.ts:1316`, `recording-utils.ts:209-234` |
| Partial refund | Learner keeps playback | `refund-balance.ts` |
| Seat released (`CANCELLED`/`REFUNDED`) but payment `SUCCEEDED` and not refunded | **Learner keeps playback** (payment arm of `holdsSeat`) | `recording-slots.ts:1311-1313`, `:341-360` |
| Dispute (chargeback) opened | Nothing. Retention, host delete and erasure proceed | see 1.3 |
| Support case opened | Nothing | see 1.3 |
| Session voided (host lost time) | Recording stays playable, labelled with the make-up | `recording-slots.ts:40,445-452` |
| Erasure of a 1:1 party | Every 1:1 recording of that person is deleted with Stream's and R2 copies; group recordings stay | `scrub-user.ts:720-775` |
| Erasure blocked? | Only by disputes on the person's **own** payments (`moneyInFlightForUser`, `scrub-user.ts:196-240`). An expert's erasure is not blocked by the learner's live chargeback on the same 1:1 | |
| Organisation ends | Soft delete: recordings untouched, cap stays. Hard delete (only a money-untouched shell): `Recording.organizationId` set to null, platform retention applies | `app/api/organizations/[orgId]/route.ts:903-960`, `schema.prisma:5920-5921` |
| Collaborator removed | Loses playback at once (only `ACCEPTED` presenters count); `CREW` never plays | `recording-slots.ts:187-190`, `schema.prisma:7597-7614` |
| Offering hard-deleted | Only untouched offerings; rows cascade, files deleted after commit | `lib/booking/offering-delete.ts` |

### 1.5 What people are told

| Notice | When | To whom | Code |
| --- | --- | --- | --- |
| Recording ready (bell + email) | On Stream's `recording_ready`, before our copy | live seats incl. unpaid `HELD`, minus fully refunded | `recording-handlers.ts:457-538,829` |
| Recording failed | On `recording_failed` | same audience | `recording-handlers.ts:931-990` |
| Recording removed | After a host, organisation or support delete | `CONFIRMED`/`ATTENDED` learners | `recording-removal-notice.ts` |
| Recording expiring | 7 days before the deadline | learners who may still play (bell); host (email) | `recording-expiry-notice.ts` |
| Missed-session bell | After a no-show | the seat | `lib/booking/session-outcome-sweep.ts:660-686` (link to the library only) |

### 1.6 Links and lifetimes

- R2 playback link: presigned GET, lifetime `3600 + 2 × length` seconds, at least 4 hours, at most 24 hours (`recording-storage.ts:39-60`). Minted per request, never stored. No `Content-Disposition`, so the browser plays it inline, but anyone holding the link can save the file.
- Stream link (`READY`/`TRANSFERRING`): handed to the browser as is (`recording-storage.ts:97-103`). Its lifetime is set by Stream, not by us. It can live until Stream deletes its copy (up to 14 days, or 24-48 hours after our copy, `recording-retention.ts:867-945`).
- A refund, a removal or a seat release stops **new** links only. A link already handed out keeps working until it expires (`docs/stream/19-...md:320`).
- The player has no download button (`docs/stream/19-...md:390`).

---

## 2. Gaps

| # | Severity | Gap | Evidence |
| --- | --- | --- | --- |
| G1 | **P1** | Playback before our copy exists. `READY` and `TRANSFERRING` rows hand the browser Stream's signed link. Breaks owner decision 1. | `recording-storage.ts:97-103`; `PLAYABLE` `recording-slots.ts:30-34`; route `:204` |
| G2 | **P1** | No dispute or case hold. Retention, a host delete, an organisation delete and erasure all delete a recording while a chargeback or support case about that booking is open. The host can destroy evidence of their own session during a dispute against them. | `recording-retention.ts:734-778`; `route.ts:338-353`; `scrub-user.ts:575-577` |
| G3 | **P1** | Unpaid `HELD` seats get the recording-ready and recording-failed emails. Breaks owner decision 4. | `recording-utils.ts:203-205` uses `liveParticipant()` which includes `HELD` (`participants.ts:205-209`) |
| G4 | **P1** (becomes one with G1 fixed) | Copy throughput is one recording per 15 minutes, oldest first. Once playback waits for the copy, a busy evening can leave new recordings unplayable for hours, and the ready notice will be late. | `recording-transfer-service.ts:547` |
| G5 | **P2** | The access rule has four extra copies (ready/failed notice, removal notice, learner sync, cross-run seat query) that disagree on held seats, refunds, credit refunds and late joiners. | section 1.2 table |
| G6 | **P2** | The ready notice is sent at `READY`. With G1 fixed, the email would say "ready" while the recording still reads "Being prepared". | `recording-handlers.ts:829` |
| G7 | **P2** | A learner whose seat was released (removed or cancelled by the host) but whose payment was not refunded keeps playback, by the payment arm of the seat test. Probably wrong for a removal for misconduct; possibly right for "you paid, you keep the replay". Needs an owner answer (Q5). | `recording-slots.ts:1311-1313`, `:341-360` |
| G8 | **P2** | An expert's erasure deletes 1:1 recordings while the learner's chargeback on that booking is live; the erasure gate only counts the erasing person's own disputes. | `scrub-user.ts:196-240`, `:720-775` |
| G9 | **P3** | Signed links outlive access by up to 24 hours (R2) or days (Stream link, gone once G1 is fixed). | `recording-storage.ts:39-60` |
| G10 | **P3** | A recording past retention that is held must not stay playable to learners forever; today there is no state for "kept for a dispute, not for viewing". | design need |
| G11 | **P3** | Erasure writes `EXPIRED` with no `removalReason`, so the other party's row cannot say why. | `scrub-user.ts:575-577` |
| G12 | **P3** | 1:1 retention (90 days) is shorter than the card network window (120 days). A chargeback raised on day 100 finds no recording. Attendance proof (`MeetingPresence`) is kept 3 years, so this is a gap only if the recording itself matters. | compliance `references/retention-windows.md:40,47` |
| — | none | Voided sessions: the recording stays playable with the make-up label. This is correct; the hold covers a voided session that becomes a refund or dispute. | `recording-slots.ts:445-452` |

No P0: nothing exposes a recording to a person with no relationship to it.

---

## 3. Design

### 3.1 One access rule

One module owns the question "may this person play this recording now", `lib/stream/recording-slots.ts`. It gets one seat predicate in two forms, defined side by side and tested for agreement:

- `seatEntitled(seat, payments)` in memory, used by `loadRecordingViews`.
- `entitledSeatWhere()` as a Prisma filter, used by queries that pick recipients.

The predicate is the owner's "paid seats only": `paidParticipant()` (`participants.ts:227-259`, a confirmed or attended seat with a settled payment or none, or a held seat whose capture settled and is not being returned), **and** not refunded out in full (`isFullyRefundedPurchase`), **and** the seat is not released (`CANCELLED`/`REFUNDED`) unless Q5 says a released but unrefunded seat keeps replay.

A recording is playable by a viewer when all of these hold:

1. The recording is durably ours: `AVAILABLE` on `PLATFORM` (`isDurablyOurs`, `recording-storage.ts:21-29`). `READY` and `TRANSFERRING` read as "Being prepared" for everyone, `ADMIN` included.
2. The viewer is host, entitled learner, or a cross-run viewer through catch-up or a shared slot (unchanged rule).
3. The recording is not past its retention date. A held recording past its date is playable only by `ADMIN` (section 3.3).

Every surface calls it:

| Surface | Call |
| --- | --- |
| Playback route | `viewerPlaybackAccess` (today) |
| Library and booking recordings page | `loadRecordingViews` (today) |
| Ready, failed, removed, expiring notices | new `recordingAudience(recordingId)` in `recording-slots.ts`: one batched read of the run's seats, payments, refunds and late-join floors, then the pure core per seat. Replaces `getEventAttendeeIds` and the removal-notice query |
| Learner sync | uses `entitledSeatWhere()` instead of its own `isPaymentEntitled` filter |

`getEventAttendeeIds` is deleted, not kept as a wrapper (AGENTS.md §1.2).

### 3.2 Playback held until our copy

- `getBestRecordingUrl` returns a link only for `AVAILABLE` on `PLATFORM`. The Stream branch is deleted.
- `PLAYABLE` becomes `AVAILABLE` only. `READY` and `TRANSFERRING` join the `processing` slot state with `RECORDING` and `PROCESSING` (`recording-slots.ts:35-38,781-789`).
- Catch-up and shared slots already require our copy for shared (`:661`); catch-up candidates (`:1098`) switch to `AVAILABLE` too, so a learner is never offered a catch-up that cannot play.
- The ready notice moves from the webhook to the copy's `AVAILABLE` commit in `transferRecording` (after `completed.count === 1`, `recording-transfer-service.ts:313-345`), and stays on upload verify. The webhook and sync paths stop notifying. The per-recipient claim keeps it at most once.
- Throughput (G4): the copy run keeps its one lease but loops, copying recordings one after another until a time budget (about 10 minutes of the 15-minute background limit) is used. The `recording_ready` webhook also queues the background worker once (admission only; the lease stops a double run), so a fresh recording is usually copied within minutes. Order stays soonest-expiring first, so nothing is lost to Stream's 14-day expiry.
- A copy that fails for good (12 attempts) or lapses: the host sees it in the back-office "Needs attention" tab as today; learners see "Being prepared" until `COPY_LAPSED`, then "expired". The failed notice uses the new audience.

### 3.3 The hold

A recording is **held** while its booking (the recording's `Meeting` → `AppointmentOccurrence` → `Appointment`) has any of:

1. A live dispute on any payment of that appointment: `Dispute.status` not in `DISPUTE_INACTIVE_FOR_GATING` (`lib/payments/dispute-status.ts`), or a dispute decided less than **G days** ago (`decidedAt`, falling back to `updatedAt` for old rows). The same live-dispute set already holds support evidence (`lib/support/evidence-retention.ts:41-44`).
2. A `PENDING` refund on any payment of that appointment.
3. A support case not closed (`status` not `RESOLVED`/`CLOSED`, `deletedAt` null), or closed less than **G days** ago, that names the appointment or one of its occurrences directly (`SupportCase.appointmentId`, `appointmentOccurrenceId`) or as a subject (`SupportCaseSubject` of type `APPOINTMENT`, `OCCURRENCE`, `PAYMENT`, `REFUND` pointing at the booking, its occurrences, payments or refunds).
4. A support case on that booking with `legalHoldAt` set, whatever its status. Only an `ADMIN` can set or lift it today (`app/api/support/cases/[caseId]/route.ts:97-107`). This is the manual hold; no new hold table is needed.

G is the release grace (Q3; recommended 30 days, to cover a reopened case and the bank's pre-arbitration step).

**Where it lives.** One function, `recordingHeldWhere(now)` in a new `lib/stream/recording-hold.ts`, returning a Prisma `RecordingWhereInput` that walks the relations above. It is derived from rows that already exist, so there is no hold row to create, release or reconcile, and nothing to drift. All needed indexes exist: `Payment(appointmentId)`, `Dispute(paymentId, status)`, `SupportCase(appointmentId, …)`, `SupportCase(appointmentOccurrenceId)`, `SupportCaseSubject(subjectType, subjectId)` (`schema.prisma`, `Payment` and `SupportCase` index lists).

**Who reads it.** Every path that deletes a live recording adds `NOT recordingHeldWhere(now)` to its compare-and-set `WHERE`, so the check and the delete are one statement:

| Path | Change | When held |
| --- | --- | --- |
| `expireGroup` (`recording-retention.ts:734-778`) | `{ id in ids, ...retainableWhere, NOT: held }` | Row skipped, counted as `held` in the run result, retried next run |
| `dueScanWhere` and `warnExpiringRecordings` | exclude held rows | No "expires on X" notice while held |
| `DELETE /api/stream/recordings/:id` (host, organisation) | add `NOT: held` to the claim at `route.ts:338-340`; zero rows and the row is held → `409 RECORDING_HELD` (new code in `lib/documents/file-errors.ts`) | Host sees "This recording is kept while a dispute or support case about this booking is open." |
| Same route, `SUPPORT_ACTION` (`ADMIN`) | Not blocked by 1–3, blocked by 4 (legal hold). Q4 decides | |
| Erasure of a 1:1 party (`scrub-user.ts:720-775`) | Per Q6 | |
| `expireLapsedCopies` (`COPY_LAPSED`) | Not blocked: the file is already gone at Stream | |
| 1:1 decline discard (`DECLINED`) | Not blocked: consent says the recording must not exist (compliance skill rule 4: a hold sits on the retention axis, not the consent axis) | |

**Past its date while held.** Retention keeps the row `AVAILABLE`. The access rule (3.1, point 3) reads the retention label the loader already computes (`recordingRetentionLabels`, `recording-retention.ts:337`) and refuses non-`ADMIN` viewers once the date has passed; the slot reads "expired". When the hold ends, the next `expire-recordings` run deletes it with `RETENTION`. Nobody gets a second "expiring" notice.

**Postgres or code.** The hold is a single predicate used inside each compare-and-set. A Postgres guard trigger that re-checks it on every `UPDATE … SET status = 'EXPIRED'` would be a second copy of the dispute and case status lists in SQL. Recommended: no trigger (Q8).

### 3.4 States and transitions after this work

```
RECORDING --stopped--> PROCESSING --ready--> READY --claim--> TRANSFERRING --copied--> AVAILABLE
                                   \--failed--> FAILED            \--error--> READY
READY --Stream copy gone--> EXPIRED (COPY_LAPSED)          [hold ignored]
READY|AVAILABLE --retention due AND NOT held--> EXPIRED (RETENTION)
live --host/org delete AND NOT held--> EXPIRED (EXPERT_DELETED | ORG_ACTION)
live --ADMIN delete AND NOT legal hold--> EXPIRED (SUPPORT_ACTION)
live --1:1 decline--> EXPIRED (DECLINED)                  [hold ignored]
live --erasure (per Q6)--> EXPIRED (ERASED)
Playable to viewers: AVAILABLE on PLATFORM, before its retention date.
```

Every arrow stays a conditional `updateMany` on the prior status, as today.

### 3.5 Schema changes

None are required for the hold or the access rule: the hold is derived from existing tables and indexes.

One optional additive migration (PR 3), if the owner wants the other party told why a 1:1 recording vanished after an erasure (G11):

```
prisma/migrations/<ts>_recording_removal_reason_erased/migration.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TYPE "RecordingRemovalReason" ADD VALUE IF NOT EXISTS 'ERASED';
COMMIT;
```

No new index, so no `CREATE INDEX CONCURRENTLY` folder. If Q8 picks the trigger, it is one more additive folder with a `SECURITY INVOKER` function ending `SET search_path = public, pg_temp`.

### 3.6 Signed links

- R2 link lifetime drops from "4 to 24 hours" to a fixed **2 hours** (Q7). The player already mints a link on open; it re-mints once on a media error (`components/media/MediaPlayer.tsx` reloads on retry today), so a long webinar keeps playing while a refund, removal or released seat stops within 2 hours.
- Stream links are never handed out (3.2).
- Stream-only playback stays as today (no download button), and the link carries `response-content-disposition: inline`. Real download prevention is not possible with a plain file link; see Q2.

### 3.7 Notices

| Notice | New trigger | New audience |
| --- | --- | --- |
| Recording ready | `AVAILABLE` commit (copy or upload verify) | `recordingAudience`: entitled paid seats who may play this recording (late joiners hidden by the floor left out); host not emailed (unchanged) |
| Recording failed | `recording_failed` or `COPY_LAPSED` | the same audience, plus the host |
| Recording removed | after the delete | the same audience |
| Recording expiring | 7 days before, skipped while held | unchanged: playable learners (bell), host (email) |
| Delete refused (held) | the `409` in the manage sheet | the person who tried; no email |
| Hold starts or ends | nothing | Nobody. The learner raised the dispute or case; telling the host is support's job, not an automatic email |

### 3.8 What this spec needs from W2-2 (video access and consent)

1. No `Recording` row ever exists without the consents W2-2 requires (opt-in, fail closed), so every row this spec protects was lawfully made.
2. A decline or withdrawal that discards a recording writes `DECLINED` through the existing discard path. Holds never block it.
3. W2-2's seat test for joining a room should be the same `paidParticipant()` this spec uses, so "may join" and "may replay" agree. If W2-2 changes `paidParticipant()`, this spec follows it.

---

## 4. Collaborator and organisation scope

| Person | May play | Until when | May download |
| --- | --- | --- | --- |
| Host expert (plan owner, 1:1 expert) | Yes, every recording of their bookings | Retention date | No (stream only, Q2) |
| Accepted co-presenter (`PRESENTER`, `ACCEPTED`) | Yes, every run of the plan, including runs before they joined | While accepted, and the retention date | No |
| `CREW` collaborator | No | — | No |
| Removed, withdrawn or expired collaborator | No, from the moment of removal (a link already handed out lasts at most 2 hours) | — | No |
| Organisation owner or maintainer (`operations.read`, `catalog.manage`) | Metadata only today. Q9 | — | No |
| Organisation-funded learner (seat paid by organisation A at another host's event) | Yes, as any paid seat; refunded in full to the organisation means no access | Retention date | No |
| Individual learner (paid, or free seat) | Yes, own run, plus catch-up and shared slots | Retention date | No |
| Unpaid held seat | No | — | No |
| Refunded learner (in full) | No | — | No |
| Partially refunded learner | Yes | Retention date | No |
| Released seat, payment not refunded | Q5 | — | No |
| Platform `ADMIN` | Yes, audited | Retention date, or while held past it | No |
| Platform `STAFF` and support agents | Metadata only, audited | — | No |

---

## 5. Research

### 5.1 Indian market

- **Physics Wallah**: recordings appear within about two hours of a live class; access lasts only for the batch's validity (for example, until a fixed date such as 30 June 2027 for one NEET batch); in-app downloads work until the batch expires and downloads outside the app are discouraged. ([PW, recording missing](https://www.pw.live/news/pw-live-class-not-working-or-recording-missing-how-can-you-fix-it), [PW, TET validity](https://www.pw.live/teaching/exams/what-is-the-validity-of-pw-tet-batches-and-when-does-access-expire), [PW, download](https://www.pw.live/teaching/exams/can-you-download-tet-recorded-classes-from-pw-and-save-them-on-your-phone))
- **Unacademy**: recordings available about 24 hours after the class; downloads only inside the app, none on the website. ([Unacademy help](https://unacademy.com/helpcenter/category/81000187579/article/81000382724), [Live mentorship terms](https://unacademy.com/terms/live-mentorship-terms))
- **Scaler**: recordings kept six months after the learner's last mandatory class, with 30 days' notice before early removal. ([Scaler](https://www.scaler.com/topics/scaler-academy-reviews-what-has-changed/))
- **DPDP Act 2023 and Rules 2025**: section 8(7) storage limitation (erase once the purpose is served or consent withdrawn); Rule 8(3) keeps processing logs at least one year; section 17(1)(a) exempts processing needed to enforce a legal right or claim. ([Taxmann](https://www.taxmann.com/post/blog/data-retention-erasure-dpdp-act), [DSCI FAQ](https://www.dsci.in/files/content/documents/2025/faq-on-data-retention-and-data-erasure-v2.pdf), [PIB rules](https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf))
- **Disputes in India**: Razorpay says a cardholder may raise a chargeback up to 120 days after the transaction, and the merchant must answer each phase within a fixed window. UPI disputes run on short bank timelines (days), with RBI escalation after 30 days. ([Razorpay chargeback types](https://razorpay.com/docs/payments/disputes/chargeback-types-and-prevention.md), [Razorpay disputes](https://razorpay.com/docs/payments/disputes.md), [Razorpay UPI disputes](https://razorpay.com/blog/upi-dispute-redressal-mechanism/))
- **Consumer law**: e-commerce grievances must be resolved within one month (E-Commerce Rules 2020, rule 5); a consumer complaint can be filed up to two years after the cause (Consumer Protection Act 2019, s.69). ([Khaitan](https://khaitanco.com/thought-leaderships/Stricter-Regulations-on-E-Commerce-The-Consumer-Protection-E-Commerce-Rules-2020), [TaxClue s.69](https://www.taxclue.in/blog/section-69-consumer-protection-act-2019-limitation-period-for-complaints/))

**Indian standard:** stream in the app, access tied to the course or batch validity, in-app download at most, never a raw file. Keep evidence for at least the 120-day card window when a dispute is likely.

### 5.2 Foreign market

- **Zoom cloud recordings**: organisations set auto-delete windows (30 days to 3 years); a recording under litigation hold cannot be deleted even after its window ends. ([Duke](https://oit.duke.edu/policy/zoom-cloud-recording-retention-policy/), [UMich](https://teamdynamix.umich.edu/TDClient/30/Portal/KB/Article/3304/Zoom-Cloud-Recording-Auto-Deletion-and-Long-Term-Recording-Retention), [WSU](https://confluence.esg.wsu.edu/spaces/KB/pages/486804663/Policies+and+Compliance+-+Zoom))
- **Maven**: students keep session recordings indefinitely; the instructor removes access by deleting the recording or removing the student. ([Maven help](https://help.maven.com/en/articles/6380851-sharing-session-recordings))
- **Kajabi**: coaching recordings can be watched but not downloaded by members. ([Kajabi](https://help.kajabi.com/en/articles/12695236-manage-coaching-session-recordings))
- **Coursera (Live2Coursera)**: recordings appear in the course; learners can view online or download for offline use. ([Coursera blog](https://blog.coursera.org/live2coursera-app-for-zoom-now-live/))
- **Teachable**: no clear public statement found.
- **Card networks**: Visa and Mastercard allow 120 days from the transaction in most cases, up to 540 days for some non-receipt cases. ([Adyen](https://docs.adyen.com/risk-management/understanding-disputes/dispute-timeframes), [Chargebacks911](https://chargebacks911.com/chargeback-time-limit/), [Stripe](https://stripe.com/resources/more/chargeback-time-limits-in-the-uk))

**Foreign standard:** course platforms give long or lifetime access and mostly stream only; meeting tools delete on a schedule but let a legal hold override it.

### 5.3 Better software systems

- **Legal hold beats retention**: in S3 Object Lock a legal hold is independent of the retention period. If retention ends while a hold is on, the object stays until someone authorised lifts the hold. ([AWS Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html)) This design follows that: a hold stops every retention-axis delete; only lifting it (verdict, case close plus grace, `ADMIN` clearing the legal hold) lets retention resume.
- **One authorisation predicate**: one function decides access and every surface calls it, so the list, the player and the email cannot disagree. The repo already does this for list and playback (`recording-slots.ts`); this work extends it to the notices and sync.
- **Derived over stored state**: a hold computed from the dispute and case rows cannot drift from them; a stored hold flag needs writers in every dispute and case path and a reconciler (forbidden by AGENTS.md §1.3 for in-database facts).

**What this design follows:** Indian practice for access (stream only, tied to the booking's validity, which here is the retention date); the S3 legal-hold rule for holds; one predicate for access.

---

## 6. PR plan

Each PR updates its docs, skill and tests in the same PR: `docs/stream/19-recordings-lifecycle-and-access.md`, `docs/stream/13-recording-webhooks.md`, `.claude/skills/stream/SKILL.md`, `.claude/skills/compliance/references/retention-windows.md` and a decision record in `docs/decisions/`.

### PR 1 — One access rule; playback waits for our copy (size M, about 25–35 files, no migration)

Tests first (they fail before the change):
- `__tests__/stream/recording-playback-waits-for-copy.test.ts`: `READY` and `TRANSFERRING` return no `playbackUrl` for host, learner and `ADMIN`; the slot reads `processing`; no response body ever contains a Stream URL.
- `__tests__/stream/recording-audience.test.ts`: a table of seat kinds (unpaid held, paid held, confirmed free, confirmed paid, fully refunded, partially refunded, credit restored, late joiner before the floor, org-funded) gives the same answer from `recordingAudience`, `loadRecordingViews` and `entitledSeatWhere`.
- Extend `__tests__/stream/recording-notice-recipients.test.ts`: no ready notice on the webhook; exactly one on the `AVAILABLE` commit; unpaid held seat never notified.
- Extend `__tests__/stream/recording-background.test.ts`: one run copies several recordings until its budget; a lost claim stops the loop.
- Extend `recording-slots.test.ts`: catch-up never offers a `READY` source.

Contents: `recording-storage.ts` (drop the Stream branch), `recording-slots.ts` (`PLAYABLE`, `recordingAudience`, seat predicate), `recording-handlers.ts` (no notify at ready), `recording-transfer-service.ts` (notify at commit, loop within budget), webhook queues the worker, `recording-utils.ts` (delete `getEventAttendeeIds`), `recording-removal-notice.ts`, `recording-expiry-notice.ts`, `recording-service.ts` sync, docs.

Owner steps: none (no migration). Review the copy wording "Being prepared".

### PR 2 — Holds (size M, about 15–25 files, no migration unless Q8 picks the trigger)

Tests first:
- `__tests__/stream/recording-hold.test.ts`: each hold source (live dispute, decided dispute inside grace, pending refund, open case by `appointmentId`, by occurrence, by subject, closed case inside grace, legal hold on a closed case) holds; a decided dispute past grace does not.
- Extend `recording-retention.test.ts`: `expireGroup` skips a held row and expires it once the hold ends; no expiring notice while held.
- `__tests__/stream/recording-delete-held.test.ts`: host and organisation delete answer `409 RECORDING_HELD`; `ADMIN` delete follows Q4; decline discard and `COPY_LAPSED` still expire.
- Extend `recording-slots.test.ts`: past the date and held, only `ADMIN` plays.
- If Q6 picks "hold blocks erasure", extend `__tests__/compliance/` erasure tests.
- A `__tests__/db/` test with real rows in a rolled-back transaction proving the compare-and-set skips a held row in one statement.

Contents: `lib/stream/recording-hold.ts`, `recording-retention.ts`, the recording route, `lib/documents/file-errors.ts` (new code and copy), `RecordingManageSheet` message, erasure per Q6, docs.

Owner steps: approve the `DB Migrate` run only if Q8 adds the trigger folder.

### PR 3 — Short links and erasure reason (size S, about 8–12 files, one optional migration)

Tests first: extend `__tests__/stream/recording-playback-ttl.test.ts` (2-hour lifetime); a player test that re-mints once on a media error; erasure writes `ERASED`.

Contents: `recording-storage.ts` TTL, `components/media/MediaPlayer.tsx` / `RecordingPlayerModal` re-mint, `scrub-user.ts` reason, slot copy for `ERASED`, migration `<ts>_recording_removal_reason_erased`.

Owner steps: approve `DB Migrate` on `dev`, then `prod`, for the enum value.

### What cannot be verified without a browser or the live vendor

- How long Stream takes from stop to `recording_ready`, and Stream's own link lifetime (read-only Stream tools could list one recording to check, but a real session is needed for timing).
- The real copy time for a 2-hour recording and whether the background function's budget fits more than one copy.
- The player re-minting mid-playback when a 2-hour link expires (R2 range requests after expiry), and the "Being prepared" state in the library and booking page.
- The ready email arriving after the copy rather than at Stream's event.

---

## 7. Open questions for the owner

| # | Question | Options | Recommendation | Size | Priority |
| --- | --- | --- | --- | --- | --- |
| Q1 | How long may a paying learner play a recording? | A. Until the retention date (90 days 1:1, 365 days group), as today. B. Lifetime while the platform keeps it (needs longer retention). C. Shorter than retention (for example 30 days), keeping the file longer only as evidence | **A.** It matches Indian practice (access tied to the batch's validity), needs no new state, and the 365-day group window already beats Scaler's 6 months. Example: a class ending 1 March 2027 plays until 1 March 2028 | XS | P2 |
| Q2 | Stream only, or download too? | A. Stream only, as today. B. Host may allow download per plan. C. Download for everyone | **A.** Kajabi coaching, PW and Unacademy keep it in the app; a 1:1 is a private conversation, and a downloaded file escapes erasure and holds. A plain link can still be saved; true prevention needs DRM, which is out of scope | XS | P3 |
| Q3 | Grace after a dispute is decided or a case closes | A. None. B. 30 days. C. 90 days | **B. 30 days.** It covers a reopened case and the bank's pre-arbitration step without keeping recordings long | XS | P2 |
| Q4 | Who can lift a hold, and may `ADMIN` delete a held recording? | A. Holds end only by verdict or case close; only `ADMIN` sets or lifts a legal hold; `ADMIN` delete is blocked only by a legal hold. B. Also block `ADMIN` delete for every hold | **A.** Support sometimes must remove a recording at once (for example, it shows something harmful); the legal hold is the tool for "never delete" | S | P2 |
| Q5 | A learner whose seat was released but not refunded (removed by the host, or cancelled under a no-refund policy) | A. Keeps replay (paid for it). B. Loses replay when the seat is released | **B**, for one reason: the host removes people for misconduct, and the removed person should not keep watching others. A learner who cancels and gets no refund can raise a support case | S | P2 |
| Q6 | Does a hold block erasure of a 1:1 recording? | A. Yes: the erasure finishes everything else and leaves the held recording until the hold ends, then deletes it (DPDP s.17(1)(a) legal-claim exemption). B. No: erasure always wins | **A.** Example: a learner files a chargeback claiming the session never happened, then the expert asks to be erased; deleting the recording destroys the expert's and the platform's defence. The request stays `IN_PROGRESS` with a dated reason | M | P2 |
| Q7 | Playback link lifetime | A. Keep 4–24 hours. B. Fixed 2 hours with re-mint on error | **B.** Access ends within 2 hours of a refund or removal; the player already reloads on retry | S | P3 |
| Q8 | Back the hold with a Postgres trigger? | A. No: one predicate inside every compare-and-set. B. Yes, a guard trigger as a backstop | **A.** The trigger would copy the dispute and case status lists into SQL, a second rule to keep in step | S | P3 |
| Q9 | May an organisation owner or maintainer play recordings of sessions the organisation owns or paid for? | A. Metadata only, as today. B. Play recordings of plans the organisation owns (its own hosts' webinars and classes). C. Also play sessions where it paid a seat at another host's event | **A** now, **B** only if a customer asks. C would show other learners' faces to a company that bought one seat. Note the oddity today: catalog managers may delete (`ORG_ACTION`) what they cannot watch | S | P3 |
| Q10 | 1:1 retention is 90 days; card disputes can arrive up to 120 days | A. Keep 90; rely on holds and on `MeetingPresence` (kept 3 years) as attendance proof. B. Raise 1:1 to 130 days | **A.** The recording is rarely the deciding evidence for a no-show; presence logs are. A longer copy of a private 1:1 cuts against DPDP storage limitation | XS | P3 |

## 8. Size

Overall **M**: three PRs (M, M, S), about 50–70 files in total, at most one small additive migration (an enum value), no new table and no index. PR 1 should go first because playback-after-copy and the single audience change the notices that PR 2's holds suppress.
