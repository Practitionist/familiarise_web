-- Goodwill is the platform's own cost: its ledger account, the part of it that later stood in for money a close
-- owed, and the cause of the share reversal that part brings. Additive; the next folder uses the new values.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TYPE "LedgerAccountKind" ADD VALUE 'PLATFORM_GOODWILL';
ALTER TYPE "EarningReversalCause" ADD VALUE 'GOODWILL_COVERED';
ALTER TABLE "Payment" ADD COLUMN "goodwillCoveredPaise" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Payment" ADD CONSTRAINT "payment_goodwill_covered_nonnegative"
  CHECK ("goodwillCoveredPaise" >= 0) NOT VALID;
COMMIT;
