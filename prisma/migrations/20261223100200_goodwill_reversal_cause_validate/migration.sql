-- Validates the CHECKs the two folders before it added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Payment" VALIDATE CONSTRAINT "payment_goodwill_covered_nonnegative";
ALTER TABLE "ExpertEarningsReversal" VALIDATE CONSTRAINT "expert_earnings_reversal_source";
COMMIT;
