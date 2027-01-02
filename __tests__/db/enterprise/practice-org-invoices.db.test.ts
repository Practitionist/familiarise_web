/**
 * Invoices of a sponsor or hybrid for test bookings, on real Postgres: before the go-live moment they work but take no
 * number of the series, and after it a test booking is never billed, never owed and never reported.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mockUpload = vi.hoisted(() => ({ body: "" }));
vi.mock("../../../lib/storage/private-finance-object", () => ({
  uploadPrivateFinanceObject: async (o: { body: Buffer }) => {
    mockUpload.body = o.body.toString("utf8");
  },
}));

import { runGstOutwardRegisterExport } from "../../../jobs/compliance/gst-outward-register-export";
import { irpCandidateWhere } from "../../../jobs/compliance/irp-uploader";
import {
  createOrgInvoice,
  issueDraftOrgInvoice,
} from "../../../lib/payments/billing/create-org-invoice";
import { indianFiscalYear } from "../../../lib/payments/billing/invoice-numbering";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { readInvoiceExposurePaise } from "../../../lib/payments/checkout/org-funding";
import { mintInvoiceRefundCreditNote } from "../../../lib/payments/operations/refund";
import prisma from "../../../lib/prisma";
import { REGISTERED_TEST_GSTIN } from "../../fixtures/gst-registered";
import { nextWholeSecond } from "../../fixtures/whole-second";
import { seedLearner } from "../booking/harness";

const PRICE = 118_000;
const TEST_NUMBER = /^TEST_[0-9A-F]{11}$/;

beforeEach(() => {
  vi.stubEnv("PLATFORM_GSTIN", REGISTERED_TEST_GSTIN);
  vi.stubEnv("PAYMENTS_LIVE_FROM", "");
});
afterEach(() => vi.unstubAllEnvs());

const goLiveNow = async () =>
  vi.stubEnv("PAYMENTS_LIVE_FROM", await nextWholeSecond());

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
          gstin: "29AAFCF1234Q1ZF",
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
  return { orgId: org.id, billingAccountId: id };
}
type Org = Awaited<ReturnType<typeof seedOrg>>;

/** A booking of ₹1,180.00 the organisation is to be invoiced for. */
async function booking({ orgId, billingAccountId }: Org) {
  const { userId } = await seedLearner();
  await prisma.payment.create({
    data: {
      amountPaise: PRICE,
      originalAmountPaise: PRICE,
      taxAmountPaise: 18_000,
      paymentMethod: "NONE",
      paymentIntent: `org_invoice_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      gstRegime: "REGISTERED",
      userId,
      organizationId: orgId,
      billingAccountId,
      legs: { create: { source: "INVOICE_ACCRUAL", amountPaise: PRICE } },
    },
  });
}
const rollup = ({ orgId }: Org, issueImmediately = true) =>
  rollupOrgInvoiceAccruals({ organizationId: orgId, issueImmediately });
const numbersTaken = async ({ orgId }: Org) => [
  await prisma.orgInvoiceCounter.count({ where: { organizationId: orgId } }),
  await prisma.orgCreditNoteCounter.count({ where: { organizationId: orgId } }),
];
const manualDraft = ({ orgId }: Org) =>
  prisma.$transaction((tx) =>
    createOrgInvoice(tx, {
      orgId,
      actorOrgMembershipId: null as never,
      input: {
        items: [{ description: "Programme", quantity: 1, unitPrice: 100_000 }],
        dueDate: new Date(Date.now() + 30 * 86_400_000),
        issueImmediately: false,
      },
    }),
  );
const issueDraft = ({ orgId }: Org, invoiceId: string) =>
  prisma.$transaction((tx) =>
    issueDraftOrgInvoice(tx, {
      orgId,
      invoiceId,
      purchaseOrderId: null,
      actorOrgMembershipId: null as never,
    }),
  );

it("before the moment an invoice and its credit note work, and take no number of the series", async () => {
  const org = await seedOrg();
  await booking(org);
  const { invoiceId, invoiceNumber, totalPaise } = await rollup(org);
  expect(totalPaise).toBe(PRICE);
  expect(invoiceNumber).toMatch(TEST_NUMBER);
  const note = await prisma.$transaction((tx) =>
    mintInvoiceRefundCreditNote(tx, {
      invoiceId: invoiceId!,
      gatewayRefundId: `rfnd_${randomUUID()}`,
      amountPaise: PRICE,
      reason: "agreed",
    }),
  );
  expect(
    (
      await prisma.creditNote.findUniqueOrThrow({
        where: { id: note.creditNoteId! },
      })
    ).creditNoteNumber,
  ).toMatch(TEST_NUMBER);
  expect(await numbersTaken(org)).toEqual([0, 0]);
});

it("after the moment a test booking is neither billed nor owed, and the first real invoice is number one", async () => {
  const org = await seedOrg();
  await booking(org);
  await goLiveNow();
  expect(await readInvoiceExposurePaise(prisma, org.orgId)).toBe(0);
  expect((await rollup(org)).invoiceId).toBeNull();

  await booking(org);
  expect(await readInvoiceExposurePaise(prisma, org.orgId)).toBe(PRICE);
  const real = await rollup(org);
  expect(real.totalPaise).toBe(PRICE);
  expect(real.invoiceNumber).toMatch(/-0001$/);
});

it("no test invoice reaches the GST register or the tax portal, and one that took a real number is named", async () => {
  const org = await seedOrg();
  await booking(org);
  const test = await rollup(org);
  await booking(org);
  const numbered = await rollup(org);
  const oldNumber = `OLD-${randomUUID().slice(0, 8)}`;
  await prisma.organizationInvoice.update({
    where: { id: numbered.invoiceId! },
    data: { invoiceNumber: oldNumber },
  });
  await goLiveNow();
  await booking(org);
  const real = await rollup(org);
  // The organisation's own prefix is TEST: its real numbers are real.
  await prisma.organizationInvoice.update({
    where: { id: real.invoiceId! },
    data: { invoiceNumber: "TEST-2026-0001" },
  });

  const ist = new Date(Date.now() + 5.5 * 3_600_000);
  const run = await runGstOutwardRegisterExport({
    limit: 1,
    period: ist.toISOString().slice(0, 7),
  });
  expect(mockUpload.body).toContain("TEST-2026-0001");
  expect(mockUpload.body).not.toContain(test.invoiceNumber);
  expect(mockUpload.body).not.toContain(oldNumber);
  expect(run.practiceDocuments).toContain(oldNumber);
  expect(run.practiceDocuments).not.toContain(test.invoiceNumber);

  const toPortal = () =>
    prisma.organizationInvoice.findMany({
      where: {
        organizationId: org.orgId,
        ...irpCandidateWhere(new Date(Date.now() - 30 * 86_400_000)),
      },
      select: { id: true },
    });
  expect(await toPortal()).toEqual([{ id: real.invoiceId }]);
  vi.stubEnv("PAYMENTS_LIVE_FROM", "");
  expect(await toPortal()).toEqual([]);
});

it("a draft from before the moment: one for a fee takes its real number at issue, one for test bookings is refused", async () => {
  const org = await seedOrg();
  await booking(org);
  const bookings = await rollup(org, false);
  const fee = (await manualDraft(org)).invoice;
  expect(fee.invoiceNumber).toMatch(/^DRAFT_/);
  // Drafted while drafts still took a number of the series.
  await booking(org);
  const numbered = await rollup(org, false);
  await prisma.organizationInvoice.update({
    where: { id: numbered.invoiceId! },
    data: { invoiceNumber: `OLD-${randomUUID().slice(0, 8)}` },
  });
  await goLiveNow();

  for (const draft of [bookings, numbered]) {
    await expect(issueDraft(org, draft.invoiceId!)).rejects.toMatchObject({
      code: "INVOICE_BILLS_TEST_BOOKINGS",
    });
  }
  expect((await issueDraft(org, fee.id)).invoiceNumber).toMatch(/-0001$/);
  expect(
    (
      await prisma.organizationInvoice.findUniqueOrThrow({
        where: { id: fee.id },
      })
    ).invoiceNumber,
  ).toMatch(/-0001$/);
});

it("a fee draft numbered in another financial year takes this year's number once sales are real, and keeps its own on a test day", async () => {
  const org = await seedOrg();
  const lastYear = indianFiscalYear(new Date()) - 1;
  const oldDraft = async () => {
    const { id } = (await manualDraft(org)).invoice;
    const invoiceNumber = `OLD-${lastYear}-${randomUUID().slice(0, 4)}`;
    await prisma.organizationInvoice.update({
      where: { id },
      data: {
        invoiceNumber,
        fiscalYear: lastYear,
        pdfStoragePath: "invoices/draft.pdf",
        pdfGeneratedAt: new Date(),
      },
    });
    return { id, invoiceNumber };
  };
  const stored = (id: string) =>
    prisma.organizationInvoice.findUniqueOrThrow({
      where: { id },
      select: { invoiceNumber: true, fiscalYear: true, pdfStoragePath: true },
    });
  const practice = await oldDraft();
  await issueDraft(org, practice.id);
  expect(await stored(practice.id)).toEqual({
    invoiceNumber: practice.invoiceNumber,
    fiscalYear: lastYear,
    pdfStoragePath: "invoices/draft.pdf",
  });

  const late = await oldDraft();
  await goLiveNow();
  const { invoiceNumber } = await issueDraft(org, late.id);
  expect(invoiceNumber).toMatch(new RegExp(`-${lastYear + 1}-0001$`));
  expect(await stored(late.id)).toEqual({
    invoiceNumber,
    fiscalYear: lastYear + 1,
    pdfStoragePath: null,
  });
  const audit = await prisma.orgAuditLog.findFirstOrThrow({
    where: {
      organizationId: org.orgId,
      details: { path: ["invoiceId"], equals: late.id },
      action: "INVOICE_ISSUED",
    },
  });
  expect(audit.description).toContain(late.invoiceNumber);
  expect(audit.description).toContain(invoiceNumber);
});

it("a draft issued on a test day takes a test number, and one of real bookings a real one", async () => {
  const org = await seedOrg();
  const practice = (await manualDraft(org)).invoice;
  expect((await issueDraft(org, practice.id)).invoiceNumber).toMatch(
    TEST_NUMBER,
  );
  await goLiveNow();
  await booking(org);
  const { invoiceId } = await rollup(org, false);
  expect((await issueDraft(org, invoiceId!)).invoiceNumber).toMatch(/-0001$/);
});

it.each([
  ["a wrong setting", "10 January", "rzp_test_x"],
  ["live keys and no setting", "", "rzp_live_x"],
])("under %s no number is taken: the invoice waits", async (_, moment, key) => {
  const org = await seedOrg();
  await booking(org);
  vi.stubEnv("PAYMENTS_LIVE_FROM", moment);
  vi.stubEnv("RAZORPAY_KEY_ID", key);
  await expect(rollup(org)).rejects.toThrow();
  expect(await numbersTaken(org)).toEqual([0, 0]);
});
