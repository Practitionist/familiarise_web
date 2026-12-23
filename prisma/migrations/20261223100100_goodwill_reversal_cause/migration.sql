-- A reversal for goodwill that covered money owed has no refund and no dispute to name; every other cause names its
-- row as before. Re-added NOT VALID so no table is scanned under its exclusive lock; the next folder validates it.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ExpertEarningsReversal" DROP CONSTRAINT "expert_earnings_reversal_source";
ALTER TABLE "ExpertEarningsReversal" ADD CONSTRAINT "expert_earnings_reversal_source" CHECK (
  ("cause" IN ('REFUND', 'CREDIT_RETURN') AND "refundId" IS NOT NULL AND "disputeId" IS NULL)
  OR ("cause" = 'CHARGEBACK' AND "disputeId" IS NOT NULL AND "refundId" IS NULL)
  OR ("cause" = 'GOODWILL_COVERED' AND "refundId" IS NULL AND "disputeId" IS NULL)) NOT VALID;
COMMIT;
