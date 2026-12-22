# W2-7 — outside review round 3 on #3588 (head 9e6039f19, merged with dev c26912aae)

## Verdicts (written before any code change)

1. **P0, recovery can mark Stream erasure complete without confirming the task — real.**
   The scrub stages a principal `StreamRevocationOutbox` row (`lib/compliance/erasure/scrub-user.ts:1598`) beside the `STREAM` vendor step. When the post-commit attempt never ran or failed, the revocation drain re-drives the principal row through `eraseStreamPrincipalFootprint` and drops the task id it returns (`scripts/cleanup/retry-moderation-enforcement.ts:505`). It runs before the vendor steps whenever the first vendor slice is another vendor, or when the `STREAM` step is not yet due. The vendor step then issues a second `deleteUsers`; a 404 / code 16 comes back as `null` and `issuedDeletionOutcome(null, prior)` settles `SENT` because the stored payload holds no task (`lib/compliance/erasure/stream-deletion.ts:46`). A second, smaller hole on the same path: a crash between Stream accepting the vendor step's delete and the step's write loses the task id, and the next attempt's "not found" settles too.
2. **P0, people erased before deployment keep identifying review text — real (code path); no such people exist.**
   `scrubUser` returns early for an already-erased account (`scrub-user.ts:1337`) and only retries the vendor legs; `anonymiseOwnReviewsTx` (`kept-records.ts:39`) and the cache purge run only in the first scrub. Both live databases have 0 users with `erasedAt`, so nobody is affected today; the path is still wrong.
3. **P1, a terminally failed completion notice keeps the address and message — real.**
   `stageCompletionNoticeTx` redacts only a held or suppressed notice (`notices.ts:77`); `attempt()` dead-letters a terminal failure without a provider id; the sweep's pass selects only rows with a `resendId` (`notices.ts:154-158`). Such a row keeps the address and body until the 90-day dead-letter prune.
4. **P1 (HOLD), a late webhook for a legacy batch restores an erased recipient's address — real in code, no data.**
   The scrub removes the address from batch payloads (`mail-footprint.ts:181`). Batch messages have no `EmailOutbox` row, so `scrubErasedMessageEventsTx` (`notices.ts:125`) finds nothing for their provider ids, and the webhook stores the recipient and the full payload (`app/api/webhooks/resend/route.ts:218-227`). Both databases hold 0 `EmailBatchOutbox` rows; #3603 stops writing them and #3605 drops the table.

## HOLD options for finding 4

What the webhook stores today for every event: `EmailEvent` with `svixId`, `resendId`, `type`, `recipient` (the first normalised `to`/`email`) and the whole verified payload (to, from, subject, click link, bounce message). Suppression and the newsletter withdrawal read the recipients from the event in memory (`applyRecipientEffects(tx, eventRow.id, type, data, recipients)`), never from the stored row, so the stored copy is not what keeps an address unmailable. The only readers of stored events are the ops digest (latest `receivedAt`) and the retention prune.

- **(a) Store an untied event minimised (S).** When no `EmailOutbox` row holds the event's `resendId`, store the marker of the recipient and the same kept fields as the erasure scrub. Suppression and newsletter withdrawal keep working (in-memory recipients; `EmailSuppression` keeps the address as today). Cost: every untied event loses its address and content, which today is newsletter batch traffic and the rare event that arrives before its row's id is written; nothing in code reads those, but support loses the raw payload for them. About 20 lines in the erasure helper plus one test.
- **(b) Keep a redacted provider-id association for batch deliveries (M).** Store the provider id per batch message (with a digest of the address) when the batch sends, and scrub on ingest like individual mail. Needs a schema change and a writer in the batch relay, which #3603 is removing.
- **(c) Leave it (none).** No legacy batch exists in either database, #3603 removes the writer and #3605 drops the table, so no event can arrive for one.

Recommendation: (c), because the window is empty and closing on its own; (a) if the owner wants defence in depth that also covers the pre-association window for any future bulk sender.

## Inline threads (posted 08:22 UTC)

1. **"Keep deletion unconfirmed if the Stream task ID was never saved" (`stream-deletion.ts:60`) — real; the smaller hole above.** Fixed with the P0: `runStreamDeletionStep` writes `streamDeleteIssuedAt` on the step before calling Stream; a later attempt that finds it with no task id records a failure on "not found" (owed, retried, then dead-lettered for an operator) and never `SENT`. Test: the step's payload is left as the intent alone, as after an interruption before the task-id write, then Stream answers "not found": the step is not `SENT` and the request stays `IN_PROGRESS`.

2. **"Erase replies and report reasons written for organisation-owned products" (`kept-records.ts:75`) — real in code; HOLD.**
   - Who it is shown as: the public product card heads a reply "Reply from {sellerName}" (`components/digital-products/reviews/ReviewItem.tsx:49`), the product's seller, which for an organisation's product is the organisation, never the person. The report reason is shown only to staff and to the product's managers.
   - Who wrote it is recorded nowhere: `requireProductManager` (`lib/digital-products/creator.ts:137-165`) admits any organisation member who may write its catalogue, and `replyToReview` / `reportReview` (`lib/digital-products/reviews.ts:225-305`) write `replyBody`/`repliedAt` and `reportReason`/`reportedAt` with no acting user, no column and no audit-log row.
   - Options:
     - **(a) An organisation's reply or report reason is the organisation's statement, and stays (S, docs only).** One paragraph in the erasure docs. Cost: words a person typed stay under the organisation's name after that person's erasure, if they named themselves in it.
     - **(b) Record who wrote it from now on, and scrub by it (M).** Two nullable columns (`replyAuthorUserId`, `reportedByUserId`) in a new migration, both writers and the two routes pass the session user, the scrub clears text written by the erased person on any product, the inventory and docs change. Existing rows stay unattributed (0 organisation product reviews with a reply or report would need checking before merge).
     - **(c) Record who wrote it, for audit only, and keep the text (M, slightly smaller than b).** The same columns and writers, no scrub change; answers "who said this" for moderation, but the text still stays.
   - Recommendation: (a). The reply is published as the organisation's, the platform treats organisations as not data principals, and (b) adds a schema change for text that names the organisation's side by design; choose (b) if the owner wants any person's typed words gone wherever they appear.

## Fixes (test first)

- Red on the tests commit `8804e382f` (the merged head before any fix): 4 of 55 database tests failed in `self-service-deletion` and `erasure-kept-records`, each on its assertion (a second, unrecorded delete; a "not found" after an unrecorded task settled the step; a terminal notice kept its address; an already-erased account kept its review text and reply).
- P0 Stream: `runStreamDeletionStep` (`lib/compliance/erasure/stream-deletion.ts`) is the only issuer, used by the scrub, the operator re-run and the drainer; it does nothing once the step is `SENT`, polls a recorded task, else writes `streamDeleteIssuedAt` before calling Stream. The scrub stages no revocation row for the person themselves and the revocation drain no longer calls Stream for one (`scripts/cleanup/retry-moderation-enforcement.ts`). "Not found" settles only a first delete; after an issued, failed or unrecorded one the step stays owed for an operator. No read-only Stream call proves an unrecorded task's messages are gone (`queryUsers` would show the user record, not the messages), so none is used.
- P0 already-erased: the early branch of `scrubUser` runs `anonymiseOwnReviewsTx` in a transaction and purges the review, expert and product pages (`productsShowingTheirWords`). 0 erased users in either database, so no backfill.
- P1 terminal notice: `scrubSentCompletionNotices` also redacts `FAILED`/`DEAD_LETTER` completion notices with no `resendId`.
- The first green run found that an operator re-run after the step was `SENT` re-issued the delete and, with the intent marker present, reported a failure: a settled step now issues nothing. Fixed in `b0a06c5d5`.
- HOLD batch webhook: owner chose (c), leave it; recorded in the PR body.

## Takeover outcome (18 December)

- Checked the previous builder's fixes in code and tests: finding 2 (already-erased scrub and purge), finding 3 (terminal notices redacted) and the single-issuer part of finding 1 were closed as described.
- Finished finding 1: two attempts could still both see no mark and both delete; the second's "not found" then settled the step while the first task ran. The step now revokes and freezes, then writes `streamDeleteIssuedAt` only over the payload it read (an attempt that loses issues nothing, held five minutes), then deletes. A revoke or freeze failure records no delete. `eraseStreamPrincipalFootprint` split into `prepareStreamPrincipalDeletion` + `deleteStreamPrincipal` (`streamPrincipalCalls`).
- Red first: `f7249f108` failed 2 of 2 new database pins on the previous code (step `SENT` while the task ran; `RETRY` instead of `SENT` after a stop before the delete). Policy-page pin failed 1 of 2 before the copy change.
- Merged dev `7bcb8057f` (#3564, #3607); conflict only in `docs/compliance/02-dpdp-and-privacy.md`, both sides kept. Reviews policy section 9 now says the words go and the star stays.
- Final head `85b7cf77b`, pushed: jest 2177/2177 suites, 23543/23543 tests; cold tsc, eslint, prettier, archaeology, session links rc 0; database tier 20/20 suites, 230/230 tests, check-migrations ok. 46 files changed in the PR.
- PR body updated with six "Outside review 3" rows; thread 4974813385 resolved.
