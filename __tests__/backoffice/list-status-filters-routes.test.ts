/**
 * @vitest-environment node
 */

/**
 * The admin list reads behind two status filters: erasure requests by one
 * status, and announcements by state. Each passes the filter to the page read
 * and to the count behind it, and refuses a value it does not know.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockErasureFind = vi.hoisted(() => vi.fn());
const mockErasureCount = vi.hoisted(() => vi.fn());
const mockAnnouncementFind = vi.hoisted(() => vi.fn());
const mockAnnouncementCount = vi.hoisted(() => vi.fn());
const mockAnnouncementUnique = vi.hoisted(() => vi.fn());
const mockAnnouncementUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => {
  const announcement = {
    findMany: (...args: unknown[]) => mockAnnouncementFind(...args),
    count: (...args: unknown[]) => mockAnnouncementCount(...args),
    findUnique: (...args: unknown[]) => mockAnnouncementUnique(...args),
    update: (...args: unknown[]) => mockAnnouncementUpdate(...args),
  };
  const opsActionLog = { create: async () => ({ id: "log-1" }) };
  return {
    __esModule: true,
    default: {
      erasureRequest: {
        findMany: (...args: unknown[]) => mockErasureFind(...args),
        count: (...args: unknown[]) => mockErasureCount(...args),
      },
      announcement,
      $transaction: (run: (tx: unknown) => unknown) =>
        run({ announcement, opsActionLog }),
    },
  };
});
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "admin-1", role: "ADMIN" } }),
}));
vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { GET as erasureList } from "@/app/api/admin/erasure-requests/route";
import { PATCH as announcementPatch } from "@/app/api/announcements/[id]/route";
import { GET as announcementList } from "@/app/api/announcements/manage/route";
import { announcementStateWhere } from "@/lib/announcements/announcement-state";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";

const get = (path: string) => new NextRequest(`http://localhost${path}`);

beforeEach(() => {
  vi.clearAllMocks();
  mockErasureFind.mockResolvedValue([]);
  mockErasureCount.mockResolvedValue(0);
  mockAnnouncementFind.mockResolvedValue([]);
  mockAnnouncementCount.mockResolvedValue(0);
});

describe("GET /api/admin/erasure-requests", () => {
  const whereOf = () => mockErasureFind.mock.calls[0]?.[0].where;

  it("narrows to one status, for the page and for its count", async () => {
    const res = await erasureList(
      get("/api/admin/erasure-requests?status=COMPLETED"),
    );

    expect(res.status).toBe(200);
    expect(whereOf()).toEqual({ status: "COMPLETED" });
    expect(mockErasureCount).toHaveBeenCalledWith({
      where: { status: "COMPLETED" },
    });
  });

  it("keeps the open queue the badge counts, and lists everything with no filter", async () => {
    await erasureList(get("/api/admin/erasure-requests?open=1"));
    expect(whereOf()).toEqual(OPEN_ERASURE_WHERE);

    mockErasureFind.mockClear();
    await erasureList(get("/api/admin/erasure-requests"));
    expect(whereOf()).toBeUndefined();
  });

  it("refuses a status it does not know without reading", async () => {
    const res = await erasureList(
      get("/api/admin/erasure-requests?status=SHREDDED"),
    );

    expect(res.status).toBe(400);
    expect(mockErasureFind).not.toHaveBeenCalled();
  });
});

describe("GET /api/announcements/manage", () => {
  it.each(["live", "scheduled", "draft", "ended"] as const)(
    "lists only %s announcements, counted with the same filter",
    async (state) => {
      const res = await announcementList(
        get(`/api/announcements/manage?state=${state}`),
      );

      expect(res.status).toBe(200);
      const { where } = mockAnnouncementFind.mock.calls[0][0];
      // The same shape as the shared filter; only the instant differs.
      expect(Object.keys(where)).toEqual(
        Object.keys(announcementStateWhere(state, new Date())),
      );
      expect(mockAnnouncementCount).toHaveBeenCalledWith({ where });
    },
  );

  it("lists every announcement without a state", async () => {
    await announcementList(get("/api/announcements/manage"));

    expect(mockAnnouncementFind.mock.calls[0][0]).not.toHaveProperty("where");
    expect(mockAnnouncementCount).toHaveBeenCalledWith();
  });

  it("refuses a state it does not know without reading", async () => {
    const res = await announcementList(
      get("/api/announcements/manage?state=archived"),
    );

    expect(res.status).toBe(400);
    expect(mockAnnouncementFind).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/announcements/[id]", () => {
  const params = {
    params: Promise.resolve({ id: "0193a8b2-0000-7000-8000-0000000000a1" }),
  };
  const patch = (body: unknown) =>
    announcementPatch(
      new NextRequest(
        "http://localhost/api/announcements/0193a8b2-0000-7000-8000-0000000000a1",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      ),
      params,
    );

  beforeEach(() => {
    mockAnnouncementUnique.mockResolvedValue({
      id: "0193a8b2-0000-7000-8000-0000000000a1",
      isActive: true,
      startDate: new Date("2030-01-10T04:30:00.000Z"),
      endDate: new Date("2030-01-12T13:00:00.000Z"),
    });
    mockAnnouncementUpdate.mockImplementation(
      async (args: { data: unknown }) => args.data,
    );
  });

  it("refuses an end moved to before the stored start, without writing", async () => {
    const res = await patch({ endDate: "2030-01-09T00:00:00.000Z" });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "The end time must be after the start time.",
    });
    expect(mockAnnouncementUpdate).not.toHaveBeenCalled();
  });

  it("refuses a start moved to after the stored end, without writing", async () => {
    const res = await patch({ startDate: "2030-01-13T00:00:00.000Z" });

    expect(res.status).toBe(400);
    expect(mockAnnouncementUpdate).not.toHaveBeenCalled();
  });

  it("takes an end after the stored start, and a cleared end", async () => {
    expect((await patch({ endDate: "2030-01-11T00:00:00.000Z" })).status).toBe(
      200,
    );
    expect((await patch({ endDate: null })).status).toBe(200);
    expect(mockAnnouncementUpdate).toHaveBeenCalledTimes(2);
  });

  it("does not judge the stored dates when the edit leaves them alone", async () => {
    // A row stored the wrong way round can still be deactivated.
    mockAnnouncementUnique.mockResolvedValue({
      id: "0193a8b2-0000-7000-8000-0000000000a1",
      startDate: new Date("2030-01-12T00:00:00.000Z"),
      endDate: new Date("2030-01-10T00:00:00.000Z"),
    });

    const res = await patch({ isActive: false });

    expect(res.status).toBe(200);
    expect(mockAnnouncementUpdate).toHaveBeenCalledWith({
      where: { id: "0193a8b2-0000-7000-8000-0000000000a1" },
      data: { isActive: false },
    });
  });
});
