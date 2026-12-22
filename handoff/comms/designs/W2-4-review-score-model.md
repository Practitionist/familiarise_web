## Report: W2-4 review score model design

**The file was not written.** My instructions for this run forbid creating any file, including in the scratchpad, and I have no write tool. The whole design document is below. Please save it to `/tmp/claude-0/s/560398072242/scratchpad/designs/W2-4-review-score-model.md`. Everything was read from the main checkout at `13cdb8fa4` (HEAD is `origin/dev`). I ran two read-only `SELECT` queries on familiarise-dev and changed nothing.

### 15-line summary
1. **Person score:** one expert score built from every counted review on that expert, with one vote per distinct reviewer (`learnerProfileId`). A reviewer's vote is the unrounded mean of all their counted reviews of that expert.
2. **What counts:** the `countsTowardScore` rule is unchanged (paid, not fully refunded, a booking on record, not excluded by staff). Free and refunded reviews stay visible with their tags. An erased reviewer's star still counts.
3. **Threshold:** 5 distinct counted reviewers. The score is stored rounded to 2 decimals and shown to 1. Below 5 it is `NULL` and shows "Not enough ratings yet". Reviews are always listed.
4. **Large webinars:** a 200-seat webinar is held to one vote per attendee, paid attendees only. The recommended rule gives every paying person an equal vote (owner question Q1).
5. **Per-plan score:** only `WebinarPlan` and `ClassPlan` get one. A plan's reviews are all its runs' reviews, found through Appointment → Webinar/Class → plan. The vote rule and the threshold of 5 are the same as the person score.
6. Consultation, subscription and trial plans get no per-plan score: a 1:1 review is one per expert and client pair, and its `appointmentId` moves on each edit (`app/api/user/reviews/route.ts:288`). Digital-product reviews stay a separate system.
7. **Schema:** add `ExpertProfile.publishedRating Float?` and `ratedReviewerCount Int @default(0)`, plus the same two columns on `WebinarPlan` and `ClassPlan`, with range CHECKs. Add one `CREATE INDEX CONCURRENTLY` on `ExpertProfile(publishedRating)` in its own folder. Mark the four two-track columns `@ignore`, then drop them and their two indexes in a `_contract` folder.
8. No new column on `ExpertReview` and no trigger. The vote is computed in TypeScript because the engagement rule lives there.
9. **Recompute:** `recomputeConsultantRating(tx, expertProfileId, now)` is kept as the single entry point, with no new callers. It makes 2 joined reads (the expert's reviews, then the touched plans' reviews), 1 profile update and 1 update per touched plan, inside the existing Serializable-with-retry.
10. The one-time recompute under the new rules reuses `SCORING_RULES_CHANGED_AT`. Move it to the instant PR 1 reaches production (end of that UTC day); the owner may also run `npm run db:recompute-ratings` straight after the deploy.
11. **PR 1** (stronger model, about 60–75 files): the expand migration, the concurrent-index folder, the recompute rewrite, the move of every reader to the single score, the seed, the tests, and a rewrite of `docs/reviews/02` and `06`.
12. **PR 2** (cheaper model, about 15–25 files, after the parallel public-review-list PR merges): class and webinar pages get a paged reviews section and the plan score; program cards show the plan score.
13. **PR 3** (cheaper model, about 6–10 files): the expert dashboard (reviews inbox summary lists each plan's score or "3 of 5" progress; ThisMonthCard shows one score).
14. **PR 4** (stronger model, about 3–5 files): the `_contract` drop of the four columns and two indexes. Merge it only after PR 1 is on production and the owner is ready to start the named run.
15. Organisation quality does not change, because it reads private `AppointmentFeedback`. No page emits `aggregateRating`, and adding none is proposed.

### Owner questions and recommended answers
- **Q1 (P1): how 1:1 clients and group attendees weigh in the person score.** Recommended: A, one equal vote per paying person, shown with a count line such as "from 125 reviewers". Example: 5 clients averaging 4.8 and 120 attendees averaging 4.0 give A ≈ 4.03, B (equal halves) 4.40, C (no plan more than half the votes) 4.16.
- **Q2 (P1): what a program card shows while its plan has fewer than 5 reviewers.** Recommended: the host's person score, clearly labelled as the instructor's (e.g. "Instructor ★ 4.6"). The alternative is to show nothing. With the alternative, no card on dev shows a star at launch.
- **Q3 (P2): how one reviewer's several reviews combine.** Recommended: the mean of their counted reviews. The alternative is their most recent counted review.
- **Q4 (P3): should digital products also wait for 5 reviewers?** Today they show an average from the first review. Recommended: yes, but as a separate later change; it is not part of this work.

---

# W2-4 — Review score model: one person score and a per-plan score

Status: design proposal. Decision implemented: the owner's choice of 15 December 2026, "Person score + per-plan score: one expert score from distinct reviewers across all their products, plus a score on each class/webinar page from that plan's own reviewers, both shown after 5 distinct reviewers."

Tags: **[code]** = read from code, with `path:line`. **[proposal]** = this design.

## 1. Today, from code

### 1.1 How each score is computed and stored
- **[code]** `recomputeConsultantRating(tx, id, now)` (`lib/reviews.ts:329-355`) runs one joined `findMany` over the expert's live reviews (`deletedAt: null`) with `scorableReviewSelect` (`lib/reviews.ts:207-213`). It keeps the rows `countsTowardScore` accepts (`lib/reviews.ts:219-227`: `appointmentId` set, not `excludedFromAggregateAt`, and `reviewEngagementTag` is `null`). It then writes `publishedRatingOneToOne`, `publishedRatingGroup`, `ratedClientsOneToOne`, `ratedEventsGroup` and `ratingAggregatedAt` (`lib/reviews.ts:344-354`).
- **[code]** 1:1 track: one `ONE_TO_ONE` review is one data point (`oneToOnePoints`, `lib/reviews.ts:258-260`).
- **[code]** Group track: reviews are grouped by `ratingUnitId`, which is `"webinar:<Webinar.id>"` or `"class:<Class.id>"`, i.e. one run, not the plan (`ratingUnitForAppointment`, `lib/reviews.ts:593-600`). A run counts only with at least `MIN_GROUP_RESPONSES_PER_EVENT` reviews, and each counted run contributes its mean (`groupPoints`, `lib/reviews.ts:272-286`).
- **[code]** The published value is the plain mean, rounded to 2 decimals, and `NULL` below the gate (`scoreTrack`, `lib/reviews.ts:247-252`).
- **[code]** The track comes from the booking shape: a webinar or class is `GROUP`, everything else `ONE_TO_ONE` (`trackForAppointment`, `lib/reviews.ts:82-87`). It also decides whose payments the engagement rule reads (`lib/reviews-engagement.ts:174-191`): the booking's payments for 1:1, the reviewer's own seat payment for group.

### 1.2 Thresholds
- **[code]** All are code constants in `lib/reviews.ts`, each equal to 5: `MIN_RATED_CLIENTS_ONE_TO_ONE` (line 57), `MIN_RATED_EVENTS_GROUP` (line 64), `MIN_GROUP_RESPONSES_PER_EVENT` (line 73).

### 1.3 What "distinct" means today
- **[code]** 1:1: distinct clients, enforced by the unique index `consultant_review_pair_track_event_key` on `(expertProfileId, learnerProfileId, track, ratingUnitId) NULLS NOT DISTINCT` (`prisma/migrations/0_baseline_10_support_trust_guards/migration.sql:8-12`).
- **[code]** Group: distinct events (runs), not distinct people. One learner can hold one review per run, so several per plan. A CHECK requires a `GROUP` review to carry `ratingUnitId` (`same file:28-30`).
- **[code]** A 1:1 review is one per expert and client pair across all of that expert's 1:1 products. An edit moves `appointmentId` to the latest booking (`app/api/user/reviews/route.ts:288`).

### 1.4 Every reader of the four columns (`grep`, non-test)
- **Display helpers** (`lib/reviews-display.ts`): `displayedScore` (lines 29-43), `PERSON_SCORE_ORDER` (line 47), `personScoreAtLeast` (line 51), `displayedScoreCount` (line 58).
- **Profile:**
  - `lib/data/consultant-detail.ts:47-50` and `getConsultantReviewTracks` (line 215)
  - `lib/data/consultant-public.ts:34-37` and its Zod schema (lines 166-169)
  - `app/explore/experts/[consultantId]/ExpertProfileClient.tsx:416-421`
  - `components/ReviewsSection.tsx:31-72` (two track lines)
  - `components/ProfileHeader.tsx:35-38` (headline shows the 1:1 score)
- **Directory:**
  - `lib/data/explore-experts.ts`: card at lines 176-177, sorts at 243 / 252 / 258 / 268-269, metadata at 339-343 and 400-401
  - `app/api/user/consultants/route.ts:166` (min-rating filter)
- **Home:** `lib/data/home.ts`: order at line 45, card at 96-100, stats at 193-197 and 226-227.
- **Programs:**
  - `lib/data/explore-programs.ts:38-41` (the host's scores)
  - `lib/explore/programs.ts:55-58`
  - `app/explore/programs/components/ProgramCard.tsx:66-86`: every program card shows the host's **group** track score
- **Organisation:**
  - `app/explore/enterprise/organisations/[orgSlug]/org-reader.ts:111-114` and `page.tsx:97`
  - `lib/data/org-members-query.ts:68-70`
  - `app/dashboard/organization/[orgId]/members/MembersPageClient.tsx:125-130`
  - `schemas/organizations.ts:161-163`
- **Expert dashboard:**
  - `lib/data/consultant-dashboard.ts:418-421, 729-732`
  - `types/consultant-events.ts:40-43`
  - `(features)/home/HomeTab.tsx:770-775`
  - `ThisMonthCard.tsx:47-100`
  - `lib/reviews-inbox.ts:55-58, 189-201`
  - `(features)/reviews/ReviewsInbox.tsx:199-212`
- **Writers and tools:** `lib/reviews.ts`, `lib/reviews-recompute.ts:19-24` (dry-run columns), `prisma/seedFiles/7b-create-consultant-reviews.ts:303-304`, `prisma/seedFiles/validation/impossible-cases.ts:258`.
- **Tests:** about 10 files, including `__tests__/reviews/rating-aggregation.test.ts`, `__tests__/db/reviews/review-engagement-counts.db.test.ts`, `review-score-catch-up.db.test.ts`, `__tests__/explore/*` and `__tests__/dashboards/*`.

### 1.5 What the class and webinar pages read today
- **[code]** `app/explore/programs/plans/{webinars,classes}/[…]/page.tsx` contain nothing about reviews (grep). No review list and no score.
- **[code]** The only star on a program is the program card, which shows the host's group score (`ProgramCard.tsx:66-75`, `GROUP`).

### 1.6 Directory ranking
- **[code]** `orderByForSort` (`lib/data/explore-experts.ts:230-275`):
  - "rating": `publishedRatingOneToOne desc nulls last`
  - "recommended": the same, then `ratedClientsOneToOne desc`, then `createdAt desc`
  - "reviewCount": `ratedClientsOneToOne desc`, then `ratedEventsGroup desc`
  - "trending": `ratingAggregatedAt desc`
- **[code]** Home picks its top 10 with `PERSON_SCORE_ORDER` (`lib/data/home.ts:45`).
- **[code]** Indexes exist on both track columns (`prisma/schema.prisma:3288-3289`).

### 1.7 Organisation quality
- **[code]** It is built from private `AppointmentFeedback`, not from `ExpertReview`: `app/api/organizations/[orgId]/feedback-summary/route.ts`, `orgQualitySignalWhere`, and the cohort floor `ORG_QUALITY_MIN_RESPONDENTS = 5` (`lib/enterprise/quality-thresholds.ts:26,41-52`).
- **[code]** Organisation pages only *display* member experts' 1:1 scores (section 1.4).
- **[code]** An org-hosted engagement (the org's own `EXPERT` member, paid out to the org, delivering to its member) cannot be reviewed at all (`orgHostedAppointmentIds`, `lib/reviews.ts:700-735`).

### 1.8 Structured data and share
- **[code]** No `aggregateRating` is emitted. `lib/seo/expert-profile.ts:62` leaves ratings out on purpose.
- **[code]** `SocialShareDialog.tsx` reads no score.

### 1.9 Numbers on familiarise-dev (read-only SQL)
- 96 live reviews: 32 one-to-one, 64 group, 0 with no booking.
- 31 experts; 1 has a published 1:1 score and 0 a group score.
- If the engagement rule is approximated as "a succeeded payment above zero, the seat payer for group", every one of the 64 group reviews is free. Under the new model 1 expert would publish and 0 plans would.
- Ignoring the payment rule: 6 experts have at least 5 distinct reviewers, 10 plans have reviews, 5 plans have at least 5 distinct reviewers, and 5 (plan, learner) pairs hold more than one review.
- 0 `DigitalProductReview` rows.

## 2. Target model (rules a test can check) [proposal]

Notation:
- C(e) = an expert's live reviews (`expertProfileId = e`, `deletedAt IS NULL`) that pass `countsTowardScore`. That rule is unchanged, including refunds, lost chargebacks, returned credits, the "no booking does not count" rule and the staff exclusion.

### 2.1 Person score
- **P1.** The reviews counted are C(e), for every product type (consultation, subscription, trial, webinar, class). Digital products are excluded.
- **P2.** Voters: R(e) = the distinct `learnerProfileId` values in C(e). `ratedReviewerCount = |R(e)|`.
- **P3.** One vote per reviewer. A reviewer's vote is the arithmetic mean of *their* reviews in C(e), unrounded. Example: their 1:1 review is 5, and they reviewed two webinar runs at 3 and 4. Their vote is 4.0, not three votes.
- **P4.** `publishedRating` = round2(mean of the votes) when |R(e)| ≥ `MIN_DISTINCT_REVIEWERS` (= 5). Otherwise it is `NULL`. It is never 0.
- **P5.** Large webinars: P2 and P3 give each attendee at most one vote, and the engagement rule means only paying attendees vote. Recommended (Q1): no further weighting, so every paying person counts the same. The count is always shown beside the score.
- **P6.** Below the threshold the surfaces show "Not enough ratings yet". Every review stays listed with its tag. No average or partial average is ever shown, and the expert's own dashboard may show "N of 5 reviewers".
- **P7.** A free or refunded review is shown and tagged as today, and is not in R(e) unless the same person has another counted review.
- **P8.** An erased reviewer keeps their `learnerProfileId` (pseudonymous row), so their anonymous star stays one distinct vote.
- **P9.** Display: one decimal (`toFixed(1)`) plus "N reviewers". Sorting uses the stored 2-decimal value.

### 2.2 Per-plan score
- **Q1.** A "plan" is a `WebinarPlan` or a `ClassPlan`. Consultation, subscription (`MentorshipPlan`) and trial plans get no plan score. A 1:1 review describes the relationship, not a plan, and its `appointmentId` moves on each edit (**[code]** `route.ts:288`), so its plan is not a stable fact.
- **Q2.** The reviews of plan p are the live reviews whose `appointment.webinar.webinarPlanId = p` or `appointment.class.classPlanId = p`. That covers every run (`Webinar`/`Class` row) of the plan, past and present, whichever expert the review is filed on.
  - **[code]** Each run has exactly one `Appointment` (`Appointment.webinarId`/`classId` are `@unique`, `prisma/schema.prisma:4714,4717`).
  - A review whose appointment was hard-deleted (`SetNull`) already counts for nothing (`countsTowardScore`), so losing it from the plan join changes no number.
- **Q3.** The counted set is the subset passing `countsTowardScore`. Voters are distinct `learnerProfileId`. The vote rule is P3, applied within the plan, so a learner who took two runs gets one vote. Threshold 5, rounding P9, and below the threshold P6.
- **Q4.** Shown on the class or webinar detail page (score, count and a paged reviews list), on the program card, and in the expert's dashboard.
- **Q5.** No response floor per run: the 5-distinct-reviewers gate on the plan replaces `MIN_GROUP_RESPONSES_PER_EVENT` and `MIN_RATED_EVENTS_GROUP`, which are deleted.

### 2.3 Digital products
- **[code]** They have their own reviews (`DigitalProductReview`, `prisma/schema.prisma:5820`) and their own average (`lib/digital-products/review-display.ts:50-61`), shown from the first review.
- **[proposal]** They stay separate. They do not enter the person score: a product is not a session with the person, and the engagement rule is written for bookings. Aligning their threshold is Q4 (P3), out of scope.

## 3. Schema [proposal]

### Expand folder `<ts>_single_review_score` (transactional, `lock_timeout 3s`)
- `ALTER TABLE "ExpertProfile" ADD COLUMN "publishedRating" DOUBLE PRECISION, ADD COLUMN "ratedReviewerCount" INTEGER NOT NULL DEFAULT 0;`
- The same two columns on `"WebinarPlan"` and `"ClassPlan"`.
- CHECKs on each of the three tables: `"publishedRating" IS NULL OR "publishedRating" BETWEEN 1 AND 5` and `"ratedReviewerCount" >= 0`.
  - All rows are `NULL`/0 when added, so validation is instant. This also makes `impossible-cases.ts:258` a real DB rejection.
- No `"ratingAggregatedAt"` on plans. A plan is recomputed whenever an expert holding any of its reviews is recomputed (section 4).

### Concurrent-index folder `<ts+1>_expert_published_rating_index` (no `BEGIN`; the repo pattern is `20261212170200_payout_account_name_document_index`)
- `CREATE INDEX CONCURRENTLY "ExpertProfile_publishedRating_idx" ON "ExpertProfile"("publishedRating");` serves `PERSON_SCORE_ORDER` and `personScoreAtLeast`.
- No index on the plan columns: no program list sorts by rating (**[code]** `lib/data/explore-programs.ts:211-213` sorts only by newest or trending).
- The plan-page review list uses existing indexes: `Webinar(webinarPlanId)`, `Class(classPlanId)`, unique `Appointment(webinarId|classId)`, `ExpertReview(appointmentId)`.

### Prisma during PR 1
- Add the new fields and `@@index([publishedRating])`.
- Mark `publishedRatingOneToOne`, `publishedRatingGroup`, `ratedClientsOneToOne` and `ratedEventsGroup` `@ignore` (the repo's documented first step before a contract, `.claude/skills/schema/SKILL.md` "Expand, contract"). They are nullable or defaulted, so the deployed old code keeps writing them during the window between migrate and deploy, and the new code never sees them.

### Contract folder `<ts>_drop_two_track_scores_contract` (PR 4)
- `DROP INDEX "ExpertProfile_publishedRatingOneToOne_idx"`, `DROP INDEX "ExpertProfile_publishedRatingGroup_idx"` (names from `0_baseline/migration.sql:4718,4721`).
- `ALTER TABLE "ExpertProfile" DROP COLUMN` for each of the four columns.
- Remove the `@ignore` fields from the schema.

### Unchanged, kept on purpose
- `ExpertReview.track`: the engagement rule needs it to pick seat payments or booking payments.
- `ratingUnitId` and the unique `consultant_review_pair_track_event_key`: still one review per attendee per run; the anonymity strip uses it too.
- `consultant_review_group_has_event`.

### Rejected options
- **A score table (`PlanReviewScore` with an XOR CHECK):** every card and page read would need another join, for 4 nullable columns that live naturally on the row those reads already load.
- **Denormalised `webinarPlanId`/`classPlanId` on `ExpertReview`:** not needed. The 2-hop join is one statement on indexed keys, and the only case it loses (hard-deleted appointment) already counts for nothing.
- **A SQL trigger or materialised score:** the vote depends on the TypeScript engagement rule (`lib/reviews-engagement.ts`). Per `prisma/AGENTS.md` §4 an aggregate trigger would need transition tables, and it would still duplicate the rule.

### Computed in SQL versus TypeScript
- SQL: the reads only, plus the plan join and the due-check in the catch-up job.
- TypeScript: the votes, the means, the threshold and the rounding, in `lib/reviews.ts`, so dry-run, recompute and the moderation preview share one function.

## 4. Recompute [proposal]

### Pure functions (`lib/reviews.ts`)
- `reviewerVotes(rows) → number[]`: group by `learnerProfileId`, then take each group's mean.
- `scoreVotes(votes) → { published, count }`: the threshold is `MIN_DISTINCT_REVIEWERS = 5`.
- Delete `oneToOnePoints`, `groupPoints`, `scoreTrack` and the three old constants.
- `scorableReviewSelect` adds `learnerProfileId`, `deletedAt`, and `appointment: { select: { webinar: { select: { webinarPlanId } }, class: { select: { classPlanId } } } }`, merged with the existing `appointment.payments`.

### `recomputeConsultantRating(tx, expertProfileId, now)` (name kept, so no caller changes)
1. **Read A** (joined): every review on the expert, **including soft-deleted rows**, so that a plan whose last review was just withdrawn is still in the touched-plans set. Compute the person score from the live, counted rows. Collect the touched plans: every webinar and class plan id among all of those rows.
2. **Read B** (joined, only when touched plans exist): live reviews with `appointment: { OR: [{ webinar: { webinarPlanId: { in } } }, { class: { classPlanId: { in } } }] }` and `scorableReviewSelect`. Compute each plan's score.
3. Write the profile with one `expertProfile.update` (`publishedRating`, `ratedReviewerCount`, `ratingAggregatedAt`), then one `webinarPlan.update` / `classPlan.update` per touched plan.

### Statement count
- 2 reads and 1 + k writes (k is usually 0 or 1 on a review mutation). Both reads use `relationLoadStrategy: "join"` (3+ levels), which satisfies the join-loading ratchet.
- If one expert's k proves large in catch-up, a single `UPDATE … FROM (VALUES …)` per table is the follow-up. Not needed now.

### `ScoringTx` and dry run
- `ScoringTx` widens to `{ expertReview.findMany, expertProfile.update, webinarPlan.update, classPlan.update }`.
- In `lib/reviews-recompute.ts`, `SCORE_COLUMNS` becomes `{ publishedRating, ratedReviewerCount }` and the capturing tx stubs the plan updates too. The dry run diffs the profile only; plan diffs are captured but not compared. Comparing them would be a separate, optional change.

### When it runs (all existing call sites, no new ones)
- **[code]** Review create and edit: `app/api/user/reviews/route.ts:326`.
- **[code]** Author withdraw: `app/api/user/reviews/[id]/route.ts:119`.
- **[code]** Staff removal and exclusion: `app/api/staff/moderation/reviews/[reviewId]/route.ts:51`, `lib/moderation/side-effects.ts:582,622`.
- **[code]** Appeal reversal: `lib/support/appeal-reversal.ts:97`.
- **[code]** Refund and dispute catch-up: `lib/reviews-score-catch-up.ts:91`.
- **[code]** Manual bulk run and seed: `lib/reviews-recompute.ts:93`.
- **[proposal]** Erasure needs no call: the star and the `learnerProfileId` survive (P8), so no number changes. (The brief states this; the scrub code was not traced line by line.)

### Moderation preview
- `exclusionUnpublishesScore` (`lib/reviews.ts:289`) becomes: true when the person score, or the score of the review's plan, is published now and would drop to `NULL` without this review. It uses the same `reviewerVotes`.
- Note that removing one review of a reviewer who has other counted reviews does not reduce the reviewer count.
- `readExclusionDropsBelowGate` (`lib/moderation/review-context.ts:165`) adds the plan join to its read.

### One-time recompute under the new rules
- **[code]** The catch-up treats an expert as due when `ratingAggregatedAt < SCORING_RULES_CHANGED_AT` (`lib/reviews-score-catch-up.ts:15,48`). It is currently `2026-12-20T00:00:00Z`.
- **[proposal]** PR 1 sets it to the end (UTC) of the day PR 1 is expected on production. Every stamp written by the old code is then older and recomputed once, and each plan is reached through its experts.
  - Until that instant passes, every expert is due on every nightly run. That is harmless but capped at `MAX_LIMIT` 200 per run. The new columns sit at `NULL`/0, read as "not enough yet", until each expert's first recompute.
  - The owner can close that gap at once with `npm run db:recompute-ratings` after the deploy.
- Do not null `ratingAggregatedAt` in the migration: the old code would restamp it during the window between migrate and deploy.

### Concurrency
- No change from today: every path runs inside Serializable plus `withSerializableRetry`.
- Two reviews on one expert, or on one plan filed on two experts after a host change, both read and write overlapping rows. Postgres aborts one with 40001, and the retry sees the committed row.
- Plan updates are plain row writes inside the same transaction, so a plan's score cannot be lost to a concurrent update.

## 5. Readers and UI (today → after) [proposal]
- **`lib/reviews-display.ts`:** `displayedScore` and `displayedScoreCount` are deleted. `PERSON_SCORE_ORDER` becomes `publishedRating desc nulls last`. `personScoreAtLeast` filters on `publishedRating`.
- **Profile header** (`ProfileHeader.tsx`): 1:1 score with "N clients" → person score with "N reviewers".
- **Profile reviews section** (`ReviewsSection.tsx`): two track lines → one score line. `getConsultantReviewTracks` and `TReviewTrackPresence` (`types/review.ts`) are deleted. The list order and paging come from the parallel PR.
- **Directory cards** (`explore-experts.ts:176`): 1:1 score → person score. The "rating" and "recommended" sorts use `publishedRating` and then `ratedReviewerCount`. "reviewCount" sorts on `ratedReviewerCount`. "trending" keeps `ratingAggregatedAt` with `ratedReviewerCount` as the tie-break. The min-rating filter in `app/api/user/consultants/route.ts` uses `publishedRating`.
- **Directory and home stats** (`deriveDirectoryRating` input): 1:1 columns → `publishedRating` / `ratedReviewerCount`.
- **Home experts** (`lib/data/home.ts`): top 10 by 1:1 score → top 10 by person score. Bump the cache key `"v3"` to `"v4"` (the card shape changes).
- **Program cards** (`ProgramCard.tsx`, `explore-programs.ts`, `lib/explore/programs.ts`): the host's group score → the plan's own `publishedRating` / `ratedReviewerCount`. If Q2 is answered "labelled fallback", show the host's person score labelled "Instructor" while the plan is below 5.
- **Class and webinar detail pages:** nothing → the plan score in the header plus a reviews section. The section reuses the parallel PR's paged list, card and star breakdown, filtered by plan. Free and refunded tags stay; anonymity follows `review-privacy`.
- **Consultation and subscription pages:** unchanged (no plan score). They may link to the expert's reviews.
- **Expert dashboard:**
  - Home `ThisMonthCard` and `HomeTab`: two scores → the person score, or "N of 5 reviewers".
  - Reviews inbox summary (`reviews-inbox.ts`, `ReviewsInbox.tsx`): "From N learners" and "From N events" → one person line plus one line per own webinar or class plan (score, or "N of 5").
- **Organisation public page and members list** (`org-reader.ts`, `page.tsx:97`, `org-members-query.ts`, `MembersPageClient.tsx`, `schemas/organizations.ts`): 1:1 score → person score.
- **Organisation quality dashboard:** unchanged (private `AppointmentFeedback`).
- **Share dialog:** unchanged (reads no score).
- **JSON-LD:** unchanged. No `aggregateRating` is added. Person cannot carry one, and a Course or Event `aggregateRating` is a separate SEO decision.
- **Seed** (`7b-create-consultant-reviews.ts`): add seat payments for a share of group reviews so local data publishes some plan scores; switch the `303-304` filter to `publishedRating`.
- **Docs:** rewrite `docs/reviews/02-two-track-scoring.md` as the single-score model. Update `06-schema-reference.md`, the `README` index and `01-architecture`. Add a decision record under `docs/decisions/`. Two-track scoring goes under "Deprecated & Superseded".

## 6. Collaborator and organisation scope [proposal unless tagged]

| Party | Person score effect | Per-plan score effect | Distinct reviewer? |
|---|---|---|---|
| Host expert (`plan.expertProfileId`) | **[code]** Reviews are filed on the plan's expert (`describe`, `lib/reviews.ts:602-622`), so they move the host's score | Yes: all the plan's runs | n/a |
| ACCEPTED co-presenter | **[code]** Not moved; copies were removed (`20261215120000_remove_co_presenter_review_copies`) | Shares the plan page score, which is not attributed to them | n/a |
| Removed or ended collaborator | Not moved | The plan score keeps reviews from their period (the score is about the plan) | n/a |
| Org owner or maintainer | Their own reviews count like anyone's, if paid and reviewable. Org quality reads `AppointmentFeedback` only | same | yes |
| Org member reviewing their org's expert | **[code]** Not reviewable when org-hosted (expert member paid to the org, org booking: `lib/reviews.ts:700-735`). Otherwise counts | same | yes, one vote |
| Org-funded buyer (wallet, invoice, licence seat) | **[code]** Counts: org money and licence list price count as charged (`lib/reviews-engagement.ts:115-122`) | same | yes |
| Individual buyer | Counts when paid and not fully refunded | same | yes |

The organisation's quality number does not use the new scores. It stays on `AppointmentFeedback` with the cohort floor of 5. The public org page shows each member expert's person score.

## 7. PR split (each under 150 files, no flag, no dual-read)
1. **PR 1: single score, schema and readers** (stronger model, about 60–75 files)
   - Migration folders: the expand (columns + CHECKs) and the concurrent index.
   - `schema.prisma` with the `@ignore` fields; `lib/reviews.ts`, `reviews-recompute.ts`, `reviews-score-catch-up.ts` (date); moderation preview.
   - Every reader in section 1.4 moved to the person score (profile, directory, home, organisation, dashboard summaries); program cards switched to the plan columns (they exist from this PR).
   - Seed; about 10 tests rewritten (the `rating-aggregation` rules P1–P9 and Q1–Q5, the db tests for catch-up and engagement); `docs/reviews/*` and the decision record.
   - It ships independently: the old columns are ignored but present, so the old code keeps working during the migrate-to-deploy window.
2. **PR 2: class and webinar pages gain reviews and a score** (cheaper model, about 15–25 files)
   - A plan reviews loader in `lib/data/` (joined read, paged, filtered by plan) and the plan-page section and header, reusing the parallel PR's components.
   - The Q2 fallback, if chosen. Tests and a docs update.
   - Depends on the parallel public-review-list PR being merged.
3. **PR 3: expert dashboard per-plan lines** (cheaper model, about 6–10 files): inbox summary and home card. It can fold into PR 2 if the count allows.
4. **PR 4: contract** (stronger model, about 3–5 files): the `_contract` folder plus removing the `@ignore` fields. Merge only after PR 1 is on production, and the owner starts the named run.

## 8. Owner questions

**Q1 (P1): how 1:1 clients and group attendees weigh in the person score.**
- Options:
  - A: one equal vote per paying person.
  - B: when both groups have at least 5 reviewers, a 50/50 blend of the 1:1 mean and the group mean.
  - C: no single plan holds more than half of all votes.
- Example: 5 one-to-one clients average 4.8 and 120 webinar attendees average 4.0.
  - A = (24 + 480) / 125 = 4.03.
  - B = 4.40.
  - C ≈ 4.16. The webinar is capped to weigh the same as the 5 others: (5 × 4.8 + 5 × 4.0) / 10 = 4.4. With partial caps between plans it depends on the mix.
- Recommendation: A. It is what "one score from distinct reviewers" says; each attendee paid and is one person; it is the only rule a buyer can check from the count shown; and the plan page shows the webinar's own number.
- Size: A is the base design. B or C adds about 20 lines to `reviewerVotes` plus tests.

**Q2 (P1): what a program card shows while its plan has fewer than 5 reviewers.**
- Options:
  - A: nothing.
  - B: the host's person score, labelled "Instructor ★ 4.6 (N reviewers)".
- Recommendation: B. The goal was "something visible at launch"; on dev, 0 plans would publish but some experts would. The label keeps a plan from appearing to wear a score it has not earned.
- Size: about 5 files in PR 2.

**Q3 (P2): how one reviewer's several reviews combine.**
- Options:
  - A: the mean of their counted reviews.
  - B: their latest counted review.
- Example: a 1:1 review of 2 from March and a class review of 5 from June. A gives 3.5; B gives 5.
- Recommendation: A. It does not depend on order, and an older complaint is not silently replaced by a later review of a different product.
- Size: one line.

**Q4 (P3): should digital products also wait for 5 reviewers?**
- They show an average from the first review today (`lib/digital-products/review-display.ts:50-61`).
- Recommendation: yes, as a separate later change. It is a small change in that module and outside this design.

## 9. Risks and what I could not verify
- **Production data was not read.** The rule allowed familiarise-dev only, so the production row counts, the size of the one-time recompute, and the share of experts who publish at launch are unknown. On dev only 1 of 31 experts would publish, and 0 plans, because every group review is free.
- **The catch-up date.** If PR 1 reaches production later than the chosen `SCORING_RULES_CHANGED_AT`, experts last computed by the old code between that date and the deploy are not caught by the date. They show `NULL` until their next review or a manual `db:recompute-ratings`. Mitigation: pick a date after the expected production deploy, and run the manual recompute once.
- **The parallel PR's star breakdown counts reviews, not reviewers.** It will not equal "N reviewers" beside the score. The UI must label both ("from 6 reviewers · 9 reviews").
- **Host reassignment of a plan:** I did not trace whether `WebinarPlan`/`ClassPlan.expertProfileId` can change. The design tolerates it (Read B is keyed by plan), but the old host's person score keeps those reviews.
- **Erasure keeps `learnerProfileId`:** taken from the brief and `docs/compliance/02-dpdp-and-privacy.md:243`; `scrubUser` was not traced line by line.
- **An expert reviewing their own session** through their learner profile, and the rules on reviewing an unverified expert: these follow existing eligibility code that I did not re-audit.
- **`ProgramCard` type** (`lib/explore/programs.ts`): its plan rows must now carry plan-level score fields. That is a type change across the programs explore hooks, so the PR 1 file count may grow by a few.
- **The join-loading ratchet** (`__tests__/schema/join-loading-ratchet.test.ts`) will flag the new plan-review reads unless they pass `relationLoadStrategy: "join"`.
- Nothing was run (no tests, no `tsc`). All file counts are estimates.

### Critical files for implementation
- `/home/user/familiarise_web/lib/reviews.ts`
- `/home/user/familiarise_web/lib/reviews-score-catch-up.ts`
- `/home/user/familiarise_web/prisma/schema.prisma`
- `/home/user/familiarise_web/lib/reviews-display.ts`
- `/home/user/familiarise_web/lib/data/explore-experts.ts`
- `/home/user/familiarise_web/app/explore/programs/components/ProgramCard.tsx`

---

## Owner decisions on the questions above (17 December 2026)

- Q1: one equal vote per paying person; the count is shown beside the score.
- Q2: a class or webinar card whose plan has fewer than 5 reviewers shows the host's person score, labelled "Instructor".
- Q3: a reviewer's vote is the mean of their counted reviews of that expert (within a plan, of that plan).
- Q4: not part of this work; filed as its own issue.
