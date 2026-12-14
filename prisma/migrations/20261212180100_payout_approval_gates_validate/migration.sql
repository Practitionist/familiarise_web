BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ExpertPayout" VALIDATE CONSTRAINT "expert_payout_held_never_auto_approved";
ALTER TABLE "ExpertPayout" VALIDATE CONSTRAINT "expert_payout_daily_cap_bypass_recorded";
COMMIT;
