/**
 * The accepted integrity items on real Postgres: each range, sign and order
 * CHECK refuses its violating row and accepts a good one, each new unique
 * refuses a second holder, and each new index serves its query.
 *
 * Every case runs in a rolled-back transaction with foreign-key triggers off
 * (`session_replication_role = replica`) and the table's NOT NULL columns
 * relaxed, so only the constraint under test can refuse the row.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { isCheckViolation, isUniqueViolation } from "../../lib/db/pg-errors";
import { inRolledBackTransaction } from "./rollback-harness";
import { relaxedInsert, type Values } from "./relaxed-insert-harness";

const T0 = new Date("2027-01-01T00:00:00Z");
const T1 = new Date("2027-02-01T00:00:00Z");

interface CheckCase {
  table: string;
  constraint: string;
  bad: Values;
  good: Values;
}

const CHECKS: CheckCase[] = [
  {
    table: "AppointmentFeedback",
    constraint: "appointment_feedback_rating_range",
    bad: { rating: 0 },
    good: { rating: 5 },
  },
  {
    table: "ExpertReview",
    constraint: "expert_review_rating_range",
    bad: { rating: 50 },
    good: { rating: 1 },
  },
  {
    table: "PlatformFeedback",
    constraint: "platform_feedback_rating_range",
    bad: { rating: 6 },
    good: { rating: null },
  },
  {
    table: "SupportCase",
    constraint: "support_case_csat_range",
    bad: { csatRating: 0 },
    good: { csatRating: 3 },
  },
  {
    table: "CancellationPolicyTier",
    constraint: "cancellation_policy_tier_refund_bps_range",
    bad: { refundBps: 15000 },
    good: { refundBps: 10000 },
  },
  {
    table: "CancellationPolicy",
    constraint: "cancellation_policy_expert_bps_range",
    // ARCHIVED and a far version: the platform default holds the one ACTIVE
    // platform-wide slot and version 1.
    bad: { expertInitiatedBps: -1, status: "ARCHIVED", version: 900 },
    good: { expertInitiatedBps: 0, status: "ARCHIVED", version: 901 },
  },
  {
    table: "TDSRecord",
    constraint: "tds_record_rate_bps_range",
    bad: { tdsRateBps: 10001 },
    good: { tdsRateBps: 1000 },
  },
  {
    table: "ExpertPayout",
    constraint: "expert_payout_tds_rate_bps_range",
    bad: { tdsRateAppliedBps: 20000 },
    good: { tdsRateAppliedBps: null },
  },
  {
    table: "OrganizationPayout",
    constraint: "org_payout_tds_rate_bps_range",
    bad: { tdsRateAppliedBps: -5 },
    good: { tdsRateAppliedBps: 1000 },
  },
  {
    table: "ConsumerInvoice",
    constraint: "consumer_invoice_tax_rate_bps_range",
    bad: { taxRateBps: 18000 },
    good: { taxRateBps: 1800 },
  },
  {
    table: "BookingUtilization",
    constraint: "booking_utilization_price_nonnegative",
    bad: { priceAtBookingPaise: -1 },
    good: { priceAtBookingPaise: 0 },
  },
  {
    table: "BillingSubscription",
    constraint: "billing_subscription_fees_nonnegative",
    bad: { flatFeePaise: -100 },
    good: { ratePerSeatPaise: 100, flatFeePaise: null },
  },
  {
    table: "BillingAccount",
    constraint: "billing_account_credit_nonnegative",
    bad: { minBalancePaise: -1 },
    good: { creditLimitPaise: 0, minBalancePaise: 0 },
  },
  {
    table: "RateCard",
    constraint: "rate_card_gross_range",
    bad: { minGrossPaise: 500, maxGrossPaise: 100 },
    good: { minGrossPaise: 100, maxGrossPaise: 500 },
  },
  {
    table: "ReferralCode",
    constraint: "referral_code_earnings_nonnegative",
    bad: { totalEarnedPaise: -1, yearRewardPaise: 0 },
    good: { totalEarnedPaise: 0, yearRewardPaise: 0 },
  },
  {
    table: "Referral",
    constraint: "referral_reward_amounts_nonnegative",
    bad: { refereeRewardAmountPaise: -1 },
    good: { referrerRewardAmountPaise: 0, refereeRewardAmountPaise: 0 },
  },
  {
    table: "DiscountCode",
    constraint: "discount_code_max_discount_nonnegative",
    bad: { maxDiscountPaise: -1 },
    good: { maxDiscountPaise: 100 },
  },
  {
    table: "Dispute",
    constraint: "dispute_deducted_nonnegative",
    bad: { deductedAmountPaise: -1 },
    good: { deductedAmountPaise: 0 },
  },
  {
    table: "OrganizationInvoiceReceipt",
    constraint: "organization_invoice_receipt_amount_positive",
    bad: { amountPaise: 0 },
    good: { amountPaise: 1 },
  },
  {
    table: "Contract",
    constraint: "contract_effective_order",
    bad: { effectiveFrom: T1, effectiveTo: T0 },
    good: { effectiveFrom: T0, effectiveTo: T1 },
  },
  {
    table: "RateCard",
    constraint: "rate_card_effective_order",
    bad: { effectiveFrom: T1, effectiveTo: T1 },
    good: { effectiveFrom: T0, effectiveTo: null },
  },
  {
    table: "BillingSubscription",
    constraint: "billing_subscription_cycle_order",
    bad: { currentCycleStart: T1, currentCycleEnd: T0 },
    good: { currentCycleStart: T0, currentCycleEnd: T1 },
  },
  {
    table: "BillingSubscription",
    constraint: "billing_subscription_term_order",
    bad: { startsAt: T1, endsAt: T0 },
    good: { startsAt: T0, endsAt: null },
  },
  {
    table: "OrganizationInvoice",
    constraint: "organization_invoice_cycle_order",
    bad: { billingCycleStart: T1, billingCycleEnd: T0 },
    good: { billingCycleStart: T0, billingCycleEnd: null },
  },
  {
    table: "OrganizationPayout",
    constraint: "organization_payout_period_order",
    bad: { periodStart: T1, periodEnd: T0 },
    good: { periodStart: T0, periodEnd: T1 },
  },
  {
    table: "AvailabilityWindowCustom",
    constraint: "availability_window_custom_time_order",
    bad: { startsAt: T1, endsAt: T1 },
    good: { startsAt: T0, endsAt: T1 },
  },
  {
    table: "RescheduleProposedTime",
    constraint: "reschedule_proposed_time_order",
    bad: { startsAt: T1, endsAt: T0 },
    good: { startsAt: T0, endsAt: T1 },
  },
  {
    table: "MaintenanceRemediation",
    constraint: "maintenance_remediation_time_order",
    bad: { startsAt: T1, endsAt: T0 },
    good: { startsAt: T0, endsAt: T1 },
  },
  {
    table: "WindowBackupInterest",
    constraint: "window_backup_interest_window_order",
    bad: { windowStart: T1, windowEnd: T0 },
    good: { windowStart: T0, windowEnd: T1 },
  },
  {
    table: "Announcement",
    constraint: "announcement_date_order",
    bad: { startDate: T1, endDate: T0 },
    good: { startDate: T0, endDate: null },
  },
  {
    table: "AvailabilityWindowWeekly",
    constraint: "availability_window_weekly_ranges",
    bad: { startTimeUtc: 1440 },
    good: { startTimeUtc: 1439, endTimeUtc: 0, utcOffsetMinutes: 330 },
  },
  {
    table: "AvailabilityWindowWeekly",
    constraint: "availability_window_weekly_ranges",
    bad: { utcOffsetMinutes: 841 },
    good: { localStartMinutes: 0, localEndMinutes: 1439 },
  },
  {
    table: "DiscountCode",
    constraint: "discount_code_value_matches_type",
    bad: { discountType: "PERCENTAGE", percentBps: 2100, amountPaise: 500 },
    good: { discountType: "PERCENTAGE", percentBps: 2100, amountPaise: null },
  },
  {
    table: "DiscountCode",
    constraint: "discount_code_value_matches_type",
    bad: { discountType: "PERCENTAGE", percentBps: 10_001, amountPaise: null },
    good: { discountType: "PERCENTAGE", percentBps: 10_000, amountPaise: null },
  },
  {
    table: "DiscountCode",
    constraint: "discount_code_value_matches_type",
    bad: { discountType: "FIXED_AMOUNT", percentBps: null, amountPaise: 0 },
    good: { discountType: "FIXED_AMOUNT", percentBps: null, amountPaise: 1 },
  },
  {
    // A NULL comparison would make the CHECK unknown, and Postgres accepts unknown.
    table: "DiscountCode",
    constraint: "discount_code_value_matches_type",
    bad: { discountType: "PERCENTAGE", percentBps: null, amountPaise: null },
    good: { discountType: "PERCENTAGE", percentBps: 1, amountPaise: null },
  },
  {
    table: "DiscountCode",
    constraint: "discount_code_value_matches_type",
    bad: { discountType: "FIXED_AMOUNT", percentBps: null, amountPaise: null },
    good: { discountType: "FIXED_AMOUNT", percentBps: null, amountPaise: 100 },
  },
];

const refusal = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (error: unknown) => error,
  );

describe("baseline accepted CHECKs", () => {
  it.each(CHECKS)(
    "$constraint refuses $bad",
    async ({ table, constraint, bad }) => {
      const error = await inRolledBackTransaction((tx) =>
        refusal(relaxedInsert(tx, table, bad, constraint)),
      );
      expect(isCheckViolation(error)).toBe(true);
      expect(String(error)).toContain(constraint);
    },
  );

  it.each(CHECKS)(
    "$constraint accepts $good",
    async ({ table, constraint, good }) => {
      await expect(
        inRolledBackTransaction((tx) =>
          relaxedInsert(tx, table, good, constraint),
        ),
      ).resolves.toBeUndefined();
    },
  );
});

describe("baseline accepted uniques", () => {
  const twice = (table: string, first: Values, second: Values) =>
    inRolledBackTransaction(async (tx) => {
      await relaxedInsert(tx, table, first);
      return refusal(relaxedInsert(tx, table, second));
    });

  it("payout_account_one_default: one default per expert, any number of others", async () => {
    const expert = randomUUID();
    const error = await twice(
      "PayoutAccount",
      { expertProfileId: expert, isDefault: true },
      { expertProfileId: expert, isDefault: true },
    );
    expect(isUniqueViolation(error)).toBe(true);
    expect(String(error)).toContain("payout_account_one_default");

    await expect(
      twice(
        "PayoutAccount",
        { expertProfileId: expert, isDefault: true },
        { expertProfileId: expert, isDefault: false },
      ),
    ).resolves.toBeNull();
  });

  it.each([
    ["OrganizationInvoice", "providerPaymentId"],
    ["OrganizationInvoice", "providerPaymentOrderId"],
    ["OrganizationInvoice", "irn"],
    ["CreditNote", "irn"],
    ["DigitalProductPurchase", "gatewayPaymentId"],
  ])("%s.%s holds one row per value and many NULLs", async (table, column) => {
    const taken = await twice(
      table,
      { [column]: "same-value" },
      { [column]: "same-value" },
    );
    expect(isUniqueViolation(taken)).toBe(true);
    await expect(
      twice(table, { [column]: null }, { [column]: null }),
    ).resolves.toBeNull();
  });
});

describe("baseline accepted indexes", () => {
  const plan = (sql: string) =>
    inRolledBackTransaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL enable_seqscan = off`);
      const rows = await tx.$queryRawUnsafe<Record<string, string>[]>(
        `EXPLAIN ${sql}`,
      );
      return rows.map((row) => Object.values(row)[0]).join("\n");
    });

  it.each([
    [
      "the consent retention sweep",
      `SELECT "id" FROM "ConsentArtifact" WHERE "auditRetainedUntil" < now() ORDER BY "auditRetainedUntil" LIMIT 100`,
      "ConsentArtifact_auditRetainedUntil_idx",
    ],
    [
      "the orphan-storage sweep",
      `SELECT "id" FROM "Recording" WHERE "storagePath" IN ('a', 'b')`,
      "Recording_storagePath_idx",
    ],
  ])("serves %s from its own index", async (_label, sql, index) => {
    expect(await plan(sql)).toContain(index);
  });

  // The catalog, not a plan: on near-empty tables several indexes cost the same and the planner's pick varies.
  it.each([
    ["Refund", "status", "Refund_status_"],
    ["Payment", "paymentStatus", "Payment_paymentStatus_"],
    ["Invitation", "organizationId", "Invitation_organizationId_"],
    ["Dispute", "paymentId", "Dispute_paymentId_"],
  ])(
    "%s lookups by %s are served by a composite index that leads with it",
    async (table, column, prefix) => {
      const names = await inRolledBackTransaction(
        (tx) =>
          tx.$queryRaw<{ name: string }[]>`
          SELECT i.indexrelid::regclass::text AS name
          FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
          WHERE i.indrelid = ${`"${table}"`}::regclass
            AND a.attname = ${column}
            AND i.indnkeyatts > 1 AND i.indpred IS NULL AND i.indisvalid`,
      );
      expect(names.map((row) => row.name).join(" ")).toContain(prefix);
    },
  );
});
