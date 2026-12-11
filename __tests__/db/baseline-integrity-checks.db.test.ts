/**
 * The baseline adds on real Postgres: the registered address is all-or-nothing
 * and Indian-shaped only in India, an issued organisation invoice carries both
 * parties in the shape of the buyer's country, the top-up and payout vendor ids
 * are unique, and a usage-ledger price never moves against its engagement count.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

import { isCheckViolation } from "../../lib/db/pg-errors";
import prisma from "../../lib/prisma";
import { REGISTERED_ADDRESS_PATCH_FIELDS } from "../../schemas/registered-address";

const ADDRESS = {
  registeredAddressLine1: "Doddakannelli, Sarjapur Road",
  registeredCity: "Bengaluru",
  registeredPostalCode: "560035",
  registeredCountryCode: "IN",
};
const US_ADDRESS = {
  registeredAddressLine1: "500 Howard Street",
  registeredCity: "San Francisco",
  registeredRegion: "California",
  registeredPostalCode: "94105",
  registeredCountryCode: "US",
};
const HK_ADDRESS = {
  registeredAddressLine1: "1 Queen's Road Central",
  registeredCity: "Hong Kong",
  registeredCountryCode: "HK",
};

const SUPPLIER = {
  supplierName: "Practitionist (OPC) Private Limited",
  supplierGstin: "06AAFCF1234Q1ZN",
  supplierAddress: "Sector 67, Gurgaon",
  supplierStateCode: "06",
};
const PARTIES = {
  buyerGstin: "29AABCW1234K1Z5",
  buyerLegalName: "Wipro Limited",
  buyerAddressLine1: "Doddakannelli, Sarjapur Road",
  buyerCity: "Bengaluru",
  buyerPostalCode: "560035",
  buyerCountryCode: "IN",
  buyerStateCode: "29",
  ...SUPPLIER,
};
const US_PARTIES = {
  buyerLegalName: "Acme Inc",
  buyerAddressLine1: "500 Howard Street",
  buyerCity: "San Francisco",
  buyerRegion: "California",
  buyerPostalCode: "94105",
  buyerCountryCode: "US",
  ...SUPPLIER,
};

async function seedOrg() {
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource: "WALLET",
      walletBalancePaise: 0,
    },
  });
  await prisma.organization.create({
    data: {
      id: orgId,
      name: `Org ${orgId.slice(0, 6)}`,
      slug: `org-${orgId}`,
      status: "ACTIVE",
      billingAccountId: account.id,
    },
  });
  return { orgId, billingAccountId: account.id };
}

const refusal = (write: Promise<unknown>) =>
  write.then(
    () => null,
    (e) => e,
  );

describe("organization_tax_info_address_complete", () => {
  it.each([
    [
      "line 1 without a city or postal code",
      { registeredAddressLine1: "Sarjapur Road" },
    ],
    [
      "an address without a country",
      { ...ADDRESS, registeredCountryCode: null },
    ],
    [
      "a country that is not ISO alpha-2",
      { ...US_ADDRESS, registeredCountryCode: "us" },
    ],
    [
      "a country code ISO 3166-1 does not assign",
      { ...US_ADDRESS, registeredCountryCode: "UK" },
    ],
    ["a blank line 1", { ...US_ADDRESS, registeredAddressLine1: " " }],
    ["a blank line 2", { ...US_ADDRESS, registeredAddressLine2: "" }],
    ["a blank city", { ...US_ADDRESS, registeredCity: "\t" }],
    ["a blank region", { ...US_ADDRESS, registeredRegion: " " }],
    ["a blank postal code", { ...US_ADDRESS, registeredPostalCode: " " }],
  ])("refuses %s", async (_label, address) => {
    const { orgId } = await seedOrg();
    const error = await refusal(
      prisma.organizationTaxInfo.create({
        data: { organizationId: orgId, ...address },
      }),
    );
    expect(isCheckViolation(error)).toBe(true);
  });

  // A CHECK that evaluates to NULL passes, so each column is tried null on its own.
  it("refuses a null postal code in India", async () => {
    const { orgId } = await seedOrg();
    const error = await refusal(
      prisma.organizationTaxInfo.create({
        data: { organizationId: orgId, ...ADDRESS, registeredPostalCode: null },
      }),
    );
    expect(isCheckViolation(error)).toBe(true);
  });

  it.each([
    "registeredAddressLine1",
    "registeredCity",
    "registeredCountryCode",
  ])("refuses a null %s, in India and abroad", async (column) => {
    for (const address of [ADDRESS, US_ADDRESS]) {
      const { orgId } = await seedOrg();
      const error = await refusal(
        prisma.organizationTaxInfo.create({
          data: { organizationId: orgId, ...address, [column]: null },
        }),
      );
      expect(isCheckViolation(error)).toBe(true);
    }
  });

  it.each([
    "organization_tax_info_address_complete",
    "organization_invoice_parties_complete",
  ])("%s takes the same country codes as the PATCH", async (check) => {
    const [{ sql }] = await prisma.$queryRaw<{ sql: string }[]>`
      SELECT pg_get_constraintdef(oid) AS sql FROM pg_constraint
      WHERE conname = ${check}`;
    const inSql = /'((?:[A-Z]{2} ){100,}[A-Z]{2})'/.exec(sql)?.[1].split(" ");
    const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
    const inZod = letters
      .flatMap((first) => letters.map((second) => first + second))
      .filter(
        (code) =>
          REGISTERED_ADDRESS_PATCH_FIELDS.registeredCountryCode.safeParse(code)
            .success,
      );
    expect(inSql).toEqual(inZod);
    expect(inZod).toHaveLength(249);
  });

  it.each([
    ["an Indian address with a PIN", ADDRESS],
    ["a US address with a ZIP and a state", US_ADDRESS],
    [
      "a UK address with no region",
      {
        ...US_ADDRESS,
        registeredCity: "London",
        registeredRegion: null,
        registeredPostalCode: "SW1A 1AA",
        registeredCountryCode: "GB",
      },
    ],
    ["a Hong Kong address with no postal code", HK_ADDRESS],
    ["no address", {}],
  ])("accepts %s", async (_label, address) => {
    const { orgId } = await seedOrg();
    await expect(
      prisma.organizationTaxInfo.create({
        data: { organizationId: orgId, ...address },
      }),
    ).resolves.toBeTruthy();
  });
});

describe("organization_invoice_parties_complete", () => {
  const invoice = (
    ids: { orgId: string; billingAccountId: string },
    extra: Partial<Prisma.OrganizationInvoiceUncheckedCreateInput>,
  ) =>
    prisma.organizationInvoice.create({
      data: {
        organizationId: ids.orgId,
        billingAccountId: ids.billingAccountId,
        invoiceNumber: `T-${randomUUID().slice(0, 8)}`,
        displayCurrency: "INR",
        inrEquivalentPaise: 11_800_000,
        subtotalPaise: 10_000_000,
        igstPaise: 1_800_000,
        totalPaise: 11_800_000,
        dueDate: new Date("2027-03-04T00:00:00Z"),
        ...extra,
      },
    });

  const issued = { status: "ISSUED" as const, issuedAt: new Date() };
  const exportHeads = {
    igstPaise: 0,
    totalPaise: 10_000_000,
    inrEquivalentPaise: 10_000_000,
  };

  it.each([
    ["no parties", {}],
    [
      "an Indian buyer without a GST state",
      { ...PARTIES, buyerStateCode: null },
    ],
    ["an Indian buyer without a PIN", { ...PARTIES, buyerPostalCode: null }],
    [
      "a blank postal code abroad",
      {
        ...US_PARTIES,
        ...exportHeads,
        buyerPostalCode: " ",
        placeOfSupply: "96",
      },
    ],
    [
      "a country code ISO 3166-1 does not assign",
      {
        ...US_PARTIES,
        ...exportHeads,
        buyerCountryCode: "ZZ",
        placeOfSupply: "96",
      },
    ],
    ["an Indian buyer with a ZIP", { ...PARTIES, buyerPostalCode: "94105" }],
    ["a buyer without a country", { ...PARTIES, buyerCountryCode: null }],
    [
      "a foreign buyer with a GST state",
      {
        ...US_PARTIES,
        ...exportHeads,
        buyerStateCode: "06",
        placeOfSupply: "96",
      },
    ],
    [
      "a foreign buyer placed in an Indian state",
      { ...US_PARTIES, ...exportHeads, placeOfSupply: "06" },
    ],
    ["a blank buyer name", { ...PARTIES, buyerLegalName: " " }],
    ["a blank buyer city", { ...PARTIES, buyerCity: " " }],
    [
      "a foreign buyer and no place of supply",
      { ...US_PARTIES, ...exportHeads, placeOfSupply: null },
    ],
  ])("refuses an issued invoice with %s", async (_label, extra) => {
    const ids = await seedOrg();
    const error = await refusal(invoice(ids, { ...issued, ...extra }));
    expect(isCheckViolation(error)).toBe(true);
  });

  // A CHECK that evaluates to NULL passes, so each column is tried null on its own.
  it.each([
    "buyerLegalName",
    "buyerAddressLine1",
    "buyerCity",
    "buyerCountryCode",
    "supplierName",
    "supplierGstin",
    "supplierAddress",
    "supplierStateCode",
  ])("refuses a null %s, for a buyer in India and abroad", async (column) => {
    const issues = [
      PARTIES,
      { ...US_PARTIES, ...exportHeads, placeOfSupply: "96" },
    ];
    for (const parties of issues) {
      const ids = await seedOrg();
      const error = await refusal(
        invoice(ids, { ...issued, ...parties, [column]: null }),
      );
      expect(isCheckViolation(error)).toBe(true);
    }
  });

  it.each([
    ["a draft without parties", { status: "DRAFT" as const }],
    ["an issued invoice to an Indian buyer", { ...issued, ...PARTIES }],
    [
      "an issued export to a US buyer, placed at 96",
      { ...issued, ...US_PARTIES, ...exportHeads, placeOfSupply: "96" },
    ],
    [
      "an issued export to a buyer with no postal code",
      {
        ...issued,
        ...US_PARTIES,
        ...exportHeads,
        buyerCountryCode: "HK",
        buyerPostalCode: null,
        placeOfSupply: "96",
      },
    ],
  ])("accepts %s", async (_label, extra) => {
    const ids = await seedOrg();
    await expect(invoice(ids, extra)).resolves.toBeTruthy();
  });
});

describe("vendor ids are unique", () => {
  it("refuses a second top-up with the same gateway payment", async () => {
    const { billingAccountId } = await seedOrg();
    const topUp = (gatewayPaymentId: string) =>
      prisma.walletTopUp.create({
        data: {
          billingAccountId,
          clientIdempotencyKey: randomUUID(),
          amountPaise: 150_000,
          gatewayPaymentId,
        },
      });
    const paymentId = `pay_${randomUUID().slice(0, 14)}`;
    await topUp(paymentId);
    const error = await refusal(topUp(paymentId));
    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((error as Prisma.PrismaClientKnownRequestError).code).toBe("P2002");
  });

  it.each([
    ["WalletTopUp", "gatewayOrderId"],
    ["WalletTopUp", "gatewayPaymentId"],
    ["PayoutAccount", "fundAccountValidationId"],
  ])("%s.%s has a unique index", async (table, column) => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = ${table} AND indexdef LIKE 'CREATE UNIQUE INDEX%'`;
    expect(rows.some((r) => r.indexdef.endsWith(`("${column}")`))).toBe(true);
  });
});

describe("usage_ledger_price_sign_matches_engagements", () => {
  const entry = (engagementsConsumed: number, priceAtBookingPaise: number) =>
    prisma.usageLedgerEntry.create({
      data: {
        membershipId: randomUUID(),
        engagementsConsumed,
        priceAtBookingPaise,
      },
    });

  it.each([
    ["a booking", 1, 250_000],
    ["a reversal", -1, -250_000],
    ["a licensed booking at no price", 1, 0],
    ["a credit-pool refund after the engagements are spent", 0, -125_000],
  ])("accepts %s", async (_label, engagements, price) => {
    await expect(entry(engagements, price)).resolves.toBeTruthy();
  });

  it.each([
    ["a booking with a negative price", 1, -250_000],
    ["a reversal with a positive price", -1, 250_000],
  ])("refuses %s", async (_label, engagements, price) => {
    expect(isCheckViolation(await refusal(entry(engagements, price)))).toBe(
      true,
    );
  });
});
