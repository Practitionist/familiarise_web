-- One published score per expert and per webinar or class plan, from distinct paying reviewers.
-- scoringRulesVersion starts at 0 on every expert, so the nightly catch-up recomputes each once under the new rules
-- and fills lastCountedReviewAt, which stays NULL until then.
-- Additive: the columns are new, so each CHECK validates against NULL or 0 in the same scan.
-- The index is built CONCURRENTLY by the next folder.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "ExpertProfile"
ADD COLUMN "publishedRating" DOUBLE PRECISION
  CONSTRAINT "expert_profile_published_rating_range" CHECK ("publishedRating" IS NULL OR "publishedRating" BETWEEN 1 AND 5),
ADD COLUMN "ratedReviewerCount" INTEGER NOT NULL DEFAULT 0
  CONSTRAINT "expert_profile_rated_reviewer_count_nonnegative" CHECK ("ratedReviewerCount" >= 0),
ADD COLUMN "scoringRulesVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "lastCountedReviewAt" TIMESTAMPTZ(3);

ALTER TABLE "WebinarPlan"
ADD COLUMN "publishedRating" DOUBLE PRECISION
  CONSTRAINT "webinar_plan_published_rating_range" CHECK ("publishedRating" IS NULL OR "publishedRating" BETWEEN 1 AND 5),
ADD COLUMN "ratedReviewerCount" INTEGER NOT NULL DEFAULT 0
  CONSTRAINT "webinar_plan_rated_reviewer_count_nonnegative" CHECK ("ratedReviewerCount" >= 0);

ALTER TABLE "ClassPlan"
ADD COLUMN "publishedRating" DOUBLE PRECISION
  CONSTRAINT "class_plan_published_rating_range" CHECK ("publishedRating" IS NULL OR "publishedRating" BETWEEN 1 AND 5),
ADD COLUMN "ratedReviewerCount" INTEGER NOT NULL DEFAULT 0
  CONSTRAINT "class_plan_rated_reviewer_count_nonnegative" CHECK ("ratedReviewerCount" >= 0);

COMMIT;
