/**
 * @jest-environment node
 */

/**
 * The console's invoice door, through the real `withOpsAction` shell: a body
 * naming a key the door does not take, such as a currency, is a 400 and
 * nothing is written.
 */
import { NextRequest } from "next/server";

jest.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "admin-1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
jest.mock("@/lib/auth/step-up", () => ({ requireFreshSession: () => null }));
jest.mock("@/lib/api/after-safe", () => ({ scheduleAfter: jest.fn() }));
jest.mock("@/lib/novu/org-workflows", () => ({}));
jest.mock("@/lib/email/senders/money", () => ({}));
jest.mock("@/lib/enterprise/outbound-webhooks/dispatch", () => ({}));
const mockCreate = jest.fn(async (..._: unknown[]) => ({
  invoice: { id: "inv-1", invoiceNumber: "INV-1", totalPaise: 118_000 },
}));
jest.mock("@/lib/payments/billing/create-org-invoice", () => ({
  ...jest.requireActual("@/lib/payments/billing/create-org-invoice"),
  createOrgInvoice: (...args: unknown[]) => mockCreate(...args),
}));
const mockTx = {
  organization: {
    findUnique: async () => ({ status: "ACTIVE", canSponsor: true }),
  },
  opsActionLog: { create: jest.fn(async () => ({ id: "ops-1" })) },
};
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (run: (tx: typeof mockTx) => unknown) => run(mockTx),
  },
}));

import { POST } from "@/app/api/admin/organizations/[orgId]/invoices/route";

const post = (extra: Record<string, unknown>) =>
  POST(
    new NextRequest("http://x/api/admin/organizations/org-1/invoices", {
      method: "POST",
      body: JSON.stringify({
        items: [{ description: "Workshop", quantity: 1, unitPrice: 100_000 }],
        dueDate: "2027-01-10",
        issueImmediately: true,
        reason: "Requested by the org admin",
        ...extra,
      }),
    }),
    { params: Promise.resolve({ orgId: "org-1" }) },
  );

beforeEach(() => jest.clearAllMocks());

it("refuses a body that still names a currency, and writes nothing", async () => {
  const res = await post({ displayCurrency: "USD" });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "INVALID_BODY" });
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockTx.opsActionLog.create).not.toHaveBeenCalled();
});

it("creates the invoice from a body without one", async () => {
  expect((await post({})).status).toBe(201);
  expect(mockCreate).toHaveBeenCalledTimes(1);
});
