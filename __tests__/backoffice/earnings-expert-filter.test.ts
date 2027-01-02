/**
 * @vitest-environment node
 */

/**
 * The Earnings and Organisation payouts lists filter by a picked person or
 * organisation and answer with who the filter names, so the page shows a name
 * where an operator used to type an id.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockEarnings = vi.hoisted(() => vi.fn());
const mockEarningCount = vi.hoisted(() => vi.fn());
const mockProfile = vi.hoisted(() => vi.fn());
const mockOrgPayouts = vi.hoisted(() => vi.fn());
const mockOrgPayoutCount = vi.hoisted(() => vi.fn());
const mockOrganization = vi.hoisted(() => vi.fn());

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "ADMIN" } },
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertEarnings: {
      findMany: (...a: unknown[]) => mockEarnings(...a),
      count: (...a: unknown[]) => mockEarningCount(...a),
    },
    expertProfile: { findUnique: (...a: unknown[]) => mockProfile(...a) },
    organizationPayout: {
      findMany: (...a: unknown[]) => mockOrgPayouts(...a),
      count: (...a: unknown[]) => mockOrgPayoutCount(...a),
    },
    organization: { findUnique: (...a: unknown[]) => mockOrganization(...a) },
    user: { findMany: async () => [] },
  },
}));

import { GET as getEarnings } from "../../app/api/admin/earnings/route";
import { GET as getOrgPayouts } from "../../app/api/admin/org-payouts/route";

const PROFILE_ID = "0199a1b2-0000-7000-8000-00000000000a";
const USER_ID = "0199a1b2-0000-7000-8000-00000000000b";
const PAYMENT_ID = "0199a1b2-0000-7000-8000-00000000000c";
const ORG_ID = "0199a1b2-0000-7000-8000-00000000000d";
const NOTHING = { id: { in: [] } };

const earnings = async (query: string) => {
  const res = await getEarnings(
    new NextRequest(`http://test/api/admin/earnings${query}`),
  );
  return { res, body: await res.json() };
};
const earningsWhere = () => mockEarnings.mock.calls.at(-1)?.[0].where;

beforeEach(() => {
  vi.clearAllMocks();
  mockEarnings.mockResolvedValue([]);
  mockEarningCount.mockResolvedValue(0);
  mockProfile.mockResolvedValue({
    userId: USER_ID,
    user: { name: "Ravi Kumar", email: "ravi@example.test" },
  });
  mockOrgPayouts.mockResolvedValue([]);
  mockOrgPayoutCount.mockResolvedValue(0);
  mockOrganization.mockResolvedValue({ id: ORG_ID, name: "Ravi Traders" });
});

describe("GET /api/admin/earnings", () => {
  it("filters by the picked person's user id and names the expert", async () => {
    const { body } = await earnings(`?expertUserId=${USER_ID}&status=HELD`);
    expect(earningsWhere()).toEqual({
      status: "HELD",
      expertProfile: { userId: USER_ID },
    });
    expect(mockEarningCount).toHaveBeenCalledWith({ where: earningsWhere() });
    expect(mockProfile).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: USER_ID } }),
    );
    expect(body.expert).toEqual({
      id: USER_ID,
      name: "Ravi Kumar",
      email: "ravi@example.test",
    });
  });

  it("still filters by an expert profile id, as a link from a payment sends it", async () => {
    const { body } = await earnings(`?expertProfileId=${PROFILE_ID}`);
    expect(earningsWhere()).toEqual({ expertProfileId: PROFILE_ID });
    expect(mockProfile).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PROFILE_ID } }),
    );
    expect(body.expert?.name).toBe("Ravi Kumar");
  });

  it("names no expert without a filter, or for a person who is not an expert", async () => {
    expect((await earnings("")).body.expert).toBeNull();
    expect(mockProfile).not.toHaveBeenCalled();
    mockProfile.mockResolvedValue(null);
    expect((await earnings(`?expertUserId=${USER_ID}`)).body.expert).toBeNull();
  });

  it.each(["?expertProfileId=ravi", "?expertUserId=ravi%20kumar"])(
    "matches nothing for %s, which is not an id, and never compares it to an id column",
    async (query) => {
      const { res, body } = await earnings(query);
      expect(res.status).toBe(200);
      expect(earningsWhere()).toEqual(NOTHING);
      expect(mockProfile).not.toHaveBeenCalled();
      expect(body.expert).toBeNull();
    },
  );

  it("reads the payment search as a gateway id or the payment's own id", async () => {
    await earnings("?paymentId=pay_Q1w2e3r4t5y6u7");
    expect(earningsWhere()).toEqual({
      AND: [{ payment: { gatewayPaymentId: "pay_Q1w2e3r4t5y6u7" } }],
    });
    await earnings("?paymentId=order_Q1w2e3r4t5y6u7");
    expect(earningsWhere()).toEqual({
      AND: [{ payment: { paymentIntent: "order_Q1w2e3r4t5y6u7" } }],
    });
    await earnings(`?paymentId=${PAYMENT_ID}`);
    expect(earningsWhere()).toEqual({ AND: [{ paymentId: PAYMENT_ID }] });
    await earnings("?paymentId=priya");
    expect(earningsWhere()).toEqual({ AND: [NOTHING] });
  });
});

describe("GET /api/admin/org-payouts", () => {
  const orgPayouts = async (query: string) => {
    const res = await getOrgPayouts(
      new NextRequest(`http://test/api/admin/org-payouts${query}`),
    );
    return res.json();
  };
  const where = () => mockOrgPayouts.mock.calls.at(-1)?.[0].where;

  it("filters by the picked organisation and names it", async () => {
    const body = await orgPayouts(`?orgId=${ORG_ID}&status=PENDING`);
    expect(where()).toEqual({
      status: "PENDING",
      organizationId: ORG_ID,
      AND: [{}, {}],
    });
    expect(body.organization).toEqual({ id: ORG_ID, name: "Ravi Traders" });
  });

  it("names no organisation without a filter", async () => {
    const body = await orgPayouts("?status=PENDING");
    expect(where()).toEqual({ status: "PENDING", AND: [{}, {}] });
    expect(body.organization).toBeNull();
    expect(mockOrganization).not.toHaveBeenCalled();
  });

  it("matches nothing for an organisation id that is not an id", async () => {
    const body = await orgPayouts("?orgId=ravi-traders");
    expect(where()).toMatchObject(NOTHING);
    expect(body.organization).toBeNull();
    expect(mockOrganization).not.toHaveBeenCalled();
  });
});
