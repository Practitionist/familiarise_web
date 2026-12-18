# ADR: One review score per expert and per class or webinar, from distinct paying reviewers

- **Status**: Accepted by the owner on 15 December 2026 (the model), on 17 December 2026 (the vote weight, the program-card fallback and how one reviewer's reviews combine) and on 18 December 2026 (the floor stays 5; Recently reviewed follows the newest counted review).
- **Date**: 2026-12-18
- **Author**: Platform engineering
- **Related**: `docs/reviews/02-single-review-score.md`, `docs/reviews/06-schema-reference.md`, [ADR 29](../enterprise/70-design-decisions/29-two-track-reputation-and-the-right-of-reply.md)

## Context

An expert carried two published scores: a 1:1 score from distinct clients and a group score from events, where an event counted only once five of its attendees had reviewed it and the score showed only once five events qualified. A webinar of 200 was one data point beside one client, almost no expert ever reached a group score, and a class or webinar had no score of its own: its card wore the host's group score. Buyers compare an expert as a person and a class as a product, and neither number answered either question.

## Decision

1. **One person score.** Each expert has one published score from the counted reviews of all their bookable products: consultation, subscription, trial, webinar and class.
2. **One vote per paying person.** Each distinct reviewer (`learnerProfileId`) has one vote of equal weight, whether a 1:1 client or one of many webinar attendees. A reviewer's vote is the unrounded mean of their counted reviews of that expert.
3. **One score per webinar plan and class plan**, from that plan's reviewers across all its runs, by the same vote rule within the plan.
4. **The gate.** Both publish once `MIN_DISTINCT_REVIEWERS` (5) distinct counted reviewers exist. Below that the stored score is `NULL` and surfaces say "Not enough ratings yet"; reviews are always listed. The count is always shown beside a score, and beside a review list the two numbers are labelled ("from 6 reviewers · 9 reviews").
5. **What counts is unchanged**: charged above zero, not fully refunded, a booking on record, not excluded by staff. An erased reviewer's anonymous star still counts as one vote, because the vote is keyed on the learner profile.
6. **Program cards.** A class or webinar card whose plan is below the gate shows the host's person score labelled "Instructor".
7. **Digital product reviews** stay a separate system with their own average.
8. **Recently reviewed** orders experts by the creation date of their newest review that counts toward the score (`ExpertProfile.lastCountedReviewAt`), never by when the score was last computed, so a recompute without new review activity does not reorder the list. An edit keeps the review's creation date.

## Options not chosen

- **Equal halves**, a 50/50 blend of the 1:1 mean and the group mean once both have five reviewers. It gives a 1:1 client the weight of dozens of attendees, and a buyer cannot check it from the count shown.
- **A cap per plan**, so no plan holds more than half the votes. It depends on the mix of plans and cannot be explained beside the number.
- **Recently reviewed by `ratingAggregatedAt`** (when the score was last computed) or by a review's edit time. Every recompute, the one-time pass and refund catch-ups included, would reorder the list without any review activity, and a client editing an old review would lift the expert.
- **A reviewer's latest review** as their vote. It depends on order, and a later review of a different product silently replaces an earlier complaint.
- **Nothing on a program card below the gate.** On the data at the time no plan would show a star at launch.
- **A score table or a trigger.** The vote depends on the engagement rule in TypeScript, so the arithmetic stays in `lib/reviews.ts`; the score lives as two columns on the rows every card already reads.

## Consequences

- `ExpertProfile`, `WebinarPlan` and `ClassPlan` gain `publishedRating` and `ratedReviewerCount`, with range CHECKs, and `ExpertProfile` gains `scoringRulesVersion` and `lastCountedReviewAt`. The four two-track columns are `@ignore` and a later `_contract` migration drops them and their indexes, after this change is on production.
- The recompute keeps its single entry point and callers; it writes the expert and every plan their reviews touch in one Serializable transaction.
- Every stored score is recomputed once under the new rule by the nightly catch-up job, whenever production deploys: the job selects experts whose `scoringRulesVersion` is below `SCORING_RULES_VERSION`, a column only this code writes, so no date has to be guessed and no manual step is needed.
- The organisation quality number is unchanged: it reads private session feedback.
