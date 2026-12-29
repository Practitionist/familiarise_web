/** @vitest-environment node */
import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({ requireOrgAccess: vi.fn() }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    dispute: { findMany: vi.fn(), count: vi.fn(), aggregate: vi.fn() },
  },
}));

import { NextRequest, NextResponse } from "next/server";
import prisma from "../../lib/prisma";
import { requireOrgAccess } from "../../lib/auth-helpers";
import { GET } from "../../app/api/organizations/[orgId]/disputes/route";

const findMany = vi.mocked(prisma.dispute.findMany, { deep: true });
const count = vi.mocked(prisma.dispute.count, { deep: true });
const aggregate = vi.mocked(prisma.dispute.aggregate, { deep: true });
const access = vi.mocked(requireOrgAccess, { deep: true });
const params = { params: Promise.resolve({ orgId: "org-1" }) };
const get = (query = "") =>
  GET(
    new NextRequest(`https://test/api/organizations/org-1/disputes${query}`),
    params,
  );

beforeEach(() => {
  vi.clearAllMocks();
  (access as Mock).mockResolvedValue({});
  (findMany as Mock).mockResolvedValue([]);
  (count as Mock).mockResolvedValue(0);
  (aggregate as Mock).mockResolvedValue({ _sum: { amountPaise: null } });
});

it("paginates the list and computes totals over all buyer and host disputes", async () => {
  (count as Mock)
    .mockResolvedValueOnce(60)
    .mockResolvedValueOnce(80)
    .mockResolvedValueOnce(50);
  (aggregate as Mock).mockResolvedValue({
    _sum: { amountPaise: BigInt(90_000) },
  });
  const response = await get("?limit=10&offset=25&status=LOST");
  const body = await response.json();
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      skip: 25,
      take: 10,
      where: expect.objectContaining({ status: "LOST" }),
    }),
  );
  expect(count.mock.calls[1][0]).toEqual({
    where: {
      OR: [
        { organizationId: "org-1" },
        {
          payment: {
            OR: [
              { organizationId: "org-1" },
              { hostOrganizationId: "org-1" },
              { organizationEarnings: { some: { organizationId: "org-1" } } },
            ],
          },
        },
      ],
    },
  });
  expect(body.stats).toEqual({
    totalCount: 80,
    openCount: 50,
    lostAmounts: [{ currency: "INR", amountPaise: 90000 }],
  });
  expect(body.pagination).toEqual({
    total: 60,
    limit: 10,
    offset: 25,
    hasMore: true,
  });
});

it("redacts buyer payment and reason for the host and never returns billing account or organization identifiers", async () => {
  (findMany as Mock).mockResolvedValue([
    {
      id: "host",
      reason: "private buyer reason",
      payment: {
        id: "private-payment",
        organizationId: "buyer-org",
        hostOrganizationId: "org-1",
        organizationEarnings: [],
      },
    },
    {
      id: "buyer",
      reason: "buyer reason",
      payment: {
        id: "own-payment",
        organizationId: "org-1",
        hostOrganizationId: "host-org",
        organizationEarnings: [],
      },
    },
  ]);
  const body = await (await get()).json();
  expect(body.data).toEqual([
    {
      id: "host",
      currency: "INR",
      reason: null,
      payment: null,
      invoiceNumber: null,
      walletHeldPaise: 0,
      walletOwedPaise: 0,
      relationship: "HOST",
    },
    {
      id: "buyer",
      currency: "INR",
      reason: "buyer reason",
      payment: { id: "own-payment" },
      invoiceNumber: null,
      walletHeldPaise: 0,
      walletOwedPaise: 0,
      relationship: "BUYER",
    },
  ]);
  expect(JSON.stringify(body)).not.toContain("billingAccountId");
  expect(JSON.stringify(body)).not.toContain("buyer-org");
});

it("rejects invalid page bounds before database reads", async () => {
  expect((await get("?offset=-1")).status).toBe(400);
  expect(findMany).not.toHaveBeenCalled();
});

it("preserves the finance read permission boundary", async () => {
  (access as Mock).mockResolvedValue({
    error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
  });
  expect((await get()).status).toBe(403);
  expect(findMany).not.toHaveBeenCalled();
});
