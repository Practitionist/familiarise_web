/**
 * The accepted length limits and nullability on real Postgres: a value one
 * character over its limit is refused and one at the limit is stored; a column
 * that stopped being nullable refuses NULL, and one that became nullable takes it.
 */
import { describe, expect, it } from "vitest";
import { inRolledBackTransaction } from "./rollback-harness";
import { relaxedInsert, type Values } from "./relaxed-insert-harness";

const LIMITS: [table: string, column: string, limit: number][] = [
  ["OrganizationInvoice", "invoiceNumber", 16],
  ["ConsumerInvoice", "invoiceNumber", 16],
  ["CreditNote", "creditNoteNumber", 16],
  ["ConsumerCreditNote", "creditNoteNumber", 16],
  ["Organization", "invoiceNumberPrefix", 6],
  ["ExpertTaxInfo", "gstin", 15],
  ["PayoutAccount", "ifscCode", 11],
  ["OrganizationPayoutAccount", "ifscCode", 11],
  ["ConsumerInvoice", "sacCode", 8],
  ["OrganizationInvoice", "hsnCode", 8],
  ["InvoiceLineItem", "hsnCode", 8],
  ["OrganizationTaxInfo", "hsnDefault", 8],
  ["ExpertTaxInfo", "country", 2],
  ["Payment", "buyerCountry", 2],
  ["ParkedCapture", "currency", 3],
  ["User", "email", 320],
  ["Invitation", "email", 320],
  ["BillingAccount", "billingEmail", 320],
  ["Organization", "billingEmail", 320],
  ["ConsumerInvoice", "buyerEmail", 320],
  ["NewsletterMailingListMember", "email", 320],
  ["EmailSuppression", "email", 320],
  ["Lead", "contactEmail", 320],
  ["User", "timezone", 64],
  ["NotificationPreference", "quietHoursTimezone", 64],
  ["Mentorship", "schedulingTimezone", 64],
  ["Class", "schedulingTimezone", 64],
];

const insert = (table: string, values: Values) =>
  inRolledBackTransaction((tx) => relaxedInsert(tx, table, values)).then(
    () => null,
    (error: unknown) => error,
  );

describe("baseline accepted length limits", () => {
  it.each(LIMITS)(
    "%s.%s holds %i characters, not one more",
    async (table, column, limit) => {
      expect(await insert(table, { [column]: "a".repeat(limit) })).toBeNull();
      expect(
        String(await insert(table, { [column]: "a".repeat(limit + 1) })),
      ).toContain(`value too long for type character varying(${limit})`);
    },
  );
});

describe("baseline accepted nullability", () => {
  // `relaxedInsert` lifts every NOT NULL, so each case asks the catalog instead.
  const nullable = (table: string, column: string) =>
    inRolledBackTransaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<
        { attnotnull: boolean; hasdef: boolean }[]
      >(
        `SELECT a.attnotnull, a.atthasdef AS hasdef
           FROM pg_attribute a
          WHERE a.attrelid = to_regclass($1) AND a.attname = $2`,
        `"${table}"`,
        column,
      );
      return rows[0];
    });

  it.each([
    ["User", "onboardingCompleted", true],
    ["AppointmentFeedback", "raterRole", true],
    ["ExpertReview", "track", true],
    ["AvailabilityWindowWeekly", "timezone", true],
    ["AvailabilityWindowWeekly", "localStartMinutes", true],
    ["AvailabilityWindowWeekly", "localEndMinutes", true],
    ["AvailabilityWindowWeekly", "localStartDay", true],
    ["AvailabilityWindowWeekly", "localEndDay", true],
    ["ParkedCapture", "gatewayOrderId", false],
  ])("%s.%s is NOT NULL: %s", async (table, column, notNull) => {
    expect((await nullable(table, column)).attnotnull).toBe(notNull);
  });

  it.each([
    ["ExpertReview", "rating"],
    ["AvailabilityWindowWeekly", "utcOffsetMinutes"],
  ])("%s.%s has no placeholder default", async (table, column) => {
    expect((await nullable(table, column)).hasdef).toBe(false);
  });
});
