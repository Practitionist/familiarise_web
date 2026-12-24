/** @vitest-environment node */

/**
 * POST /api/admin/fee-schedules/[scheduleId]/approve: any ADMIN, the schedule's
 * author included, approves it at once, by compare-and-set on `approvedAt`,
 * and the door never counts the ADMIN rows.
 */

import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: { user: { id: "admin-1", role: "ADMIN" } },
    };
  }),
}));

const proposed = vi.hoisted(() => new Date());
const schedule = vi.hoisted(() => ({
  id: "sched-1",
  marketplaceBps: 1250,
  ownLinkBps: 500,
  effectiveFrom: new Date("2027-01-01T00:00:00Z"),
  makerUserId: "admin-1",
  checkerUserId: null,
  approvedAt: null,
  reason: "New rates",
  createdAt: proposed,
}));
const findUnique = vi.hoisted(() => vi.fn(async () => schedule));
const updateMany = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { count: 1 };
  }),
);
const count = vi.hoisted(() => vi.fn(async () => 2));
const create = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { id: "row" };
  }),
);
vi.mock("../../lib/prisma", () => {
  const tx = {
    platformFeeSchedule: {
      findUnique: () => findUnique(),
      updateMany: (a: unknown) => updateMany(a),
    },
    user: { count: () => count() },
    opsActionLog: { create: (a: unknown) => create(a) },
  };
  return {
    __esModule: true,
    default: { ...tx, $transaction: (fn: (t: unknown) => unknown) => fn(tx) },
  };
});

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/fee-schedules/[scheduleId]/approve/route";

const approve = (
  body: Record<string, unknown> = {
    reason: "Checked the new rates",
    confirm: "APPROVE",
  },
) =>
  POST(
    new NextRequest("https://x.test/api/admin/fee-schedules/sched-1/approve", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ scheduleId: "sched-1" } as never) },
  );

beforeEach(() => vi.clearAllMocks());

it("lets the author approve the schedule a moment after proposing it, with two ADMIN rows", async () => {
  const res = await approve();
  expect(res.status).toBe(200);
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: "sched-1", approvedAt: null },
    data: { approvedAt: expect.any(Date), checkerUserId: "admin-1" },
  });
  expect(count).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        action: "feeSchedule.approve",
        targetId: "sched-1",
      }),
    }),
  );
});

it("answers 409 when the schedule is already approved", async () => {
  updateMany.mockResolvedValueOnce({ count: 0 });
  const res = await approve();
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("ALREADY_APPROVED");
});

it.each([
  ["no typed word", { reason: "Checked the new rates" }],
  [
    "a wrong typed word",
    { reason: "Checked the new rates", confirm: "approve" },
  ],
])("refuses an approval with %s and writes nothing", async (_label, body) => {
  const res = await approve(body);
  expect(res.status).toBe(400);
  expect(updateMany).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});
