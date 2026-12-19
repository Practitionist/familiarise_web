/**
 * @jest-environment node
 */

/**
 * A publicly CDN-cached list must name every query key it reads in
 * `Netlify-Vary`, or Netlify serves one consultant's reviews for another.
 */

jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: jest.fn(),
}));
const mockSession = jest.fn(async (): Promise<unknown> => null);
jest.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: () => mockSession(),
  getOptionalSession: () => mockSession(),
}));
jest.mock("../../lib/novu", () => ({
  __esModule: true,
  attemptTrigger: jest.fn(),
  notifyNewReview: jest.fn(),
}));
jest.mock("../../lib/email", () => ({
  __esModule: true,
  EMAIL_BUDGET_MS: {},
  sendNewReviewEmail: jest.fn(),
}));
jest.mock("../../lib/data/public-cache", () => ({
  __esModule: true,
  purgeReviewSurfaces: jest.fn(),
}));
const mockFindMany = jest.fn(async (_args: { where?: unknown }) => []);
const mockPlan = jest.fn(async (_args: unknown): Promise<unknown> => null);
const mockMembership = jest.fn(
  async (_args: unknown): Promise<unknown> => null,
);
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertReview: {
      findMany: (args: { where?: unknown }) => mockFindMany(args),
    },
    webinarPlan: { findFirst: (args: unknown) => mockPlan(args) },
    classPlan: { findFirst: (args: unknown) => mockPlan(args) },
    orgMembership: { findFirst: (args: unknown) => mockMembership(args) },
  },
}));

import { NextRequest } from "next/server";
import { publicCacheHeaders } from "../../lib/api/cdn-cache";
import { GET } from "../../app/api/user/reviews/route";

describe("publicCacheHeaders", () => {
  it("names every query key and omits the vary header when none are read", () => {
    expect(
      publicCacheHeaders({
        sMaxAge: 60,
        staleWhileRevalidate: 300,
        varyQuery: ["page", "search"],
      }),
    ).toEqual({
      "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
      "Netlify-Vary": "query=page|search",
    });
    expect(
      publicCacheHeaders({ sMaxAge: 60, staleWhileRevalidate: 300 }),
    ).not.toHaveProperty("Netlify-Vary");
  });
});

describe("GET /api/user/reviews", () => {
  it("keys the CDN cache on every query key it reads", async () => {
    const res = await GET(
      new NextRequest(
        "http://localhost/api/user/reviews?consultantId=0190a000-0000-7000-8000-000000000001",
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(
      "public, s-maxage=120, stale-while-revalidate=300",
    );
    expect(res.headers.get("netlify-vary")).toBe(
      "query=rating|consultantId|webinarPlanId|classPlanId|search|cursor",
    );
  });

  it("refuses an unbounded filter value instead of caching it", async () => {
    const res = await GET(
      new NextRequest(
        `http://localhost/api/user/reviews?consultantId=${"x".repeat(65)}`,
      ),
    );
    expect(res.status).toBe(400);
  });
});

describe("GET /api/user/reviews with a malformed expert id", () => {
  it("answers 400 without reading", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/user/reviews?consultantId=abc"),
    );
    expect(res.status).toBe(400);
  });
});

describe("GET /api/user/reviews for a class or webinar page", () => {
  const PLAN = "0190a000-0000-7000-8000-0000000000b1";
  const ORG = "0190a000-0000-7000-8000-0000000000e1";
  const MEMBER = { user: { id: "0190a000-0000-7000-8000-0000000000f1" } };
  /** The gate row the route reads, in the shape of the plan page's own gate input. */
  const planRow = (over: Record<string, unknown> = {}) => ({
    visibility: "PUBLIC",
    organizationId: null,
    archivedAt: null,
    expertProfileId: "0190a000-0000-7000-8000-0000000000a1",
    expertProfile: { verificationStatus: "VERIFIED", deletedAt: null },
    ratedReviewerCount: 5,
    ...over,
  });
  const orgOnly = () =>
    planRow({ visibility: "ORG_ONLY", organizationId: ORG });
  const get = (query: string) =>
    GET(new NextRequest(`http://localhost/api/user/reviews?${query}`));

  beforeEach(() => {
    mockFindMany.mockClear();
    mockPlan.mockReset();
    mockMembership.mockReset();
    mockSession.mockReset();
    mockPlan.mockResolvedValue(null);
    mockMembership.mockResolvedValue(null);
    mockSession.mockResolvedValue(null);
  });

  it.each([
    ["webinarPlanId", { webinar: { webinarPlanId: { in: [PLAN] } } }],
    ["classPlanId", { class: { classPlanId: { in: [PLAN] } } }],
  ])(
    "a public plan by %s: every run's reviews, never stored by a shared cache",
    async (key, run) => {
      mockPlan.mockResolvedValue(planRow());
      const res = await get(`${key}=${PLAN}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("netlify-vary")).toBeNull();
      expect(mockSession).not.toHaveBeenCalled();
      expect(mockFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: expect.arrayContaining([{ appointment: { OR: [run] } }]),
          },
        }),
      );
    },
  );

  it("below 5 counted reviewers leaves anonymous reviews out of the list; from 5 on lists them", async () => {
    mockPlan.mockResolvedValue(planRow({ ratedReviewerCount: 4 }));
    await get(`webinarPlanId=${PLAN}`);
    expect(mockFindMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            expect.objectContaining({ isAnonymous: false }),
          ]),
        },
      }),
    );
    mockPlan.mockResolvedValue(planRow({ ratedReviewerCount: 5 }));
    await get(`webinarPlanId=${PLAN}`);
    const last = mockFindMany.mock.lastCall;
    if (!last) throw new Error("the list was never read");
    expect(JSON.stringify(last[0].where)).not.toContain("isAnonymous");
  });

  it("an organisation-only plan's member reads its reviews, never from a shared cache", async () => {
    mockPlan.mockResolvedValue(orgOnly());
    mockSession.mockResolvedValue(MEMBER);
    mockMembership.mockResolvedValue({ id: "m1" });
    const res = await get(`classPlanId=${PLAN}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("netlify-vary")).toBeNull();
    expect(mockFindMany).toHaveBeenCalled();
  });

  it.each([
    ["signed out", null, null],
    ["signed in, not a member", MEMBER, null],
  ])(
    "an organisation-only plan answers a viewer %s exactly as an unknown plan id does",
    async (_who, session, membership) => {
      mockPlan.mockResolvedValue(orgOnly());
      mockSession.mockResolvedValue(session);
      mockMembership.mockResolvedValue(membership);
      const hidden = await get(`classPlanId=${PLAN}`);
      mockPlan.mockResolvedValue(null);
      const unknown = await get(`classPlanId=${PLAN}`);
      for (const res of [hidden, unknown]) {
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("private, no-store");
      }
      expect(await hidden.json()).toEqual(await unknown.json());
      expect(mockFindMany).not.toHaveBeenCalled();
    },
  );

  it("answers 400 to a malformed plan id, or to two plan ids, without reading", async () => {
    for (const query of [
      "classPlanId=abc",
      `classPlanId=${PLAN}&webinarPlanId=${PLAN}`,
    ]) {
      expect((await get(query)).status).toBe(400);
    }
    expect(mockPlan).not.toHaveBeenCalled();
    expect(mockFindMany).not.toHaveBeenCalled();
  });
});
