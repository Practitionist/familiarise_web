/**
 * @vitest-environment node
 */

/**
 * The org Billing routes return billing accounts, purchase orders, invoices,
 * payouts and payments read whole, and none of those rows stores a currency.
 * Each route still names INR on every one. Stored rows go through each route's
 * real query (projected onto a mocked Prisma).
 */

import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;
const mockAt = vi.hoisted(() => new Date("2026-10-01T10:00:00Z"));
const mockBa = vi.hoisted(() => ({
  id: "ba-1",
  ownerOrgId: "org-1",
  fundingSource: "INVOICE",
  walletBalancePaise: 0,
  minBalancePaise: 0,
  creditLimitPaise: 500_000,
  subscription: null,
  invoices: [],
  contracts: [],
  walletTopUps: [],
}));
const mockPo = vi.hoisted(() => ({
  id: "po-1",
  organizationId: "org-1",
  poNumber: "PO-1",
  status: "ACTIVE",
  totalAmountPaise: 900_000,
  remainingAmountPaise: 400_000,
  createdAt: mockAt,
  contracts: [],
  invoices: [],
}));
const mockPayment = vi.hoisted(() => ({
  id: "pay-1",
  amountPaise: 50_000,
  createdAt: mockAt,
}));
const mockOrgEarning = vi.hoisted(() => ({
  id: "oe-1",
  organizationId: "org-1",
  paymentId: "pay-1",
  grossAmountPaise: 50_000,
  orgSharePaise: 10_000,
  platformFeePaise: 5_000,
  expertSharePaise: 35_000,
  refundedAmountPaise: 0,
  status: "READY",
  createdAt: mockAt,
  payment: {
    ...mockPayment,
    originalAmountPaise: 50_000,
    paymentStatus: "SUCCEEDED",
    appointmentId: null,
  },
  orgPayout: null,
}));
const mockRows: Record<string, Row> = vi.hoisted(() => ({
  organization: {
    id: "org-1",
    name: "Acme",
    slug: "acme",
    brandingProfile: null,
    billingAccount: mockBa,
  },
  billingAccount: mockBa,
  purchaseOrder: mockPo,
  contract: {
    id: "ct-1",
    organizationId: "org-1",
    status: "ACTIVE",
    supersededByContractId: null,
    supersededAt: null,
    supersessionReason: null,
    billingAccount: mockBa,
    purchaseOrder: mockPo,
    programs: [],
    subscription: null,
  },
  organizationPayout: {
    id: "op-1",
    organizationId: "org-1",
    amountPaise: 30_000,
    netPayoutPaise: 30_000,
    status: "COMPLETED",
    createdAt: mockAt,
    earnings: [mockOrgEarning],
  },
  organizationEarnings: mockOrgEarning,
  organizationInvoice: {
    id: "inv-1",
    organizationId: "org-1",
    invoiceNumber: "INV-1",
    status: "ISSUED",
    totalPaise: 50_000,
    purchaseOrder: mockPo,
    contract: { id: "ct-1", status: "ACTIVE" },
    billedPayments: [mockPayment],
    payment: mockPayment,
    lineItems: [],
    creditNotes: [],
  },
}));
const mockOps: Record<string, (model: string, args: Row) => unknown> =
  await vi.hoisted(async () => {
    const { projectRow } = await import("../fixtures/prisma-projection");
    return {
      findMany: (model, args) =>
        mockRows[model] ? [projectRow(mockRows[model], args)] : [],
      findFirst: (model, args) =>
        mockRows[model] ? projectRow(mockRows[model], args) : null,
      count: (model) => (mockRows[model] ? 1 : 0),
      aggregate: () => ({ _sum: {} }),
      groupBy: () => [],
    };
  });
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_, model: string) =>
        model === "$transaction"
          ? (ops: Promise<unknown>[]) => Promise.all(ops)
          : new Proxy(
              {},
              {
                get:
                  (__, op: string) =>
                  async (args: Row = {}) =>
                    (
                      mockOps[op] ??
                      mockOps[op.replace(/Unique|OrThrow/g, "")] ??
                      mockOps.findFirst
                    )(model, args),
              },
            ),
    },
  ),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      session: { user: { id: "u-1" } },
      member: { id: "m-1", role: "OWNER", status: "ACTIVE" },
      org: { id: "org-1", name: "Acme", canHost: true },
    };
  }),
}));
vi.mock("@/lib/enterprise/config-lock", () => ({
  getContractLockState: vi.fn(async function () {
    return { locked: false };
  }),
}));
vi.mock("@/lib/payments/payouts/clawback-recovery", () => ({
  CLAWBACK_VOID_KEY_PREFIX: "clawback-void:",
  DISPUTE_FEE_KEY_FAMILY: "dispute-fee",
  DISPUTE_FEE_SENT_KEY_PREFIX: "dispute-fee-sent:",
  ORG_CLAWBACK_KEY_PREFIX: "clawback:",
  clawbackRecoveredByPayout: vi.fn(async () => new Map()),
  clawbackRecoveredPaise: vi.fn(async () => 0),
}));
vi.mock("@/lib/payments/billing/invoice-balance", () => ({
  readCreditedSettlements: async () => new Map(),
  readCreditUses: async () => () => ({ taken: [], given: [] }),
  invoiceOutstandingPaise: vi.fn(async () => 0),
  outstandingPaiseByInvoice: vi.fn(async () => new Map()),
}));
vi.mock("@/lib/enterprise/feature-flag", () => ({
  isHostOrgsEnabled: () => true,
}));
vi.mock("@/lib/novu/org-workflows", () => ({}));
vi.mock("@/lib/novu/stage-then-attempt", () => ({}));
vi.mock("@/lib/enterprise/outbound-webhooks/dispatch", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

/** Each `pick`ed money row's currency, read off the JSON as a client reads it. */
const currencies = (body: Row, pick: (b: Row) => unknown[]) =>
  (JSON.parse(JSON.stringify(pick(body))) as { currency?: string }[]).map(
    (r) => r?.currency,
  );

type Case = [string, string, Row, (b: Row) => unknown[], number];
const B = (b: Row) => b as Record<string, Record<string, unknown>>;
it.each<Case>([
  ["billing-account", "billing-account", {}, (b) => [b.billingAccount], 1],
  [
    "purchase-orders",
    "billing-account/purchase-orders",
    {},
    (b) => b.data as unknown[],
    1,
  ],
  [
    "purchase-order detail",
    "billing-account/purchase-orders/[poId]",
    { poId: "po-1" },
    (b) => [b.purchaseOrder],
    1,
  ],
  [
    "contracts",
    "contracts",
    {},
    (b) => (b.data as Row[]).map((c) => c.billingAccount),
    1,
  ],
  [
    "contract detail",
    "contracts/[contractId]",
    { contractId: "ct-1" },
    (b) => [B(b).contract.billingAccount, B(b).contract.purchaseOrder],
    2,
  ],
  ["payouts", "payouts", {}, (b) => b.data as unknown[], 1],
  // Its bookings are the earnings route's, a page at a time.
  [
    "payout detail",
    "payouts/[payoutId]",
    { payoutId: "op-1" },
    (b) => [B(b).payout],
    1,
  ],
  [
    "earnings",
    "earnings",
    {},
    (b) => (b.data as Row[]).flatMap((e) => [e, e.payment]),
    2,
  ],
  ["settings", "settings", {}, (b) => [B(b).profile.billingAccount], 1],
  [
    "invoice detail",
    "billing-account/invoices/[invoiceId]",
    { invoiceId: "inv-1" },
    (b) => [
      B(b).invoice,
      B(b).invoice.purchaseOrder,
      B(b).invoice.payment,
      ...(B(b).invoice.billedPayments as unknown[]),
    ],
    4,
  ],
  ["invoices", "billing-account/invoices", {}, (b) => b.data as unknown[], 1],
])("GET %s names INR on each money row", async (_, path, extra, pick, n) => {
  const { GET } = await import(`@/app/api/organizations/[orgId]/${path}/route`);
  const res = await GET(
    new NextRequest(`http://x/api/organizations/org-1/${path}`),
    {
      params: Promise.resolve({ orgId: "org-1", ...extra }),
    },
  );
  expect(res.status).toBe(200);
  expect(currencies(await res.json(), pick)).toEqual(Array(n).fill("INR"));
});
