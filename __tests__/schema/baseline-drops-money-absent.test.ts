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
// cleartext PAN, the expert LUT columns and the display-currency columns.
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
];

describe("baseline money and tax drops", () => {
  it.each(DROPPED)("%s declares none of its dropped columns", (model, gone) => {
    const fields = modelFields(model);
    expect(fields.length).toBeGreaterThan(0);
    expect(gone.filter((field) => fields.includes(field))).toEqual([]);
  });

  it("keeps the encrypted PAN and the invoice LUT that replace the dropped columns", () => {
    expect(modelFields("ExpertTaxInfo")).toEqual(
      expect.arrayContaining(["panEncrypted", "panLast4", "isIndianResident"]),
    );
    expect(modelFields("OrganizationInvoice")).toContain("lutNumber");
  });
});
