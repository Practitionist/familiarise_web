-- A top-up whose uncredited capture Razorpay reports refunded in full records when, so the
-- orphaned-captures sweep and Stuck work stop at it. Nullable, so existing rows are untouched.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "WalletTopUp" ADD COLUMN "captureRefundedAt" TIMESTAMPTZ(3);

COMMIT;
