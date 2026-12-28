/**
 * @vitest-environment node
 */

/**
 * Admin announcement writes: links shown to every visitor must be http(s),
 * edits are validated, and the admin list includes inactive rows so they can
 * be re-activated.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockFindMany = vi.hoisted(() => vi.fn());
const mockUpdate = vi.hoisted(() => vi.fn());
const mockGetSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => {
  const announcement = {
    findUnique: (...args: unknown[]) => mockFindUnique(...args),
    findMany: (...args: unknown[]) => mockFindMany(...args),
    count: async () => 1,
    update: (...args: unknown[]) => mockUpdate(...args),
  };
  const opsActionLog = { create: async () => ({ id: "log-1" }) };
  return {
    __esModule: true,
    default: {
      announcement,
      $transaction: (run: (tx: unknown) => unknown) =>
        run({ announcement, opsActionLog }),
    },
  };
});
const mockManageRole = vi.hoisted(() => ({ current: "ADMIN" }));
vi.mock("@/lib/auth-helpers", async () => {
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  const { hasBackofficePermission } = await vi.importActual<
    typeof import("@/lib/auth/backoffice-permissions")
  >("@/lib/auth/backoffice-permissions");
  return {
    requireBackofficeSurface: async (surface: "announcements.manage") =>
      hasBackofficePermission(mockManageRole.current as "ADMIN", surface)
        ? { session: { user: { id: "admin-1", role: mockManageRole.current } } }
        : { error: NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }) },
  };
});
vi.mock("@/lib/auth-server", () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}));
vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { PATCH } from "@/app/api/announcements/[id]/route";
import { GET as listForAdmin } from "@/app/api/announcements/manage/route";
import {
  CreateAnnouncementSchema,
  UpdateAnnouncementSchema,
} from "@/schemas/announcements";

const params = {
  params: Promise.resolve({ id: "0193a8b2-0000-7000-8000-0000000000a1" }),
};

function patchRequest(body: unknown) {
  return new NextRequest(
    "http://localhost/api/announcements/0193a8b2-0000-7000-8000-0000000000a1",
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "admin-1", role: "ADMIN" } });
  mockFindUnique.mockResolvedValue({
    id: "0193a8b2-0000-7000-8000-0000000000a1",
  });
  mockUpdate.mockImplementation(async (args: { data: unknown }) => args.data);
});

describe("announcement link URLs", () => {
  it.each(["javascript:alert(1)", "data:text/html,hi", "ftp://x.test/a"])(
    "rejects %s on create and edit",
    (linkUrl) => {
      const create = CreateAnnouncementSchema.safeParse({
        title: "t",
        content: "c",
        linkUrl,
      });
      expect(create.success).toBe(false);
      expect(UpdateAnnouncementSchema.safeParse({ linkUrl }).success).toBe(
        false,
      );
    },
  );

  it("accepts an https link and a cleared link", () => {
    expect(
      UpdateAnnouncementSchema.safeParse({ linkUrl: "https://x.test/a" })
        .success,
    ).toBe(true);
    expect(UpdateAnnouncementSchema.safeParse({ linkUrl: null }).success).toBe(
      true,
    );
  });
});

describe("announcement dates", () => {
  const base = { title: "t", content: "c" };

  it("refuses an end date at or before the start date on create", () => {
    const start = "2027-02-01T00:00:00.000Z";
    for (const endDate of ["2027-01-01T00:00:00.000Z", start]) {
      const parsed = CreateAnnouncementSchema.safeParse({
        ...base,
        startDate: start,
        endDate,
      });
      expect(parsed.success).toBe(false);
    }
  });

  it("compares instants, not strings, when the precision differs", () => {
    const parse = (startDate: string, endDate: string) =>
      CreateAnnouncementSchema.safeParse({
        title: "t",
        content: "c",
        startDate,
        endDate,
      }).success;
    expect(parse("2027-01-01T00:00:00Z", "2027-01-01T00:00:00.001Z")).toBe(
      true,
    );
    expect(parse("2027-01-01T00:00:00.001Z", "2027-01-01T00:00:00Z")).toBe(
      false,
    );
  });

  it("accepts a later end date and a single bound", () => {
    expect(
      CreateAnnouncementSchema.safeParse({
        ...base,
        startDate: "2027-01-01T00:00:00.000Z",
        endDate: "2027-02-01T00:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      CreateAnnouncementSchema.safeParse({
        ...base,
        endDate: "2027-02-01T00:00:00.000Z",
      }).success,
    ).toBe(true);
  });
});

describe("PATCH /api/announcements/[id]", () => {
  it("refuses a javascript: link without writing", async () => {
    const response = await PATCH(
      patchRequest({ linkUrl: "javascript:alert(1)" }),
      params,
    );

    expect(response.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("refuses unknown fields", async () => {
    const response = await PATCH(patchRequest({ createdBy: "x" }), params);

    expect(response.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("writes only the fields sent and clears a date with null", async () => {
    const response = await PATCH(
      patchRequest({ isActive: false, endDate: null }),
      params,
    );

    expect(response.status).toBe(200);
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: "0193a8b2-0000-7000-8000-0000000000a1" },
      data: { isActive: false, endDate: null },
    });
  });
});

describe("PATCH /api/announcements/[id] dates against the stored row", () => {
  const stored = {
    id: "0193a8b2-0000-7000-8000-0000000000a1",
    startDate: new Date("2027-02-01T00:00:00.000Z"),
    endDate: new Date("2027-03-01T00:00:00.000Z"),
  };

  it.each([
    [{ endDate: "2027-01-15T00:00:00.000Z" }],
    [{ startDate: "2027-03-01T00:00:00.000Z" }],
  ])("refuses %j, which ends at or before the merged start", async (body) => {
    mockFindUnique.mockResolvedValue(stored);
    const response = await PATCH(patchRequest(body), params);

    expect(response.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("accepts a one-sided edit that keeps the order, and a cleared bound", async () => {
    mockFindUnique.mockResolvedValue(stored);
    for (const body of [
      { endDate: "2027-02-02T00:00:00.000Z" },
      { endDate: null, startDate: "2027-04-01T00:00:00.000Z" },
    ]) {
      expect((await PATCH(patchRequest(body), params)).status).toBe(200);
    }
  });
});

describe("GET /api/announcements/manage", () => {
  const list = (query = "") =>
    listForAdmin(
      new NextRequest(`http://localhost/api/announcements/manage${query}`),
    );

  beforeEach(() => {
    mockManageRole.current = "ADMIN";
  });

  it("lists inactive rows too, one page at a time, uncached", async () => {
    mockFindMany.mockResolvedValue([
      { id: "0193a8b2-0000-7000-8000-0000000000a1", isActive: false },
    ]);

    const response = await list("?page=2");

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(mockFindMany).toHaveBeenCalledWith({
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: 20,
      take: 20,
    });
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: [{ id: "0193a8b2-0000-7000-8000-0000000000a1", isActive: false }],
      total: 1,
      page: 2,
      limit: 20,
    });
  });

  it.each(["STAFF", "LEARNER"])(
    "refuses %s on announcements.manage",
    async (role) => {
      mockManageRole.current = role;

      const response = await list();

      expect(response.status).toBe(403);
      expect(mockFindMany).not.toHaveBeenCalled();
    },
  );
});
