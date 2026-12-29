-- Organisation payout accounts record the validation they wait on, as expert accounts do; both rails
-- record when the wait began, and an expert's account records the bank's negative answer. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "OrganizationPayoutAccount" ADD COLUMN "pendingValidationId" VARCHAR(32),
ADD COLUMN "pendingValidationAt" TIMESTAMPTZ(3);

ALTER TABLE "PayoutAccount" ADD COLUMN "pendingValidationAt" TIMESTAMPTZ(3),
ADD COLUMN "validationFailedAt" TIMESTAMPTZ(3);

-- A wait that began before this column is dated by the last write to its account.
UPDATE "PayoutAccount" SET "pendingValidationAt" = "updatedAt" WHERE "pendingValidationId" IS NOT NULL;

COMMIT;
