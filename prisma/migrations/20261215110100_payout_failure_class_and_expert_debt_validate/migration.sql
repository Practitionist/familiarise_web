BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ExpertPayout" VALIDATE CONSTRAINT "ExpertPayout_retryOfPayoutId_fkey";
ALTER TABLE "ExpertPayout" VALIDATE CONSTRAINT "expert_payout_attempt_chain";
ALTER TABLE "ExpertPayout" VALIDATE CONSTRAINT "expert_payout_failure_class_dated";
COMMIT;
