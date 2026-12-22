# Reviews

Reviews are the public reputation rail: one review per client of a consultant for 1:1 work and one per attendee per run for group work, rendered newest first on the expert's profile and on each class or webinar page (with a star breakdown and "Show more" paging), on the landing page, and to their author under "My reviews", and folded into one published score per expert, which orders the explore directory, and one per webinar or class plan. Only a review of an engagement charged above zero and not fully refunded counts toward a score; the others stay published with a "Free session" or "Refunded" tag. The models are `ConsultantReview`, its append-only edit trail `ConsultantReviewRevision`, the score columns on `ConsultantProfile`, and `ModerationAction` as the audit row for every staff act. A review is about a person; the private per-call rating documented under [`docs/feedback/`](../feedback/README.md) is about a conversation, and the [grid](../support/09-org-scopes-and-visibility.md) says how the two relate; its section F multiplies both objects out by booking shape and organisation relationship.

This folder is the reference: how the subsystem works, what every column means, and the contracts the code keeps. The _decisions_ live in the ADRs, and the two link both ways.

## Recommended reading order

1. [01-architecture.md](01-architecture.md) — what a review is anchored to, who may write one, anonymity and the public name form, the public list and its paging, the class and webinar pages, "My reviews", the right of reply, attributed removal, and the public read allowlist.
2. [02-single-review-score.md](02-single-review-score.md) — what counts, one vote per distinct reviewer, the expert and plan scores, the gate, the recompute, and where each score is shown.
3. [03-edit-trail-and-disclosure.md](03-edit-trail-and-disclosure.md) — the revision trail and the "Edited" mark.
4. [04-rating-cause-and-aggregate-exclusion.md](04-rating-cause-and-aggregate-exclusion.md) — ratings protection: how the cause round-trips, the "Not counted in rating" label, and who is told.
5. [05-moderation-and-reports.md](05-moderation-and-reports.md) — reporting a review by any signed-in non-author, the `RPT-` reference, the admin-only and resolved-report gates, soft-delete, the author's takedown notice, and the staff surfaces.
6. [06-schema-reference.md](06-schema-reference.md) — every column and index of the four models.
7. [07-deployment-and-deferred-work.md](07-deployment-and-deferred-work.md) — how a review schema change reaches each database, how the scores fill, and what is deliberately deferred.

## Source code map

The table below lists the files the reviews subsystem is built from.

| File                                                                        | Purpose                                                                                                            |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `lib/reviews.ts`                                                            | `heldOccurrence`, `trackForAppointment`, `reviewerVotes`, `scoreVotes`, `recomputeConsultantRating`, eligibility   |
| `lib/reviews-display.ts`                                                    | `MIN_DISTINCT_REVIEWERS`, the person sort and filter, and the count labels, safe to import from a client component |
| `lib/reviews-engagement.ts`                                                 | `reviewEngagementTag`, the one rule for whether an engagement counts, and the selects it reads                     |
| `lib/data/review-public.ts`                                                 | `publicReviewSelect`, the one projection every public read uses, and `sanitisePublicReview`                        |
| `lib/data/review-privacy.ts`                                                | `stripAnonymousReviewer`, and `publicReviewerName`, the public name form ("Priya S.")                              |
| `lib/data/expert-reviews.ts`                                                | `readPublicReviewsPage`, the newest-first keyset page, and `readPublicReviewSummary`, the star breakdown           |
| `lib/data/plan-reviews.ts`                                                  | `readPlanReviews`, a class or webinar page's first page and breakdown                                              |
| `lib/reviews-plan.ts`                                                       | `planReviewsWhere`, a plan's reviews across its runs, and `PUBLIC_REVIEW_WHERE`, what any public reader may show   |
| `app/explore/programs/plans/components/PlanReviews.tsx`                     | The plan page's reviews section, streamed in a Suspense boundary                                                   |
| `app/explore/programs/plans/components/PlanScoreLine.tsx`                   | The plan page's own score line in its hero                                                                         |
| `lib/data/review-cursor.ts`                                                 | The `<epoch ms>~<id>` cursor shared with the product review list                                                   |
| `lib/own-reviews.ts`                                                        | `readOwnReviews`, the author's "My reviews" read                                                                   |
| `lib/moderation/review-takedown.ts`                                         | `takeReviewDown`, the direct staff removal, and `stageReviewTakedownNotice`, the author's notice                   |
| `lib/data/public-cache.ts`                                                  | `purgeReviewSurfaces`, the cache purge every review mutation ends with                                             |
| `lib/moderation/side-effects.ts`                                            | `softDeleteReview`, the `CONTENT_REMOVED` path                                                                     |
| `app/api/user/reviews/route.ts`                                             | `GET` the public list in keyset pages, `POST` create-or-edit                                                       |
| `app/api/user/reviews/[id]/route.ts`                                        | `GET` one review (public), `DELETE` soft-remove (OWNER-ONLY); staff act only through `/api/staff/moderation/*`     |
| `app/api/user/reviews/[id]/reply/route.ts`                                  | `PUT` and `DELETE` the consultant's reply                                                                          |
| `app/api/staff/moderation/reports/[reportId]/route.ts`                      | A report with its reported review, the review's state and its earlier moderation actions                           |
| `app/api/staff/moderation/reviews/[reviewId]/route.ts`                      | The ADMIN-only soft delete                                                                                         |
| `app/api/report/route.ts`                                                   | `POST` a moderation report, including the `REVIEW` type                                                            |
| `lib/reviews-recompute.ts`                                                  | `recomputeAllConsultantRatings`, the full recompute; shared by the script and the seed                             |
| `scripts/db/recompute-consultant-ratings.ts`                                | `npm run db:recompute-ratings`, the command over it                                                                |
| `prisma/seedFiles/7b-create-consultant-reviews.ts`                          | Seeds reviews per track and per-call feedback, then runs the recompute                                             |
| `components/reviews/ProfileReviewComposer.tsx`                              | The composer, a client island on the expert's profile                                                              |
| `components/reviews/ReviewComposer.tsx`                                     | The form the island wraps; always `POST`s, edit or not                                                             |
| `components/reviews/SessionReviewCard.tsx`                                  | The same form on a booking's detail page, the target of Home's "Rate" prompt                                       |
| `components/reviews/ReportReviewDialog.tsx`                                 | The report form, shared by the public card's menu and the expert's inbox                                           |
| `app/dashboard/consultant/[consultantId]/(features)/reviews/PlanScores.tsx` | The expert's per-plan score lines under the inbox's score row                                                      |
| `app/dashboard/consultee/[consulteeId]/(features)/reviews`                  | "My reviews": the author's reviews, their state, the reply, and edit and delete                                    |
| `__tests__/reviews/rating-aggregation.test.ts`                              | The single-score rules                                                                                             |
| `__tests__/reviews/review-engagement-tag.test.ts`                           | Pins which funding shapes count                                                                                    |
| `__tests__/db/reviews/review-engagement-counts.db.test.ts`                  | The rule through the real selects on real rows, no co-presenter copy, and the copy-removal migration               |
| `__tests__/reviews/public-review-allowlist.test.ts`                         | Pins the public projection against leakage                                                                         |
| `__tests__/reviews/review-privacy.test.ts`                                  | Pins the anonymity strip and the public name form                                                                  |
| `__tests__/db/reviews/review-public-surfaces.db.test.ts`                    | Paging, the breakdown, "My reviews", the takedown notice and the reporter's relation, on real rows                 |
| `__tests__/db/reviews/review-plan-page.db.test.ts`                          | A plan page's list and breakdown, and the dashboard's per-plan line, on real rows                                  |

## Related decisions

- [ADR 29 — a review belongs to a relationship and a product, a group event votes once, and the reviewed expert can answer](../enterprise/70-design-decisions/29-two-track-reputation-and-the-right-of-reply.md) is the decision this folder implements, except scoring, which [2026-12-18-single-review-score](../decisions/2026-12-18-single-review-score.md) replaced.
- [ADR 25 — per-session reviews and the published score](../enterprise/70-design-decisions/25-per-session-reviews-and-published-score.md) is superseded on the anchor and still live on the CSAT/review separation and on suppressing a score below a minimum sample.
- [ADR 20 — organisations see session metadata, never session content](../enterprise/70-design-decisions/20-org-visibility-into-member-sessions.md) is why a public review is a different object from a private rating.
