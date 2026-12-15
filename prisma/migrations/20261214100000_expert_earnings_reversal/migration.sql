-- One append-only row per change to an expert earning's reversed share, written in the change's transaction.
-- Each row carries the earning's reversed total after it. Additive: a change with no row (the previous build's)
-- is accepted, and an earning whose rows sum to less than its reversed share reads as incomplete.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "EarningReversalCause" AS ENUM ('REFUND', 'CREDIT_RETURN', 'CHARGEBACK');

CREATE TABLE "ExpertEarningsReversal" (
    "id" UUID NOT NULL,
    "expertEarningsId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "refundedTotalPaise" BIGINT NOT NULL,
    "fromStatus" "EarningStatus" NOT NULL,
    "payoutId" UUID,
    "cause" "EarningReversalCause" NOT NULL,
    "refundId" UUID,
    "disputeId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpertEarningsReversal_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ExpertEarningsReversal_expertEarningsId_fkey" FOREIGN KEY ("expertEarningsId") REFERENCES "ExpertEarnings"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ExpertEarningsReversal_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "ExpertPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ExpertEarningsReversal_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ExpertEarningsReversal_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "expert_earnings_reversal_amounts" CHECK ("amountPaise" > 0 AND "refundedTotalPaise" >= "amountPaise"),
    -- REFUNDED is terminal, so no reversal starts from it.
    CONSTRAINT "expert_earnings_reversal_from_status" CHECK ("fromStatus" <> 'REFUNDED'),
    -- A refund or a credit return names its Refund row; a chargeback names its Dispute row.
    CONSTRAINT "expert_earnings_reversal_source" CHECK (
      ("cause" IN ('REFUND', 'CREDIT_RETURN') AND "refundId" IS NOT NULL AND "disputeId" IS NULL)
      OR ("cause" = 'CHARGEBACK' AND "disputeId" IS NOT NULL AND "refundId" IS NULL))
);

ALTER TABLE "ExpertEarningsReversal" ENABLE ROW LEVEL SECURITY;

-- Totals rise strictly, so one row per total; also the per-earning read.
CREATE UNIQUE INDEX "ExpertEarningsReversal_expertEarningsId_refundedTotalPaise_key"
  ON "ExpertEarningsReversal"("expertEarningsId", "refundedTotalPaise");
-- One reversal of an earning per refund and per dispute; also the foreign keys' indexes.
CREATE UNIQUE INDEX "ExpertEarningsReversal_refundId_expertEarningsId_key"
  ON "ExpertEarningsReversal"("refundId", "expertEarningsId");
CREATE UNIQUE INDEX "ExpertEarningsReversal_disputeId_expertEarningsId_key"
  ON "ExpertEarningsReversal"("disputeId", "expertEarningsId");

CREATE OR REPLACE FUNCTION assert_expert_earnings_reversal_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ExpertEarningsReversal % is append-only (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER expert_earnings_reversal_append_only
  BEFORE UPDATE OR DELETE ON "ExpertEarningsReversal"
  FOR EACH ROW
  EXECUTE FUNCTION assert_expert_earnings_reversal_append_only();

-- A row follows its earning's compare-and-set: it carries the earning's new total, never overlaps the last
-- row (a gap is a change with no row, which the previous build makes), and takes the earning's payout.
CREATE OR REPLACE FUNCTION assert_expert_earnings_reversal_chained() RETURNS trigger AS $$
DECLARE
  current_total bigint;
  current_payout uuid;
  last_total bigint;
BEGIN
  SELECT "refundedSharePaise", "payoutId" INTO current_total, current_payout
    FROM "ExpertEarnings" WHERE "id" = NEW."expertEarningsId";
  IF current_total IS DISTINCT FROM NEW."refundedTotalPaise" THEN
    RAISE EXCEPTION 'ExpertEarningsReversal for earning % says total %, the earning holds %',
      NEW."expertEarningsId", NEW."refundedTotalPaise", current_total;
  END IF;
  SELECT max("refundedTotalPaise") INTO last_total
    FROM "ExpertEarningsReversal" WHERE "expertEarningsId" = NEW."expertEarningsId";
  IF last_total IS NOT NULL AND last_total > NEW."refundedTotalPaise" - NEW."amountPaise" THEN
    RAISE EXCEPTION 'ExpertEarningsReversal for earning % starts at %, below the end of the last row at %',
      NEW."expertEarningsId", NEW."refundedTotalPaise" - NEW."amountPaise", last_total;
  END IF;
  NEW."payoutId" := current_payout;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER expert_earnings_reversal_chained
  BEFORE INSERT ON "ExpertEarningsReversal"
  FOR EACH ROW
  EXECUTE FUNCTION assert_expert_earnings_reversal_chained();

-- An earning starts with nothing reversed, so every reversal of it is a change the rows can follow.
CREATE OR REPLACE FUNCTION assert_expert_earnings_start_unreversed() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ExpertEarnings % inserted with reversed share %', NEW."id", NEW."refundedSharePaise";
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER expert_earnings_start_unreversed
  BEFORE INSERT ON "ExpertEarnings"
  FOR EACH ROW
  WHEN (NEW."refundedSharePaise" <> 0)
  EXECUTE FUNCTION assert_expert_earnings_start_unreversed();

COMMIT;
