-- PaymentLeg funding-sum invariant, enforced only by the database: the sum of
-- non-reversal, non-REFERRAL_CREDIT legs equals Payment.amount, and every
-- *_REVERSAL leg is negative and never exceeds its original sibling in
-- magnitude. A drifted write is uncommittable for every writer, so no
-- application code re-checks it.
--
-- Semantics:
--   * funding sum  = Σ amountPaise over legs whose source does not end in
--     `_REVERSAL`
--   * a payment whose non-reversal legs are ALL 0-value LICENSE legs skips the
--     sum comparison outright: the licence is absorbed at contract time, so the
--     leg is deliberately 0 while Payment.amount stays at full price and the
--     comparison is structurally false for every one of them. The carve
--     suppresses the sum comparison ONLY — the reversal-pair loop still runs
--     over a licence-only payment, because a reversal with no original sibling
--     is corrupt.
--   * REFERRAL_CREDIT is EXCLUDED from that sum: Payment.amount is the
--     gateway charge and the credit is already netted out of it, so counting
--     the leg would demand the credit twice and fail every credit checkout
--   * reversal leg = must be negative; |reversal| ≤ Σ its original siblings
--
-- DEFERRABLE INITIALLY DEFERRED: fires at COMMIT, so multi-statement writes
-- (Payment + legs in one tx) never see a half-written state. Row-level per
-- Postgres constraint-trigger rules; each fired row re-checks its whole
-- payment, which is idempotent when several rows commit together.
--
-- Every function pins `SET search_path = public, pg_temp`, so its bare names
-- resolve in public and a session temp table can never stand in for them.

CREATE OR REPLACE FUNCTION assert_payment_legs_ok(p_payment_id UUID) RETURNS void AS $$
DECLARE
  v_amount BIGINT;
  v_funding_sum BIGINT;
  v_sibling_sum BIGINT;
  v_original_count BIGINT;
  v_non_license_count BIGINT;
  r RECORD;
BEGIN
  SELECT "amountPaise" INTO v_amount FROM "Payment" WHERE "id" = p_payment_id;
  IF NOT FOUND THEN
    RETURN; -- payment already gone (cascade delete) — nothing to guard
  END IF;

  -- Both counts span every non-reversal leg INCLUDING REFERRAL_CREDIT, so the
  -- carve fires on pure LICENSE bookings (where every non-reversal leg is a
  -- 0-value LICENSE leg) while split LICENSE + CARD co-pay bookings (one 0-value
  -- LICENSE leg plus non-LICENSE legs summing to Payment.amount) proceed into
  -- the non-LICENSE funding-sum check below.
  SELECT
    COUNT(*),
    COUNT(*) FILTER (
      WHERE NOT ("source"::text = 'LICENSE' AND "amountPaise" = 0)
    )
  INTO v_original_count, v_non_license_count
  FROM "PaymentLeg"
  WHERE "paymentId" = p_payment_id
    AND RIGHT("source"::text, 9) <> '_REVERSAL';

  IF NOT (v_original_count > 0 AND v_non_license_count = 0) THEN
    SELECT COALESCE(SUM("amountPaise"), 0) INTO v_funding_sum
    FROM "PaymentLeg"
    WHERE "paymentId" = p_payment_id
      AND RIGHT("source"::text, 9) <> '_REVERSAL'
      AND "source"::text NOT IN ('REFERRAL_CREDIT', 'LICENSE');

    IF v_funding_sum <> v_amount THEN
      RAISE EXCEPTION 'payment_legs_sum_to_amount violated for payment %: legs sum to % but Payment.amount is %',
        p_payment_id, v_funding_sum, v_amount
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  FOR r IN
    SELECT "source", "amountPaise"
    FROM "PaymentLeg"
    WHERE "paymentId" = p_payment_id
      AND RIGHT("source"::text, 9) = '_REVERSAL'
  LOOP
    IF r."amountPaise" >= 0 THEN
      RAISE EXCEPTION 'payment_legs_reversal_pair violated for payment %: reversal leg % carries non-negative %',
        p_payment_id, r."source", r."amountPaise"
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT COALESCE(SUM("amountPaise"), 0) INTO v_sibling_sum
    FROM "PaymentLeg"
    WHERE "paymentId" = p_payment_id
      AND "source"::text = LEFT(r."source"::text, LENGTH(r."source"::text) - 9);

    IF -r."amountPaise" > v_sibling_sum THEN
      RAISE EXCEPTION 'payment_legs_reversal_pair violated for payment %: reversal % (%) exceeds original sibling sum %',
        p_payment_id, r."source", -r."amountPaise", v_sibling_sum
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
-- SPLIT
-- #1205-triage — a leg RE-PARENTING must validate BOTH payments: moving one
-- leg from payment A to B can leave A under-funded while B validates clean.
--
-- The column references MUST stay double-quoted. PL/pgSQL case-folds a bare
-- `NEW.paymentId` to `paymentid`, which is not a field on a Prisma-generated
-- camelCase table, so every leg write died at COMMIT on `record "new" has no
-- field "paymentid"` — the sum was never reached and the guard below never
-- actually guarded anything.
CREATE OR REPLACE FUNCTION assert_payment_legs_on_leg_write() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM assert_payment_legs_ok(OLD."paymentId");
  ELSIF TG_OP = 'UPDATE' AND NEW."paymentId" IS DISTINCT FROM OLD."paymentId" THEN
    PERFORM assert_payment_legs_ok(OLD."paymentId");
    PERFORM assert_payment_legs_ok(NEW."paymentId");
  ELSE
    PERFORM assert_payment_legs_ok(NEW."paymentId");
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
-- SPLIT
DROP TRIGGER IF EXISTS payment_legs_sum_to_amount ON "PaymentLeg";
-- SPLIT
CREATE CONSTRAINT TRIGGER payment_legs_sum_to_amount
  AFTER INSERT OR UPDATE OR DELETE ON "PaymentLeg"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_payment_legs_on_leg_write();
-- SPLIT
-- #1205-triage — a DIRECT Payment.amount UPDATE escapes the leg-side trigger
-- entirely (it only fires on PaymentLeg writes). Guard the parent too.
-- SPLIT
-- Parent-side validator: same invariant from a Payment.amount write.
CREATE OR REPLACE FUNCTION assert_payment_legs_on_payment_update() RETURNS trigger AS $$
BEGIN
  PERFORM assert_payment_legs_ok(NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
-- SPLIT
DROP TRIGGER IF EXISTS payment_amount_vs_legs ON "Payment";
-- SPLIT
CREATE CONSTRAINT TRIGGER payment_amount_vs_legs
  AFTER INSERT OR UPDATE OF "amountPaise" ON "Payment"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_payment_legs_on_payment_update();
-- SPLIT
-- I-3: what left a payment never exceeds what came in. A Refund write commits only
-- while Σ SUCCEEDED+PENDING refunds plus what the bank took on ended disputes stay
-- ≤ Payment.amount. A LOST, CHARGE_REFUNDED or CLOSED dispute counts its recorded
-- deduction, 0 included; with none recorded, LOST and CHARGE_REFUNDED count the whole
-- amount and CLOSED counts 0, as runtimes that store no deduction read a closure.
-- Dispute writes are not guarded: a chargeback verdict is the provider's and must
-- always be storable.
CREATE OR REPLACE FUNCTION assert_payment_refunds_within_amount(p_payment_id UUID) RETURNS void AS $$
DECLARE
  v_amount BIGINT;
  v_refunded BIGINT;
  v_charged_back BIGINT;
BEGIN
  -- Concurrent refund commits on one payment serialize here, so each sees the other's row.
  SELECT "amountPaise" INTO v_amount FROM "Payment" WHERE "id" = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM("amountPaise"), 0) INTO v_refunded
  FROM "Refund"
  WHERE "paymentId" = p_payment_id
    AND "status" IN ('SUCCEEDED', 'PENDING');

  SELECT COALESCE(SUM(CASE
    WHEN "deductedAmountPaise" IS NOT NULL THEN "deductedAmountPaise"
    WHEN "status" IN ('LOST', 'CHARGE_REFUNDED') THEN "amountPaise"
    ELSE 0
  END), 0) INTO v_charged_back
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
-- SPLIT
CREATE OR REPLACE FUNCTION assert_payment_refunds_on_write() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."paymentId" IS DISTINCT FROM OLD."paymentId" THEN
    PERFORM assert_payment_refunds_within_amount(OLD."paymentId");
  END IF;
  PERFORM assert_payment_refunds_within_amount(NEW."paymentId");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
-- SPLIT
DROP TRIGGER IF EXISTS payment_refunds_within_amount ON "Refund";
-- SPLIT
CREATE CONSTRAINT TRIGGER payment_refunds_within_amount
  AFTER INSERT OR UPDATE OF "status", "amountPaise", "paymentId" ON "Refund"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_payment_refunds_on_write();
