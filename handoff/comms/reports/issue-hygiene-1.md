# Issue hygiene, round 1

Checked against `dev` checkout at `16319870b`.

## Filed
- #3546 [chat][moderation][P3] Chat safety, done last: flag contact details, turn giphy off, digest class chats, lock reported messages
- #3547 [notifications][P3] Replace Novu with a Postgres inbox for the bell, when a trigger fires
- #3548 [notifications][jobs][P2] Run the email relay every 5 minutes, required mail first, with a time limit
- #3549 [support][dashboard][P2] One "Needs you" inbox for staff ...
- #3550 [reviews][notifications][P2] Ask for a review by email when an engagement ends
- #3551 [chat][moderation][P2] Rework blocking a user ...
- #3552 [notifications][P3] Announcements: target by role or organisation, recall queued posts, show delivery counts
- #3553 [stream][support][tech-debt][P3] Remove dead states and stale comments found by the December audit

No duplicates found by the pre-file searches. Related open issue noticed: #3299 (back-office redesign, navigation and badges); cited in #3549 as related, not a duplicate.

## Closed (each with an evidence comment)
- #3059 completed: `flowReason`/`flowReasonAt` on `SupportCase` in `prisma/schema.prisma` (lines 369, 371); in `prisma/migrations/0_baseline/migration.sql` lines 597-598; the index is at line 4133 and `@@index([appointmentOccurrenceId])` in the schema.
- #705 not planned: the issue is a parking note; last comment defers the remaining three items. Dedupe: `WebhookEvent.eventId @unique` (schema, `WebhookEvent_eventId_key` in baseline migration); `lib/webhooks/event-log.ts` and `lib/stream/webhook-receipt.ts` treat a unique violation as a replay.
- #1135 not planned: owner rejection is the first lines of the issue body (15 Dec 2026); a later comment keeps Priority DM deferred.
- #2574 not planned: handoff note; every queue item maps to #2561, #2563, #2578, #2572, #2568, #2456, #2562, #3234 (Resend Pro), #2450, #2586, #2577. Seed hygiene is in #2572; the `/refund` legal sign-off is in #2456. PR-E #2595 is merged.

## Link comments
Posted on #3143 and #3144.

## Mismatches between the spec's facts and the code
- Consent route: the spec pointed at `app/api/stream/recordings/`; it is `app/api/meetings/[meetingId]/recording-consent/route.ts`. That route DOES stop a live recording on decline (`stopRecordingOnConsentDecline`), so the comment in `lib/stream/recording-consent.ts` is stale. Stated that way in #3553.
- Giphy: no code references it. `scripts/stream/ensure-chat-text-only.ts` keeps the giphy command on purpose. The live-app settings in #3546 are from the brief, not re-read.
- `drain-email-outbox` runs every 15 minutes with 20 rows per run and a 20 s target timeout; there is no start deadline and rows are ordered by `nextRetryAt` only.
- Report snapshot is `messageText` in `app/api/report/route.ts`. I found no code that blocks edit or delete after a report (stated as "found no code").
- Block route: only queries `messaging` channels; the "later DM in another scope is not blocked" point is inferred, not run (said so in #3551).
- End reasons: 11, four with identical all-false policies.

## Not done
Nothing outstanding. No code, branch or PR was touched.
