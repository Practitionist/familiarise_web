-- Scratch only: statements the plan does not place yet.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP TRIGGER IF EXISTS ops_action_log_append_only ON "ops_action_logs";
CREATE OR REPLACE FUNCTION assert_ops_action_log_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."createdAt" < now() - interval '2 years' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ops_action_logs % is append-only (DELETE refused)', OLD."id";
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
    OR NEW."actorRole" IS DISTINCT FROM OLD."actorRole"
    OR NEW."surface" IS DISTINCT FROM OLD."surface"
    OR NEW."action" IS DISTINCT FROM OLD."action"
    OR NEW."targetKind" IS DISTINCT FROM OLD."targetKind"
    OR NEW."targetId" IS DISTINCT FROM OLD."targetId"
    OR NEW."reason" IS DISTINCT FROM OLD."reason"
    OR NEW."before" IS DISTINCT FROM OLD."before"
    OR NEW."correlationId" IS DISTINCT FROM OLD."correlationId"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
    OR (NEW."actorUserId" IS DISTINCT FROM OLD."actorUserId" AND NEW."actorUserId" IS NOT NULL)
  THEN
    RAISE EXCEPTION 'ops_action_logs % is append-only (UPDATE refused)', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER ops_action_log_append_only
  BEFORE UPDATE OR DELETE ON "ops_action_logs"
  FOR EACH ROW
  EXECUTE FUNCTION assert_ops_action_log_append_only();
DROP TRIGGER IF EXISTS org_audit_log_append_only ON "OrgAuditLog";
CREATE OR REPLACE FUNCTION assert_org_audit_log_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."createdAt" < now() - interval '2 years'
      OR coalesce(current_setting('familiarise.org_audit_purge', true), '') = 'on' THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'OrgAuditLog % is append-only (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER org_audit_log_append_only
  BEFORE UPDATE OR DELETE ON "OrgAuditLog"
  FOR EACH ROW
  EXECUTE FUNCTION assert_org_audit_log_append_only();
DROP TRIGGER IF EXISTS support_case_event_append_only ON "SupportCaseEvent";
CREATE OR REPLACE FUNCTION assert_support_case_event_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND NEW."id" IS NOT DISTINCT FROM OLD."id"
    AND NEW."caseId" IS NOT DISTINCT FROM OLD."caseId"
    AND NEW."kind" IS NOT DISTINCT FROM OLD."kind"
    AND NEW."fromValue" IS NOT DISTINCT FROM OLD."fromValue"
    AND NEW."toValue" IS NOT DISTINCT FROM OLD."toValue"
    AND NEW."createdAt" IS NOT DISTINCT FROM OLD."createdAt"
    AND (NEW."note" IS NOT DISTINCT FROM OLD."note" OR NEW."note" IS NULL)
    AND (NEW."actorId" IS NOT DISTINCT FROM OLD."actorId" OR NEW."actorId" IS NULL)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'SupportCaseEvent % is append-only (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER support_case_event_append_only
  BEFORE UPDATE OR DELETE ON "SupportCaseEvent"
  FOR EACH ROW
  EXECUTE FUNCTION assert_support_case_event_append_only();
CREATE OR REPLACE FUNCTION assert_moderation_action_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND NEW."id" IS NOT DISTINCT FROM OLD."id"
    AND NEW."actionType" IS NOT DISTINCT FROM OLD."actionType"
    AND NEW."reportId" IS NOT DISTINCT FROM OLD."reportId"
    AND NEW."createdAt" IS NOT DISTINCT FROM OLD."createdAt"
    AND (NEW."notes" IS NOT DISTINCT FROM OLD."notes" OR NEW."notes" IS NULL)
    AND (NEW."reviewId" IS NOT DISTINCT FROM OLD."reviewId" OR NEW."reviewId" IS NULL)
    AND (NEW."feedbackId" IS NOT DISTINCT FROM OLD."feedbackId" OR NEW."feedbackId" IS NULL)
    AND (NEW."takenById" IS NOT DISTINCT FROM OLD."takenById" OR NEW."takenById" IS NULL)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ModerationAction % is append-only (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE OR REPLACE FUNCTION assert_tds_rate_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'TdsRate % is append-only (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
ALTER TABLE "PlanFaq" DROP CONSTRAINT IF EXISTS "PlanFaq_single_plan_fk_check";
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_single_plan_fk_check"
  CHECK (num_nonnulls("consultationPlanId", "subscriptionPlanId", "webinarPlanId", "classPlanId") = 1) NOT VALID;
ALTER TABLE "PlanFaq" VALIDATE CONSTRAINT "PlanFaq_single_plan_fk_check";
ALTER TABLE "Membership" DROP CONSTRAINT IF EXISTS "membership_persona_matches_profile";
ALTER TABLE "Membership" ADD CONSTRAINT "membership_persona_matches_profile" CHECK (
  ("persona" IS NULL AND "consultantProfileId" IS NULL AND "consulteeProfileId" IS NULL)
  OR ("persona" IS NOT NULL AND "persona" = 'EXPERT' AND "consultantProfileId" IS NOT NULL AND "consulteeProfileId" IS NULL)
  OR ("persona" IS NOT NULL AND "persona" = 'LEARNER' AND "consulteeProfileId" IS NOT NULL AND "consultantProfileId" IS NULL)
);
ALTER TABLE "Membership" DROP CONSTRAINT IF EXISTS "membership_member_has_persona";
ALTER TABLE "Membership" ADD CONSTRAINT "membership_member_has_persona"
  CHECK ("role" <> 'MEMBER' OR "persona" IS NOT NULL);
ALTER TABLE "PlatformFeedback" DROP CONSTRAINT IF EXISTS "platform_feedback_rating_range";
ALTER TABLE "PlatformFeedback" ADD CONSTRAINT "platform_feedback_rating_range"
  CHECK ("rating" IS NULL OR "rating" BETWEEN 1 AND 5);
ALTER TABLE "CancellationPolicyTier" DROP CONSTRAINT IF EXISTS "cancellation_policy_tier_refund_bps_range";
ALTER TABLE "CancellationPolicyTier" ADD CONSTRAINT "cancellation_policy_tier_refund_bps_range"
  CHECK ("refundBps" BETWEEN 0 AND 10000);
ALTER TABLE "BookingUtilization" DROP CONSTRAINT IF EXISTS "booking_utilization_price_nonnegative";
ALTER TABLE "BookingUtilization" ADD CONSTRAINT "booking_utilization_price_nonnegative"
  CHECK ("priceAtBookingPaise" >= 0);
ALTER TABLE "BillingSubscription" DROP CONSTRAINT IF EXISTS "billing_subscription_fees_nonnegative";
ALTER TABLE "BillingSubscription" ADD CONSTRAINT "billing_subscription_fees_nonnegative"
  CHECK (("ratePerSeatPaise" IS NULL OR "ratePerSeatPaise" >= 0)
    AND ("flatFeePaise" IS NULL OR "flatFeePaise" >= 0));
ALTER TABLE "ReferralCode" DROP CONSTRAINT IF EXISTS "referral_code_earnings_nonnegative";
ALTER TABLE "ReferralCode" ADD CONSTRAINT "referral_code_earnings_nonnegative"
  CHECK ("totalEarned" >= 0 AND "yearRewardPaise" >= 0);
ALTER TABLE "Referral" DROP CONSTRAINT IF EXISTS "referral_reward_amounts_nonnegative";
ALTER TABLE "Referral" ADD CONSTRAINT "referral_reward_amounts_nonnegative"
  CHECK (("referrerRewardAmount" IS NULL OR "referrerRewardAmount" >= 0)
    AND ("refereeRewardAmount" IS NULL OR "refereeRewardAmount" >= 0));
ALTER TABLE "OrganizationInvoiceReceipt" DROP CONSTRAINT IF EXISTS "organization_invoice_receipt_amount_positive";
ALTER TABLE "OrganizationInvoiceReceipt" ADD CONSTRAINT "organization_invoice_receipt_amount_positive"
  CHECK ("amountPaise" > 0);
ALTER TABLE "BillingSubscription" DROP CONSTRAINT IF EXISTS "billing_subscription_cycle_order";
ALTER TABLE "BillingSubscription" ADD CONSTRAINT "billing_subscription_cycle_order"
  CHECK ("currentCycleEnd" > "currentCycleStart");
ALTER TABLE "BillingSubscription" DROP CONSTRAINT IF EXISTS "billing_subscription_term_order";
ALTER TABLE "BillingSubscription" ADD CONSTRAINT "billing_subscription_term_order"
  CHECK ("endsAt" IS NULL OR "endsAt" > "startsAt");
ALTER TABLE "AvailabilityWindowCustom" DROP CONSTRAINT IF EXISTS "availability_window_custom_time_order";
ALTER TABLE "AvailabilityWindowCustom" ADD CONSTRAINT "availability_window_custom_time_order"
  CHECK ("endsAt" > "startsAt");
ALTER TABLE "RescheduleProposedTime" DROP CONSTRAINT IF EXISTS "reschedule_proposed_time_order";
ALTER TABLE "RescheduleProposedTime" ADD CONSTRAINT "reschedule_proposed_time_order"
  CHECK ("endsAt" > "startsAt");
ALTER TABLE "MaintenanceRemediation" DROP CONSTRAINT IF EXISTS "maintenance_remediation_time_order";
ALTER TABLE "MaintenanceRemediation" ADD CONSTRAINT "maintenance_remediation_time_order"
  CHECK ("endsAt" > "startsAt");
ALTER TABLE "WindowBackupInterest" DROP CONSTRAINT IF EXISTS "window_backup_interest_window_order";
ALTER TABLE "WindowBackupInterest" ADD CONSTRAINT "window_backup_interest_window_order"
  CHECK ("windowEnd" > "windowStart");
ALTER TABLE "announcements" DROP CONSTRAINT IF EXISTS "announcement_date_order";
ALTER TABLE "announcements" ADD CONSTRAINT "announcement_date_order"
  CHECK ("startDate" IS NULL OR "endDate" IS NULL OR "endDate" > "startDate");
ALTER TABLE "AvailabilityWindowWeekly" DROP CONSTRAINT IF EXISTS "availability_window_weekly_ranges";
ALTER TABLE "AvailabilityWindowWeekly" ADD CONSTRAINT "availability_window_weekly_ranges"
  CHECK ("startTimeUtc" BETWEEN 0 AND 1439
    AND "endTimeUtc" BETWEEN 0 AND 1439
    AND "localStartMinutes" BETWEEN 0 AND 1439
    AND "localEndMinutes" BETWEEN 0 AND 1439
    AND "utcOffsetMinutes" BETWEEN -720 AND 840);
DROP INDEX IF EXISTS "payout_account_one_default";
CREATE UNIQUE INDEX IF NOT EXISTS "payout_account_one_default"
  ON "PayoutAccount" ("consultantProfileId")
  WHERE "isDefault";
COMMIT;
