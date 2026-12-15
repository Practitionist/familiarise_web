-- A payout records RazorpayX's failure reason and what it means; a transient failure is retried by a
-- successor payout that names it. An expert's debt can be repaid or written off. Additive; the
-- constraints are added NOT VALID and the next folder validates them, and the folder after that
-- builds the unique index.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "PayoutFailureClass" AS ENUM ('BAD_ACCOUNT', 'TRANSIENT', 'OTHER');

ALTER TYPE "LedgerAccountKind" ADD VALUE 'EXPERT_DEBT_WRITE_OFF';
ALTER TYPE "LedgerTransactionKind" ADD VALUE 'EXPERT_DEBT';

ALTER TABLE "ExpertPayout" ADD COLUMN "failureCode" TEXT,
ADD COLUMN "failureSource" TEXT,
ADD COLUMN "failureClass" "PayoutFailureClass",
ADD COLUMN "failedAt" TIMESTAMPTZ(3),
ADD COLUMN "attempt" SMALLINT NOT NULL DEFAULT 1,
ADD COLUMN "retryOfPayoutId" UUID;

ALTER TABLE "ExpertPayout" ADD CONSTRAINT "ExpertPayout_retryOfPayoutId_fkey" FOREIGN KEY ("retryOfPayoutId") REFERENCES "ExpertPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- A first attempt names no payout it retries, a retry always does, and there are at most three attempts.
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "expert_payout_attempt_chain"
  CHECK ("attempt" BETWEEN 1 AND 3 AND (("attempt" = 1) = ("retryOfPayoutId" IS NULL))) NOT VALID;

-- A classified failure is dated.
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "expert_payout_failure_class_dated"
  CHECK ("failureClass" IS NULL OR "failedAt" IS NOT NULL) NOT VALID;

COMMIT;
