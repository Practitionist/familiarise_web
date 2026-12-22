-- Validates the score CHECKs the previous folder added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ExpertProfile" VALIDATE CONSTRAINT "expert_profile_published_rating_range";
ALTER TABLE "ExpertProfile" VALIDATE CONSTRAINT "expert_profile_rated_reviewer_count_nonnegative";
ALTER TABLE "WebinarPlan" VALIDATE CONSTRAINT "webinar_plan_published_rating_range";
ALTER TABLE "WebinarPlan" VALIDATE CONSTRAINT "webinar_plan_rated_reviewer_count_nonnegative";
ALTER TABLE "ClassPlan" VALIDATE CONSTRAINT "class_plan_published_rating_range";
ALTER TABLE "ClassPlan" VALIDATE CONSTRAINT "class_plan_rated_reviewer_count_nonnegative";
COMMIT;
