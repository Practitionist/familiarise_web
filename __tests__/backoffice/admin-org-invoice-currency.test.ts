/**
 * @vitest-environment node
 */

/**
 * The console's organisation invoice routes name INR on every invoice amount
 * they return: the list rows, and the create, void and bank-transfer answers.
 * Each ops door runs its own handler; the money writes behind it are mocked.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Door = {
  run: (
    tx: unknown,
    ctx: Record<string, unknown>,
  ) => Promise<{
    response: Record<string, unknown>;
  }>;
};
vi.mock("@/lib/backoffice/ops-action-log", () => {
  const doors: Record<string, unknown> = {};
  return {
    doors,
    withOpsAction: (
      _surface: string,
      action: string,
      _shape: unknown,
      door: unknown,
    ) => {
      doors[action] = door;
      return vi.fn();
    },
  };
});
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("@/lib/payments/billing/create-org-invoice", () => ({
  CreateOrgInvoiceSchema: { shape: {} },
  createOrgInvoice: vi.fn(async function () {
    return {
      invoice: {
        id: "inv-1",
        invoiceNumber: "INV-1",
        status: "ISSUED",
        totalPaise: 118_000,
      },
      orgName: "Acme",
    };
  }),
  notifyCreatedOrgInvoice: vi.fn(),
}));
vi.mock("@/lib/payments/billing/org-invoice-void", () => ({
  voidOrgInvoice: vi.fn(async function () {
    return {
      voided: {
        invoiceId: "inv-1",
        invoiceNumber: "INV-1",
        creditNoteId: "cn-1",
        rebilledPaymentCount: 0,
        receivableWrittenOffPaise: 118_000,
        irnCorrectedByCreditNote: false,
      },
      settled: [],
    };
  }),
}));
vi.mock("@/lib/payments/billing/invoice-balance", () => ({
  readCreditedSettlements: async () => new Map(),
  outstandingPaiseByInvoice: vi.fn(async () => new Map([["inv-1", 18_000]])),
  readCreditUses: async () => () => ({ taken: [], given: [] }),
}));
vi.mock("@/lib/payments/billing/org-invoice-settlement", () => ({
  attemptSettledInvoiceNotices: vi.fn(),
  recordBankTransferReceipt: vi.fn(async function () {
    return {
      receiptId: "rcpt-1",
      amountPaise: 100_000,
      outstandingAfterPaise: 18_000,
      settled: null,
    };
  }),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    organizationInvoice: {
      findMany: async () => [
        {
          id: "inv-1",
          invoiceNumber: "INV-1",
          status: "ISSUED",
          issuedAt: new Date("2026-10-02T06:30:00.000Z"),
          createdAt: new Date("2026-10-01T06:30:00.000Z"),
          dueDate: new Date("2026-11-01T06:30:00.000Z"),
          paidAt: null,
          buyerGstin: null,
          subtotalPaise: 100_000,
          cgstPaise: 0,
          sgstPaise: 0,
          igstPaise: 18_000,
          totalPaise: 118_000,
          pdfUrl: null,
          organization: { id: "org-1", name: "Acme" },
        },
      ],
      count: async () => 1,
      groupBy: async () => [],
    },
  },
}));

import { GET as listInvoices } from "@/app/api/admin/invoices/route";
import "@/app/api/admin/organizations/[orgId]/invoices/route";
import "@/app/api/admin/organizations/[orgId]/invoices/[invoiceId]/void/route";
import "@/app/api/admin/organizations/[orgId]/invoices/[invoiceId]/payments/route";

const { doors } = await vi.hoisted(
  async () =>
    (await import("@/lib/backoffice/ops-action-log")) as unknown as {
      doors: Record<string, Door>;
    },
);
const run = (action: string, body: Record<string, unknown>) =>
  doors[action].run(
    {
      billingSubscription: { updateMany: async () => ({ count: 0 }) },
      $queryRaw: async () => [{ status: "ACTIVE", canSponsor: true }],
    },
    {
      params: { orgId: "org-1", invoiceId: "inv-1" },
      body: { reason: "ops", ...body },
      actor: { userId: "admin-1" },
    },
  );

it("lists each organisation invoice with INR beside its amounts", async () => {
  const res = await listInvoices(
    new NextRequest("http://x/api/admin/invoices?scope=b2b"),
  );
  const body = (await res.json()) as { invoices: Record<string, unknown>[] };
  expect(body.invoices).toHaveLength(1);
  expect(body.invoices[0]).toMatchObject({
    totalPaise: 118_000,
    outstandingPaise: 18_000,
    currency: "INR",
  });
});

it.each([
  [
    "org-invoice.create",
    {},
    (r: Record<string, Record<string, unknown>>) => r.invoice,
  ],
  [
    "org-invoice.void",
    { mode: "FORGIVE" },
    (r: Record<string, Record<string, unknown>>) => r.voided,
  ],
  [
    "org-invoice.record-bank-transfer",
    { utr: "UTR123456", amountPaise: 100_000, receivedOn: "2026-12-01" },
    (r: Record<string, unknown>) => r,
  ],
])("the %s answer names INR beside its amount", async (action, body, pick) => {
  const { response } = await run(action, body);
  expect(pick(response as never)).toMatchObject({ currency: "INR" });
});
