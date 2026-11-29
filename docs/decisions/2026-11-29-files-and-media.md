# ADR: Files and media: where each file lives, how large files get in, and what is not shared with Elluminar

- **Status**: Accepted (owner decisions, 2026-11-29). Every rule below is **(planned)**: nothing in it is on `dev` yet. Each pull request that builds a rule removes the label from that rule and from the pages that describe it. The sections called "Today" were read from code on `dev` on 2026-11-29.
- **Date**: 2026-11-29
- **Author**: Platform engineering
- **Related**: issue #3079 (tracking: files and media productionisation: profile assets, materials, review documents, recordings and digital products); issue #2412 (replay listings: decide resale consent and visibility, then sell a webinar or class batch as one product); issue #3080 (scan uploaded files for malware before anyone else can open them); issue #3081 (video delivery after launch: captions, poster frames, per-buyer watermark, adaptive streaming and DRM); issue #3082 (digital products after launch: licence keys, bundles and a storage allowance per seller); issue #3083 (organisation verification documents: upload, staff review and retention); issue #3084 (attendance receipts for a finished webinar or class); issue #3085 (follow-ups from the files and media work: paged storage reconcile, unused sha256 column, R2 public domain, material release date); issue #3086 (decide whether a recording may play from Stream's own link before it is copied to R2); [Session documents and recordings](2026-10-12-session-documents-and-recordings.md); [Recording storage, retention and visibility](2026-10-09-recording-storage-retention-visibility.md); [Data retention windows](2026-11-01-data-retention-windows.md); [Pause scheduled jobs before launch](2026-11-06-pause-scheduled-jobs-prelaunch.md)
- **Supersedes**: nothing. It adds to the records above and replaces the replay-sale design that [Recording storage, retention and visibility](2026-10-09-recording-storage-retention-visibility.md) and [the replay marketplace page](../stream/recordings-marketplace.md) describe, once the deletion described in rule 4 lands.

## Context

Familiarise stores files in five places and handles them five different ways. Profile images, plan covers and organisation logos reach Supabase Storage through route handlers that receive the file bytes. Session documents and plan materials reach a private Supabase bucket through a presigned upload. Session recordings are copied from Stream into a private Cloudflare R2 bucket by a background job. Digital product files go straight from the browser to a second R2 bucket. Verification documents travel through a handler and are buffered again on download.

Three problems follow from that spread:

- A host who held a session off the platform, or whose live recording failed, cannot add the recording afterwards. There is no browser upload for a file of 1 GB or more.
- Image uploads never check the first bytes of the file, an organisation can store any external URL as its logo, and the organisation image bucket accepts SVG, which this app cannot clean (`sharp` is excluded from the Netlify bundle, so it cannot run inside a route).
- Erasure removes some files and leaves others: `scrubUser` (`lib/compliance/erasure/scrub-user.ts`) clears `User.image` but leaves the object in the public bucket, and does not touch verification documents, plan materials or organisation branding.

This record fixes where each file lives and how large files get in, so the pull requests that follow share one design. The full design, with the diagrams, is in the pages listed under "Where the design is written".

Vocabulary: a _presigned URL_ is a time-limited address the browser can write to or read from directly, signed by the server. A _multipart upload_ cuts one large file into numbered parts that are uploaded separately and joined by R2. A _probe_ is a read of the first and last bytes of a file to learn its container and codecs without downloading it. A _batch_ is one run of a class; a _run_ is one date of a webinar.

## Decided rules

### The storage rule

**(planned)** Small or public files go to Supabase Storage. Large or privately streamed files go to Cloudflare R2. No file bytes pass through a function: every upload, whatever its size, goes browser to storage on a presigned URL, so there is one path to reason about. The root `AGENTS.md` already requires this for any binary over 4 MB; the design applies it to every upload.

The intro video and the consultant cover image are public and sit on cached public pages, where an expiring presigned link cannot live, and R2 has no public domain configured. They therefore go to a new public Supabase bucket, `profile-media`, not to R2.

Review threads (`AppointmentDocument`), product file lineage (`DigitalProductAsset`) and the recording lifecycle (`Recording`) keep their own tables. A generic asset table was rejected: it would need a polymorphic owner and four state machines with different retention, versioning and erasure rules. The one new shared table is `MultipartUpload`, a short-lived session that is never the system of record for a file.

SVG is removed from the `organization-images` allow-list. The app cannot sanitise SVG, and an SVG can carry script.

### The eight owner decisions

| #   | Decision (all **(planned)**)                                                                                                                                                                                                                                                                                  | Alternative rejected                                                                                                                           | Why it was rejected                                                                                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Elluminar is a separate product. Familiarise sells live time (1:1, webinars, classes). Elluminar sells graded learning and is the only one that issues skill credentials. Nothing is shared. Video inside a digital product is a flat, ordered file list.                                                     | Modules, lessons, progress tracking, drip release, quizzes, certificates and a server-side playback position in products.                      | Each of those is Elluminar's product. Building them here would make two products that overlap.                                                                                                                                                                                                |
| 2   | A host uploads a recording as MP4 straight to the existing R2 recordings bucket in resumable parts. A file that is not H.264 video with AAC audio (or no audio) in an MP4 container is refused.                                                                                                               | A hosted video vendor that transcodes any format and serves adaptive streams; or no upload at all, so recordings stay live-capture only.       | A vendor adds a data processor, a second player and a second storage lifecycle to keep in step with retention and erasure, and R2 already delivers at no egress charge. With no upload, a session that failed to record, or was held elsewhere, has no recording.                             |
| 3   | Four additions: files for one session of a class or webinar (optionally one batch); profile media uploads (consultant cover image, display image uploader, certificate file on a certification, intro video); organisation-owned digital products; video files in digital products.                           | Hardening only, with none of the four additions.                                                                                               | The owner chose to build all four; everything beyond them is an issue with a proposed design (issues #3080 to #3086).                                                                                                                                                                         |
| 4   | Replays are share-only. Recordings stay included with the booking. A host can pin a past batch of the same plan as a recording source for another batch. The per-recording sale code, which no screen reaches, is deleted.                                                                                    | Keeping the per-recording replay sale; a listing that sells a whole webinar run; a listing that also sells a class batch as a recorded course. | Selling a recording is a different purpose from recording for enrolled learners, and its consent question is open (see "What the replay research found"). A class batch sold as a recorded course is Elluminar's product. A webinar-only listing stays as the post-launch form (issue #2412). |
| 5   | A 1:1 recording upload needs the learner's existing `GRANTED` `RecordingConsent` row for that meeting. A group upload (webinar or class) needs the host's attestation, stored as `Recording.uploadAttestedAt`.                                                                                                | Hold the upload until the learner approves it from a notification; or allow no uploads for 1:1 sessions.                                       | An approval step adds a pending state, a notification and an expiry sweep. Refusing every 1:1 upload loses a recording the learner already agreed to. Requiring the consent the lobby already records needs no new flow and is the strictest reading of today's opt-out rule.                 |
| 6   | Certificate files are readable by their owner and by verification staff only. The public profile shows a "Document on file" badge.                                                                                                                                                                            | Any signed-in user may open the file; or the consultant chooses per file.                                                                      | Degree and licence scans often carry personal details, so they are not shown to other accounts. A per-file switch can be added later without changing where the file is stored.                                                                                                               |
| 7   | Linked verification documents are deleted 180 days after the verification decision.                                                                                                                                                                                                                           | Keep linked documents with no end date, as today.                                                                                              | A document with no retention window has no data class under the retention rules. 180 days is the proposed window and the owner can change the number.                                                                                                                                         |
| 8   | Pull requests that touch money land last: organisation-owned products and the deletion of the replay sale code. Another change is editing `lib/payments/payouts/**`, `app/api/webhooks/utils.ts` and `lib/payments/operations/refund.ts`, and the money pull requests wait for it so the two do not conflict. | Landing the money pull requests in schema order.                                                                                               | Two sessions editing the same payment files would collide.                                                                                                                                                                                                                                    |

### Elluminar boundary

**(planned)** A digital product that holds video is a list of files with an order. It has no lesson tree, no completion state, no quiz and no certificate. The player (a new `MediaPlayer` component under `components/`) is told a URL; it stores no playback position on the server. A credential is issued by Elluminar only. Familiarise may later issue an attendance receipt for a finished session (issue #3084) but it is worded as attendance and is never a credential.

### Recordings

**(planned)** The upload path, the consent gate, the verify transaction and the sweeps are in [Uploaded recordings](../stream/20-uploaded-recordings.md). The browser multipart mechanism is in [Browser multipart upload](../storage/02-browser-multipart-upload.md). Three rules are decided here and not elsewhere:

- An uploaded recording is another part of the session: it is a `Recording` row on the same `Meeting`, and it follows the existing retention, host delete and erasure paths because those key on `storagePath` and `storageType`.
- Sharing never extends a source recording's retention. When the source expires, the viewer falls back to their own states.
- The sold-recording exemption in retention (`recordingRetentionDeadline` returns no deadline for a published or purchased replay) goes away with the sale code, because nothing can be sold.

## What the replay research found

These are findings from a public-web pass, recorded to justify rule 4. They come mostly from vendor pages, vendor comparisons and third-party summaries, not from the law and not from the platforms' contracts. The pages were not re-opened when this record was written, so each is indicative.

- **Cohort platforms include recordings with enrolment.** Maven keeps them available indefinitely. Scaler keeps them for the length of the course. Topmate cohorts record automatically into the course library.
- **Selling a replay separately is a webinar pattern.** Topmate lists a webinar recording as a digital product. Event tools sell a replay add-on or extended access.
- **Recording for enrolled learners and reselling a recording that shows learners are different purposes.** Resale therefore needs its own, specific consent. No source settled the question under the Digital Personal Data Protection Act, 2023, and it needs counsel before any resale is built (issue #2412).
- **Vendor comparisons report that Teachable, Kajabi and Thinkific serve plain HLS with page-level download blocking and no DRM.** This supports the design's stance that `controlsList="nodownload"` on the player is a deterrent and not protection, and that no DRM is built now (issue #3081 holds the later options).

## Consequences

- One new table (`MultipartUpload`), three schema pull requests (additive and relaxing changes first, the money tail second, the contract that drops the replay sale columns last), and one new public bucket (`profile-media`). The schema is in the design; this record does not copy it.
- Five shared building blocks land with their first consumer and never alone, because `knip` and the root `AGENTS.md` reject unused exports: browser multipart to R2, the MP4 probe, presigned image upload, the upload UI kit and the media player.
- No new scheduled job. Sweeps fold into `expire-recordings`, `reconcile-document-storage`, `sweep-verification` and `reconcile-digital-product-storage`.
- Erasure gains a fan-out over every file store (see the diagram in [Files and media: the high-level design](../start-here/11-files-and-media-hld.md)). A failed vendor delete fails the erasure so it stays retryable.
- The two R2 buckets need owner-run settings that no pull request can apply (see "Steps only the owner can do" in the HLD).
- The replay marketplace page is reduced to a "Deprecated & Superseded" entry in the recordings doc when the sale code is deleted. Its five invariants stay as requirements for a later webinar listing (issue #2412).

## Where the design is written

| Page                                                                              | What it holds                                                                                            |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [Files and media: the high-level design](../start-here/11-files-and-media-hld.md) | The storage rule, the map, one worked example per kind of file, the shared blocks, the erasure fan-out.  |
| [Storage map and buckets](../storage/01-storage-map-and-buckets.md)               | The bucket registry as it is today, the buckets outside it, key conventions, and the planned image path. |
| [Browser multipart upload](../storage/02-browser-multipart-upload.md)             | The multipart session, its state machine, its sequence, the invariants and the R2 settings.              |
| [Uploaded recordings](../stream/20-uploaded-recordings.md)                        | The host upload, its gates, the verify transaction, the sweeps and batch sharing.                        |

## Not verified here

- Every "Today" statement is from reading code on `dev`, not from running it.
- The research findings come from search results and vendor pages that were not re-read.
- Whether the Supabase project's upload limit allows 50 MB objects is not known; the owner confirms it.
- Whether the R2 recordings bucket has a lifecycle rule today is not visible in code. An older page says it aborts incomplete multipart uploads after 7 days; the design sets 3 days on both buckets.
- Resale consent under the Digital Personal Data Protection Act, 2023 needs counsel.
- The tax code (SAC) for the new `VIDEO` product category is pending the accountant's confirmation. The repo will use the code of the other downloadable categories until then; the confirmed value is not held in this record.
