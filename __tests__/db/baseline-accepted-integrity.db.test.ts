/**
 * The accepted integrity items on real Postgres: each range, sign and order
 * CHECK refuses its violating row and accepts a good one, each new unique
 * refuses a second holder, and each new index serves its query.
 *
 * Every case runs in a rolled-back transaction with foreign-key triggers off
 * (`session_replication_role = replica`) and the table's NOT NULL columns
 * relaxed, so only the constraint under test can refuse the row.
 */
import { randomUUID } from "node:crypto";

import { isCheckViolation, isUniqueViolation } from "../../lib/db/pg-errors";
import type { Tx } from "../../lib/prisma";
import { inRolledBackTransaction } from "./rollback-harness";

type Values = Record<string, unknown>;

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function relaxedInsert(
  tx: Tx,
  table: string,
  values: Values,
  keepConstraint: string | null = null,
) {
  await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
  const notNull = await tx.$queryRawUnsafe<{ column_name: string }[]>(
    `SELECT a.attname AS column_name
       FROM pg_attribute a
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attnotnull
        AND NOT EXISTS (
          SELECT 1 FROM pg_index i
           WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)
        )`,
    quote(table),
  );
  for (const { column_name } of notNull) {
    await tx.$executeRawUnsafe(
      `ALTER TABLE ${quote(table)} ALTER COLUMN ${quote(column_name)} DROP NOT NULL`,
    );
  }
  // Other CHECKs on the table describe row shapes this case does not build.
  const others = await tx.$queryRawUnsafe<{ conname: string }[]>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = to_regclass($1) AND contype = 'c' AND conname <> $2`,
    quote(table),
    keepConstraint ?? "",
  );
  for (const { conname } of others) {
    await tx.$executeRawUnsafe(
      `ALTER TABLE ${quote(table)} DROP CONSTRAINT ${quote(conname)}`,
    );
  }
  const columns = ["id", ...Object.keys(values)];
  const params = [randomUUID(), ...Object.values(values)];
  await tx.$executeRawUnsafe(
    `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
    ...params,
  );
}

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
    table: "ConsultantReview",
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
    bad: { consultantInitiatedBps: -1, status: "ARCHIVED", version: 900 },
    good: { consultantInitiatedBps: 0, status: "ARCHIVED", version: 901 },
  },
  {
    table: "TDSRecord",
    constraint: "tds_record_rate_bps_range",
    bad: { tdsRateBps: 10001 },
    good: { tdsRateBps: 1000 },
  },
  {
    table: "ConsultantPayout",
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
    good: { creditLimit: 0, minBalancePaise: 0 },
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
    bad: { totalEarned: -1, yearRewardPaise: 0 },
    good: { totalEarned: 0, yearRewardPaise: 0 },
  },
  {
    table: "Referral",
    constraint: "referral_reward_amounts_nonnegative",
    bad: { refereeRewardAmount: -1 },
    good: { referrerRewardAmount: 0, refereeRewardAmount: 0 },
  },
  {
    table: "DiscountCode",
    constraint: "discount_code_max_discount_nonnegative",
    bad: { maxDiscount: -1 },
    good: { maxDiscount: 100 },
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
    table: "announcements",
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
      { consultantProfileId: expert, isDefault: true },
      { consultantProfileId: expert, isDefault: true },
    );
    expect(isUniqueViolation(error)).toBe(true);
    expect(String(error)).toContain("payout_account_one_default");

    await expect(
      twice(
        "PayoutAccount",
        { consultantProfileId: expert, isDefault: true },
        { consultantProfileId: expert, isDefault: false },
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

  it.each([
    ["Refund", `"status" = 'PENDING'`, "Refund_status_"],
    ["Payment", `"paymentStatus" = 'PENDING'`, "Payment_paymentStatus_"],
    ["invitations", `"organizationId" = 'x'`, "invitations_organizationId_"],
    ["Dispute", `"paymentId" = 'x'`, "Dispute_paymentId_"],
  ])(
    "%s lookups on a leading column still use the composite index",
    async (table, where, prefix) => {
      expect(
        await plan(`SELECT "id" FROM "${table}" WHERE ${where}`),
      ).toContain(prefix);
    },
  );
});
