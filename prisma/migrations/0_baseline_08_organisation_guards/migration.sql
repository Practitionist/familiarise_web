-- Organisations: billing accounts, contracts, seats, credit pools, usage, invitations and SSO.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP INDEX IF EXISTS "invitations_org_email_pending_key";
CREATE UNIQUE INDEX "invitations_org_email_pending_key"
  ON "invitations" ("organizationId", lower("email"))
  WHERE "status" = 'PENDING';
ALTER TABLE "BillingAccount" DROP CONSTRAINT IF EXISTS "billing_account_wallet_nonnegative";
ALTER TABLE "BillingAccount" ADD CONSTRAINT "billing_account_wallet_nonnegative"
  CHECK ("walletBalance" IS NULL OR "walletBalance" >= 0);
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
ALTER TABLE "ProgramAssignment" DROP CONSTRAINT IF EXISTS "program_assignment_no_active_overlap";
ALTER TABLE "ProgramAssignment" ADD CONSTRAINT "program_assignment_no_active_overlap"
  EXCLUDE USING gist (
    "programId" WITH =,
    "membershipId" WITH =,
    tstzrange("periodStart", "periodEnd") WITH &&
  ) WHERE ("status" = 'ACTIVE');
ALTER TABLE "ssoProvider" DROP CONSTRAINT IF EXISTS "sso_provider_id_not_reserved";
ALTER TABLE "ssoProvider" ADD CONSTRAINT "sso_provider_id_not_reserved"
  CHECK (lower(btrim("providerId")) NOT IN ('credential', 'facebook', 'github', 'google', 'sso'));
DROP INDEX IF EXISTS "org_domain_claims_verified_domain_key";
CREATE UNIQUE INDEX IF NOT EXISTS "org_domain_claims_verified_domain_key"
  ON "org_domain_claims" ("domain")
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
ALTER TABLE "organizations" DROP CONSTRAINT IF EXISTS "org_stream_recording_retention_days_range";
ALTER TABLE "organizations" ADD CONSTRAINT "org_stream_recording_retention_days_range"
  CHECK ("streamRecordingRetentionDays" IS NULL OR "streamRecordingRetentionDays" BETWEEN 7 AND 3650);
ALTER TABLE "OverageEvent" ADD COLUMN IF NOT EXISTS "batchKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "OverageEvent_bookingUtilizationId_batchKey_key"
  ON "OverageEvent" ("bookingUtilizationId", "batchKey");
ALTER TABLE "invitations" DROP CONSTRAINT IF EXISTS "invitation_member_has_persona";
ALTER TABLE "invitations" ADD CONSTRAINT "invitation_member_has_persona"
  CHECK ("role" <> 'MEMBER' OR "persona" IS NOT NULL);
ALTER TABLE "BillingAccount" DROP CONSTRAINT IF EXISTS "billing_account_credit_nonnegative";
ALTER TABLE "BillingAccount" ADD CONSTRAINT "billing_account_credit_nonnegative"
  CHECK (("creditLimit" IS NULL OR "creditLimit" >= 0)
    AND ("minBalancePaise" IS NULL OR "minBalancePaise" >= 0));
ALTER TABLE "Contract" DROP CONSTRAINT IF EXISTS "contract_effective_order";
ALTER TABLE "Contract" ADD CONSTRAINT "contract_effective_order"
  CHECK ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom");
COMMIT;
