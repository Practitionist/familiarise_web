/**
 * @jest-environment node
 */

/**
 * Only the platform extends credit, issues or voids an org invoice, or moves
 * its due date; a tenant may lower its credit limit and cancel a draft.
 */

import { NextRequest } from "next/server";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

const tx = {
  billingAccount: {
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findUniqueOrThrow: jest.fn(),
  },
  ledgerEntry: { findMany: jest.fn() },
  creditNote: { findMany: jest.fn(async () => []) },
  overageEvent: {
    count: jest.fn(),
    updateMany: jest.fn(async () => ({ count: 0 })),
  },
  payment: { updateMany: jest.fn(async () => ({ count: 0 })) },
  organizationInvoice: {
    count: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
    findUniqueOrThrow: jest.fn(),
  },
  purchaseOrder: { update: jest.fn() },
  orgAuditLog: { create: jest.fn() },
  opsActionLog: { create: jest.fn() },
  opsActionProposal: { updateMany: jest.fn() },
};
const transaction = jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (t: typeof tx) => unknown) => transaction(fn),
    // The second-approval read: one active admin, so the raise runs directly.
    billingAccount: { findFirst: async () => ({ creditLimitPaise: 1_00_000 }) },
    user: { count: async () => 1 },
  },
}));
jest.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: jest.fn(async () => ({
    member: { id: "m-owner", role: "OWNER" },
    org: { id: "org-1", name: "Acme" },
  })),
  requireBackofficeSurface: jest.fn(async () => ({
    session: {
      user: { id: "admin_1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  })),
}));
const assertVerifiedDomainOrThrow = jest.fn(async (..._a: unknown[]) => {});
jest.mock("../../lib/enterprise/governance", () => ({
  ...jest.requireActual("../../lib/enterprise/governance"),
  assertVerifiedDomainOrThrow: (...a: unknown[]) =>
    assertVerifiedDomainOrThrow(...a),
}));

import { PATCH as patchAccount } from "@/app/api/organizations/[orgId]/billing-account/route";
import { PATCH as patchInvoice } from "@/app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import { PATCH as adminPatchAccount } from "@/app/api/admin/organizations/[orgId]/billing-account/route";

const req = (body: unknown) =>
  new NextRequest("https://x.test/api", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const orgParams = { params: Promise.resolve({ orgId: "org-1" }) };
const invoiceParams = {
  params: Promise.resolve({ orgId: "org-1", invoiceId: "inv-1" }),
};

const ACCOUNT = {
  id: "ba-1",
  ownerOrgId: "org-1",
  fundingSource: "WALLET",
  walletBalancePaise: 0,
  currency: "INR",
  creditLimitPaise: 1_00_000,
  minBalancePaise: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  tx.billingAccount.findFirst.mockResolvedValue(ACCOUNT);
  tx.billingAccount.update.mockResolvedValue({ ownerOrgId: "org-1" });
  tx.ledgerEntry.findMany.mockResolvedValue([]);
  tx.overageEvent.count.mockResolvedValue(0);
  let written = {};
  tx.billingAccount.updateMany.mockImplementation(
    async ({ data }: { data: object }) => {
      written = data;
      return { count: 1 };
    },
  );
  tx.billingAccount.findUniqueOrThrow.mockImplementation(async () => ({
    ...ACCOUNT,
    ...written,
  }));
  tx.organizationInvoice.count.mockResolvedValue(0);
  tx.organizationInvoice.updateMany.mockResolvedValue({ count: 1 });
  tx.organizationInvoice.findUniqueOrThrow.mockResolvedValue({ id: "inv-1" });
  tx.orgAuditLog.create.mockResolvedValue({});
  tx.opsActionLog.create.mockResolvedValue({ id: "row" });
  tx.opsActionProposal.updateMany.mockResolvedValue({ count: 1 });
});

describe("tenant billing-account PATCH", () => {
  it.each([
    ["raise", { creditLimitPaise: 2_00_000 }, "CREDIT_LIMIT_PLATFORM_ONLY"],
    ["remove", { creditLimitPaise: null }, "CREDIT_LIMIT_PLATFORM_ONLY"],
    [
      "switch to INVOICE",
      { fundingSource: "INVOICE" },
      "INVOICE_FUNDING_PLATFORM_ONLY",
    ],
  ])("refuses a %s with 403", async (_label, body, code) => {
    const res = await patchAccount(req(body), orgParams);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe(code);
    expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
  });

  it("lets a tenant lower its credit limit", async () => {
    const res = await patchAccount(
      req({ creditLimitPaise: 50_000 }),
      orgParams,
    );
    expect(res.status).toBe(200);
    expect(tx.billingAccount.updateMany).toHaveBeenCalledWith({
      where: { id: "ba-1", creditLimitPaise: 1_00_000 },
      data: { creditLimitPaise: 50_000 },
    });
  });

  it("accepts a body's INR currency and writes no currency column", async () => {
    const res = await patchAccount(
      req({ currency: "INR", billingEmail: "ap@acme.test" }),
      orgParams,
    );
    expect(res.status).toBe(200);
    expect(tx.billingAccount.updateMany).toHaveBeenCalledWith({
      where: { id: "ba-1" },
      data: { billingEmail: "ap@acme.test" },
    });
  });
});

describe("tenant invoice PATCH", () => {
  it.each([
    ["issue", { status: "ISSUED" }],
    ["void", { status: "VOID" }],
    ["due-date move", { dueDate: "2026-12-31" }],
  ])("refuses an %s with 403", async (_label, body) => {
    const res = await patchInvoice(req(body), invoiceParams);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("INVOICE_CHANGE_PLATFORM_ONLY");
    expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
  });

  it("lets a tenant cancel a draft", async () => {
    tx.organizationInvoice.findFirst.mockResolvedValue({
      id: "inv-1",
      status: "DRAFT",
      invoiceNumber: "ACME-1",
      purchaseOrderId: null,
      totalPaise: 5000,
    });
    const res = await patchInvoice(req({ status: "CANCELLED" }), invoiceParams);
    expect(res.status).toBe(200);
    expect(tx.organizationInvoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { in: ["DRAFT"] } }),
      }),
    );
  });
});

describe("admin billing-account door", () => {
  it("writes the account and an OpsActionLog row in one transaction", async () => {
    const res = await adminPatchAccount(
      req({
        creditLimitPaise: null,
        fundingSource: "INVOICE",
        reason: "signed MSA with net-60",
      }),
      orgParams,
    );
    expect(res.status).toBe(200);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(assertVerifiedDomainOrThrow).toHaveBeenCalledWith(
      tx,
      "org-1",
      "INVOICE_FUNDING",
    );
    expect(tx.billingAccount.updateMany).toHaveBeenCalledWith({
      where: {
        id: "ba-1",
        fundingSource: "WALLET",
        walletBalancePaise: 0,
        creditLimitPaise: 1_00_000,
      },
      data: {
        fundingSource: "INVOICE",
        walletBalancePaise: null,
        creditLimitPaise: null,
      },
    });
    expect(tx.opsActionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          surface: "invoices.manage",
          targetKind: "BillingAccount",
          targetId: "ba-1",
          reason: "signed MSA with net-60",
        }),
      }),
    );
  });
});

describe("admin billing-account door, approving a proposal stored under the old body key", () => {
  const approve = (stored: Record<string, unknown>) =>
    adminPatchAccount.executeApproved({
      proposal: {
        id: "prop-1",
        action: "billing-account.update",
        requestBody: {
          fundingSource: "INVOICE",
          reason: "signed MSA with net-60",
          ...stored,
        },
        routeParams: { orgId: "org-1" },
        proposedById: "admin_1",
        amountPaise: null,
      },
      actor: { userId: "admin_2", role: "ADMIN" },
    });

  it.each([
    ["a limit", { creditLimit: 5_00_000 }, { creditLimitPaise: 5_00_000 }],
    ["unlimited (null)", { creditLimit: null }, { creditLimitPaise: null }],
    ["no limit key", {}, {}],
  ])("%s carries over to creditLimitPaise", async (_label, stored, limit) => {
    await approve(stored);
    expect(tx.billingAccount.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { fundingSource: "INVOICE", walletBalancePaise: null, ...limit },
      }),
    );
  });
});

it.each([
  [
    "admin",
    () =>
      adminPatchAccount(
        req({
          creditLimit: 5_00_000,
          fundingSource: "INVOICE",
          reason: "signed MSA with net-60",
        }),
        orgParams,
      ),
  ],
  [
    "tenant",
    () =>
      patchAccount(
        req({ creditLimit: 50_000, billingEmail: "ap@acme.test" }),
        orgParams,
      ),
  ],
])(
  "%s live request naming the old creditLimit key is refused",
  async (_door, call) => {
    const res = await call();
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/creditLimitPaise/);
    expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
  },
);

it.each([
  ["tenant", () => patchAccount(req({ creditLimitPaise: 50_000 }), orgParams)],
  [
    "admin",
    () =>
      adminPatchAccount(
        req({ fundingSource: "INVOICE", reason: "signed MSA with net-60" }),
        orgParams,
      ),
  ],
])(
  "%s write refuses 409 when the account changed after it was read",
  async (_door, call) => {
    tx.billingAccount.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("BILLING_ACCOUNT_CONFLICT");
    expect(tx.orgAuditLog.create).not.toHaveBeenCalled();
  },
);

describe.each([
  [
    "admin",
    () =>
      adminPatchAccount(
        req({ fundingSource: "INVOICE", reason: "signed MSA with net-60" }),
        orgParams,
      ),
  ],
  ["tenant", () => patchAccount(req({ fundingSource: "PERSONAL" }), orgParams)],
])("%s switch off an emptied WALLET", (_door, call) => {
  it("refuses while a wallet shortfall receivable is open", async () => {
    tx.ledgerEntry.findMany.mockResolvedValue([
      { direction: "DEBIT", amountPaise: 2_000 },
    ]);
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("WALLET_SHORTFALL_OPEN");
    expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
  });

  it("refuses while a member overage on a wallet-funded booking is unpaid", async () => {
    tx.overageEvent.count.mockResolvedValue(1);
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("WALLET_OVERAGE_UNSETTLED");
    expect(tx.overageEvent.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        overageBehavior: "CHARGE_MEMBER",
        chargeStatus: { in: ["PENDING", "FAILED"] },
      }),
    });
    expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
  });
});
