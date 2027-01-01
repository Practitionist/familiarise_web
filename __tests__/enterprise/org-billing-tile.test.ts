/**
 * @vitest-environment node
 */

/**
 * The org billing tile reports what the org's own money spent this month: a member's card
 * payment tagged to the org is not counted, and SUCCEEDED refunds are netted out.
 */

import { expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return { error: null, member: { role: "OWNER" } };
  }),
}));
vi.mock("../../lib/payments/wallet-freeze", () => ({
  isWalletFrozen: vi.fn(async () => false),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    billingAccount: { findFirst: vi.fn(async () => null) },
    paymentLeg: { aggregate: vi.fn() },
    payment: { aggregate: vi.fn(), findFirst: vi.fn(async () => null) },
    refund: { aggregate: vi.fn() },
    creditNote: { findMany: vi.fn(async () => []) },
    // No dispute holds or has taken back the organisation's money.
    dispute: { findMany: vi.fn(async () => []) },
    organizationInvoice: {
      findMany: vi.fn(async () => []),
      aggregate: vi.fn(async function () {
        return {
          _sum: { totalPaise: null },
          _count: { _all: 0 },
        };
      }),
      findFirst: vi.fn(async () => null),
    },
    organization: {
      findUnique: vi.fn(async function () {
        return { paymentTermsDays: 30, paymentDisputes: [], invoices: [] };
      }),
    },
  },
}));

import { NextRequest } from "next/server";
import { GET } from "../../app/api/organizations/[orgId]/billing/route";
import prisma from "@/lib/prisma";

it("counts only org-rail payments and reports them net of refunds", async () => {
  (prisma.payment.aggregate as Mock).mockResolvedValue({
    _sum: { amountPaise: 100_000 },
    _count: { _all: 2 },
  });
  (prisma.refund.aggregate as Mock).mockResolvedValue({
    _sum: { amountPaise: 40_000 },
  });

  const res = await GET(
    new NextRequest("https://x.test/api/organizations/org-1/billing"),
    {
      params: Promise.resolve({ orgId: "org-1" }),
    },
  );
  const body = await res.json();

  expect(body.monthToDate).toEqual({
    net: 60_000,
    paymentCount: 2,
    currency: "INR",
  });
  const paymentWhere = (prisma.payment.aggregate as Mock).mock.calls[0][0]
    .where;
  expect(paymentWhere).toMatchObject({
    organizationId: "org-1",
    legs: {
      some: { source: { in: ["WALLET", "INVOICE_ACCRUAL", "LICENSE"] } },
    },
    paymentStatus: "SUCCEEDED",
  });
  expect((prisma.refund.aggregate as Mock).mock.calls[0][0].where).toEqual({
    status: "SUCCEEDED",
    payment: paymentWhere,
  });
});

it("reports pendingCharges net of refund reversal legs, the figure the credit-limit exposure reads", async () => {
  (prisma.billingAccount.findFirst as Mock).mockResolvedValueOnce({
    id: "ba-1",
    fundingSource: "INVOICE",
    creditLimitPaise: null,
  });
  (prisma.payment.aggregate as Mock).mockResolvedValue({
    _sum: { amountPaise: 0 },
    _count: { _all: 3 },
  });
  (prisma.refund.aggregate as Mock).mockResolvedValue({
    _sum: { amountPaise: 0 },
  });
  (prisma.paymentLeg.aggregate as Mock).mockResolvedValue({
    _sum: { amountPaise: 70_000 },
  });

  const res = await GET(
    new NextRequest("https://x.test/api/organizations/org-1/billing"),
    { params: Promise.resolve({ orgId: "org-1" }) },
  );
  const body = await res.json();

  expect(body.pendingCharges).toEqual({
    amount: 70_000,
    paymentCount: 3,
    currency: "INR",
  });
  const where = (prisma.paymentLeg.aggregate as Mock).mock.calls[0][0].where;
  expect(where.source.in).toEqual(
    expect.arrayContaining([
      "INVOICE_ACCRUAL_REVERSAL",
      "OVERAGE_INVOICE_ACCRUAL_REVERSAL",
    ]),
  );
});

it.each([null, 0])(
  "reports zero pendingCharges when the net accrual sums to %j",
  async (amountPaise) => {
    (prisma.billingAccount.findFirst as Mock).mockResolvedValueOnce({
      id: "ba-1",
      fundingSource: "INVOICE",
      creditLimitPaise: null,
    });
    (prisma.payment.aggregate as Mock).mockResolvedValue({
      _sum: { amountPaise: 0 },
      _count: { _all: 0 },
    });
    (prisma.refund.aggregate as Mock).mockResolvedValue({
      _sum: { amountPaise: 0 },
    });
    (prisma.paymentLeg.aggregate as Mock).mockResolvedValueOnce({
      _sum: { amountPaise },
    });

    const res = await GET(
      new NextRequest("https://x.test/api/organizations/org-1/billing"),
      { params: Promise.resolve({ orgId: "org-1" }) },
    );

    expect((await res.json()).pendingCharges).toEqual({
      amount: 0,
      paymentCount: 0,
      currency: "INR",
    });
  },
);

it("starts month-to-date at 00:00 IST on the 1st, in that day's first 5.5 hours", async () => {
  // 01:30 IST on 1 December is still 30 November in UTC.
  vi.useFakeTimers({ now: new Date("2026-11-30T20:00:00.000Z") });
  try {
    (prisma.payment.aggregate as Mock).mockClear().mockResolvedValue({
      _sum: { amountPaise: 0 },
      _count: { _all: 0 },
    });
    (prisma.refund.aggregate as Mock).mockResolvedValue({
      _sum: { amountPaise: 0 },
    });
    await GET(
      new NextRequest("https://x.test/api/organizations/org-1/billing"),
      {
        params: Promise.resolve({ orgId: "org-1" }),
      },
    );
    expect(
      (prisma.payment.aggregate as Mock).mock.calls[0][0].where.createdAt,
    ).toEqual({ gte: new Date("2026-11-30T18:30:00.000Z") });
  } finally {
    vi.useRealTimers();
  }
});

it("says what is missing from the registered address, and nothing once it is whole", async () => {
  (prisma.payment.aggregate as Mock).mockResolvedValue({
    _sum: { amountPaise: 0 },
    _count: { _all: 0 },
  });
  (prisma.refund.aggregate as Mock).mockResolvedValue({
    _sum: { amountPaise: 0 },
  });
  const problemFor = async (taxInfo: Record<string, string | null> | null) => {
    (prisma.organization.findUnique as Mock).mockResolvedValueOnce({
      paymentTermsDays: 30,
      dataResidencyRegion: "IN",
      name: "Acme",
      taxInfo,
    });
    const res = await GET(
      new NextRequest("https://x.test/api/organizations/org-1/billing"),
      { params: Promise.resolve({ orgId: "org-1" }) },
    );
    return (await res.json()).invoiceAddressProblem;
  };
  const address = {
    legalName: null,
    gstin: null,
    gstStateCode: "29",
    registeredAddressLine1: "Plot 4, Sarjapur Road",
    registeredAddressLine2: null,
    registeredCity: "Bengaluru",
    registeredRegion: null,
    registeredPostalCode: "560035",
    registeredCountryCode: "IN",
  };

  expect(await problemFor(null)).toMatch(/registered address/);
  expect(await problemFor({ ...address, registeredCountryCode: "GB" })).toMatch(
    /does not match how this organisation is billed/,
  );
  expect(await problemFor(address)).toBeNull();
});
