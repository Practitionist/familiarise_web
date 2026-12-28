/**
 * @vitest-environment node
 */

/**
 * The console's invoice door, through the real `withOpsAction` shell: a body
 * naming a key the door does not take, such as a currency, is a 400 and
 * nothing is written.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "admin-1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("@/lib/auth/step-up", () => ({ requireFreshSession: () => null }));
vi.mock("@/lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("@/lib/novu/org-workflows", () => ({}));
vi.mock("@/lib/email/senders/money", () => ({}));
vi.mock("@/lib/enterprise/outbound-webhooks/dispatch", () => ({}));
const mockCreate = vi.hoisted(() =>
  vi.fn(async function (..._: unknown[]) {
    return {
      invoice: { id: "inv-1", invoiceNumber: "INV-1", totalPaise: 118_000 },
    };
  }),
);
vi.mock("@/lib/payments/billing/create-org-invoice", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/payments/billing/create-org-invoice")
  >("@/lib/payments/billing/create-org-invoice")),
  createOrgInvoice: (...args: unknown[]) => mockCreate(...args),
}));
const mockTx = vi.hoisted(() => ({
  billingSubscription: { updateMany: async () => ({ count: 0 }) },
  $queryRaw: async () => [{ status: "ACTIVE", canSponsor: true }],
  opsActionLog: {
    create: vi.fn(async function () {
      return { id: "ops-1" };
    }),
  },
}));
vi.mock("@/lib/prisma", () => ({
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

beforeEach(() => vi.clearAllMocks());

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
