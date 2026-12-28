-- A payment's amount is never lowered below the refunds that count plus the lost disputes.
-- Recording a refund that already happened is still never refused (assert_payment_refunds_on_write).
--
-- The cap writes the payment row, with no value changed, instead of only locking it: a
-- REPEATABLE READ or SERIALIZABLE transaction whose snapshot is older than a committed refund
-- then fails with 40001 when it touches the payment, and retries, instead of not seeing the refund.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION assert_payment_refunds_within_amount(p_payment_id UUID) RETURNS void AS $$
DECLARE
  v_amount BIGINT;
  v_refunded BIGINT;
  v_charged_back BIGINT;
BEGIN
  -- Refunds and amount cuts on one payment serialize here, so each sees the other's row.
  UPDATE "Payment" SET "updatedAt" = "updatedAt" + INTERVAL '0' WHERE "id" = p_payment_id
    RETURNING "amountPaise" INTO v_amount;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM("amountPaise"), 0) INTO v_refunded
  FROM "Refund"
  WHERE "paymentId" = p_payment_id
    AND "status" IN ('SUCCEEDED', 'PENDING');

  SELECT COALESCE(SUM(COALESCE("deductedAmountPaise", "amountPaise")), 0) INTO v_charged_back
  FROM "Dispute"
  WHERE "paymentId" = p_payment_id
    AND "status" IN ('LOST', 'CHARGE_REFUNDED', 'CLOSED');

  IF v_refunded + v_charged_back > v_amount THEN
    RAISE EXCEPTION 'payment_refunds_within_amount violated for payment %: refunds % + chargebacks % exceed Payment.amount %',
      p_payment_id, v_refunded, v_charged_back, v_amount
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION assert_payment_refunds_on_amount_cut() RETURNS trigger AS $$
BEGIN
  PERFORM assert_payment_refunds_within_amount(NEW."id");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

DROP TRIGGER IF EXISTS payment_amount_vs_refunds ON "Payment";
CREATE CONSTRAINT TRIGGER payment_amount_vs_refunds
  AFTER UPDATE OF "amountPaise" ON "Payment"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW."amountPaise" < OLD."amountPaise")
  EXECUTE FUNCTION assert_payment_refunds_on_amount_cut();

COMMIT;
