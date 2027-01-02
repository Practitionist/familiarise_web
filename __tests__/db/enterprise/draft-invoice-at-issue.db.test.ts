/**
 * A draft invoice of a sponsor or hybrid on real Postgres: it takes its number and draws its purchase order when it is
 * issued, a cancelled one leaves no trace in either, and a monthly run bills only what was booked before it.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: async () => ({
    session: { user: { id: "u-1" } },
    member: { id: null, role: "BILLING_ADMIN" },
    org: { status: "ACTIVE" },
  }),
}));

import { PATCH as patchInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import { settleInvoiceAccruals } from "../../../jobs/billing/settle-invoice-accruals";
import {
  createOrgInvoice,
  issueDraftOrgInvoice,
} from "../../../lib/payments/billing/create-org-invoice";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { seedLearner } from "../booking/harness";

runAsRegisteredPlatform();

/** ₹1,000.00 and its GST. */
const TOTAL = 118_000;
const ADDRESS = {
  registeredAddressLine1: "Doddakannelli, Sarjapur Road",
  registeredCity: "Bengaluru",
  registeredPostalCode: "560035",
  registeredCountryCode: "IN",
};

async function seedOrg({ requiresPO = false, addressed = true } = {}) {
  const org = await prisma.organization.create({
    data: {
      name: "Draft org",
      slug: `draft-${randomUUID()}`,
      status: "ACTIVE",
      requiresPO,
      dataResidencyRegion: "IN",
      taxInfo: {
        create: { gstStateCode: "29", ...(addressed && ADDRESS) },
      },
    },
  });
  const { id } = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: `${randomUUID()}@db-tier.example.invalid`,
      fundingSource: "INVOICE",
    },
  });
  await prisma.organization.update({
    where: { id: org.id },
    data: { billingAccountId: id },
  });
  return { orgId: org.id, billingAccountId: id };
}
type Org = Awaited<ReturnType<typeof seedOrg>>;

const order = async ({ orgId }: Org, paise = 5 * TOTAL) =>
  (
    await prisma.purchaseOrder.create({
      data: {
        organizationId: orgId,
        poNumber: `PO-${randomUUID().slice(0, 8)}`,
        poDate: new Date("2026-04-01T00:00:00Z"),
        totalAmountPaise: paise,
        remainingAmountPaise: paise,
      },
    })
  ).id;
const leftOn = async (id: string) =>
  (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id } }))
    .remainingAmountPaise;
const draft = async ({ orgId }: Org, purchaseOrderId: string | null = null) =>
  (
    await prisma.$transaction((tx) =>
      createOrgInvoice(tx, {
        orgId,
        actorOrgMembershipId: null as never,
        input: {
          items: [
            { description: "Programme", quantity: 1, unitPrice: 100_000 },
          ],
          dueDate: new Date(Date.now() + 30 * 86_400_000),
          issueImmediately: false,
          purchaseOrderId,
        },
      }),
    )
  ).invoice;
const issue = (
  { orgId }: Org,
  invoiceId: string,
  purchaseOrderId: string | null = null,
) =>
  prisma.$transaction((tx) =>
    issueDraftOrgInvoice(tx, {
      orgId,
      invoiceId,
      purchaseOrderId,
      actorOrgMembershipId: null as never,
    }),
  );
const cancel = ({ orgId }: Org, invoiceId: string) =>
  patchInvoice(
    new NextRequest("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify({ status: "CANCELLED" }),
    }),
    { params: Promise.resolve({ orgId, invoiceId }) },
  );
const numbersTaken = ({ orgId }: Org) =>
  prisma.orgInvoiceCounter.count({ where: { organizationId: orgId } });
const stored = (id: string) =>
  prisma.organizationInvoice.findUniqueOrThrow({
    where: { id },
    select: { invoiceNumber: true, status: true, purchaseOrderId: true },
  });
const receivable = async ({ orgId }: Org) => {
  const rows = await prisma.$queryRaw<{ net: bigint }[]>`
    SELECT COALESCE(SUM(CASE WHEN le."direction" = 'DEBIT' THEN le."amountPaise" ELSE -le."amountPaise" END), 0)::bigint AS "net"
    FROM "LedgerEntry" le JOIN "LedgerAccount" la ON la."id" = le."accountId"
    WHERE la."kind" = 'ORG_RECEIVABLE' AND la."organizationId" = ${orgId}::uuid`;
  return Number(rows[0].net);
};
/** A booking of ₹1,180.00 the organisation is to be invoiced for. */
async function booking({ orgId, billingAccountId }: Org, createdAt: Date) {
  const { userId } = await seedLearner();
  await prisma.payment.create({
    data: {
      amountPaise: TOTAL,
      originalAmountPaise: TOTAL,
      taxAmountPaise: 18_000,
      paymentMethod: "NONE",
      paymentIntent: `org_invoice_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      gstRegime: "REGISTERED",
      userId,
      organizationId: orgId,
      billingAccountId,
      createdAt,
      legs: { create: { source: "INVOICE_ACCRUAL", amountPaise: TOTAL } },
    },
  });
}

it("a draft holds no number and draws nothing; its cancel leaves the series and the order untouched", async () => {
  const org = await seedOrg();
  const po = await order(org);
  const first = await draft(org, po);
  expect(first.invoiceNumber).toMatch(/^DRAFT_[0-9A-F]{10}$/);
  expect(await numbersTaken(org)).toBe(0);
  expect(await leftOn(po)).toBe(5 * TOTAL);
  expect((await cancel(org, first.id)).status).toBe(200);
  expect(await leftOn(po)).toBe(5 * TOTAL);

  const second = await draft(org, po);
  expect((await issue(org, second.id)).invoiceNumber).toMatch(/-0001$/);
  expect(await stored(second.id)).toMatchObject({
    status: "ISSUED",
    purchaseOrderId: po,
  });
  expect(await leftOn(po)).toBe(4 * TOTAL);
  expect(await receivable(org)).toBe(TOTAL);
});

it("two drafts issued together take two numbers, and each draws once", async () => {
  const org = await seedOrg();
  const po = await order(org);
  const drafts = [await draft(org, po), await draft(org, po)];
  const issued = await Promise.all(drafts.map(({ id }) => issue(org, id)));
  expect(issued.map((i) => i.invoiceNumber.slice(-4)).sort()).toEqual([
    "0001",
    "0002",
  ]);
  expect(await leftOn(po)).toBe(3 * TOTAL);
});

it("an order that no longer covers it refuses the issue and changes nothing, and another can be named", async () => {
  const org = await seedOrg({ requiresPO: true });
  const spent = await order(org, TOTAL - 1);
  const { id } = await draft(org, spent);
  await expect(issue(org, id)).rejects.toMatchObject({
    code: "PO_BALANCE_EXCEEDED",
  });
  expect(await stored(id)).toMatchObject({ status: "DRAFT" });
  expect(await numbersTaken(org)).toBe(0);
  expect(await receivable(org)).toBe(0);

  const enough = await order(org);
  expect((await issue(org, id, enough)).purchaseOrderId).toBe(enough);
  expect(await leftOn(enough)).toBe(4 * TOTAL);
  expect(await leftOn(spent)).toBe(TOTAL - 1);
});

it("a draft from before the change keeps its number and its draw, at issue and at cancel", async () => {
  const org = await seedOrg();
  const po = await order(org);
  const old = async (seq: string) => {
    const { id } = await draft(org, po);
    await prisma.organizationInvoice.update({
      where: { id },
      data: { invoiceNumber: `OLD-2026-${seq}` },
    });
    await prisma.purchaseOrder.update({
      where: { id: po },
      data: { remainingAmountPaise: { decrement: TOTAL } },
    });
    return id;
  };
  const issued = await issue(org, await old("0007"));
  expect(issued.invoiceNumber).toBe("OLD-2026-0007");
  expect(await leftOn(po)).toBe(4 * TOTAL);

  expect((await cancel(org, await old("0008"))).status).toBe(200);
  expect(await leftOn(po)).toBe(4 * TOTAL);
});

it("a monthly draft draws the order that covers it once it is issued", async () => {
  const org = await seedOrg({ requiresPO: true, addressed: false });
  const po = await order(org);
  await booking(org, new Date());
  const held = await rollupOrgInvoiceAccruals({ organizationId: org.orgId });
  expect(held).toMatchObject({ heldForAddress: true, heldForPo: false });
  expect(await leftOn(po)).toBe(5 * TOTAL);
  await prisma.organizationTaxInfo.update({
    where: { organizationId: org.orgId },
    data: ADDRESS,
  });
  const issued = await issue(org, held.invoiceId!);
  expect(issued.purchaseOrderId).toBe(po);
  expect(await leftOn(po)).toBe(4 * TOTAL);
});

it("a monthly run bills what was booked before its cut-off, however late it runs, and the next one the rest", async () => {
  const org = await seedOrg();
  const cutOff = new Date(Date.now() - 3_600_000);
  await booking(org, new Date(cutOff.getTime() - 1_000));
  await booking(org, cutOff);
  const totals = async () =>
    (
      await prisma.organizationInvoice.findMany({
        where: { organizationId: org.orgId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    ).map((i) => i.totalPaise);
  await settleInvoiceAccruals({ windowStart: cutOff, limit: 500 });
  await settleInvoiceAccruals({ windowStart: cutOff, limit: 500 });
  expect(await totals()).toEqual([TOTAL]);
  await settleInvoiceAccruals({ windowStart: new Date(), limit: 500 });
  expect(await totals()).toEqual([TOTAL, TOTAL]);
});

it("one licence period holds one live automatic invoice", async () => {
  const org = await seedOrg();
  const contract = await prisma.contract.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      status: "ACTIVE",
      effectiveFrom: new Date("2027-01-01T00:00:00+05:30"),
    },
  });
  const period = async (data: object = {}) =>
    prisma.organizationInvoice.update({
      where: { id: (await draft(org)).id },
      data: {
        contractId: contract.id,
        autoGenerated: true,
        billingCycleStart: new Date("2027-01-01T00:00:00+05:30"),
        billingCycleEnd: new Date("2027-02-01T00:00:00+05:30"),
        ...data,
      },
    });
  const first = await period();
  await expect(period()).rejects.toMatchObject({ code: "P2002" });
  await period({ autoGenerated: false });
  await prisma.organizationInvoice.update({
    where: { id: first.id },
    data: { status: "CANCELLED" },
  });
  const { id } = await period();
  // Its organisation needs no order, so the licence bill draws none.
  const po = await order(org);
  expect((await issue(org, id)).purchaseOrderId).toBeNull();
  expect(await leftOn(po)).toBe(5 * TOTAL);
});
