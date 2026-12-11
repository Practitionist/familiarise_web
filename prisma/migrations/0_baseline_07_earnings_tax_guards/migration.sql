-- Earnings, holds, payouts, TDS, invoices and credit notes.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ExpertPayout" DROP CONSTRAINT IF EXISTS "consultant_payout_amounts_nonnegative";
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "consultant_payout_amounts_nonnegative"
  CHECK ("amountPaise" >= 0 AND "tdsAmountPaise" >= 0 AND "clawbackAmountPaise" >= 0 AND ("netAmountPaise" IS NULL OR "netAmountPaise" >= 0));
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
ALTER TABLE "ExpertEarnings" DROP CONSTRAINT IF EXISTS "consultant_earnings_amounts_nonnegative";
ALTER TABLE "ExpertEarnings" ADD CONSTRAINT "consultant_earnings_amounts_nonnegative"
  CHECK (
    "grossAmountPaise" >= 0
    AND "platformFeePaise" >= 0
    AND "expertSharePaise" >= 0
    AND "refundedSharePaise" >= 0
  );
ALTER TABLE "OrganizationEarnings" DROP CONSTRAINT IF EXISTS "org_earnings_amounts_nonnegative";
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "org_earnings_amounts_nonnegative"
  CHECK (
    "grossAmountPaise" >= 0
    AND "platformFeePaise" >= 0
    AND "orgSharePaise" >= 0
    AND "expertSharePaise" >= 0
    AND "refundedAmountPaise" >= 0
  );
ALTER TABLE "OrganizationEarnings" DROP CONSTRAINT IF EXISTS "org_earnings_split_within_gross";
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "org_earnings_split_within_gross"
  CHECK ("platformFeePaise" + "orgSharePaise" + "expertSharePaise" <= "grossAmountPaise");
ALTER TABLE "TDSRecord" DROP CONSTRAINT IF EXISTS "tds_record_financial_year_format";
ALTER TABLE "TDSRecord" ADD CONSTRAINT "tds_record_financial_year_format"
  CHECK ("financialYear" ~ '^[0-9]{4}-[0-9]{2}$');
ALTER TABLE "ExpertPayout" DROP CONSTRAINT IF EXISTS "consultant_payout_tds_fy_format";
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "consultant_payout_tds_fy_format"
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
    AND "totalPaise" >= 0 AND "unreversedTaxPaise" >= 0
    AND "igstPaise" + "cgstPaise" + "sgstPaise" <= "totalPaise"
  );
ALTER TABLE "CreditNote" DROP CONSTRAINT IF EXISTS "credit_note_trigger_xor";
ALTER TABLE "CreditNote" ADD CONSTRAINT "credit_note_trigger_xor"
  CHECK (num_nonnulls("refundId", "gatewayRefundId", "disputeId", "overageEventId", "voidedInvoiceId") = 1);
ALTER TABLE "OrganizationTaxInfo" DROP CONSTRAINT IF EXISTS "organization_tax_info_address_complete";
ALTER TABLE "OrganizationTaxInfo" ADD CONSTRAINT "organization_tax_info_address_complete"
  CHECK (
    ("registeredAddressLine1" IS NULL) = ("registeredCity" IS NULL)
    AND ("registeredCity" IS NULL) = ("registeredCountryCode" IS NULL)
    AND ("registeredPostalCode" IS NULL OR "registeredAddressLine1" IS NOT NULL)
    AND ("registeredAddressLine2" IS NULL OR "registeredAddressLine1" IS NOT NULL)
    AND ("registeredRegion" IS NULL OR "registeredAddressLine1" IS NOT NULL)
    AND COALESCE("registeredAddressLine1", 'x') ~ '\S'
    AND COALESCE("registeredAddressLine2", 'x') ~ '\S'
    AND COALESCE("registeredCity", 'x') ~ '\S'
    AND COALESCE("registeredRegion", 'x') ~ '\S'
    AND COALESCE("registeredPostalCode", 'x') ~ '\S'
    AND ("registeredCountryCode" IS NULL OR "registeredCountryCode" = ANY (string_to_array('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW', ' ')))
    AND ("registeredCountryCode" IS DISTINCT FROM 'IN'
         OR (COALESCE("registeredPostalCode", '') ~ '^[1-9][0-9]{5}$' AND "registeredRegion" IS NULL))
  );
ALTER TABLE "OrganizationInvoice" DROP CONSTRAINT IF EXISTS "organization_invoice_parties_complete";
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "organization_invoice_parties_complete"
  CHECK (
    "issuedAt" IS NULL
    OR (COALESCE("buyerLegalName", '') ~ '\S' AND COALESCE("buyerAddressLine1", '') ~ '\S'
        AND COALESCE("buyerCity", '') ~ '\S' AND COALESCE("buyerPostalCode", 'x') ~ '\S'
        AND COALESCE("buyerCountryCode", '') = ANY (string_to_array('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW', ' '))
        AND COALESCE("supplierName", '') ~ '\S' AND COALESCE("supplierGstin", '') ~ '\S'
        AND COALESCE("supplierAddress", '') ~ '\S' AND COALESCE("supplierStateCode", '') ~ '\S'
        AND CASE WHEN "buyerCountryCode" = 'IN'
              THEN COALESCE("buyerStateCode", '') ~ '\S' AND COALESCE("buyerPostalCode", '') ~ '^[1-9][0-9]{5}$'
              ELSE "buyerStateCode" IS NULL AND COALESCE("placeOfSupply", '') = '96'
            END)
  );
ALTER TABLE "ExpertEarnings" DROP CONSTRAINT IF EXISTS "consultant_earnings_share_bps_range";
ALTER TABLE "ExpertEarnings" ADD CONSTRAINT "consultant_earnings_share_bps_range"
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
  CHECK (("expertProfileId" IS NULL) <> ("organizationId" IS NULL));
ALTER TABLE "TDSRecord" DROP CONSTRAINT IF EXISTS "tds_record_payout_rail_matches";
ALTER TABLE "TDSRecord" ADD CONSTRAINT "tds_record_payout_rail_matches"
  CHECK (
    ("organizationId" IS NULL AND "orgPayoutId" IS NULL)
    OR ("expertProfileId" IS NULL AND "payoutId" IS NULL)
  );
ALTER TABLE "TdsAdjustment" DROP CONSTRAINT IF EXISTS "tds_adjustment_deductee_xor";
ALTER TABLE "TdsAdjustment" ADD CONSTRAINT "tds_adjustment_deductee_xor"
  CHECK (("expertProfileId" IS NULL) <> ("organizationId" IS NULL));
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
  ON "ExpertEarnings" ("paymentId", "expertProfileId", "role", "cycleOrdinal") NULLS NOT DISTINCT;
DROP TRIGGER IF EXISTS tds_rate_append_only ON "TdsRate";
CREATE OR REPLACE FUNCTION assert_tds_rate_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'TdsRate % is append-only (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER tds_rate_append_only
  BEFORE UPDATE OR DELETE ON "TdsRate"
  FOR EACH ROW
  EXECUTE FUNCTION assert_tds_rate_append_only();
DROP INDEX IF EXISTS "organization_earnings_split_key";
CREATE UNIQUE INDEX IF NOT EXISTS "organization_earnings_split_key"
  ON "OrganizationEarnings" ("paymentId", "organizationId", "expertProfileId", "role", "cycleOrdinal")
  NULLS NOT DISTINCT;
ALTER TABLE "ExpertPayout" DROP CONSTRAINT IF EXISTS "consultant_payout_tds_threshold_sane";
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "consultant_payout_tds_threshold_sane"
  CHECK (
    "tdsCreditPaise" >= 0
    AND ("tdsCatchUpFy" IS NULL OR "tdsCatchUpFy" = "tdsFinancialYear")
  );
CREATE UNIQUE INDEX IF NOT EXISTS "consultant_payout_one_tds_catch_up_per_fy"
  ON "ExpertPayout" ("expertProfileId", "tdsCatchUpFy")
  WHERE "tdsCatchUpFy" IS NOT NULL
    AND "status" IN ('PROCESSING', 'COMPLETED');
ALTER TABLE "EarningsHold" DROP CONSTRAINT IF EXISTS "earnings_hold_one_earning";
ALTER TABLE "EarningsHold" ADD CONSTRAINT "earnings_hold_one_earning"
  CHECK (num_nonnulls("expertEarningsId", "organizationEarningsId") = 1);
CREATE UNIQUE INDEX IF NOT EXISTS "earnings_hold_active_consultant_key"
  ON "EarningsHold" ("expertEarningsId", "reason", "sourceRef")
  WHERE "releasedAt" IS NULL AND "expertEarningsId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "earnings_hold_active_org_key"
  ON "EarningsHold" ("organizationEarningsId", "reason", "sourceRef")
  WHERE "releasedAt" IS NULL AND "organizationEarningsId" IS NOT NULL;
ALTER TABLE "ExpertEarnings" DROP CONSTRAINT IF EXISTS "consultant_earnings_batched_has_payout";
ALTER TABLE "ExpertEarnings" ADD CONSTRAINT "consultant_earnings_batched_has_payout"
  CHECK ("status" <> 'BATCHED' OR "payoutId" IS NOT NULL);
ALTER TABLE "OrganizationEarnings" DROP CONSTRAINT IF EXISTS "org_earnings_batched_has_payout";
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "org_earnings_batched_has_payout"
  CHECK ("status" <> 'BATCHED' OR "orgPayoutId" IS NOT NULL);
ALTER TABLE "TDSRecord" DROP CONSTRAINT IF EXISTS "tds_record_rate_bps_range";
ALTER TABLE "TDSRecord" ADD CONSTRAINT "tds_record_rate_bps_range"
  CHECK ("tdsRateBps" BETWEEN 0 AND 10000);
ALTER TABLE "ExpertPayout" DROP CONSTRAINT IF EXISTS "expert_payout_tds_rate_bps_range";
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "expert_payout_tds_rate_bps_range"
  CHECK ("tdsRateAppliedBps" IS NULL OR "tdsRateAppliedBps" BETWEEN 0 AND 10000);
ALTER TABLE "OrganizationPayout" DROP CONSTRAINT IF EXISTS "org_payout_tds_rate_bps_range";
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "org_payout_tds_rate_bps_range"
  CHECK ("tdsRateAppliedBps" IS NULL OR "tdsRateAppliedBps" BETWEEN 0 AND 10000);
ALTER TABLE "ConsumerInvoice" DROP CONSTRAINT IF EXISTS "consumer_invoice_tax_rate_bps_range";
ALTER TABLE "ConsumerInvoice" ADD CONSTRAINT "consumer_invoice_tax_rate_bps_range"
  CHECK ("taxRateBps" BETWEEN 0 AND 10000);
ALTER TABLE "OrganizationInvoiceReceipt" DROP CONSTRAINT IF EXISTS "organization_invoice_receipt_amount_positive";
ALTER TABLE "OrganizationInvoiceReceipt" ADD CONSTRAINT "organization_invoice_receipt_amount_positive"
  CHECK ("amountPaise" > 0);
ALTER TABLE "OrganizationInvoice" DROP CONSTRAINT IF EXISTS "organization_invoice_cycle_order";
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "organization_invoice_cycle_order"
  CHECK ("billingCycleStart" IS NULL OR "billingCycleEnd" IS NULL OR "billingCycleEnd" > "billingCycleStart");
ALTER TABLE "OrganizationPayout" DROP CONSTRAINT IF EXISTS "organization_payout_period_order";
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "organization_payout_period_order"
  CHECK ("periodEnd" > "periodStart");
DROP INDEX IF EXISTS "payout_account_one_default";
CREATE UNIQUE INDEX IF NOT EXISTS "payout_account_one_default"
  ON "PayoutAccount" ("expertProfileId")
  WHERE "isDefault";
COMMIT;
