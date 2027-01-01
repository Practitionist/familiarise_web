/**
 * @vitest-environment node
 */

/**
 * #1915 P3 — PENDING_TRUST earnings promotion is inlined at the two events
 * that establish sponsor trust:
 *   1. Admin organization verification (`POST /api/admin/organizations/[orgId]/verify` with `action: "VERIFY"`)
 *   2. First paid organization invoice (`handleOrgPaymentSuccess` with `notes.type === "invoice_payment"`)
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const orgEarningsUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 2 }),
);
const expertEarningsUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const orgFindUnique = vi.hoisted(() => vi.fn());
const orgFindUniqueOrThrow = vi.hoisted(() => vi.fn());
const orgInvoiceFindUnique = vi.hoisted(() => vi.fn());
const orgInvoiceUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const overageEventUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 0 }),
);
const orgAuditLogCreate = vi.hoisted(() => vi.fn().mockResolvedValue({}));

const tx = vi.hoisted(() => ({
  organization: {
    findUnique: (...a: unknown[]) => orgFindUnique(...a),
    findUniqueOrThrow: (...a: unknown[]) => orgFindUniqueOrThrow(...a),
  },
  organizationInvoice: {
    findUnique: (...a: unknown[]) => orgInvoiceFindUnique(...a),
    findUniqueOrThrow: (...a: unknown[]) => orgInvoiceFindUnique(...a),
    updateMany: (...a: unknown[]) => orgInvoiceUpdateMany(...a),
  },
  webhookEvent: { findMany: vi.fn(async () => []) },
  organizationInvoiceReceipt: {
    findUnique: vi.fn(async () => null),
    create: vi.fn(async function () {
      return { id: "rcpt_1" };
    }),
    groupBy: vi.fn(async () => []),
    aggregate: vi.fn(async function () {
      return { _sum: { amountPaise: BigInt(50_000) } };
    }),
    findMany: vi.fn(async () => [{ amountPaise: 50_000, returnedPaise: 0 }]),
  },
  creditNote: {
    groupBy: vi.fn(async () => []),
    aggregate: vi.fn(async () => ({ _sum: { totalPaise: null } })),
  },
  invoiceCreditUse: {
    findMany: vi.fn(async () => []),
  },
  ledgerTransaction: { findUnique: vi.fn(async () => null) },
  orgMembership: { findMany: vi.fn(async () => []) },
  overageEvent: {
    updateMany: (...a: unknown[]) => overageEventUpdateMany(...a),
  },
  organizationEarnings: {
    updateMany: (...a: unknown[]) => orgEarningsUpdateMany(...a),
  },
  expertEarnings: {
    updateMany: (...a: unknown[]) => expertEarningsUpdateMany(...a),
  },
  platformIncident: { findMany: vi.fn(async () => []) },
  orgAuditLog: {
    create: (...a: unknown[]) => orgAuditLogCreate(...a),
  },
  opsActionLog: {
    create: vi.fn(async function () {
      return { id: "ops_1" };
    }),
  },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    organizationInvoice: {
      findUnique: (...a: unknown[]) => orgInvoiceFindUnique(...a),
    },
    orgAuditLog: {
      create: (...a: unknown[]) => orgAuditLogCreate(...a),
    },
  },
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: {
        user: { id: "admin_1", role: "ADMIN" },
        session: { createdAt: new Date() },
      },
    };
  }),
}));

vi.mock("../../lib/data/public-cache", () => ({
  purgeOrgSurfaces: vi.fn(),
}));

vi.mock("../../lib/enterprise/transitions", () => ({
  IllegalTransitionError: class IllegalTransitionError extends Error {},
  transitionOrganization: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgInvoicePaid: vi.fn().mockResolvedValue([]),
  notifyOrgWalletTopupConfirmed: vi.fn().mockResolvedValue([]),
}));

import { NextRequest } from "next/server";
import { POST as verifyOrg } from "../../app/api/admin/organizations/[orgId]/verify/route";
import { handleOrgPaymentSuccess } from "../../app/api/webhooks/utils";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Inline PENDING_TRUST -> PENDING earnings promotion (#1915 P3)", () => {
  it("promotes PENDING_TRUST earnings when an admin verifies an organization", async () => {
    orgFindUnique.mockResolvedValueOnce({
      id: "org_1",
      status: "PENDING_VERIFICATION",
      slug: "acme",
    });
    orgFindUniqueOrThrow.mockResolvedValueOnce({
      id: "org_1",
      status: "ACTIVE",
      slug: "acme",
    });

    const req = new NextRequest(
      "https://x.test/api/admin/organizations/org_1/verify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "VERIFY", reason: "documents ok" }),
      },
    );

    const res = await verifyOrg(req, {
      params: Promise.resolve({ orgId: "org_1" }),
    });

    expect(res.status).toBe(200);
    // Keyed on the payment's sponsor, never on the earning org.
    expect(orgEarningsUpdateMany).toHaveBeenCalledWith({
      where: {
        payment: { organizationId: "org_1" },
        status: "PENDING_TRUST",
      },
      data: { status: "PENDING" },
    });
    expect(expertEarningsUpdateMany).toHaveBeenCalledWith({
      where: {
        payment: { organizationId: "org_1" },
        status: "PENDING_TRUST",
      },
      data: { status: "PENDING" },
    });
  });

  it("does NOT promote PENDING_TRUST earnings when suspending an active organization", async () => {
    orgFindUnique.mockResolvedValueOnce({
      id: "org_1",
      status: "ACTIVE",
      slug: "acme",
    });
    orgFindUniqueOrThrow.mockResolvedValueOnce({
      id: "org_1",
      status: "SUSPENDED",
      slug: "acme",
    });

    const req = new NextRequest(
      "https://x.test/api/admin/organizations/org_1/verify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "SUSPEND", reason: "fraud review" }),
      },
    );

    const res = await verifyOrg(req, {
      params: Promise.resolve({ orgId: "org_1" }),
    });

    expect(res.status).toBe(200);
    expect(orgEarningsUpdateMany).not.toHaveBeenCalled();
  });

  // An org still awaiting verification can pay (FIN-24); paying releases its trust hold.
  it("promotes PENDING_TRUST earnings when an organization invoice is marked PAID", async () => {
    orgInvoiceFindUnique.mockResolvedValue({
      id: "inv_1",
      invoiceNumber: "INV-001",
      totalPaise: 50_000,
      status: "ISSUED",
      displayCurrency: "INR",
      organizationId: "org_1",
      providerPaymentId: null,
      organization: { name: "Acme", status: "PENDING_VERIFICATION" },
    });
    orgInvoiceUpdateMany.mockResolvedValue({ count: 1 });

    await handleOrgPaymentSuccess(
      {
        type: "invoice_payment",
        invoiceId: "inv_1",
        organizationId: "org_1",
      },
      "pay_rzp_1",
      50_000,
    );

    const expectedWhere = {
      payment: {
        organizationId: "org_1",
        OR: [
          { billableToOrgInvoiceId: "inv_1" },
          { billableToOrgInvoiceId: null },
          { billableToOrgInvoice: { status: "PAID" } },
        ],
      },
      status: "PENDING_TRUST",
    };
    expect(orgEarningsUpdateMany).toHaveBeenCalledWith({
      where: expectedWhere,
      data: { status: "PENDING" },
    });
    expect(expertEarningsUpdateMany).toHaveBeenCalledWith({
      where: expectedWhere,
      data: { status: "PENDING" },
    });
  });
});
