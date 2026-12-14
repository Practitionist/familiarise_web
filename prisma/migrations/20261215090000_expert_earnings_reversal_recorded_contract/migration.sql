-- At commit, every change to an expert earning's reversed share rises and has its ExpertEarningsReversal row.
-- A contract: a build that changes the share without writing the row fails its transaction once this applies.

BEGIN;
SET LOCAL lock_timeout = '3s';

-- The change's row ends at the new total and starts at the old one; a gap left before this rule stays a gap.
CREATE OR REPLACE FUNCTION assert_expert_earnings_reversal_recorded() RETURNS trigger AS $$
BEGIN
  IF NEW."refundedSharePaise" < OLD."refundedSharePaise" THEN
    RAISE EXCEPTION 'ExpertEarnings % reversed share fell from % to %',
      NEW."id", OLD."refundedSharePaise", NEW."refundedSharePaise";
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "ExpertEarningsReversal" r
     WHERE r."expertEarningsId" = NEW."id"
       AND r."refundedTotalPaise" = NEW."refundedSharePaise"
       AND r."refundedTotalPaise" - r."amountPaise" = OLD."refundedSharePaise"
  ) THEN
    RAISE EXCEPTION 'ExpertEarnings % reversed share moved from % to % with no ExpertEarningsReversal row for that change',
      NEW."id", OLD."refundedSharePaise", NEW."refundedSharePaise";
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE CONSTRAINT TRIGGER expert_earnings_reversal_recorded
  AFTER UPDATE OF "refundedSharePaise" ON "ExpertEarnings"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD."refundedSharePaise" IS DISTINCT FROM NEW."refundedSharePaise")
  EXECUTE FUNCTION assert_expert_earnings_reversal_recorded();

COMMIT;
