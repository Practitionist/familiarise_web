-- Payments, legs, refunds, parked captures, pricing, discounts and referrals, and their sum backstops.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Payment" DROP CONSTRAINT IF EXISTS "payment_amounts_nonnegative";
ALTER TABLE "Payment" ADD CONSTRAINT "payment_amounts_nonnegative"
  CHECK ("amountPaise" >= 0 AND "originalAmountPaise" >= 0 AND "taxAmountPaise" >= 0);
ALTER TABLE "PaymentLeg" DROP CONSTRAINT IF EXISTS "payment_leg_nonreversal_nonnegative";
ALTER TABLE "PaymentLeg" ADD CONSTRAINT "payment_leg_nonreversal_nonnegative"
  CHECK ("source"::text LIKE '%\_REVERSAL' OR "amountPaise" >= 0);
ALTER TABLE "Refund" DROP CONSTRAINT IF EXISTS "refund_amount_nonnegative";
ALTER TABLE "Refund" ADD CONSTRAINT "refund_amount_nonnegative" CHECK ("amountPaise" >= 0);
ALTER TABLE "Dispute" DROP CONSTRAINT IF EXISTS "dispute_amount_nonnegative";
ALTER TABLE "Dispute" ADD CONSTRAINT "dispute_amount_nonnegative" CHECK ("amountPaise" >= 0);
ALTER TABLE "ReferralCredit" DROP CONSTRAINT IF EXISTS "referral_credit_balance_consistent";
ALTER TABLE "ReferralCredit" ADD CONSTRAINT "referral_credit_balance_consistent"
  CHECK (
    "amountPaise" >= 0
    AND "usedAmountPaise" >= 0
    AND "remainingAmountPaise" >= 0
    AND "remainingAmountPaise" = "amountPaise" - "usedAmountPaise"
  );
ALTER TABLE "ReferralCreditUsage" DROP CONSTRAINT IF EXISTS "referral_credit_usage_nonnegative";
ALTER TABLE "ReferralCreditUsage" ADD CONSTRAINT "referral_credit_usage_nonnegative"
  CHECK ("amountPaise" >= 0 AND "originalAmountPaise" >= 0 AND "restoredAmountPaise" >= 0);
ALTER TABLE "RateCard" DROP CONSTRAINT IF EXISTS "rate_card_bps_sum_is_whole";
ALTER TABLE "RateCard" ADD CONSTRAINT "rate_card_bps_sum_is_whole"
  CHECK (
    "platformBps" >= 0 AND "orgBps" >= 0 AND "expertBps" >= 0
    AND "platformBps" + "orgBps" + "expertBps" = 10000
  );
ALTER TABLE "DiscountCode" DROP CONSTRAINT IF EXISTS "discount_code_uses_within_cap";
ALTER TABLE "DiscountCode" ADD CONSTRAINT "discount_code_uses_within_cap"
  CHECK (
    "currentUses" >= 0
    AND ("maxUses" IS NULL OR "currentUses" <= "maxUses")
  );
ALTER TABLE "WalletTopUp" DROP CONSTRAINT IF EXISTS "wallet_topup_amount_positive";
ALTER TABLE "WalletTopUp" ADD CONSTRAINT "wallet_topup_amount_positive"
  CHECK ("amountPaise" > 0);
DROP INDEX IF EXISTS "rate_card_one_open_window";
CREATE UNIQUE INDEX IF NOT EXISTS "rate_card_one_open_window"
  ON "RateCard" ("ownerOrgId", "ownerContractId", "planType", "planId")
  NULLS NOT DISTINCT
  WHERE "effectiveTo" IS NULL;
ALTER TABLE "ExpertFeeWaiver" DROP CONSTRAINT IF EXISTS "consultant_fee_waiver_sessions_nonnegative";
ALTER TABLE "ExpertFeeWaiver" ADD CONSTRAINT "consultant_fee_waiver_sessions_nonnegative"
  CHECK ("sessionsRemaining" >= 0);
ALTER TABLE "ExpertFeeWaiver" DROP CONSTRAINT IF EXISTS "consultant_fee_waiver_referral_matches_reason";
ALTER TABLE "ExpertFeeWaiver" ADD CONSTRAINT "consultant_fee_waiver_referral_matches_reason"
  CHECK (("reason" = 'FOUNDING_EXPERT') = ("referralId" IS NULL));
CREATE UNIQUE INDEX IF NOT EXISTS "consultant_fee_waiver_one_founding_key"
  ON "ExpertFeeWaiver" ("expertProfileId")
  WHERE "reason" = 'FOUNDING_EXPERT';
ALTER TABLE "PlatformFeeSchedule" DROP CONSTRAINT IF EXISTS "platform_fee_schedule_valid";
ALTER TABLE "PlatformFeeSchedule" ADD CONSTRAINT "platform_fee_schedule_valid"
  CHECK (
    "marketplaceBps" BETWEEN 0 AND 10000
    AND "ownLinkBps" BETWEEN 0 AND "marketplaceBps"
    AND (
      "checkerUserId" IS NULL
      OR "checkerUserId" <> "makerUserId"
      OR "approvedAt" >= "createdAt" + interval '24 hours'
    )
    AND (("checkerUserId" IS NULL) = ("approvedAt" IS NULL))
  );
ALTER TABLE "ReferralProgramConfig" DROP CONSTRAINT IF EXISTS "referral_program_config_ranges";
ALTER TABLE "ReferralProgramConfig" ADD CONSTRAINT "referral_program_config_ranges"
  CHECK (
    "discountBps" BETWEEN 0 AND 10000
    AND "redemptionCapBps" BETWEEN 0 AND 10000
    AND "monthlyBudgetPaise" >= 0
    AND "currentMonthSpentPaise" >= 0
    AND "referrerRewardPaise" >= 0
    AND "discountMaxPaise" >= 0
    AND "minOrderPaise" >= 0
    AND "perReferrerYearlyCapPaise" >= 0
    AND "creditExpiryDays" > 0
    AND "qualifyWindowDays" > 0
    AND "perCodeLifetimeCap" >= 0
    AND "weeklyVestCap" >= 0
    AND "expertYearlyReferralCap" >= 0
    AND "expertWaiverSessions" >= 0
    AND "expertWaiverDays" > 0
    AND "expertReferralBudgetPaise" >= 0
    AND "foundingWaiverSessions" >= 0
    AND "foundingWaiverDays" > 0
    AND "foundingExpertCap" >= 0
    AND ("holdSameIpReferrals" IS NULL OR "holdSameIpReferrals" >= 2)
    AND ("holdSameDeviceReferrals" IS NULL OR "holdSameDeviceReferrals" >= 2)
    AND ("holdWindowDays" IS NULL OR "holdWindowDays" > 0)
  );
ALTER TABLE "Payment" DROP CONSTRAINT IF EXISTS "payment_platform_fee_bps_range";
ALTER TABLE "Payment" ADD CONSTRAINT "payment_platform_fee_bps_range"
  CHECK ("platformFeeBps" IS NULL OR "platformFeeBps" BETWEEN 0 AND 10000);
ALTER TABLE "Payment" DROP CONSTRAINT IF EXISTS "payment_welcome_discount_positive";
ALTER TABLE "Payment" ADD CONSTRAINT "payment_welcome_discount_positive"
  CHECK ("welcomeDiscountPaise" IS NULL OR "welcomeDiscountPaise" > 0);
CREATE UNIQUE INDEX IF NOT EXISTS "Payment_live_welcome_discount_user_key"
  ON "Payment" ("userId")
  WHERE "welcomeDiscountPaise" IS NOT NULL
    AND "referralReleasedAt" IS NULL
    AND "paymentStatus" IN ('PENDING', 'SUCCEEDED')
    AND "deletedAt" IS NULL;
ALTER TABLE "Payment" DROP CONSTRAINT IF EXISTS "payment_refund_owed_paise_positive";
ALTER TABLE "Payment" ADD CONSTRAINT "payment_refund_owed_paise_positive"
  CHECK ("refundOwedPaise" IS NULL OR "refundOwedPaise" > 0);
ALTER TABLE "ParkedCapture" DROP CONSTRAINT IF EXISTS "parked_capture_amounts";
ALTER TABLE "ParkedCapture" ADD CONSTRAINT "parked_capture_amounts"
  CHECK ("amountMinor" > 0 AND "refundedMinor" >= 0 AND "refundedMinor" <= "amountMinor");
ALTER TABLE "ParkedCapture" DROP CONSTRAINT IF EXISTS "parked_capture_closed_iff_refunded";
ALTER TABLE "ParkedCapture" ADD CONSTRAINT "parked_capture_closed_iff_refunded"
  CHECK (("status" = 'REFUNDED') = ("refundedMinor" = "amountMinor")
    AND ("status" = 'REFUNDED') = ("closedAt" IS NOT NULL));
ALTER TABLE "ParkedCapture" DROP CONSTRAINT IF EXISTS "parked_capture_claim";
ALTER TABLE "ParkedCapture" ADD CONSTRAINT "parked_capture_claim"
  CHECK (("claimOpsActionId" IS NULL) = ("claimedAt" IS NULL)
    AND ("claimOpsActionId" IS NULL) = ("claimAmountMinor" IS NULL)
    AND ("claimAmountMinor" IS NULL OR "claimAmountMinor" > 0)
    AND ("claimOpsActionId" IS NULL OR "status" = 'REFUND_PENDING')
    AND "consoleAttempts" >= 0);
ALTER TABLE "ParkedCaptureRefund" DROP CONSTRAINT IF EXISTS "parked_capture_refund_amount_positive";
ALTER TABLE "ParkedCaptureRefund" ADD CONSTRAINT "parked_capture_refund_amount_positive"
  CHECK ("amountMinor" > 0);
DROP TRIGGER IF EXISTS parked_capture_identity_fixed ON "ParkedCapture";
CREATE OR REPLACE FUNCTION assert_parked_capture_identity_fixed() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'REFUNDED' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ParkedCapture % is not refunded and cannot be deleted', OLD."id";
  END IF;
  IF (NEW."gatewayPaymentId", NEW."gatewayOrderId", NEW."paymentId", NEW."reason",
      NEW."currency", NEW."amountMinor", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."gatewayPaymentId", OLD."gatewayOrderId", OLD."paymentId", OLD."reason",
      OLD."currency", OLD."amountMinor", OLD."createdAt") THEN
    RAISE EXCEPTION 'ParkedCapture % keeps the capture it was parked for', OLD."id";
  END IF;
  IF NEW."consoleAttempts" < OLD."consoleAttempts" THEN
    RAISE EXCEPTION 'ParkedCapture % never reuses a console attempt', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER parked_capture_identity_fixed
  BEFORE UPDATE OR DELETE ON "ParkedCapture"
  FOR EACH ROW
  EXECUTE FUNCTION assert_parked_capture_identity_fixed();
DROP TRIGGER IF EXISTS parked_capture_refund_fixed ON "ParkedCaptureRefund";
CREATE OR REPLACE FUNCTION assert_parked_capture_refund_fixed() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ParkedCaptureRefund % cannot be deleted', OLD."id";
  END IF;
  IF (NEW."parkedCaptureId", NEW."gatewayRefundId", NEW."amountMinor", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."parkedCaptureId", OLD."gatewayRefundId", OLD."amountMinor", OLD."createdAt")
     OR (OLD."status" = 'SUCCEEDED' AND NEW."status" <> 'SUCCEEDED') THEN
    RAISE EXCEPTION 'ParkedCaptureRefund % keeps its capture, id, amount and a settled success', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER parked_capture_refund_fixed
  BEFORE UPDATE OR DELETE ON "ParkedCaptureRefund"
  FOR EACH ROW
  EXECUTE FUNCTION assert_parked_capture_refund_fixed();
DROP TRIGGER IF EXISTS parked_capture_refunded_sum ON "ParkedCapture";
DROP TRIGGER IF EXISTS parked_capture_refund_refunded_sum ON "ParkedCaptureRefund";
CREATE OR REPLACE FUNCTION assert_parked_capture_refunded_sum() RETURNS trigger AS $$
DECLARE
  capture_id uuid;
  recorded bigint;
  succeeded bigint;
BEGIN
  IF TG_TABLE_NAME = 'ParkedCapture' THEN
    capture_id := NEW."id";
  ELSE
    capture_id := NEW."parkedCaptureId";
  END IF;
  SELECT "refundedMinor" INTO recorded FROM "ParkedCapture" WHERE "id" = capture_id;
  SELECT COALESCE(SUM("amountMinor"), 0) INTO succeeded
    FROM "ParkedCaptureRefund"
   WHERE "parkedCaptureId" = capture_id AND "status" = 'SUCCEEDED';
  IF recorded IS DISTINCT FROM succeeded THEN
    RAISE EXCEPTION 'ParkedCapture % records % refunded but its refunds returned %',
      capture_id, recorded, succeeded;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE CONSTRAINT TRIGGER parked_capture_refunded_sum
  AFTER INSERT OR UPDATE ON "ParkedCapture"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_parked_capture_refunded_sum();
CREATE CONSTRAINT TRIGGER parked_capture_refund_refunded_sum
  AFTER INSERT OR UPDATE ON "ParkedCaptureRefund"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_parked_capture_refunded_sum();
ALTER TABLE "RateCard" DROP CONSTRAINT IF EXISTS "rate_card_gross_range";
ALTER TABLE "RateCard" ADD CONSTRAINT "rate_card_gross_range"
  CHECK (("minGrossPaise" IS NULL OR "minGrossPaise" >= 0)
    AND ("maxGrossPaise" IS NULL OR "maxGrossPaise" >= 0)
    AND ("minGrossPaise" IS NULL OR "maxGrossPaise" IS NULL OR "minGrossPaise" <= "maxGrossPaise"));
ALTER TABLE "ReferralCode" DROP CONSTRAINT IF EXISTS "referral_code_earnings_nonnegative";
ALTER TABLE "ReferralCode" ADD CONSTRAINT "referral_code_earnings_nonnegative"
  CHECK ("totalEarnedPaise" >= 0 AND "yearRewardPaise" >= 0);
ALTER TABLE "Referral" DROP CONSTRAINT IF EXISTS "referral_reward_amounts_nonnegative";
ALTER TABLE "Referral" ADD CONSTRAINT "referral_reward_amounts_nonnegative"
  CHECK (("referrerRewardAmountPaise" IS NULL OR "referrerRewardAmountPaise" >= 0)
    AND ("refereeRewardAmountPaise" IS NULL OR "refereeRewardAmountPaise" >= 0));
ALTER TABLE "DiscountCode" DROP CONSTRAINT IF EXISTS "discount_code_max_discount_nonnegative";
ALTER TABLE "DiscountCode" ADD CONSTRAINT "discount_code_max_discount_nonnegative"
  CHECK ("maxDiscountPaise" IS NULL OR "maxDiscountPaise" >= 0);
ALTER TABLE "DiscountCode" DROP CONSTRAINT IF EXISTS "discount_code_value_matches_type";
ALTER TABLE "DiscountCode" ADD CONSTRAINT "discount_code_value_matches_type"
  CHECK (
    ("discountType" = 'PERCENTAGE' AND "percentBps" IS NOT NULL
      AND "percentBps" BETWEEN 1 AND 10000 AND "amountPaise" IS NULL)
    OR ("discountType" = 'FIXED_AMOUNT' AND "amountPaise" IS NOT NULL
      AND "amountPaise" > 0 AND "percentBps" IS NULL)
  );
ALTER TABLE "Dispute" DROP CONSTRAINT IF EXISTS "dispute_deducted_nonnegative";
ALTER TABLE "Dispute" ADD CONSTRAINT "dispute_deducted_nonnegative"
  CHECK ("deductedAmountPaise" IS NULL OR "deductedAmountPaise" >= 0);
ALTER TABLE "RateCard" DROP CONSTRAINT IF EXISTS "rate_card_effective_order";
ALTER TABLE "RateCard" ADD CONSTRAINT "rate_card_effective_order"
  CHECK ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom");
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
DROP TRIGGER IF EXISTS payment_legs_sum_to_amount ON "PaymentLeg";
CREATE CONSTRAINT TRIGGER payment_legs_sum_to_amount
  AFTER INSERT OR UPDATE OR DELETE ON "PaymentLeg"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_payment_legs_on_leg_write();
CREATE OR REPLACE FUNCTION assert_payment_legs_on_payment_update() RETURNS trigger AS $$
BEGIN
  PERFORM assert_payment_legs_ok(NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
DROP TRIGGER IF EXISTS payment_amount_vs_legs ON "Payment";
CREATE CONSTRAINT TRIGGER payment_amount_vs_legs
  AFTER INSERT OR UPDATE OF "amountPaise" ON "Payment"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_payment_legs_on_payment_update();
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
CREATE OR REPLACE FUNCTION assert_payment_refunds_on_write() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."paymentId" IS DISTINCT FROM OLD."paymentId" THEN
    PERFORM assert_payment_refunds_within_amount(OLD."paymentId");
  END IF;
  PERFORM assert_payment_refunds_within_amount(NEW."paymentId");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
DROP TRIGGER IF EXISTS payment_refunds_within_amount ON "Refund";
CREATE CONSTRAINT TRIGGER payment_refunds_within_amount
  AFTER INSERT OR UPDATE OF "status", "amountPaise", "paymentId" ON "Refund"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_payment_refunds_on_write();
COMMIT;
