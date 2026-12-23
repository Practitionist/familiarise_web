/**
 * @vitest-environment node
 */

/**
 * The 1:1 plan routes (consultations and mentorship) read their list query,
 * answer their list and open a create through one body: bounded paging, the
 * public-or-owner visibility, the cache headers, and the 401/400/403 before
 * any plan is written.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockFindProfile = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findFirst: (...a: unknown[]) => mockFindProfile(...a) },
  },
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import {
  oneOnOnePlanListResponse,
  openOneOnOnePlanCreate,
  readOneOnOnePlanList,
} from "@/lib/api/plans/one-on-one-plan-request";

beforeEach(() => vi.clearAllMocks());

describe("readOneOnOnePlanList", () => {
  const read = (query: string) =>
    readOneOnOnePlanList(new URLSearchParams(query));

  it("pages from 1 with a default of 10 and caps the page size at 50", async () => {
    expect(await read("")).toMatchObject({ page: 1, limit: 10, skip: 0 });
    expect(await read("page=3&limit=500")).toMatchObject({
      page: 3,
      limit: 50,
      skip: 100,
    });
    expect(await read("page=-4&limit=nope")).toMatchObject({
      page: 1,
      limit: 10,
    });
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  const DISCOVERABLE = {
    visibility: { in: ["PUBLIC", "ORG_AND_PUBLIC"] },
    archivedAt: null,
    status: "PUBLISHED",
    expertProfile: { verificationStatus: "VERIFIED", deletedAt: null },
  };

  it("filters as the public marketplace without a consultantId, and never reads the session", async () => {
    const out = await read("");
    expect(out.where).toEqual(DISCOVERABLE);
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("filters for the owner's planner when the viewer owns the consultantId: drafts and archived rows stay in", async () => {
    mockGetSession.mockResolvedValue({ user: { expertProfileId: "cp-1" } });
    const out = await read("consultantId=cp-1");
    expect(out.where).toEqual({
      expertProfileId: "cp-1",
      visibility: { in: ["PUBLIC", "ORG_AND_PUBLIC"] },
    });
  });

  it("gives a viewer who does not own the consultantId the discovery filter of that consultant", async () => {
    mockGetSession.mockResolvedValue({ user: { expertProfileId: "cp-2" } });
    const out = await read("consultantId=cp-1");
    expect(out.where).toEqual({ expertProfileId: "cp-1", ...DISCOVERABLE });
  });

  it("degrades to the public list when the session read fails", async () => {
    mockGetSession.mockRejectedValue(new Error("session store down"));
    const out = await read("consultantId=cp-1");
    expect(out.where).toEqual({ expertProfileId: "cp-1", ...DISCOVERABLE });
  });
});

describe("oneOnOnePlanListResponse", () => {
  it("answers the page with its totals and the marketplace cache headers", async () => {
    const res = oneOnOnePlanListResponse(
      [{ id: "p1" }],
      { consultantId: null, page: 2, limit: 10 },
      25,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: [{ id: "p1" }],
      meta: { total: 25, page: 2, limit: 10, totalPages: 3 },
    });
    expect(res.headers.get("cache-control")).toBeTruthy();
  });
});

describe("openOneOnOnePlanCreate", () => {
  const request = (body: unknown) =>
    new NextRequest("http://localhost/api/plans/consultations", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const refusal = async (
    out: Awaited<ReturnType<typeof openOneOnOnePlanCreate>>,
  ) => {
    if (out.ok) throw new Error("expected a refusal");
    return { status: out.response.status, json: await out.response.json() };
  };

  it("answers 401 when nobody is signed in, before reading the body", async () => {
    mockGetSession.mockResolvedValue(null);
    expect(await refusal(await openOneOnOnePlanCreate(request({})))).toEqual({
      status: 401,
      json: { error: "Authentication required" },
    });
  });

  it("answers 400 for a body that is not JSON and for one with no profile id", async () => {
    mockGetSession.mockResolvedValue({ user: { id: "u1" } });

    const malformed = await refusal(await openOneOnOnePlanCreate(request("{")));
    const missing = await refusal(await openOneOnOnePlanCreate(request({})));

    expect(malformed.status).toBe(400);
    expect(malformed.json.code).toBe("MALFORMED_JSON");
    expect(missing).toEqual({
      status: 400,
      json: { error: "Consultant profile ID is required" },
    });
    expect(mockFindProfile).not.toHaveBeenCalled();
  });

  it("answers 403 for a profile the caller does not own", async () => {
    mockGetSession.mockResolvedValue({ user: { id: "u1" } });
    mockFindProfile.mockResolvedValue(null);

    const out = await refusal(
      await openOneOnOnePlanCreate(request({ expertProfileId: "cp-9" })),
    );

    expect(out.status).toBe(403);
    expect(mockFindProfile).toHaveBeenCalledWith({
      where: { id: "cp-9", userId: "u1" },
    });
  });

  it("hands back the profile id and the rest of the body for the owner", async () => {
    mockGetSession.mockResolvedValue({ user: { id: "u1" } });
    mockFindProfile.mockResolvedValue({ id: "cp-1" });

    const out = await openOneOnOnePlanCreate(
      request({ expertProfileId: "cp-1", title: "Plan" }),
    );

    expect(out).toEqual({
      ok: true,
      expertProfileId: "cp-1",
      planData: { title: "Plan" },
    });
  });
});
