-- Earnings, holds, payouts, TDS, invoices and credit notes.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ConsultantPayout" DROP CONSTRAINT IF EXISTS "consultant_payout_amounts_nonnegative";
ALTER TABLE "ConsultantPayout" ADD CONSTRAINT "consultant_payout_amounts_nonnegative"
  CHECK ("amount" >= 0 AND "tdsDeducted" >= 0 AND "clawbackAmountPaise" >= 0 AND ("netAmount" IS NULL OR "netAmount" >= 0));
ALTER TABLE "OrganizationPayout" DROP CONSTRAINT IF EXISTS "org_payout_amounts_nonnegative";
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "org_payout_amounts_nonnegative"
  CHECK (
    "amountPaise" >= 0
    AND "grossRevenuePaise" >= 0
    AND "platformFeePaise" >= 0
    AND "refundsPaise" >= 0
    AND "netPayoutPaise" >= 0
    AND "clawbackAmountPaise" >= 0
    AND ("tdsAmountPaise" IS NULL OR "tdsAmountPaise" >= 0)
  );
ALTER TABLE "ConsultantEarnings" DROP CONSTRAINT IF EXISTS "consultant_earnings_amounts_nonnegative";
ALTER TABLE "ConsultantEarnings" ADD CONSTRAINT "consultant_earnings_amounts_nonnegative"
  CHECK (
    "grossAmount" >= 0
    AND "platformFeePaise" >= 0
    AND "consultantSharePaise" >= 0
    AND "refundedShareAmount" >= 0
  );
ALTER TABLE "OrganizationEarnings" DROP CONSTRAINT IF EXISTS "org_earnings_amounts_nonnegative";
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "org_earnings_amounts_nonnegative"
  CHECK (
    "grossAmountPaise" >= 0
    AND "platformFeePaise" >= 0
    AND "orgSharePaise" >= 0
    AND "consultantSharePaise" >= 0
    AND "refundedAmountPaise" >= 0
  );
ALTER TABLE "OrganizationEarnings" DROP CONSTRAINT IF EXISTS "org_earnings_split_within_gross";
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "org_earnings_split_within_gross"
  CHECK ("platformFeePaise" + "orgSharePaise" + "consultantSharePaise" <= "grossAmountPaise");
ALTER TABLE "TDSRecord" DROP CONSTRAINT IF EXISTS "tds_record_financial_year_format";
ALTER TABLE "TDSRecord" ADD CONSTRAINT "tds_record_financial_year_format"
  CHECK ("financialYear" ~ '^[0-9]{4}-[0-9]{2}$');
ALTER TABLE "ConsultantPayout" DROP CONSTRAINT IF EXISTS "consultant_payout_tds_fy_format";
ALTER TABLE "ConsultantPayout" ADD CONSTRAINT "consultant_payout_tds_fy_format"
  CHECK ("tdsFinancialYear" IS NULL OR "tdsFinancialYear" ~ '^[0-9]{4}-[0-9]{2}$');
ALTER TABLE "OrganizationInvoice" DROP CONSTRAINT IF EXISTS "org_invoice_amounts_nonnegative";
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "org_invoice_amounts_nonnegative"
  CHECK (
    "subtotalPaise" >= 0
    AND "igstPaise" >= 0 AND "cgstPaise" >= 0 AND "sgstPaise" >= 0
    AND "totalPaise" >= 0
    AND "subtotalPaise" + "igstPaise" + "cgstPaise" + "sgstPaise" = "totalPaise"
  );
ALTER TABLE "InvoiceLineItem" DROP CONSTRAINT IF EXISTS "invoice_line_item_amounts_nonnegative";
ALTER TABLE "InvoiceLineItem" ADD CONSTRAINT "invoice_line_item_amounts_nonnegative"
  CHECK ("quantity" > 0 AND "unitPricePaise" >= 0 AND ("taxPaise" IS NULL OR "taxPaise" >= 0));
ALTER TABLE "CreditNote" DROP CONSTRAINT IF EXISTS "credit_note_amounts_nonnegative";
ALTER TABLE "CreditNote" ADD CONSTRAINT "credit_note_amounts_nonnegative"
  CHECK (
    "subtotalPaise" >= 0
    AND "igstPaise" >= 0 AND "cgstPaise" >= 0 AND "sgstPaise" >= 0
    AND "totalPaise" >= 0
    AND "igstPaise" + "cgstPaise" + "sgstPaise" <= "totalPaise"
  );
ALTER TABLE "CreditNote" DROP CONSTRAINT IF EXISTS "credit_note_trigger_xor";
ALTER TABLE "CreditNote" ADD CONSTRAINT "credit_note_trigger_xor"
  CHECK (num_nonnulls("refundId", "gatewayRefundId", "disputeId", "overageEventId", "voidedInvoiceId") = 1);
ALTER TABLE "ConsultantEarnings" DROP CONSTRAINT IF EXISTS "consultant_earnings_share_bps_range";
ALTER TABLE "ConsultantEarnings" ADD CONSTRAINT "consultant_earnings_share_bps_range"
  CHECK ("shareBps" >= 0 AND "shareBps" <= 10000);
ALTER TABLE "ConsumerInvoice" DROP CONSTRAINT IF EXISTS "consumer_invoice_amounts_nonnegative";
ALTER TABLE "ConsumerInvoice" ADD CONSTRAINT "consumer_invoice_amounts_nonnegative"
  CHECK ("taxableValuePaise" >= 0 AND "cgstPaise" >= 0 AND "sgstPaise" >= 0 AND "igstPaise" >= 0 AND "totalPaise" >= 0);
ALTER TABLE "ConsumerInvoice" DROP CONSTRAINT IF EXISTS "consumer_invoice_tax_head_xor";
ALTER TABLE "ConsumerInvoice" ADD CONSTRAINT "consumer_invoice_tax_head_xor"
  CHECK ("igstPaise" = 0 OR ("cgstPaise" = 0 AND "sgstPaise" = 0));
ALTER TABLE "ConsumerCreditNote" DROP CONSTRAINT IF EXISTS "consumer_credit_note_amounts_nonnegative";
ALTER TABLE "ConsumerCreditNote" ADD CONSTRAINT "consumer_credit_note_amounts_nonnegative"
  CHECK ("taxableValuePaise" >= 0 AND "cgstPaise" >= 0 AND "sgstPaise" >= 0 AND "igstPaise" >= 0 AND "totalPaise" >= 0);
ALTER TABLE "ConsumerCreditNote" DROP CONSTRAINT IF EXISTS "consumer_credit_note_tax_head_xor";
ALTER TABLE "ConsumerCreditNote" ADD CONSTRAINT "consumer_credit_note_tax_head_xor"
  CHECK ("igstPaise" = 0 OR ("cgstPaise" = 0 AND "sgstPaise" = 0));
ALTER TABLE "TDSRecord" DROP CONSTRAINT IF EXISTS "tds_record_deductee_xor";
ALTER TABLE "TDSRecord" ADD CONSTRAINT "tds_record_deductee_xor"
  CHECK (("consultantProfileId" IS NULL) <> ("organizationId" IS NULL));
ALTER TABLE "TDSRecord" DROP CONSTRAINT IF EXISTS "tds_record_payout_rail_matches";
ALTER TABLE "TDSRecord" ADD CONSTRAINT "tds_record_payout_rail_matches"
  CHECK (
    ("organizationId" IS NULL AND "orgPayoutId" IS NULL)
    OR ("consultantProfileId" IS NULL AND "payoutId" IS NULL)
  );
ALTER TABLE "TdsAdjustment" DROP CONSTRAINT IF EXISTS "tds_adjustment_deductee_xor";
ALTER TABLE "TdsAdjustment" ADD CONSTRAINT "tds_adjustment_deductee_xor"
  CHECK (("consultantProfileId" IS NULL) <> ("organizationId" IS NULL));
ALTER TABLE "OrganizationPayout" DROP CONSTRAINT IF EXISTS "org_payout_tds_fy_format";
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "org_payout_tds_fy_format"
  CHECK ("tdsFinancialYear" IS NULL OR "tdsFinancialYear" ~ '^[0-9]{4}-[0-9]{2}$');
ALTER TABLE "TdsRate" DROP CONSTRAINT IF EXISTS "tds_rate_bps_and_window_sane";
ALTER TABLE "TdsRate" ADD CONSTRAINT "tds_rate_bps_and_window_sane"
  CHECK (
    "rateBps" >= 0 AND "rateBps" <= 10000
    AND ("noPanRateBps" IS NULL OR ("noPanRateBps" >= 0 AND "noPanRateBps" <= 10000))
    AND ("thresholdPaise" IS NULL OR "thresholdPaise" >= 0)
    AND ("effectiveTo" IS NULL OR "effectiveTo" >= "effectiveFrom")
  );
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tds_rate_bps_bounds'
  ) THEN
    ALTER TABLE "TdsRate" ADD CONSTRAINT "tds_rate_bps_bounds"
      CHECK (
        "rateBps" >= 0 AND "rateBps" <= 10000
        AND ("noPanRateBps" IS NULL OR ("noPanRateBps" >= 0 AND "noPanRateBps" <= 10000))
      );
  END IF;
END $$;
DROP INDEX IF EXISTS "consultant_earnings_occurrence_key";
CREATE UNIQUE INDEX IF NOT EXISTS "consultant_earnings_occurrence_key"
  ON "ConsultantEarnings" ("paymentId", "consultantProfileId", "role", "appointmentOccurrenceId", "cycleOrdinal") NULLS NOT DISTINCT;
DROP TRIGGER IF EXISTS tds_rate_append_only ON "TdsRate";
CREATE TRIGGER tds_rate_append_only
  BEFORE UPDATE OR DELETE ON "TdsRate"
  FOR EACH ROW
  EXECUTE FUNCTION assert_tds_rate_append_only();
DROP INDEX IF EXISTS "organization_earnings_split_key";
CREATE UNIQUE INDEX IF NOT EXISTS "organization_earnings_split_key"
  ON "OrganizationEarnings" ("paymentId", "organizationId", "consultantProfileId", "role", "cycleOrdinal")
  NULLS NOT DISTINCT;
ALTER TABLE "ConsultantPayout" DROP CONSTRAINT IF EXISTS "consultant_payout_tds_threshold_sane";
ALTER TABLE "ConsultantPayout" ADD CONSTRAINT "consultant_payout_tds_threshold_sane"
  CHECK (
    "tdsCreditPaise" >= 0
    AND ("tdsCatchUpFy" IS NULL OR "tdsCatchUpFy" = "tdsFinancialYear")
  );
CREATE UNIQUE INDEX IF NOT EXISTS "consultant_payout_one_tds_catch_up_per_fy"
  ON "ConsultantPayout" ("consultantProfileId", "tdsCatchUpFy")
  WHERE "tdsCatchUpFy" IS NOT NULL
    AND "status" IN ('PROCESSING', 'COMPLETED');
ALTER TABLE "EarningsHold" DROP CONSTRAINT IF EXISTS "earnings_hold_one_earning";
ALTER TABLE "EarningsHold" ADD CONSTRAINT "earnings_hold_one_earning"
  CHECK (num_nonnulls("consultantEarningsId", "organizationEarningsId") = 1);
CREATE UNIQUE INDEX IF NOT EXISTS "earnings_hold_active_consultant_key"
  ON "EarningsHold" ("consultantEarningsId", "reason", "sourceRef")
  WHERE "releasedAt" IS NULL AND "consultantEarningsId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "earnings_hold_active_org_key"
  ON "EarningsHold" ("organizationEarningsId", "reason", "sourceRef")
  WHERE "releasedAt" IS NULL AND "organizationEarningsId" IS NOT NULL;
ALTER TABLE "ConsultantEarnings" DROP CONSTRAINT IF EXISTS "consultant_earnings_batched_has_payout";
ALTER TABLE "ConsultantEarnings" ADD CONSTRAINT "consultant_earnings_batched_has_payout"
  CHECK ("status" <> 'BATCHED' OR "payoutId" IS NOT NULL);
ALTER TABLE "OrganizationEarnings" DROP CONSTRAINT IF EXISTS "org_earnings_batched_has_payout";
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "org_earnings_batched_has_payout"
  CHECK ("status" <> 'BATCHED' OR "orgPayoutId" IS NOT NULL);
ALTER TABLE "ConsultantEarnings" DROP CONSTRAINT IF EXISTS "consultant_earnings_currency_inr";
ALTER TABLE "ConsultantEarnings" ADD CONSTRAINT "consultant_earnings_currency_inr" CHECK ("currency" = 'INR');
ALTER TABLE "ConsultantPayout" DROP CONSTRAINT IF EXISTS "consultant_payout_currency_inr";
ALTER TABLE "ConsultantPayout" ADD CONSTRAINT "consultant_payout_currency_inr" CHECK ("currency" = 'INR');
ALTER TABLE "TDSRecord" DROP CONSTRAINT IF EXISTS "tds_record_rate_bps_range";
ALTER TABLE "TDSRecord" ADD CONSTRAINT "tds_record_rate_bps_range"
  CHECK ("tdsRateBps" BETWEEN 0 AND 10000);
ALTER TABLE "ConsultantPayout" DROP CONSTRAINT IF EXISTS "expert_payout_tds_rate_bps_range";
ALTER TABLE "ConsultantPayout" ADD CONSTRAINT "expert_payout_tds_rate_bps_range"
  CHECK ("tdsRateAppliedBps" IS NULL OR "tdsRateAppliedBps" BETWEEN 0 AND 10000);
ALTER TABLE "OrganizationPayout" DROP CONSTRAINT IF EXISTS "org_payout_tds_rate_bps_range";
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "org_payout_tds_rate_bps_range"
  CHECK ("tdsRateAppliedBps" IS NULL OR "tdsRateAppliedBps" BETWEEN 0 AND 10000);
ALTER TABLE "ConsumerInvoice" DROP CONSTRAINT IF EXISTS "consumer_invoice_tax_rate_bps_range";
ALTER TABLE "ConsumerInvoice" ADD CONSTRAINT "consumer_invoice_tax_rate_bps_range"
  CHECK ("taxRateBps" BETWEEN 0 AND 10000);
ALTER TABLE "OrganizationInvoice" DROP CONSTRAINT IF EXISTS "organization_invoice_cycle_order";
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "organization_invoice_cycle_order"
  CHECK ("billingCycleStart" IS NULL OR "billingCycleEnd" IS NULL OR "billingCycleEnd" > "billingCycleStart");
ALTER TABLE "OrganizationPayout" DROP CONSTRAINT IF EXISTS "organization_payout_period_order";
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "organization_payout_period_order"
  CHECK ("periodEnd" > "periodStart");
COMMIT;
