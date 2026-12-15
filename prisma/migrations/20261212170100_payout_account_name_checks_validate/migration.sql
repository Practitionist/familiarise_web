-- Checks the rows already there against the constraints the previous folder added NOT VALID.
-- It fails, and rolls back alone, while any payout account is verified without a passed name check.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "PayoutAccount" VALIDATE CONSTRAINT "PayoutAccount_nameDocumentId_fkey";
ALTER TABLE "PayoutAccount" VALIDATE CONSTRAINT "PayoutAccount_nameEvidenceCaseId_fkey";
ALTER TABLE "PayoutAccount" VALIDATE CONSTRAINT "payout_account_verified_name_passed";
ALTER TABLE "PayoutAccount" VALIDATE CONSTRAINT "payout_account_name_match_score_range";
ALTER TABLE "PayoutAccount" VALIDATE CONSTRAINT "payout_account_name_approval_recorded";
ALTER TABLE "PayoutAccount" VALIDATE CONSTRAINT "payout_account_name_approval_supported";
COMMIT;
