/** @vitest-environment node */

/**
 * POST /api/admin/payouts/process disburses every APPROVED payout, whoever
 * approved it: the run takes no actor, so nothing it sends depends on who started it.
 * A run always carries the typed PAY.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(),
}));
vi.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: vi.fn(() => null),
}));
vi.mock("../../lib/backoffice/money-limit", () => ({
  assertMoneyOpsBudget: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/payouts", () => ({
  REQUEST_PAYOUT_RUN_BOUNDS: { budgetMs: 8000, lockTtlMs: 120000 },
  processApprovedPayouts: vi.fn(async () => []),
}));

const create = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return { id: "row" };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (t: unknown) => unknown) =>
      fn({ opsActionLog: { create } }),
    opsActionLog: { create: (a: unknown) => create(a) },
  },
}));

import { NextRequest, NextResponse } from "next/server";
import { requireBackofficeSurface } from "../../lib/auth-helpers";
import { processApprovedPayouts } from "../../lib/payments/payouts";
import { POST } from "../../app/api/admin/payouts/process/route";

const post = (body: unknown) =>
  POST(
    new NextRequest("https://test/api/admin/payouts/process", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({} as never) },
  );

beforeEach(() => vi.clearAllMocks());

it("runs the disbursement with no actor, so a payout the caller approved is sent too", async () => {
  (requireBackofficeSurface as Mock).mockResolvedValue({
    session: { user: { id: "checker-admin", role: "ADMIN" } },
  });
  const response = await post({
    reason: "monthly disbursement run",
    confirm: "PAY",
  });
  expect(response.status).toBe(200);
  expect(processApprovedPayouts).toHaveBeenCalledWith({
    budgetMs: 8000,
    lockTtlMs: 120000,
  });
});

it("refuses a run without the typed PAY before any money moves or audit row", async () => {
  (requireBackofficeSurface as Mock).mockResolvedValue({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  });
  const response = await post({ reason: "monthly disbursement run" });
  expect(response.status).toBe(400);
  expect(processApprovedPayouts).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it("does not process when admin authorization fails", async () => {
  (requireBackofficeSurface as Mock).mockResolvedValue({
    error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
  });
  expect((await post({ reason: "monthly disbursement run" })).status).toBe(403);
  expect(processApprovedPayouts).not.toHaveBeenCalled();
});

it("refuses a run with no reason and moves no money", async () => {
  (requireBackofficeSurface as Mock).mockResolvedValue({
    session: { user: { id: "checker-admin", role: "ADMIN" } },
  });
  expect((await post({})).status).toBe(400);
  expect(processApprovedPayouts).not.toHaveBeenCalled();
});
