-- Operator-applied additive rollout for fair recovery polling; apply before deploying the readers.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "lastReconciledAt" TIMESTAMPTZ(3);
ALTER TABLE "Refund" ADD COLUMN IF NOT EXISTS "lastReconciledAt" TIMESTAMPTZ(3);
ALTER TABLE "WalletTopUp" ADD COLUMN IF NOT EXISTS "lastReconciledAt" TIMESTAMPTZ(3);
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "lastAccrualRollupAt" TIMESTAMPTZ(3);
CREATE INDEX IF NOT EXISTS "organizations_lastAccrualRollupAt_id_idx" ON "organizations" ("lastAccrualRollupAt", id);
CREATE INDEX IF NOT EXISTS "Payment_paymentStatus_lastReconciledAt_id_idx" ON "Payment" ("paymentStatus", "lastReconciledAt", id);
CREATE INDEX IF NOT EXISTS "Refund_status_lastReconciledAt_id_idx" ON "Refund" (status, "lastReconciledAt", id);
CREATE INDEX IF NOT EXISTS "WalletTopUp_status_lastReconciledAt_id_idx" ON "WalletTopUp" (status, "lastReconciledAt", id);
COMMIT;
