/**
 * The baseline adds on real Postgres: the registered address is all-or-nothing,
 * an issued organisation invoice carries both parties, the top-up and payout
 * vendor ids are unique, and a usage-ledger price never moves against its
 * engagement count.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

import { isCheckViolation } from "../../lib/db/pg-errors";
import prisma from "../../lib/prisma";

const ADDRESS = {
  registeredAddressLine1: "Doddakannelli, Sarjapur Road",
  registeredCity: "Bengaluru",
  registeredPincode: "560035",
};

const PARTIES = {
  buyerGstin: "29AABCW1234K1Z5",
  buyerLegalName: "Wipro Limited",
  buyerAddressLine1: "Doddakannelli, Sarjapur Road",
  buyerCity: "Bengaluru",
  buyerPincode: "560035",
  buyerStateCode: "29",
  supplierName: "Practitionist (OPC) Private Limited",
  supplierGstin: "06AAFCF1234Q1ZN",
  supplierAddress: "Sector 67, Gurgaon",
  supplierStateCode: "06",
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
      "line 1 without a city or PIN",
      { registeredAddressLine1: "Sarjapur Road" },
    ],
    ["a PIN with a leading zero", { ...ADDRESS, registeredPincode: "012345" }],
    ["line 2 without line 1", { registeredAddressLine2: "Block C" }],
  ])("refuses %s", async (_label, address) => {
    const { orgId } = await seedOrg();
    const error = await refusal(
      prisma.organizationTaxInfo.create({
        data: { organizationId: orgId, ...address },
      }),
    );
    expect(isCheckViolation(error)).toBe(true);
  });

  it("accepts a whole address", async () => {
    const { orgId } = await seedOrg();
    await expect(
      prisma.organizationTaxInfo.create({
        data: { organizationId: orgId, ...ADDRESS },
      }),
    ).resolves.toMatchObject({ registeredPincode: "560035" });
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

  it("refuses an issued invoice without its parties", async () => {
    const ids = await seedOrg();
    const error = await refusal(
      invoice(ids, { status: "ISSUED", issuedAt: new Date() }),
    );
    expect(isCheckViolation(error)).toBe(true);
  });

  it("accepts a draft without parties and an issued invoice with them", async () => {
    const ids = await seedOrg();
    await expect(invoice(ids, { status: "DRAFT" })).resolves.toBeTruthy();
    await expect(
      invoice(ids, { status: "ISSUED", issuedAt: new Date(), ...PARTIES }),
    ).resolves.toMatchObject({ buyerLegalName: "Wipro Limited" });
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
