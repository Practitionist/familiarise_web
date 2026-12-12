-- A payout account pays out only once the bank's registered holder name matches the expert's
-- confirmed PAN name, or an administrator approved it. Additive; a verified row that was never
-- name-checked goes back to waiting for the PAN name and is scored when the PAN is confirmed.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "PayoutAccountNameCheck" AS ENUM ('AWAITING_PAN_NAME', 'MATCHED', 'NEEDS_REVIEW', 'REFUSED', 'APPROVED');

ALTER TABLE "ExpertTaxInfo" ADD COLUMN "panHolderName" TEXT;

ALTER TABLE "PayoutAccount" ADD COLUMN "bankRegisteredName" TEXT,
ADD COLUMN "nameMatchScore" SMALLINT,
ADD COLUMN "nameCheck" "PayoutAccountNameCheck",
ADD COLUMN "nameDecidedById" UUID,
ADD COLUMN "nameDecidedAt" TIMESTAMPTZ(3),
ADD COLUMN "nameDecisionReason" TEXT,
ADD COLUMN "nameDocumentId" UUID;

CREATE INDEX "PayoutAccount_nameDocumentId_idx" ON "PayoutAccount"("nameDocumentId");

ALTER TABLE "PayoutAccount" ADD CONSTRAINT "PayoutAccount_nameDocumentId_fkey" FOREIGN KEY ("nameDocumentId") REFERENCES "SupportCaseAttachment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- No row was ever name-checked, so none may stay verified; the bank's name is unknown until a re-validation.
UPDATE "PayoutAccount" SET "isVerified" = false, "nameCheck" = 'AWAITING_PAN_NAME' WHERE "isVerified";

ALTER TABLE "PayoutAccount" ADD CONSTRAINT "payout_account_verified_name_passed"
  CHECK (NOT "isVerified" OR "nameCheck" IN ('MATCHED', 'APPROVED'));

ALTER TABLE "PayoutAccount" ADD CONSTRAINT "payout_account_name_match_score_range"
  CHECK ("nameMatchScore" IS NULL OR "nameMatchScore" BETWEEN 0 AND 100);

-- An approval names who decided and why.
ALTER TABLE "PayoutAccount" ADD CONSTRAINT "payout_account_name_approval_recorded"
  CHECK ("nameCheck" IS DISTINCT FROM 'APPROVED' OR ("nameDecidedById" IS NOT NULL AND "nameDecisionReason" IS NOT NULL));

COMMIT;
