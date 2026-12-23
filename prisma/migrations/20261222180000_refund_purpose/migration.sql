-- What a money refund on a plan was for, chosen by the person who sent it, and which voided sessions a support
-- refund by session count covers. Additive; a row with no choice keeps counting as part of what the plan owes.
-- The CHECK is added NOT VALID so no table is scanned under its exclusive lock; the next folder validates it.

BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE TYPE "RefundPurpose" AS ENUM ('PART_OF_OWED', 'GOODWILL');
ALTER TABLE "Refund" ADD COLUMN "purpose" "RefundPurpose";
ALTER TABLE "SupportFinancialRecommendation" ADD COLUMN "coveredOccurrenceIds" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN "purpose" "RefundPurpose";
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "support_recommendation_purpose"
  CHECK (COALESCE(cardinality("coveredOccurrenceIds"), 0) <= COALESCE("sessionsRemoved", 0)
    AND ("purpose" IS NULL OR "sessionsRemoved" IS NULL)) NOT VALID;
COMMIT;
