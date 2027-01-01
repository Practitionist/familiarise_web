/**
 * An unpaid test invoice of a sponsor or hybrid at the go-live moment, on real Postgres: it can't be paid, no reminder
 * goes out, and the daily dunning run voids it. One that holds money, and every real one, is left alone.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: async () => ({
    session: { user: { id: "u-1" } },
    member: { id: null, role: "BILLING_ADMIN" },
    org: { status: "ACTIVE" },
  }),
}));

import { POST as pay } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pay/route";
import { runDunning } from "../../../jobs/billing/dunning";
import { createOrgInvoice } from "../../../lib/payments/billing/create-org-invoice";
import { recordBankTransferReceipt } from "../../../lib/payments/billing/org-invoice-settlement";
import { readInvoiceExposurePaise } from "../../../lib/payments/checkout/org-funding";
import prisma from "../../../lib/prisma";
import { REGISTERED_TEST_GSTIN } from "../../fixtures/gst-registered";
import { ownerOf } from "./harness-invoice-credit";

/** ₹1,000.00 and ₹180.00 of GST. */
const TOTAL = 118_000;

beforeEach(() => {
  vi.stubEnv("PLATFORM_GSTIN", REGISTERED_TEST_GSTIN);
  vi.stubEnv("PAYMENTS_LIVE_FROM", "");
});
afterEach(() => vi.unstubAllEnvs());

const goLiveNow = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  vi.stubEnv("PAYMENTS_LIVE_FROM", new Date().toISOString());
  await new Promise((resolve) => setTimeout(resolve, 5));
};

async function seedOrg() {
  const org = await prisma.organization.create({
    data: {
      name: "Practice org",
      slug: `practice-${randomUUID()}`,
      status: "ACTIVE",
      dataResidencyRegion: "IN",
      taxInfo: {
        create: {
          gstStateCode: "29",
          registeredAddressLine1: "Doddakannelli, Sarjapur Road",
          registeredCity: "Bengaluru",
          registeredPostalCode: "560035",
          registeredCountryCode: "IN",
        },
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
  await ownerOf({ orgId: org.id });
  return org.id;
}
/** An issued invoice that fell due yesterday. */
async function invoice(orgId: string) {
  const made = await prisma.$transaction((tx) =>
    createOrgInvoice(tx, {
      orgId,
      actorOrgMembershipId: null as never,
      input: {
        items: [{ description: "Programme", quantity: 1, unitPrice: 100_000 }],
        dueDate: new Date(Date.now() - 86_400_000),
        issueImmediately: true,
      },
    }),
  );
  return made.invoice.id;
}
const transfer = (orgId: string, invoiceId: string, amountPaise: number) =>
  prisma.$transaction((tx) =>
    recordBankTransferReceipt(tx, {
      organizationId: orgId,
      invoiceId,
      utr: `UTR${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
      amountPaise,
      receivedOn: new Date(),
      recordedById: randomUUID(),
      actorOrgMembershipId: null as never,
    }),
  );
const statusOf = async (id: string) =>
  (await prisma.organizationInvoice.findUniqueOrThrow({ where: { id } }))
    .status;
/** Enough for the rows that other suites left too. */
const dunningRun = () => runDunning({ limit: 1_000 });
const remindersOf = (id: string) =>
  prisma.notificationOutbox.count({ where: { entityRef: `orgInvoice:${id}` } });
const findingsOf = (id: string) =>
  prisma.systemEvent.count({
    where: { correlationId: `test-invoice-left:${id}` },
  });
const receivable = async (orgId: string) => {
  const rows = await prisma.$queryRaw<{ net: bigint }[]>`
    SELECT COALESCE(SUM(CASE WHEN le."direction" = 'DEBIT' THEN le."amountPaise" ELSE -le."amountPaise" END), 0)::bigint AS "net"
    FROM "LedgerEntry" le JOIN "LedgerAccount" la ON la."id" = le."accountId"
    WHERE la."kind" = 'ORG_RECEIVABLE' AND la."organizationId" = ${orgId}::uuid`;
  return Number(rows[0].net);
};

it("nothing happens before the moment: it is due and reminded as always", async () => {
  const orgId = await seedOrg();
  const id = await invoice(orgId);
  vi.stubEnv(
    "PAYMENTS_LIVE_FROM",
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  await dunningRun();
  expect(await statusOf(id)).toBe("OVERDUE");
  expect(await remindersOf(id)).toBe(1);
});

it("from the moment it can't be paid and is not owed, before any job ran", async () => {
  const orgId = await seedOrg();
  const id = await invoice(orgId);
  await goLiveNow();
  const answer = await pay(
    new NextRequest("http://localhost/x", { method: "POST" }),
    { params: Promise.resolve({ orgId, invoiceId: id }) },
  );
  expect(answer.status).toBe(409);
  expect((await answer.json()).code).toBe("INVOICE_IS_A_TEST");
  await expect(transfer(orgId, id, TOTAL)).rejects.toMatchObject({
    code: "INVOICE_IS_A_TEST",
  });
  expect(await readInvoiceExposurePaise(prisma, orgId)).toBe(0);
});

it("the dunning run voids it without a reminder, keeps it in the records and closes its books, once", async () => {
  const orgId = await seedOrg();
  const id = await invoice(orgId);
  expect(await receivable(orgId)).toBe(TOTAL);
  await goLiveNow();
  const real = await invoice(orgId);
  await dunningRun();
  await dunningRun();

  expect(await statusOf(id)).toBe("VOID");
  expect(await remindersOf(id)).toBe(0);
  const notes = await prisma.creditNote.findMany({ where: { invoiceId: id } });
  expect(notes.map((n) => [n.totalPaise, n.reason])).toEqual([
    [TOTAL, expect.stringContaining("test invoice")],
  ]);
  expect(notes[0].creditNoteNumber).toMatch(/^TEST_/);
  // The real one beside it is due, reminded and owed as always.
  expect(await statusOf(real)).toBe("OVERDUE");
  expect(await remindersOf(real)).toBe(1);
  expect(await receivable(orgId)).toBe(TOTAL);
  expect(await readInvoiceExposurePaise(prisma, orgId)).toBe(TOTAL);
});

it("one that holds money goes to staff once, is not voided and is not reminded", async () => {
  const orgId = await seedOrg();
  const id = await invoice(orgId);
  await transfer(orgId, id, 50_000);
  await goLiveNow();
  await dunningRun();
  await dunningRun();
  expect(await statusOf(id)).toBe("ISSUED");
  expect(await remindersOf(id)).toBe(0);
  expect(await findingsOf(id)).toBe(1);
});
