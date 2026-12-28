/**
 * @vitest-environment node
 */

/**
 * #1744 row 6 — the org DELETE wind-down gate counted contracts, invoices,
 * purchase orders, earnings, payouts and the wallet, but not money that had
 * accrued and not yet reached an invoice. An INVOICE-rail booking awaiting the
 * monthly rollup, or a PENDING/ACCRUED overage, vanished with the org. Pins
 * that one unbilled accrual is refused with its count.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      error: null,
      member: { id: "mem_1", role: "OWNER" },
    };
  }),
}));

vi.mock("../../lib/data/public-cache", () => ({
  purgeOrgSurfaces: vi.fn(),
}));

const paymentCount = vi.hoisted(() => vi.fn());
const overageCount = vi.hoisted(() => vi.fn());
const orgDelete = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        organization: {
          findUnique: async () => ({
            deletedAt: null,
            billingAccount: { walletBalancePaise: 0 },
            _count: {
              contracts: 0,
              invoices: 0,
              purchaseOrders: 0,
              earnings: 0,
              payouts: 0,
            },
          }),
          delete: orgDelete,
        },
        payment: { count: paymentCount },
        billingSubscription: {
          updateMany: async () => ({ count: 0 }),
          findFirst: async () => null,
        },
        organizationInvoice: { count: async () => 0 },
        overageEvent: { count: overageCount },
      }),
  },
}));

import { NextRequest } from "next/server";

import { DELETE } from "../../app/api/organizations/[orgId]/route";

function del() {
  return DELETE(
    new NextRequest("https://x.test/api/organizations/org_1", {
      method: "DELETE",
    }),
    { params: Promise.resolve({ orgId: "org_1" }) },
  );
}

describe("DELETE /api/organizations/[orgId] — wind-down counts accruals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    overageCount.mockResolvedValue(0);
  });

  it("refuses an org with one unbilled invoice accrual, naming the count", async () => {
    paymentCount.mockResolvedValue(1);

    const res = await del();

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("1 unbilled invoice accrual(s)");
    expect(orgDelete).not.toHaveBeenCalled();
    // The count is scoped to unbilled, succeeded, accrual-legged payments.
    expect(paymentCount.mock.calls[0][0].where).toMatchObject({
      organizationId: "org_1",
      paymentStatus: "SUCCEEDED",
      billableToOrgInvoiceId: null,
    });
  });

  it("refuses an org with an unsettled overage charge", async () => {
    paymentCount.mockResolvedValue(0);
    overageCount.mockResolvedValue(2);

    const res = await del();

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("2 unsettled overage charge(s)");
    expect(overageCount.mock.calls[0][0].where).toMatchObject({
      chargeStatus: { in: ["PENDING", "ACCRUED"] },
    });
  });
});
