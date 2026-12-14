/**
 * @jest-environment node
 */

/**
 * The two product actions beside the takedown. Dismiss closes one open report
 * and leaves the product alone. Restore lifts a takedown and changes nothing
 * else: not the status, not a report, not a purchase. Each is one conditional
 * write with one audit row, and a second attempt is refused.
 */

import { NextRequest } from "next/server";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
const mockAfter = jest.fn();
jest.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: (...args: unknown[]) => mockAfter(...args),
}));
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));

// The real permission matrix decides who reaches each route.
let mockRole: "ADMIN" | "STAFF" = "ADMIN";
jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async (surface: string) => {
    const { hasBackofficePermission } = jest.requireActual(
      "../../lib/auth/backoffice-permissions",
    );
    if (!hasBackofficePermission(mockRole, surface)) {
      const { NextResponse } = jest.requireActual("next/server");
      return {
        error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
      };
    }
    return { session: { user: { id: "op-1", role: mockRole } } };
  },
}));

const mockReport = { updateMany: jest.fn(), count: jest.fn() };
const mockProduct = { findUnique: jest.fn(), updateMany: jest.fn() };
const mockPurchase = { updateMany: jest.fn() };
const mockOpsLog = { create: jest.fn(async () => ({ id: "ops-row" })) };
jest.mock("../../lib/prisma", () => {
  const tx = {
    get digitalProductReport() {
      return mockReport;
    },
    get digitalProduct() {
      return mockProduct;
    },
    get digitalProductPurchase() {
      return mockPurchase;
    },
    get opsActionLog() {
      return mockOpsLog;
    },
  };
  return {
    __esModule: true,
    default: {
      $transaction: (run: (t: unknown) => Promise<unknown>) => run(tx),
    },
  };
});

import { POST as dismissPost } from "../../app/api/admin/digital-products/[id]/reports/[reportId]/dismiss/route";
import { POST as restorePost } from "../../app/api/admin/digital-products/[id]/restore/route";
import {
  productReportDismissRequest,
  productRestoreRequest,
} from "../../lib/backoffice/product-takedown";
import { OPEN_PRODUCT_REPORT_WHERE } from "../../lib/backoffice/queue-predicates";

const reason = "The listing matches its files";
const post = (url: string, body: unknown) =>
  new NextRequest(`http://test${url}`, {
    method: "POST",
    body: JSON.stringify(body),
  });

const dismiss = (
  body: unknown = productReportDismissRequest(
    "0193a8b2-0000-7000-8000-0000000000f4",
    "0193a8b2-0000-7000-8000-0000000000f1",
    reason,
  ).body,
) =>
  dismissPost(
    post(
      productReportDismissRequest(
        "0193a8b2-0000-7000-8000-0000000000f4",
        "0193a8b2-0000-7000-8000-0000000000f1",
        reason,
      ).url,
      body,
    ),
    {
      params: Promise.resolve({
        id: "0193a8b2-0000-7000-8000-0000000000f4",
        reportId: "0193a8b2-0000-7000-8000-0000000000f1",
      }),
    },
  );
const restore = (
  body: unknown = productRestoreRequest(
    "0193a8b2-0000-7000-8000-0000000000f4",
    reason,
  ).body,
) =>
  restorePost(
    post(
      productRestoreRequest("0193a8b2-0000-7000-8000-0000000000f4", reason).url,
      body,
    ),
    {
      params: Promise.resolve({ id: "0193a8b2-0000-7000-8000-0000000000f4" }),
    },
  );

const TAKEN_DOWN_AT = new Date("2026-12-01T08:00:00.000Z");

beforeEach(() => {
  mockRole = "ADMIN";
  jest.useFakeTimers({ now: new Date("2026-12-03T00:00:00.000Z") });
  mockReport.updateMany.mockResolvedValue({ count: 1 });
  mockReport.count.mockResolvedValue(1);
  mockProduct.findUnique.mockResolvedValue({
    takenDownAt: TAKEN_DOWN_AT,
    takedownReason: "Pirated",
    expertProfileId: "ep-1",
    slug: "guide",
    organization: null,
  });
  mockProduct.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  jest.useRealTimers();
});

describe("POST /api/admin/digital-products/[id]/reports/[reportId]/dismiss", () => {
  it("builds the route's own path and body", () => {
    expect(productReportDismissRequest("dp 1", "r/1", `  ${reason} `)).toEqual({
      url: "/api/admin/digital-products/dp%201/reports/r%2F1/dismiss",
      body: { reason },
    });
  });

  it("resolves the report only while it is open, leaves the product alone, and writes one audit row", async () => {
    mockRole = "STAFF";
    const res = await dismiss();
    expect(res.status).toBe(200);
    expect(mockReport.updateMany).toHaveBeenCalledTimes(1);
    expect(mockReport.updateMany).toHaveBeenCalledWith({
      where: {
        id: "0193a8b2-0000-7000-8000-0000000000f1",
        productId: "0193a8b2-0000-7000-8000-0000000000f4",
        resolvedAt: null,
      },
      data: { resolvedAt: new Date("2026-12-03T00:00:00.000Z") },
    });
    // The write's WHERE is the queue's own predicate, so the row leaves the count.
    const { where } = mockReport.updateMany.mock.calls[0][0];
    expect(where).toMatchObject(OPEN_PRODUCT_REPORT_WHERE);
    expect(mockProduct.updateMany).not.toHaveBeenCalled();
    expect(mockProduct.findUnique).not.toHaveBeenCalled();

    expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
    expect(mockOpsLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          surface: "moderation.manage",
          action: "digitalProduct.report.dismiss",
          targetKind: "DigitalProductReport",
          targetId: "0193a8b2-0000-7000-8000-0000000000f1",
          actorUserId: "op-1",
          reason,
          before: { resolvedAt: null },
          after: {
            resolvedAt: "2026-12-03T00:00:00.000Z",
            resolution: "DISMISSED",
            productId: "0193a8b2-0000-7000-8000-0000000000f4",
          },
        }),
      }),
    );
  });

  it("refuses a report that is already resolved and writes no audit row", async () => {
    mockReport.updateMany.mockResolvedValue({ count: 0 });
    const res = await dismiss();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "ALREADY_RESOLVED" });
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });

  it("answers 404 for a report that is not this product's", async () => {
    mockReport.updateMany.mockResolvedValue({ count: 0 });
    mockReport.count.mockResolvedValue(0);
    const res = await dismiss();
    expect(res.status).toBe(404);
    expect(mockReport.count).toHaveBeenCalledWith({
      where: {
        id: "0193a8b2-0000-7000-8000-0000000000f1",
        productId: "0193a8b2-0000-7000-8000-0000000000f4",
      },
    });
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });

  it("requires a reason before any write", async () => {
    const res = await dismiss({ reason: "no" });
    expect(res.status).toBe(400);
    expect(mockReport.updateMany).not.toHaveBeenCalled();
  });
});

describe("POST /api/admin/digital-products/[id]/restore", () => {
  it("clears the takedown only while it stands, and touches nothing else", async () => {
    const res = await restore();
    expect(res.status).toBe(200);
    expect(mockProduct.updateMany).toHaveBeenCalledTimes(1);
    // Exactly the two takedown columns: the product stays archived and off sale.
    expect(mockProduct.updateMany).toHaveBeenCalledWith({
      where: {
        id: "0193a8b2-0000-7000-8000-0000000000f4",
        takenDownAt: { not: null },
      },
      data: { takenDownAt: null, takedownReason: null },
    });
    expect(mockReport.updateMany).not.toHaveBeenCalled();
    expect(mockPurchase.updateMany).not.toHaveBeenCalled();

    expect(mockOpsLog.create).toHaveBeenCalledTimes(1);
    expect(mockOpsLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          surface: "users.moderate",
          action: "digitalProduct.restore",
          targetKind: "DigitalProduct",
          targetId: "0193a8b2-0000-7000-8000-0000000000f4",
          reason,
          before: {
            takenDownAt: TAKEN_DOWN_AT.toISOString(),
            takedownReason: "Pirated",
          },
          after: { takenDownAt: null },
        }),
      }),
    );
    // The public pages are re-read once the write has committed.
    expect(mockAfter).toHaveBeenCalledWith(
      expect.any(Function),
      "ops:digitalProduct.restore",
    );
  });

  it("refuses a product that is not taken down and writes no audit row", async () => {
    mockProduct.updateMany.mockResolvedValue({ count: 0 });
    const res = await restore();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "NOT_TAKEN_DOWN" });
    expect(mockOpsLog.create).not.toHaveBeenCalled();
    expect(mockAfter).not.toHaveBeenCalled();
  });

  it("answers 404 for a product that does not exist", async () => {
    mockProduct.findUnique.mockResolvedValue(null);
    const res = await restore();
    expect(res.status).toBe(404);
    expect(mockProduct.updateMany).not.toHaveBeenCalled();
  });

  it("is admin-only: staff are refused before any read", async () => {
    mockRole = "STAFF";
    const res = await restore();
    expect(res.status).toBe(403);
    expect(mockProduct.findUnique).not.toHaveBeenCalled();
    expect(mockProduct.updateMany).not.toHaveBeenCalled();
    expect(mockOpsLog.create).not.toHaveBeenCalled();
  });

  it("requires a reason before any write", async () => {
    const res = await restore({});
    expect(res.status).toBe(400);
    expect(mockProduct.updateMany).not.toHaveBeenCalled();
  });
});
