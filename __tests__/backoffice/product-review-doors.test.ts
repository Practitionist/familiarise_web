/**
 * @vitest-environment node
 */

/**
 * The three staff doors on a product review, through the real `withOpsAction`
 * shell: only `moderation.manage` reaches them, each writes one audit row with
 * the operator's reason, `remove` resolves an open report, `dismiss-report`
 * leaves the review shown, `remove-reply` hides only the reply, and the
 * product's surfaces are purged after the commit.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
const mockEvents: string[] = vi.hoisted(() => []);
vi.mock("@/lib/api/after-safe", () => ({
  scheduleAfter: async (fn: () => unknown) => fn(),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (path: string) => mockEvents.push(`purge ${path}`),
  revalidateTag: vi.fn(),
}));
const mockSurfaceGate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: (...a: unknown[]) => mockSurfaceGate(...a),
}));

type Row = Record<string, unknown>;
let mockReview: Row | null;
const mockAudit: Row[] = vi.hoisted(() => []);

function matches(where: Row): boolean {
  if (!mockReview) return false;
  return Object.entries(where).every(([key, cond]) =>
    cond && typeof cond === "object" && "not" in cond
      ? mockReview?.[key] !== (cond as { not: unknown }).not
      : mockReview?.[key] === cond,
  );
}

vi.mock("@/lib/prisma", () => {
  const tx = {
    digitalProductReview: {
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        if (!matches(where)) return { count: 0 };
        mockEvents.push(`write ${Object.keys(data).join(",")}`);
        mockReview = { ...mockReview, ...data };
        return { count: 1 };
      },
      count: async () => (mockReview ? 1 : 0),
      findUniqueOrThrow: async () => ({
        product: {
          expertProfileId: "cp_1",
          slug: "guide",
          organization: null,
        },
      }),
    },
    opsActionLog: {
      create: async ({ data }: { data: Row }) => {
        mockAudit.push(data);
        return { id: "ops_1" };
      },
    },
  };
  return {
    __esModule: true,
    default: {
      $transaction: async (run: (t: typeof tx) => Promise<unknown>) => {
        const result = await run(tx);
        mockEvents.push("commit");
        return result;
      },
    },
  };
});

import { POST as remove } from "@/app/api/admin/digital-product-reviews/[id]/remove/route";
import { POST as dismissReport } from "@/app/api/admin/digital-product-reviews/[id]/dismiss-report/route";
import { POST as removeReply } from "@/app/api/admin/digital-product-reviews/[id]/remove-reply/route";
import { staffReviewRequest } from "@/lib/digital-products/review-requests";

const DOORS = {
  remove,
  "dismiss-report": dismissReport,
  "remove-reply": removeReply,
};
type DoorName = keyof typeof DOORS;

function send(door: DoorName, reason = "Breaches the review policy") {
  const { url, body } = staffReviewRequest("rv_1", door, reason);
  return DOORS[door](
    new NextRequest(`https://x.test${url}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "rv_1" }) },
  );
}

beforeEach(() => {
  mockEvents.length = 0;
  mockAudit.length = 0;
  mockSurfaceGate.mockResolvedValue({
    session: { user: { id: "op_1", role: "STAFF" } },
  });
  mockReview = {
    id: "rv_1",
    removedAt: null,
    removalReason: null,
    replyBody: "Thanks",
    replyRemovedAt: null,
    reportedAt: new Date(),
    reportResolvedAt: null,
  };
});

it.each(Object.keys(DOORS) as DoorName[])(
  "refuses %s to an operator without moderation.manage and writes nothing",
  async (door) => {
    mockSurfaceGate.mockResolvedValue({
      error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    });
    expect((await send(door)).status).toBe(403);
    expect(mockSurfaceGate).toHaveBeenCalledWith("moderation.manage", {
      expectUser: true,
    });
    expect(mockEvents).toEqual([]);
    expect(mockAudit).toEqual([]);
  },
);

it("removes a review with the operator's reason, resolves its open report and purges after commit", async () => {
  const res = await send("remove", "  Hate speech  ");
  expect(res.status).toBe(200);
  expect(mockReview).toMatchObject({ removalReason: "Hate speech" });
  expect(mockReview?.removedAt).toBeInstanceOf(Date);
  expect(mockReview?.reportResolvedAt).toBeInstanceOf(Date);
  expect(mockAudit).toEqual([
    expect.objectContaining({
      surface: "moderation.manage",
      action: "digitalProductReview.remove",
      targetKind: "DigitalProductReview",
      targetId: "rv_1",
      reason: "Hate speech",
    }),
  ]);
  expect(mockEvents.indexOf("commit")).toBeLessThan(
    mockEvents.indexOf("purge /explore/products/guide"),
  );
});

it("needs a reason to remove", async () => {
  expect((await send("remove", "")).status).toBe(400);
  expect(mockReview?.removedAt).toBeNull();
});

it("answers a typed refusal for a review already removed, with no audit row", async () => {
  mockReview = { ...mockReview, removedAt: new Date(), removalReason: "Spam" };
  const res = await send("remove");
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("ALREADY_REMOVED");
  expect(mockAudit).toEqual([]);
});

it("dismisses a report and changes nothing else", async () => {
  expect((await send("dismiss-report")).status).toBe(200);
  expect(mockEvents.filter((e) => e.startsWith("write"))).toEqual([
    "write reportResolvedAt",
  ]);
  expect(mockReview).toMatchObject({ removedAt: null, replyRemovedAt: null });
  expect(mockAudit).toHaveLength(1);
});

it("hides the reply and leaves the review shown", async () => {
  expect((await send("remove-reply")).status).toBe(200);
  expect(mockEvents.filter((e) => e.startsWith("write"))).toEqual([
    "write replyRemovedAt",
  ]);
  expect(mockReview).toMatchObject({ removedAt: null, replyBody: "Thanks" });
  expect(mockAudit).toHaveLength(1);
});
