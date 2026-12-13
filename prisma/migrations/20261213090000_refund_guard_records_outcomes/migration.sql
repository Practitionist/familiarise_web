-- The refunds guard refuses issuing a refund that would take refunds plus lost disputes past
-- the payment, and never refuses recording what happened to a refund already issued: an
-- update that keeps its amount and payment and moves it to SUCCEEDED, FAILED or CANCELLED.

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
  IF TG_OP = 'UPDATE' AND NEW."paymentId" IS DISTINCT FROM OLD."paymentId" THEN
    PERFORM assert_payment_refunds_within_amount(OLD."paymentId");
  END IF;
  PERFORM assert_payment_refunds_within_amount(NEW."paymentId");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

COMMIT;
