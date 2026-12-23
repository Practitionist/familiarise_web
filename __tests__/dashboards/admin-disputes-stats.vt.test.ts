/**
 * @vitest-environment node
 */

/**
 * The Disputes list's counts are computed by the server over the whole table,
 * never over the current page: the list total, capped for a fragment search,
 * and the one summary line above the table.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "../../app/api/admin/disputes/route";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import prisma from "@/lib/prisma";
import { RESPONSE_DUE_DISPUTE_STATUSES } from "@/lib/backoffice/queue-predicates";

vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    dispute: {
      findMany: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
    },
  },
}));

const mockedAuth = requireBackofficeSurface as Mock;
const mockedFindMany = prisma.dispute.findMany as Mock;
const mockedCount = prisma.dispute.count as Mock;
const mockedGroupBy = prisma.dispute.groupBy as unknown as Mock;

function req(url: string) {
  return new NextRequest(url);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedAuth.mockResolvedValue({
    session: { user: { id: "staff-1", role: "STAFF" } },
  });
  mockedFindMany.mockResolvedValue([]);
  mockedGroupBy.mockResolvedValue([]);
});

describe("GET /api/admin/disputes — a fragment search", () => {
  it("caps the list count and the waiting-first split count, and leaves the summary count exact", async () => {
    mockedCount.mockResolvedValue(0);
    await GET(req("http://localhost/api/admin/disputes?search=Abc1"));
    const counts = mockedCount.mock.calls.map(([args]) => args);
    const searched = counts.filter((args) =>
      JSON.stringify(args).includes("Abc1"),
    );
    // The list total and the split that orders open disputes first.
    expect(searched).toHaveLength(2);
    for (const args of searched) expect(args.take).toBe(500);
    const stats = counts.filter(
      (args) => !JSON.stringify(args).includes("Abc1"),
    );
    for (const args of stats) expect(args).not.toHaveProperty("take");
  });

  it("counts a complete dispute id exactly, with no cap", async () => {
    mockedCount.mockResolvedValue(0);
    await GET(req("http://localhost/api/admin/disputes?search=disp_9"));
    for (const [args] of mockedCount.mock.calls) {
      expect(args).not.toHaveProperty("take");
    }
  });
});

describe("GET /api/admin/disputes — the summary line", () => {
  it("counts disputes waiting on a response that is overdue or due within seven days, whatever the list is filtered to", async () => {
    const before = Date.now();
    mockedCount.mockImplementation(async ({ where }) => (where?.dueAt ? 3 : 2));

    const res = await GET(
      req("http://localhost/api/admin/disputes?search=acme&state=won"),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dueThisWeek).toBe(3);
    expect(body.total).toBe(2);

    const due = mockedCount.mock.calls
      .map(([args]) => args)
      .filter((args) => args.where?.dueAt);
    expect(due).toHaveLength(1);
    // The same statuses the open view's deadline order reads, with no search or state.
    expect(due[0].where.status).toEqual({ in: RESPONSE_DUE_DISPUTE_STATUSES });
    expect(Object.keys(due[0].where)).toEqual(["status", "dueAt"]);
    const week = 7 * 24 * 60 * 60 * 1000;
    expect(due[0].where.dueAt.lte.getTime()).toBeGreaterThanOrEqual(
      before + week,
    );
    expect(due[0].where.dueAt.lte.getTime()).toBeLessThanOrEqual(
      Date.now() + week,
    );
  });

  it("sends no tiles and no alert counts", async () => {
    mockedCount.mockResolvedValue(0);
    const body = await (
      await GET(req("http://localhost/api/admin/disputes"))
    ).json();
    expect(body).not.toHaveProperty("stats");
    expect(body).not.toHaveProperty("urgentDisputes");
    expect(body).not.toHaveProperty("urgentEvidence");
    expect(mockedGroupBy).not.toHaveBeenCalled();
  });

  it("403s when the caller isn't privileged", async () => {
    mockedAuth.mockResolvedValue({
      error: new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
      }),
    });
    const res = await GET(req("http://localhost/api/admin/disputes"));
    expect(res.status).toBe(403);
    expect(mockedFindMany).not.toHaveBeenCalled();
    expect(mockedGroupBy).not.toHaveBeenCalled();
  });
});
