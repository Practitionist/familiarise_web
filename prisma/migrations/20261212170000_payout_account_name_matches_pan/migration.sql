-- A payout account pays out only once the bank's registered holder name matches the expert's
-- confirmed PAN name, or an administrator approved it. Additive; the constraints are added
-- NOT VALID and the next folder validates them, and the folder after that builds the index.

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
ADD COLUMN "nameDocumentId" UUID,
ADD COLUMN "pendingValidationId" VARCHAR(32),
ADD COLUMN "nameEvidenceCaseId" UUID;

ALTER TABLE "PayoutAccount" ADD CONSTRAINT "PayoutAccount_nameDocumentId_fkey" FOREIGN KEY ("nameDocumentId") REFERENCES "SupportCaseAttachment"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE "PayoutAccount" ADD CONSTRAINT "PayoutAccount_nameEvidenceCaseId_fkey" FOREIGN KEY ("nameEvidenceCaseId") REFERENCES "SupportCase"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;

-- IS NOT NULL first: a NULL name check would make the IN unknown, which a CHECK accepts.
ALTER TABLE "PayoutAccount" ADD CONSTRAINT "payout_account_verified_name_passed"
  CHECK (NOT "isVerified" OR ("nameCheck" IS NOT NULL AND "nameCheck" IN ('MATCHED', 'APPROVED'))) NOT VALID;

ALTER TABLE "PayoutAccount" ADD CONSTRAINT "payout_account_name_match_score_range"
  CHECK ("nameMatchScore" IS NULL OR "nameMatchScore" BETWEEN 0 AND 100) NOT VALID;

-- An approval names who decided and why.
ALTER TABLE "PayoutAccount" ADD CONSTRAINT "payout_account_name_approval_recorded"
  CHECK ("nameCheck" IS DISTINCT FROM 'APPROVED' OR ("nameDecidedById" IS NOT NULL AND "nameDecisionReason" IS NOT NULL)) NOT VALID;

-- An approval rests on a document, or on the ₹1 the expert sent from the account with a name at 60 or above.
ALTER TABLE "PayoutAccount" ADD CONSTRAINT "payout_account_name_approval_supported"
  CHECK ("nameCheck" IS DISTINCT FROM 'APPROVED' OR "nameDocumentId" IS NOT NULL OR ("fundAccountValidationId" IS NOT NULL AND "nameMatchScore" IS NOT NULL AND "nameMatchScore" >= 60)) NOT VALID;

COMMIT;
