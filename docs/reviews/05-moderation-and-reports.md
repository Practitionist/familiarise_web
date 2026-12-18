# Moderation and reports

A review can be reported, and a reported review can be removed. This page describes the report pipe as it applies to reviews, the soft-delete flow that `CONTENT_REMOVED` runs, and the staff surfaces that read the result. The consumer-facing side of removal, including the author's own withdrawal, is in [01-architecture.md](01-architecture.md).

## Reporting a review

`POST /api/report` accepts `type: "REVIEW"` with a `reviewId`. The `targetUserId` of the person being reported is optional on a REVIEW report and, since #1542, is never compared against the review's actual author: a mismatch answer was an authorship oracle, telling a consultant which of their clients had filed an anonymous review report. Before #1300 the route wrote whatever the caller sent straight through: no check that the review existed or that it was still live. `softDeleteReview` no-ops on a dangling id, so a report could sit in the queue naming content that does not exist and `CONTENT_REMOVED` would report success while removing nothing, which is the same failure #1270 fixed for `MESSAGE` reports.

The route now refuses a review report without a `reviewId` (400) and one whose review does not exist or is already removed (404). The reported person is always read from the review's own author, never trusted from the caller. The per-content dedup then keys on the review id, so the same reporter cannot file the same review twice while the first report is open.

`ModerationReport.reviewId` became a real relation at the same time. It was an unconstrained, unindexed, unvalidated string, so "every report about this review" was not a query anyone could write. The relation is `SetNull` rather than `Cascade`: reviews are no longer hard-deleted, so the cascade is belt and braces, and a report is a record of what someone objected to even if the row it named is gone. It was safe to add as a foreign key because the table was empty.

Any signed-in person may report a review they did not write: the reviewed expert, a co-presenter, a member of the expert's organisation, or anyone else. The author is refused as a self-report (400). The report keeps the booking's organisation as `organizationId`, and the expert's own report works as before. The public card files it from a small menu ("Report", or "Sign in to report" for a signed-out visitor), and the expert's reviews page (`ReviewsInbox`) files it too; both use `components/reviews/ReportReviewDialog.tsx`. The response carries a `reportReference` of the form `RPT-XXXXXXXX` (the first eight characters of the report id, upper-cased, from `formatReportReference`), and the dialog toasts "Report RPT-… received" with the promise that the outcome will arrive in the app and by email. The same page lists the expert's own reports from `GET /api/user/reports`, which returns each report's reference, status and a coarse public outcome (`PENDING_REVIEW`, `NO_ACTION_TAKEN`, `CONTENT_REMOVED`, `EXCLUDED_FROM_AGGREGATE` or `POLICY_ACTION_TAKEN`) derived from the latest action, never the staff notes. Reporting spends the `report:<userId>` bucket of the shared five-per-hour limiter.

## Who may do what with a report

The gates are enforced in the route before any side effect runs.

| Action on a report                               | Who may take it               | Refusal                                 |
| ------------------------------------------------ | ----------------------------- | --------------------------------------- |
| Warn, dismiss (`NO_ACTION`), exclude from rating | Staff or admin                | none                                    |
| `CONTENT_REMOVED` on a `REVIEW` report           | Admin only (`users.moderate`) | 403 "requires administrator permission" |
| `USER_BANNED`, `USER_SUSPENDED`                  | Admin only                    | 403                                     |
| Any action on a resolved report                  | Nobody                        | 409 "already been resolved"             |
| Reassign or re-status a resolved report          | Nobody                        | 409 "already resolved"                  |

Removal of a review is admin-only everywhere: the direct `DELETE /api/staff/moderation/reviews/[reviewId]` already refused staff, and the report action's `CONTENT_REMOVED` path now applies the same gate, so a staff member cannot soft-delete a review by routing it through a report. Staff keep the narrower tools, which are excluding the review from the rating and escalating the report.

A report is resolved exactly once. The action route moves the report out of `PENDING`, `UNDER_REVIEW` or `ESCALATED` with a conditional update and throws a 409 when zero rows match, inside the same transaction as the action row and its side effects, so two staff acting at once produce one action and one 409. The report `PATCH` refuses a `DISMISSED` or `ACTION_TAKEN` report and matches on the status and assignee the caller last saw, so a resolved report can only be changed through the audited action route and a stale edit gets a 409.

## What the moderator sees

The report's page (`components/dashboard/backoffice/moderation/ReportDecision.tsx`) shows the reported review's star rating, its text and the expert it is about, the reporter's description, the reporter's relation to the expert beside their role ("reviewed expert", "co-presenter of this expert", "member of this expert's organisation" or "other user", from `readReporterRelation` in `lib/moderation/review-context.ts`), the action history and the booking context. `ModerationReport.reason` is free text, so `reportReasonLabel` in `lib/labels/report-reasons.ts` renders it: the expert's report codes get their picker labels (the same list `ReviewsInbox.tsx` offers), other upper-case codes are humanised, and sentences pass through unchanged. For a review report, the detail route also returns `exclusionDropsBelowGate`, computed by `exclusionUnpublishesScore` in `lib/reviews.ts` over the expert's counted reviews. When it is true and "Exclude from rating" is chosen, the page warns that excluding the review would take the expert below the publication gate, so their score would stop showing.

## What the reporter, the author and the expert are told

Every disposition notifies the reporter through an outbox-staged bell, `MODERATION_REPORT_OUTCOME`, carrying the report reference and plain-language outcome copy ("decided: no action needed" or "decided: action taken", with a one-line reason), and an email twin sent after commit. When the action excludes a review from the rating, the reviewed expert additionally receives the "Not counted in rating" bell; if the reporter is that same expert they receive only that one message. The detail of the exclusion flow is in [rating cause and aggregate exclusion](04-rating-cause-and-aggregate-exclusion.md).

The review's author is told when staff take it down, in the transaction that removes it: the required `CONTENT_REMOVED_NOTICE` bell and the `CONTENT_REMOVED` service email (always sent), both naming the review ("Your review of Asha Rao"), carrying the statement of reasons and pointing to Support, where the decision can be appealed within six months by its reference. On the report path (`CONTENT_REMOVED` on a `REVIEW` report) the ground is the report's reason and the reference the report's; the action route reads the expert's name with the report so the email rendered before the transaction still matches. On the direct path `takeReviewDown` stages the same pair. The remove control lives on a report's page and sends that report's id (`reportId`, zod-validated); the route loads it inside the transaction, refuses one that is not a `REVIEW` report of this same review (409 `REPORT_NOT_FOR_REVIEW`), and words the statement with that report's ground exactly as the report path does. Either way the statement quotes the action's own reference, which is the one `GET /api/user/reports?scope=decisions` lists. A removal sent without a report id keeps a generic statement that names no ground. The author's own deletion and an account erasure send nothing: neither is a takedown, and erasure leaves the review in place under "Deleted user".

## Soft-delete on `CONTENT_REMOVED`

`softDeleteReview` in `lib/moderation/side-effects.ts` runs inside the action transaction. It stamps `deletedAt` and `removedBy = MODERATION` in one `updateMany` CAS'd in the `WHERE`, and the report's `ModerationAction` row carries `reviewId` so the actor and reason are one join away (#1562): it lands on a live row or one the author had withdrawn (moderation wins over a withdrawal, so the author cannot revive content staff removed), and it is a no-op on a row moderation had already taken down, so the second of two concurrent removals writes nothing rather than overwriting the first one's timestamp and attribution. It then recomputes the consultant's scores in the same transaction, and the action route purges the public caches afterwards, so a removed review stops rendering on the landing page and explore within the request rather than within the hour. The purge at `app/api/staff/moderation/reports/[reportId]/action/route.ts` is present; the audit claim that `CONTENT_REMOVED` did not purge was checked and is stale.

The ADMIN-only `DELETE /api/staff/moderation/reviews/[reviewId]` is the other staff removal path; it runs `takeReviewDown` in `lib/moderation/review-takedown.ts`, which mirrors `softDeleteReview`'s ordering rule: it stamps `deletedAt` and `removedBy = MODERATION`, CAS'd in the `WHERE` so a takedown lands even on a row the author had withdrawn and is a no-op on a row moderation had already removed, and writes one `ModerationAction { REVIEW_REMOVED, reviewId, takenById }` in the same transaction, and stages the author's notice. A staff takedown of a reply through `DELETE /api/user/reviews/[id]/reply` writes `REVIEW_REPLY_REMOVED` the same way; the consultant's own withdrawal stamps `replyRemovedBy = AUTHOR` and no audit row, because it is not a staff act.

## The staff queue

A reported review is a report of type `REVIEW` in Moderation's Reports tab; there is no separate list of reviews. The tab is a table of pending reports, the longest-waiting first behind any coercion report, and each row names the thing that was reported: a `REVIEW` report reads "Review of &lt;expert&gt; · &lt;rating&gt;★" with an excerpt of the review text, a `PROFILE` report reads the target's name, and a `MESSAGE` report reads the chat channel. A row shows who reported it, the reason, the number of reports, its age, and its status with a one-line summary of the last `ModerationAction`.

Each report opens at its own URL, `/dashboard/<tree>/moderation/reports/<reportId>`, read from `GET /api/staff/moderation/reports/[reportId]`. For a `REVIEW` report that read carries the review itself: its text and rating, whether the review or its reply has been removed and by whom (moderation, the author or the expert), `isAnonymous`, `editedAt` (a review rewritten since it was reported is a different review), and the five newest `ModerationAction` rows recorded against the review. It deliberately does **not** hide a removed review, because telling a removed row from a live one is what the page is for. The reviewer is sent by name only, never by email, and an anonymous review shows its author to staff, labelled "Anonymous to the public". The page also shows the report's full action history, oldest first, with who took each action, when, the reason, and a plain-language summary of the side-effects that action produced.

The decision is one choice and one reason. `CONTENT_REMOVED` on an open review report takes the review down and resolves the report; once a report is resolved, an admin can still take its review down from the same page through `DELETE /api/staff/moderation/reviews/[reviewId]`.

Staff may read, moderate and remove a reply. Staff may not hard-delete, may not author a reply, and — as of #1542 — may not edit a review at all: the author's `POST /api/user/reviews` and `DELETE /api/user/reviews/[id]` are OWNER-ONLY, so a staff redaction is no longer a code path the revision trail needs to attribute, only a historical one it can. The actor-by-operation table in [the grid](../support/09-org-scopes-and-visibility.md) states the full matrix.

## Related

- [04-rating-cause-and-aggregate-exclusion.md](04-rating-cause-and-aggregate-exclusion.md) — the exclusion action and its notices.
- [06-schema-reference.md](06-schema-reference.md) — the `reviewId` relation and its index on `ModerationReport`.
- [03-edit-trail-and-disclosure.md](03-edit-trail-and-disclosure.md) — how a staff rewrite is recorded.

## Deprecated & Superseded Approaches

- **Reporting limited to the expert and the host organisation's admins**: `POST /api/report` refused a review report from anyone else with a 403. Any signed-in non-author may now report.
- **A silent direct takedown**: `DELETE /api/staff/moderation/reviews/[reviewId]` told the author nothing, and the report path's notice said only "Your content was removed". Both now name the review.

- **No UI for reporting a review**: once the API existed without a control, so `ModerationReportType.REVIEW` described a queue nothing could fill. The expert's reviews page now files and lists reports.
- **Staff `CONTENT_REMOVED` on a review report**: it used to soft-delete the review while the direct delete refused staff, bypassing the admin-only rule. Superseded by the admin gate above.
- **A "Reported reviews" tab and its route**: Moderation had a second tab listing reviews with a pending report, read from `GET /api/staff/moderation/reviews` with a rating histogram, and three stat cards read from `GET /api/staff/moderation/stats`. Both routes were deleted; the report's own page carries the review's state and earlier actions, and the tab counts replace the cards.
- **Silent report outcomes**: reporters used to see "Our moderation team will review it shortly" and never hear a result. Superseded by the `RPT-` reference, the own-reports list and the outcome bell and email.
