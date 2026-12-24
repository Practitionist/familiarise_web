import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const schema = readFileSync(
  join(process.cwd(), "prisma/schema.prisma"),
  "utf8",
);

function modelFields(name: string): string[] {
  const match = new RegExp(`^model ${name} \\{([^}]*)\\}`, "m").exec(schema);
  if (!match) throw new Error(`model ${name} not found`);
  return match[1]
    .split("\n")
    .map((line) => /^\s+(\w+)\s/.exec(line)?.[1])
    .filter((field): field is string => field !== undefined);
}

// The money and tax drops of the cutover baseline: the dead tax cluster with the
// cleartext PAN, the expert LUT, display-currency and per-row currency columns,
// residency on the profile and the organisation payout, invoice and tax placeholders.
const DROPPED: ReadonlyArray<readonly [string, readonly string[]]> = [
  [
    "ExpertProfile",
    [
      "panNumber",
      "tdsSection",
      "tdsRateBps",
      "tdsLowerRateCert",
      "tdsLowerRateCertValidFrom",
      "tdsLowerRateCertValidTo",
      "tdsLowerRateCertRateBps",
      "providerCountry",
      "rbiPurposeCode",
      "bankCurrency",
      "swiftBic",
      "ibanOrAccount",
    ],
  ],
  ["ExpertTaxInfo", ["lutNumber", "lutValidUntil"]],
  ["Payment", ["displayCurrencyAtCheckout", "exchangeRateAtCheckout"]],
  ["Refund", ["displayCurrency", "exchangeRateAtRefund"]],
  ["OrgWorkspaceProfile", ["currencyDisplayCode"]],
  ["ExpertProfile", ["residencyStatus"]],
  ["Organization", ["contractCurrency", "reportingCurrency"]],
  ["BillingAccount", ["currency"]],
  ["WalletTopUp", ["currency"]],
  ["OrganizationEarnings", ["currency"]],
  ["ConsumerInvoice", ["currency"]],
  ["PurchaseOrder", ["currency"]],
  ["LedgerAccount", ["currency"]],
  ["ConsultationPlan", ["priceCurrency"]],
  ["MentorshipPlan", ["priceCurrency"]],
  ["WebinarPlan", ["priceCurrency"]],
  ["ClassPlan", ["priceCurrency"]],
  ["Payment", ["currency"]],
  ["Refund", ["currency"]],
  ["Dispute", ["currency"]],
  ["ExpertEarnings", ["currency"]],
  ["ExpertPayout", ["currency"]],
  ["DiscountCode", ["currency"]],
  ["ReferralCredit", ["currency"]],
  ["OverageEvent", ["currency"]],
  ["OrganizationTaxInfo", ["taxJurisdiction"]],
  ["OrgKybVerification", ["sumsubApplicantId"]],
  [
    "OrganizationPayout",
    [
      "currency",
      "paRouteProvider",
      "paReferenceId",
      "form15caPartCRef",
      "form15cbRef",
      "rbiPurposeCode",
      "firceRef",
      "fxRateUsed",
      "dtaaRateApplied",
      "payoutReference",
    ],
  ],
  [
    "OrganizationInvoice",
    ["displayCurrency", "inrEquivalentPaise", "fxRateUsed", "taxRate"],
  ],
  ["OrganizationPayoutAccount", ["accountNumberEncrypted"]],
];

const DROPPED_ENUMS = [
  "Currency",
  "ResidencyStatus",
  "TaxJurisdiction",
  "PayoutRailProvider",
];

describe("baseline money and tax drops", () => {
  it.each(DROPPED)("%s declares none of its dropped columns", (model, gone) => {
    const fields = modelFields(model);
    expect(fields.length).toBeGreaterThan(0);
    expect(gone.filter((field) => fields.includes(field))).toEqual([]);
  });

  it.each(DROPPED_ENUMS)("declares no enum %s", (name) => {
    expect(schema).not.toMatch(new RegExp(`^enum ${name} \\{`, "m"));
  });

  it("declares no Decimal column, so no joined read can meet the Decimal precision issue", () => {
    expect(schema).not.toMatch(/^\s+\w+\s+Decimal\??\s/m);
  });

  it("keeps ParkedCapture.currency, the one place a vendor's non-INR code can arrive", () => {
    expect(modelFields("ParkedCapture")).toContain("currency");
  });

  it("keeps the encrypted PAN and the invoice LUT that replace the dropped columns", () => {
    expect(modelFields("ExpertTaxInfo")).toEqual(
      expect.arrayContaining(["panEncrypted", "panLast4", "isIndianResident"]),
    );
    expect(modelFields("OrganizationInvoice")).toContain("lutNumber");
  });
});
