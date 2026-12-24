/**
 * @vitest-environment node
 */

/**
 * What the Moderation screens read. The reports list is the queue the badge
 * counts, longest waiting first; a report's own read carries the reported
 * review's state and what the viewer may do; the products list opens on the
 * products with an open report, the longest-waiting first.
 */

import type { PlatformRole } from "@prisma/client";
import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/moderation/review-context", () => ({
  readReviewReportSignals: async () => ({}),
  readReviewReportContext: async () => null,
  readExclusionDropsBelowGate: async () => false,
}));

// Also a role no platform account has, which the real matrix must refuse.
let mockRole: string = vi.hoisted(() => "ADMIN");
vi.mock("../../lib/auth-helpers", () => ({
  isPrivileged: () => true,
  requireBackofficeSurface: async (surface: BackofficeSurface) => {
    const { hasBackofficePermission } = await vi.importActual<
      typeof import("../../lib/auth/backoffice-permissions")
    >("../../lib/auth/backoffice-permissions");
    if (!hasBackofficePermission(mockRole as PlatformRole, surface)) {
      const { NextResponse } =
        await vi.importActual<typeof import("next/server")>("next/server");
      return {
        error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
      };
    }
    return { session: { user: { id: "op-1", role: mockRole } } };
  },
}));

const mockReports = vi.hoisted(() => ({
  count: vi.fn(),
  groupBy: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
}));
const mockProducts = vi.hoisted(() => ({ count: vi.fn(), findMany: vi.fn() }));
const mockProductReports = vi.hoisted(() => ({ groupBy: vi.fn() }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    get moderationReport() {
      return mockReports;
    },
    get digitalProduct() {
      return mockProducts;
    },
    get digitalProductReport() {
      return mockProductReports;
    },
  },
}));

import { GET as productsGet } from "../../app/api/admin/digital-products/route";
import { GET as reportGet } from "../../app/api/staff/moderation/reports/[reportId]/route";
import { GET as reportsGet } from "../../app/api/staff/moderation/reports/route";
import { moderationReportDetailSchema } from "../../lib/backoffice/moderation-schemas";
import { backofficeProductsPageSchema } from "../../lib/backoffice/product-list-schema";
import {
  OPEN_PRODUCT_REPORT_WHERE,
  PENDING_REPORT_WHERE,
} from "../../lib/backoffice/queue-predicates";
import { detailBody } from "../fixtures/moderation-reports";

const get = (path: string) => new NextRequest(`http://test${path}`);

beforeEach(() => {
  mockRole = "ADMIN";
  mockReports.count.mockResolvedValue(0);
  mockReports.groupBy.mockResolvedValue([]);
  mockReports.findMany.mockResolvedValue([]);
});

describe("GET /api/staff/moderation/reports", () => {
  it("counts the pending queue with the badge's predicate", async () => {
    const res = await reportsGet(
      get("/api/staff/moderation/reports?status=PENDING"),
    );
    expect(res.status).toBe(200);
    expect(mockReports.count).toHaveBeenNthCalledWith(1, {
      where: PENDING_REPORT_WHERE,
    });
  });

  it("lists the longest-waiting report first, behind any coercion report, with an id tie-break", async () => {
    mockReports.count.mockResolvedValueOnce(3).mockResolvedValueOnce(1);
    await reportsGet(
      get("/api/staff/moderation/reports?status=PENDING&type=REVIEW"),
    );
    const oldestFirst = [{ createdAt: "asc" }, { id: "asc" }];
    expect(mockReports.findMany).toHaveBeenCalledTimes(2);
    expect(mockReports.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          type: "REVIEW",
          ...PENDING_REPORT_WHERE,
          reason: "COERCION_OR_RETALIATION",
        },
        orderBy: oldestFirst,
      }),
    );
    expect(mockReports.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          type: "REVIEW",
          ...PENDING_REPORT_WHERE,
          reason: { not: "COERCION_OR_RETALIATION" },
        },
        orderBy: oldestFirst,
      }),
    );
  });
});

describe("GET /api/staff/moderation/reports/[reportId]", () => {
  const params = {
    params: Promise.resolve({
      reportId: "0193a8b2-0000-7000-8000-0000000000f1",
    }),
  };
  // The route adds the booking context and the rating gate to the stored row.
  const stored = () => detailBody().report;

  it("sends the reported review with its state, its earlier actions and the author's name only", async () => {
    mockReports.findUnique.mockResolvedValue(stored());
    const res = await reportGet(
      get("/api/staff/moderation/reports/r-1"),
      params,
    );
    expect(res.status).toBe(200);
    const body = moderationReportDetailSchema.parse(await res.json());
    expect(body.report.review).toMatchObject({
      isAnonymous: true,
      learnerProfile: { user: { name: "Kiran Shah" } },
      moderationActions: [
        {
          actionType: "REVIEW_EXCLUDED_FROM_AGGREGATE",
          notes: "Unverified claim",
        },
      ],
    });

    const { include, relationLoadStrategy } =
      mockReports.findUnique.mock.calls[0][0];
    expect(relationLoadStrategy).toBe("join");
    const review = include.review.select;
    // Staff read the reviewer's public identity, never their email.
    expect(review.learnerProfile.select.user.select).toEqual({ name: true });
    expect(review.moderationActions).toMatchObject({
      orderBy: { createdAt: "desc" },
      take: 5,
    });
    for (const field of ["deletedAt", "removedBy", "isAnonymous", "editedAt"]) {
      expect(review[field]).toBe(true);
    }
  });

  it.each([
    ["ADMIN", true],
    ["STAFF", false],
  ])(
    "tells a %s whether they may act on the account or remove a review",
    async (role, allowed) => {
      mockRole = role;
      mockReports.findUnique.mockResolvedValue(stored());
      const res = await reportGet(
        get("/api/staff/moderation/reports/r-1"),
        params,
      );
      expect((await res.json()).capabilities).toEqual({
        canModerateUsers: allowed,
      });
    },
  );

  it("answers 404 for a report that does not exist", async () => {
    mockReports.findUnique.mockResolvedValue(null);
    const res = await reportGet(
      get("/api/staff/moderation/reports/r-1"),
      params,
    );
    expect(res.status).toBe(404);
  });
});

describe("GET /api/admin/digital-products", () => {
  const AT = new Date("2026-11-01T00:00:00.000Z");
  const row = {
    id: "dp-1",
    title: "Interview kit",
    category: "DOCUMENT",
    pricePaise: 49_900,
    status: "PUBLISHED",
    takenDownAt: null,
    expertProfile: {
      user: { id: "u-a", name: "Asha", email: "asha@example.com" },
    },
    organization: null,
    assets: [{ sizeBytes: 2048, durationSeconds: null }],
    _count: { purchases: 3, reports: 2 },
  };

  beforeEach(() => {
    mockProducts.count.mockResolvedValue(1);
    mockProducts.findMany.mockResolvedValue([row]);
    mockProductReports.groupBy.mockResolvedValue([
      { productId: "dp-1", _min: { createdAt: AT } },
    ]);
  });

  it("opens on the products with an open report, ordered by their oldest open report", async () => {
    const res = await productsGet(get("/api/admin/digital-products"));
    expect(res.status).toBe(200);
    const reported = {
      AND: [{ reports: { some: OPEN_PRODUCT_REPORT_WHERE } }],
    };
    expect(mockProducts.count).toHaveBeenCalledWith({ where: reported });
    expect(mockProductReports.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...OPEN_PRODUCT_REPORT_WHERE, product: reported },
        orderBy: [{ _min: { createdAt: "asc" } }, { productId: "asc" }],
      }),
    );
    const body = backofficeProductsPageSchema.parse(await res.json());
    expect(body).toMatchObject({ total: 1, page: 1, pageSize: 50 });
    expect(body.rows[0]).toMatchObject({
      id: "dp-1",
      openReports: 2,
      oldestOpenReportAt: AT.toISOString(),
    });
  });

  it("lists every product, the most recently changed first, when asked for all, and searches", async () => {
    const res = await productsGet(
      get("/api/admin/digital-products?view=all&q=kit&page=2"),
    );
    expect(res.status).toBe(200);
    expect(mockProductReports.groupBy).not.toHaveBeenCalled();
    const args = mockProducts.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual([{ updatedAt: "desc" }, { id: "desc" }]);
    expect(args.skip).toBe(50);
    expect(JSON.stringify(args.where)).toContain('"contains":"kit"');
  });

  it("refuses a viewer without moderation.manage before any read", async () => {
    mockRole = "LEARNER";
    const res = await productsGet(get("/api/admin/digital-products"));
    expect(res.status).toBe(403);
    expect(mockProducts.count).not.toHaveBeenCalled();
  });
});
