-- Organisations: members, billing accounts, contracts, seats, credit pools, usage, invitations, SSO and the audit log.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP INDEX IF EXISTS "invitations_org_email_pending_key";
CREATE UNIQUE INDEX "invitations_org_email_pending_key"
  ON "Invitation" ("organizationId", lower("email"))
  WHERE "status" = 'PENDING';
ALTER TABLE "BillingAccount" DROP CONSTRAINT IF EXISTS "billing_account_wallet_nonnegative";
ALTER TABLE "BillingAccount" ADD CONSTRAINT "billing_account_wallet_nonnegative"
  CHECK ("walletBalancePaise" IS NULL OR "walletBalancePaise" >= 0);
ALTER TABLE "PurchaseOrder" DROP CONSTRAINT IF EXISTS "purchase_order_amounts_coherent";
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "purchase_order_amounts_coherent"
  CHECK (
    "totalAmountPaise" >= 0
    AND "remainingAmountPaise" >= 0
    AND "remainingAmountPaise" <= "totalAmountPaise"
  );
ALTER TABLE "OverageEvent" DROP CONSTRAINT IF EXISTS "overage_marginal_is_base_plus_surcharge";
ALTER TABLE "OverageEvent" ADD CONSTRAINT "overage_marginal_is_base_plus_surcharge"
  CHECK (
    "basePaise" >= 0
    AND "surchargePaise" >= 0
    AND "marginalPaise" >= "basePaise" + "surchargePaise"
  );
ALTER TABLE "UsageLedgerEntry" DROP CONSTRAINT IF EXISTS "usage_ledger_price_sign_matches_engagements";
ALTER TABLE "UsageLedgerEntry" ADD CONSTRAINT "usage_ledger_price_sign_matches_engagements"
  CHECK (SIGN("priceAtBookingPaise") * SIGN("engagementsConsumed") >= 0);
ALTER TABLE "LicensedSeatConfig" DROP CONSTRAINT IF EXISTS "licensed_seat_config_pricing_sane";
ALTER TABLE "LicensedSeatConfig" ADD CONSTRAINT "licensed_seat_config_pricing_sane"
  CHECK (
    "ratePerSeatPaise" >= 0
    AND ("priceCapPerEngagementPaise" IS NULL OR "priceCapPerEngagementPaise" >= 0)
    AND ("maxOveragePerCyclePaise" IS NULL OR "maxOveragePerCyclePaise" >= 0)
    AND ("overageSurchargeBps" IS NULL OR ("overageSurchargeBps" >= 0 AND "overageSurchargeBps" <= 10000))
  );
ALTER TABLE "Contract" DROP CONSTRAINT IF EXISTS "contract_payment_terms_nonnegative";
ALTER TABLE "Contract" ADD CONSTRAINT "contract_payment_terms_nonnegative"
  CHECK ("paymentTermsDays" >= 0);
DROP TRIGGER IF EXISTS usage_ledger_entry_immutable ON "UsageLedgerEntry";
CREATE OR REPLACE FUNCTION assert_usage_ledger_entry_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'UsageLedgerEntry % is immutable (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER usage_ledger_entry_immutable
  BEFORE UPDATE OR DELETE ON "UsageLedgerEntry"
  FOR EACH ROW
  EXECUTE FUNCTION assert_usage_ledger_entry_immutable();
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
ALTER TABLE "ProgramAssignment" DROP CONSTRAINT IF EXISTS "program_assignment_no_active_overlap";
ALTER TABLE "ProgramAssignment" ADD CONSTRAINT "program_assignment_no_active_overlap"
  EXCLUDE USING gist (
    "programId" WITH =,
    "membershipId" WITH =,
    tstzrange("periodStart", "periodEnd") WITH &&
  ) WHERE ("status" = 'ACTIVE');
ALTER TABLE "SsoProvider" DROP CONSTRAINT IF EXISTS "sso_provider_id_not_reserved";
ALTER TABLE "SsoProvider" ADD CONSTRAINT "sso_provider_id_not_reserved"
  CHECK (lower(btrim("providerId")) NOT IN ('credential', 'facebook', 'github', 'google', 'sso'));
DROP INDEX IF EXISTS "org_domain_claims_verified_domain_key";
CREATE UNIQUE INDEX IF NOT EXISTS "org_domain_claims_verified_domain_key"
  ON "OrgDomainClaim" ("domain")
  WHERE "verifiedAt" IS NOT NULL;
DROP INDEX IF EXISTS "contract_one_active_per_billing_account_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "contract_one_active_per_billing_account_idx"
  ON "Contract" ("billingAccountId")
  WHERE "status" = 'ACTIVE';
ALTER TABLE "CreditPoolConfig" DROP CONSTRAINT IF EXISTS "credit_pool_config_pricing_sane";
ALTER TABLE "CreditPoolConfig" ADD CONSTRAINT "credit_pool_config_pricing_sane"
  CHECK (
    "creditBudgetPaise" >= 100 AND "creditBudgetPaise" % 100 = 0
    AND ("overageSurchargeBps" IS NULL OR ("overageSurchargeBps" >= 0 AND "overageSurchargeBps" <= 10000))
    AND ("maxOveragePerCyclePaise" IS NULL OR "maxOveragePerCyclePaise" > 0)
    AND ("priceCapPerEngagementPaise" IS NULL OR "priceCapPerEngagementPaise" > 0)
  );
ALTER TABLE "Organization" DROP CONSTRAINT IF EXISTS "org_stream_recording_retention_days_range";
ALTER TABLE "Organization" ADD CONSTRAINT "org_stream_recording_retention_days_range"
  CHECK ("streamRecordingRetentionDays" IS NULL OR "streamRecordingRetentionDays" BETWEEN 7 AND 3650);
ALTER TABLE "OverageEvent" ADD COLUMN IF NOT EXISTS "batchKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "OverageEvent_bookingUtilizationId_batchKey_key"
  ON "OverageEvent" ("bookingUtilizationId", "batchKey");
ALTER TABLE "Membership" DROP CONSTRAINT IF EXISTS "membership_persona_matches_profile";
ALTER TABLE "Membership" ADD CONSTRAINT "membership_persona_matches_profile" CHECK (
  ("persona" IS NULL AND "expertProfileId" IS NULL AND "learnerProfileId" IS NULL)
  OR ("persona" IS NOT NULL AND "persona" = 'EXPERT' AND "expertProfileId" IS NOT NULL AND "learnerProfileId" IS NULL)
  OR ("persona" IS NOT NULL AND "persona" = 'LEARNER' AND "learnerProfileId" IS NOT NULL AND "expertProfileId" IS NULL)
);
ALTER TABLE "Membership" DROP CONSTRAINT IF EXISTS "membership_member_has_persona";
ALTER TABLE "Membership" ADD CONSTRAINT "membership_member_has_persona"
  CHECK ("role" <> 'MEMBER' OR "persona" IS NOT NULL);
ALTER TABLE "Invitation" DROP CONSTRAINT IF EXISTS "invitation_member_has_persona";
ALTER TABLE "Invitation" ADD CONSTRAINT "invitation_member_has_persona"
  CHECK ("role" <> 'MEMBER' OR "persona" IS NOT NULL);
ALTER TABLE "BookingUtilization" DROP CONSTRAINT IF EXISTS "booking_utilization_price_nonnegative";
ALTER TABLE "BookingUtilization" ADD CONSTRAINT "booking_utilization_price_nonnegative"
  CHECK ("priceAtBookingPaise" >= 0);
ALTER TABLE "BillingSubscription" DROP CONSTRAINT IF EXISTS "billing_subscription_fees_nonnegative";
ALTER TABLE "BillingSubscription" ADD CONSTRAINT "billing_subscription_fees_nonnegative"
  CHECK (("ratePerSeatPaise" IS NULL OR "ratePerSeatPaise" >= 0)
    AND ("flatFeePaise" IS NULL OR "flatFeePaise" >= 0));
ALTER TABLE "BillingAccount" DROP CONSTRAINT IF EXISTS "billing_account_credit_nonnegative";
ALTER TABLE "BillingAccount" ADD CONSTRAINT "billing_account_credit_nonnegative"
  CHECK (("creditLimitPaise" IS NULL OR "creditLimitPaise" >= 0)
    AND ("minBalancePaise" IS NULL OR "minBalancePaise" >= 0));
ALTER TABLE "Contract" DROP CONSTRAINT IF EXISTS "contract_effective_order";
ALTER TABLE "Contract" ADD CONSTRAINT "contract_effective_order"
  CHECK ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom");
ALTER TABLE "BillingSubscription" DROP CONSTRAINT IF EXISTS "billing_subscription_cycle_order";
ALTER TABLE "BillingSubscription" ADD CONSTRAINT "billing_subscription_cycle_order"
  CHECK ("currentCycleEnd" > "currentCycleStart");
ALTER TABLE "BillingSubscription" DROP CONSTRAINT IF EXISTS "billing_subscription_term_order";
ALTER TABLE "BillingSubscription" ADD CONSTRAINT "billing_subscription_term_order"
  CHECK ("endsAt" IS NULL OR "endsAt" > "startsAt");
COMMIT;
