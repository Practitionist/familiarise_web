-- The refunds guard refuses issuing a refund that would take refunds plus lost disputes past
-- the payment, and never refuses recording a refund that already happened:
--   an UPDATE that keeps "amountPaise" and "paymentId" and sets "status" to SUCCEEDED, FAILED
--   or CANCELLED; or an INSERT with "status" SUCCEEDED and a Razorpay refund id
--   ("refundId" LIKE 'rfnd\_%'), which the gateway has already paid.
-- Every other insert (PENDING, or SUCCEEDED on our own credits_/internal_ rails or a pending_
-- placeholder), an amount or payment change, and any move into PENDING is checked.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION assert_payment_refunds_on_write() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW."amountPaise" = OLD."amountPaise"
     AND NEW."paymentId" = OLD."paymentId"
     AND NEW."status" IN ('SUCCEEDED', 'FAILED', 'CANCELLED') THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT'
     AND NEW."status" = 'SUCCEEDED'
     AND NEW."refundId" LIKE 'rfnd\_%' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."paymentId" IS DISTINCT FROM OLD."paymentId" THEN
    PERFORM assert_payment_refunds_within_amount(OLD."paymentId");
  END IF;
  PERFORM assert_payment_refunds_within_amount(NEW."paymentId");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

COMMIT;
