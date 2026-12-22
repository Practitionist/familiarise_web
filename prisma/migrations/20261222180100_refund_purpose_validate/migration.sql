-- Validates the CHECK the previous folder added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "SupportFinancialRecommendation" VALIDATE CONSTRAINT "support_recommendation_purpose";
COMMIT;
