-- One published score per expert and per webinar or class plan, from distinct paying reviewers.
-- scoringRulesVersion starts at 0 on every expert, so the nightly catch-up recomputes each once under the new rules
-- and fills lastCountedReviewAt, which stays NULL until then.
-- The CHECKs are added NOT VALID so no table is scanned under its exclusive lock; the next folder validates them,
-- and the folder after builds the index CONCURRENTLY.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "ExpertProfile"
ADD COLUMN "publishedRating" DOUBLE PRECISION,
ADD COLUMN "ratedReviewerCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "scoringRulesVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "lastCountedReviewAt" TIMESTAMPTZ(3);
ALTER TABLE "ExpertProfile" ADD CONSTRAINT "expert_profile_published_rating_range"
  CHECK ("publishedRating" IS NULL OR "publishedRating" BETWEEN 1 AND 5) NOT VALID;
ALTER TABLE "ExpertProfile" ADD CONSTRAINT "expert_profile_rated_reviewer_count_nonnegative"
  CHECK ("ratedReviewerCount" >= 0) NOT VALID;

ALTER TABLE "WebinarPlan"
ADD COLUMN "publishedRating" DOUBLE PRECISION,
ADD COLUMN "ratedReviewerCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "webinar_plan_published_rating_range"
  CHECK ("publishedRating" IS NULL OR "publishedRating" BETWEEN 1 AND 5) NOT VALID;
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "webinar_plan_rated_reviewer_count_nonnegative"
  CHECK ("ratedReviewerCount" >= 0) NOT VALID;

ALTER TABLE "ClassPlan"
ADD COLUMN "publishedRating" DOUBLE PRECISION,
ADD COLUMN "ratedReviewerCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ClassPlan" ADD CONSTRAINT "class_plan_published_rating_range"
  CHECK ("publishedRating" IS NULL OR "publishedRating" BETWEEN 1 AND 5) NOT VALID;
ALTER TABLE "ClassPlan" ADD CONSTRAINT "class_plan_rated_reviewer_count_nonnegative"
  CHECK ("ratedReviewerCount" >= 0) NOT VALID;

COMMIT;
