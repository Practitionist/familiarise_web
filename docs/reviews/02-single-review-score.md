# The single review score

An expert has one published score, and each webinar plan and class plan has its own. Both are the plain mean of one vote per distinct paying reviewer, published only once `MIN_DISTINCT_REVIEWERS` (5) people have a counted review, and always shown with the reviewer count. This page is the reference for the rule, the columns it writes and the jobs that run it. The decision is in [2026-12-18-single-review-score](../decisions/2026-12-18-single-review-score.md).

## The rule

Every score is computed by two pure functions in `lib/reviews.ts`, so the recompute, the dry run and the moderation preview share one piece of arithmetic.

1. **The pool.** For an expert: every live review on that expert (`expertProfileId`, `deletedAt IS NULL`), from every bookable product (consultation, subscription, trial, webinar, class). For a plan: every live review whose booking is a run of that `WebinarPlan` or `ClassPlan` (`appointment.webinar.webinarPlanId` or `appointment.class.classPlanId`), across all its runs, whichever expert the review is filed on. Digital product reviews are a separate system and never enter either pool.
2. **What counts.** Only the reviews `countsTowardScore` accepts (below): charged above zero, not fully refunded, a booking on record, not excluded by staff.
3. **One vote per reviewer.** `reviewerVotes` groups the counted reviews by `learnerProfileId`; a reviewer's vote is the unrounded mean of their counted reviews in the pool. A reviewer with a 5 for a consultation and a 3 and a 4 for two webinar runs votes 4.0. A two-run attendee of one plan votes once in that plan.
4. **Equal weight.** Every vote weighs the same, a 1:1 client or one of 120 webinar attendees. Five clients averaging 4.8 and 120 attendees averaging 4.0 give (24 + 480) / 125 = 4.03, from 125 reviewers.
5. **The gate.** `scoreVotes` publishes the mean of the votes, rounded to 2 decimals, once there are at least `MIN_DISTINCT_REVIEWERS` votes; below that the stored score is `NULL` and the count is still stored. A score is never 0.
6. **Erasure.** Erasure clears a reviewer's words and marks their expert reviews anonymous but keeps the row, its star and its `learnerProfileId` (`anonymiseOwnReviewsTx` in `lib/compliance/erasure/kept-records.ts`; a written review keeps the pseudonymous account row, `othersRecordCounts` in `account-removal.ts`), and the vote is keyed on `learnerProfileId`, never on the name or `isAnonymous`, so an erased reviewer's star still counts as one distinct reviewer.

```text
vote(reviewer) = mean of that reviewer's counted ratings in the pool
published      = round2(Σ votes / n)   when n ≥ MIN_DISTINCT_REVIEWERS
published      = NULL                  otherwise
```

There is no prior and no recency term. The count printed beside every published score is the disclosure that lets a 5.0 from five people sit above a 4.8 from two hundred in a sort without misleading anyone.

`MIN_DISTINCT_REVIEWERS` lives in `lib/reviews-display.ts`, the client-safe module, so the expert's dashboard, the policy page and the ranking page read the same value as the recompute. It is a code constant, not a column or an environment variable: a per-expert value would invite tuning, and an environment variable lets a preview and production disagree about a number users can see. A change is a code commit that also raises `SCORING_RULES_VERSION`, so the nightly catch-up recomputes every stored score once.

## What counts

A review counts toward a score when it names a booking, value above zero was charged for the reviewer's engagement and not all of it came back, and staff have not excluded it. `reviewEngagementTag` in `lib/reviews-engagement.ts` states the rule once, and `countsTowardScore` in `lib/reviews.ts` joins it to the staff exclusion. Value charged means money paid by the learner or their organisation, credits the learner held, or a licensed organisation seat at its list price. "Fully refunded" means everything charged came back: the payment's `SUCCEEDED` refunds plus each dispute's `settledLossPaise` from `lib/payments/refundable-balance.ts`, and the credits, read from the payment's `ReferralCreditUsage` rows.

Which payments speak for an engagement depends on the booking's `track`, which `trackForAppointment` sets from the booking shape. A 1:1 booking is the reviewer's whole engagement, so every settled payment on it counts, whoever paid. A webinar or class run is shared by every seat, so only the reviewer's own settled seat payment counts.

| Funding shape                                                                  | Counts | Tag            |
| ------------------------------------------------------------------------------ | ------ | -------------- |
| Gateway payment above zero, unrefunded or partly refunded                      | yes    | none           |
| Organisation-funded booking (wallet or invoice)                                | yes    | none           |
| Booking covered by the learner's credits                                       | yes    | none           |
| Licensed organisation seat (zero-value `LICENSE` leg, list price above zero)   | yes    | none           |
| 100 percent promo, zero-priced plan, free trial, or no settled payment         | no     | "Free session" |
| Payment whose `SUCCEEDED` refunds cover its whole amount                       | no     | "Refunded"     |
| Payment lost to a chargeback, alone or with refunds covering the rest          | no     | "Refunded"     |
| Payment with an open or won dispute                                            | yes    | none           |
| Credit-funded booking whose credits were all given back                        | no     | "Refunded"     |
| Credit-funded booking whose credits were partly given back                     | yes    | none           |
| Money and credits, refunded only when the money and the credits both came back | no     | "Refunded"     |
| A review with no booking on record (`appointmentId` is `NULL`)                 | no     | none           |

A review that does not count stays published and keeps its place in every list; the card says why it is not in the number. A free or refunded review's author is not a voter unless the same person has another counted review in the pool. The tag is derived on every read and never stored. The staff exclusion (`excludedFromAggregateAt`, [04](04-rating-cause-and-aggregate-exclusion.md)) is a separate axis, and both remove a review from the arithmetic. An anonymous review never carries a tag; it still does not count when its engagement does not.

## The recompute

`recomputeConsultantRating(tx, expertProfileId, now?)` keeps its name and every caller (review create and edit, author withdrawal, staff removal and exclusion, appeal reversal, the catch-up job, the manual and seed runs). On the transaction it is given it runs:

1. **Read A**, joined: every review on the expert, removed ones included, with `scorableReviewSelect` (the engagement facts, the reviewer, removal, the exclusion, and the booking's webinar or class plan). The person score comes from the live counted rows; the touched plans are every plan any of those rows belongs to, so a plan whose last review was just withdrawn is still written back to `NULL` and 0.
2. **Read B**, joined, only when plans are touched: the live reviews of those plans (`planReviewsWhere`), wherever filed.
3. One `expertProfile.update` (`publishedRating`, `ratedReviewerCount`, `lastCountedReviewAt`, `ratingAggregatedAt`, `scoringRulesVersion`).
4. At most one `UPDATE … FROM unnest(ids, ratings, counts)` on `WebinarPlan` and one on `ClassPlan` (`writePlanScores`, through `$executeRaw`), writing `publishedRating` (NULL below the gate) and `ratedReviewerCount` for every touched plan of that kind.

That is 1 or 2 reads and 1 to 3 writes, however many plans the expert's reviews belong to; every touched plan is recomputed each time, so the catch-up after a refund also corrects the plans. Every caller runs it inside a Serializable transaction with `withSerializableRetry`: it reads rows a concurrent review also changes, so two reviews on one expert, or on one plan filed on two experts, abort one writer with 40001 and the retry sees the committed row.

`ScoringTx` names exactly the three methods used (`expertReview.findMany`, `expertProfile.update`, `$executeRaw`). `lib/reviews-recompute.ts` runs the real function against a capturing transaction for `--dry-run`; it diffs the profile's `publishedRating` and `ratedReviewerCount` and stubs `$executeRaw`, so a dry run writes nothing.

### Recently reviewed

The explore sort `trending`, labelled "Recently reviewed", orders on `lastCountedReviewAt` (newest first, `NULL` last), then `ratedReviewerCount`. The recompute writes it from read A, with no extra statement: the `createdAt` of the newest live review that counts toward the person score, `NULL` when none counts. It is the creation date, not the edit date: a 1:1 review is one row per client, edited after each later session, so an edit, a reply or a revived withdrawal does not move the expert. Removing, excluding or fully refunding the newest counted review moves the date back to the next counted one at the recompute that follows. `ratingAggregatedAt` only records when the score was last computed; the catch-up pass, a refund catch-up or a manual recompute changes it and leaves this order alone.

### The moderation preview

`exclusionUnpublishesScore(counted, reviewId)` answers whether a pool's score is published now and lost without that review, through the same `reviewerVotes`; removing one review of a reviewer who has another counted review does not lower the count. `readExclusionDropsBelowGate` (`lib/moderation/review-context.ts`) reads the review, then the live reviews of its expert and of its plan in one joined statement, and answers true when either the person score or the plan score would drop below the gate.

### When a score catches up

A refund, a lost chargeback or a credit return changes no score when it settles. The nightly `catch-up-review-scores` job (`lib/reviews-score-catch-up.ts`, 18:55 UTC, 50 due experts a run, 200 at most) recomputes each expert whose score is due, each in its own Serializable transaction, which rechecks the due condition before it recomputes, so an expert a review write scored after the window read is left alone: never scored, stored under a `scoringRulesVersion` below `SCORING_RULES_VERSION`, or older than a refund reaching `SUCCEEDED` or a dispute reaching a returned ending on a live review's booking. A plan is recomputed whenever an expert holding any of its reviews is. It walks experts by id in windows of 500 from the last run's checkpoint.

Every recompute writes `scoringRulesVersion = SCORING_RULES_VERSION` (1 for the single score). The migration adds the column at 0 and earlier code never writes it, so whenever this code reaches production every expert it has not yet recomputed is due exactly once, however long before or after the migration the deploy lands; a full pass takes ⌈experts ÷ 50⌉ nights (one night for the 31 experts on familiarise-dev) and needs no manual step. Until the pass or a new review reaches an expert, their new columns hold the migration's defaults: the score reads "Not enough ratings yet" and `lastCountedReviewAt` is `NULL`, so Recently reviewed lists them after every expert already recomputed. A later change to the scoring rules raises the constant and gets the same one-time pass. `npm run db:recompute-ratings` recomputes everyone at once but is never required.

## The columns

| Model           | Columns                                                                                                     | Meaning                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ExpertProfile` | `publishedRating`, `ratedReviewerCount`, `lastCountedReviewAt`, `ratingAggregatedAt`, `scoringRulesVersion` | The person score (`NULL` below the gate), its distinct reviewers, the creation time of its newest counted review, when it was last computed, and the rules version it was computed under. |
| `WebinarPlan`   | `publishedRating`, `ratedReviewerCount`                                                                     | The plan's score across all its runs and its distinct reviewers.                                                                                                                          |
| `ClassPlan`     | `publishedRating`, `ratedReviewerCount`                                                                     | The same for a class plan.                                                                                                                                                                |

CHECKs on all three tables hold `publishedRating` to `NULL` or 1 to 5 and `ratedReviewerCount` to zero or more; the expand folder adds them `NOT VALID` and `…_single_review_score_validate` validates them, so no table is scanned under its exclusive lock. `ExpertProfile_publishedRating_idx` serves the directory sort and the minimum-rating filter; no list sorts programs by rating, so the plan columns have no index. Consultation, subscription and trial plans have no plan score: a 1:1 review is one per expert and client, and its `appointmentId` moves to the latest booking on each edit, so its plan is not a stable fact.

## Where the scores are shown

| Surface                                              | Shows                                                                                                                                                                 |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Profile header and reviews section                   | The person score with "from N reviewers · M reviews", or "Not enough ratings yet".                                                                                    |
| Directory card, details sheet, home featured experts | The person score and "N reviewers"; the card and the details sheet say "Not enough ratings yet" below the gate, whatever the reviewer count (`publicScoreCaption`).   |
| Directory sorts and filter                           | `PERSON_SCORE_ORDER` (`publishedRating` desc nulls last, then `ratedReviewerCount`) and `personScoreAtLeast`; Recently reviewed orders on `lastCountedReviewAt`.      |
| Program card (explore, the expert's profile)         | The plan's own score and reviewers; below the gate the host's person score labelled "Instructor" (`programScore`).                                                    |
| Class or webinar page                                | The plan's own score and reviewers in the hero, or "Not enough ratings yet" (`PlanScoreLine`), and the plan's reviews section with the same score line.               |
| Organisation public page and members list            | Each member expert's person score and reviewers.                                                                                                                      |
| Expert dashboard (home "This month", reviews inbox)  | The person score with "From N reviewers", or "N of 5 reviewers".                                                                                                      |
| Expert dashboard, reviews inbox, per plan            | Each own live webinar or class plan: its score with "From N reviewers", or "Not enough ratings yet (N of 5 reviewers)", linking to its page's reviews (`PlanScores`). |

The organisation quality number is unchanged: it reads private `AppointmentFeedback` with its own cohort floor. No page emits `aggregateRating`.

## Digital product ratings

A digital product's rating is a separate number with the same gate: its page and cards publish the average of its live reviews, to one decimal, only once `MIN_DISTINCT_REVIEWERS` buyers have reviewed it. A buyer holds one review per product (unique on `productId` and `buyerId`), so the review count is the buyer count. Below the gate `productRating` (`lib/digital-products/review-display.ts`) returns no average, a card reads "Not enough ratings yet", and the product page adds how many reviews it lists ("Not enough ratings yet · 3 reviews"); every review is listed either way. Unlike an expert's score, the reviews of a free claim and of a refunded purchase count, and only a removed review is left out. Nothing is stored, so a change of the constant takes effect at the next read. Product pages carry no rating in structured data, and no product sort or search uses it. See [the digital products page](../digital-products/01-architecture.md).

## What the seed produces

The review seed writes one review per held (expert, client) pair for 1:1 work and one per attendee per run for group work, with replies, low-score causes, anonymous reviews and a few revisions, plus private `AppointmentFeedback` rows. About 70 percent of group reviewers get their own settled seat payment at the plan's price, so their reviews count and a plan with five or more of them publishes. The seed ends by running `recomputeAllConsultantRatings` and prints how many experts, webinar plans and class plans publish. The 1:1 reviews are written before the payment seed runs, so they show "Free session" until the payment seed and a later recompute.

## Related

- [06-schema-reference.md](06-schema-reference.md) — the column list.
- [07-deployment-and-deferred-work.md](07-deployment-and-deferred-work.md) — how a review schema change reaches each database.
- `__tests__/reviews/rating-aggregation.test.ts` pins the rules above through rows in the shape `scorableReviewSelect` reads; `__tests__/db/reviews/review-single-score.db.test.ts` pins them on real rows, with the concurrency and CHECK cases.

## Deprecated & Superseded Approaches

- **Two-track scoring.** An expert carried a 1:1 score (`publishedRatingOneToOne`, from distinct clients, gate `MIN_RATED_CLIENTS_ONE_TO_ONE`) and a group score (`publishedRatingGroup`, from events, each needing `MIN_GROUP_RESPONSES_PER_EVENT` responses, gate `MIN_RATED_EVENTS_GROUP`), shown side by side, with `displayedScore` choosing one per surface and program cards wearing the host's group score. It made a 200-seat webinar one data point beside one client, needed five well-answered runs before any group score showed, and gave no class or webinar a score of its own. The four columns are marked `@ignore` and dropped with their indexes by a later `_contract` migration.
- **Every review counted.** Every live, non-excluded review counted whatever the booking was charged. The engagement rule replaced it.
- **Copies on co-presenters.** Each group review was copied onto every accepted presenter's profile. A group review now scores its expert and its plan only.
