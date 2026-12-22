# W2-4b: class and webinar pages show their reviews and score; the expert dashboard a score per plan

Worktree `/home/user/worktrees/comms-plan-reviews`, branch `claude/comms-plan-reviews` from `origin/dev` `c2d8ca36f`. PRs 2 and 3 of the design, built as one PR (estimate 20 to 30 files).

## Facts from code (origin/dev c2d8ca36f)

1. The profile's list: `readPublicReviewsPage(db, where, cursor)` (`lib/data/expert-reviews.ts:46`) already takes any `ExpertReviewWhereInput`, adds `deletedAt: null`, orders newest first by `(createdAt, id)`, 20 a page, one joined statement with `publicReviewSelect`, then `sanitisePublicReviews` (name form "Priya S.", no photo, anonymous strip, erased name "Deleted user", engagement tag, removed reply dropped).
2. The breakdown: `readExpertReviewSummary(db, expertProfileId)` (`lib/data/expert-reviews.ts:70`), one `groupBy` on rating, keyed on the expert only.
3. The plan filter already exists: `planReviewsWhere(plans)` (`lib/reviews.ts:269`) = `appointment.webinar.webinarPlanId in …` or `appointment.class.classPlanId in …`, the pool the plan score is computed from. Indexes exist for every hop: `Webinar(webinarPlanId)`, `Class(classPlanId)`, unique `Appointment.webinarId`/`classId`, `ExpertReview(appointmentId)`. No schema change and no index.
4. The list UI: `ReviewsSection` (`app/explore/experts/[consultantId]/components/ReviewsSection.tsx`) takes `consultantId`, the first page, the breakdown, `viewerSignedIn`, the counts and the score; "Show more" is `MoreReviews`, which fetches `publicReviewsPageUrl(consultantId, cursor)` (`schemas/public-reviews.ts:41`) from `GET /api/user/reviews` (`app/api/user/reviews/route.ts`, query schema `publicReviewsQuerySchema`, CDN 120 s with `Netlify-Vary` on `rating|consultantId|search|cursor`, line 44). The report menu (`ReviewReportMenu`) offers "Report" to a signed-in viewer; the report route refuses the author (`app/api/report/route.ts:180`).
5. The plan pages (`app/explore/programs/plans/{webinars,classes}/[id]/page.tsx`) are `force-dynamic` (line 21), read the plan with `getWebinarPlanDetail`/`getClassPlanDetail` (`lib/data/plan-details.ts`, `include`, so `publishedRating` and `ratedReviewerCount` are already in the payload) and the session concurrently, then the gate, seats and team. They show no review and no score today.
6. The program card: `programScore` (`lib/explore/programs.ts:139`) gives the plan's score, else the host's person score labelled "Instructor"; built in part 1.
7. The profile page is ISR 300 s and reads its first page with `getConsultantReviews` (React `cache`, per request), no `unstable_cache` key; "Show more" pages are CDN-cached by the route.
8. The dashboard inbox: `readOwnReviews` (`lib/reviews-inbox.ts:147`), first page = page read + `expertProfile.findUnique` for the score (line 181) + `countReviewsNeedingReply` (line 185); `ScoreRow` (`ReviewsInbox.tsx:171`) shows "Rating" with `scoreProgressLabel` and "Needs reply". No per-plan line.
9. No organisation dashboard shows an expert's plans with a score (`app/dashboard/organization/[orgId]/catalog/page.tsx` reads no score).

## Surfaces

- Webinar and class plan pages: a score line in the hero (the plan's own score with "N reviewers", or "Not enough ratings yet"; it links to the section) and the reviews section: the same `ReviewsSection` with the plan's reviews, its breakdown and "Show more", streamed in a Suspense boundary below the plan content.
- `GET /api/user/reviews` accepts `webinarPlanId` or `classPlanId` (bounded ids, in `Netlify-Vary`) and filters with `planReviewsWhere`.
- Expert dashboard, Reviews: under the score row, one line per own live (not archived) webinar and class plan: title, the published score or "Not enough ratings yet (n of 5)", the reviewer count, and a link to the plan page's reviews (`#reviews`).

## Reads and statement counts

- Plan page first paint: unchanged (0 new blocking statements). The reviews section streams after the shell: 2 statements, 1 joined page read (`readPublicReviewsPage`, `relationLoadStrategy: "join"`) and 1 grouped count (`groupBy` rating). Hero score: 0 (already in the plan read).
- "Show more" on a plan: 1 joined statement, as on the profile.
- Dashboard inbox first page: 3 before, 3 after (the score read becomes one joined read of the profile with its webinar and class plans).
- Caching: the profile's pattern: React `cache` per request on the server read, the route's CDN cache for later pages. The plan pages are `force-dynamic` and no `unstable_cache` entry is added, so no cache key changes.

## Rules (the owner's)

1. One equal vote per paying person; a reviewer's vote on a plan is the mean of their counted reviews of that plan; a plan's score publishes at 5 distinct paying reviewers (unchanged, part 1).
2. Below the gate the card shows the host's score labelled "Instructor" and the plan page says "Not enough ratings yet" for the plan's own score (shared `NOT_ENOUGH_RATINGS`, `publicScoreCaption`, `scoreProgressLabel`).
3. A review counts only for a paid, not fully refunded engagement; free and refunded reviews stay listed with their tag; removed reviews are not shown; an erased reviewer's text is gone and the star stays anonymous.
4. Public name: first name and initial, no photo. Any signed-in non-author can report. Newest first, "Show more" pages.
5. A co-presenter shares the plan page; the list is filtered by plan, not attributed to anyone; the organisation quality number is unchanged and private.
6. The plan page's list is the same component and the same reader as the profile's, filtered by plan.

## Tests first

- Component (`__tests__/explore/review-cards.test.tsx`): a plan with 4 reviewers: the card says "Instructor" and the page's score line "Not enough ratings yet"; with 5 both show the plan's own score. "Show more" on a plan sends a query the route's schema parses (each source). A signed-in viewer gets "Report".
- Route (`__tests__/api/public-cache-vary.test.ts`): `webinarPlanId`/`classPlanId` reach the read as the plan filter, are in `Netlify-Vary`, a malformed one is 400.
- DB tier (`__tests__/db/reviews/review-plan-page.db.test.ts`): the plan list holds both runs' reviews and not another plan's or a 1:1 review; a removed review is absent; a refunded review is listed with "REFUNDED" and the plan's score does not count it; an erased reviewer shows no name; the review filed on the host is on the plan page and not on the co-presenter's list; an organisation-funded seat counts with no tag; the breakdown counts the plan's live reviews; the dashboard summary lists the host's live plans with their scores, not an archived plan, and none for the co-presenter.

## Scope table

| Party | Plan page | Dashboard per-plan line |
|---|---|---|
| Host expert | Sees the list and score like anyone | Sees a line per own live webinar or class plan |
| Accepted co-presenter | Shares the plan page; nothing attributed to them | No line (not their plan); sees the public page |
| Removed collaborator | Public view only | No line |
| Organisation owner or maintainer | Public view (ORG_ONLY plans: members pass the page gate) | Not on this path (no organisation view of an expert's plan scores) |
| Organisation-funded buyer | Their review counts, no tag | n/a |
| Individual buyer | Counts when paid and not fully refunded; free or refunded tagged | n/a |

## Out of scope / needs decision

- Digital product pages (tracked separately).
- Class series across runs vs per run (built: across runs, which is the plan score's pool; listed as a decision only if the owner wants per-run).
- An anonymous review on a small plan's page narrows its author to that plan's attendees.
- The plan-filtered list endpoint is not gated by the plan's visibility (same as `consultantId` today).

Size: M, about 20 to 30 files.
