/**
 * @jest-environment node
 */

/**
 * #1771 K-8 — a reconcile job whose cron lock is held answers 409
 * ALREADY_RUNNING, and the attempt still leaves its audit row.
 */

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: jest.fn(async () => ({
    session: {
      user: { id: "admin_1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  })),
}));
const create = jest.fn(async (_a: unknown) => ({ id: "row" }));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { opsActionLog: { create: (a: unknown) => create(a) } },
}));
jest.mock("../../lib/maintenance", () => ({
  getMaintenanceState: async () => ({ phase: "OFF" }),
}));
// A healthy mirror: the money gate also needs it readable and current.
jest.mock("../../lib/redis", () => ({
  __esModule: true,
  maintenanceRedis: { mget: async () => ["OFF", null, "1", "1"] },
}));
jest.mock("../../scripts/refunds/reconcile-pending-refunds", () => {
  const { CronLockHeldError } = jest.requireActual(
    "../../lib/cron/cron-lock-errors",
  );
  return {
    reconcilePendingRefunds: async () => {
      throw new CronLockHeldError("reconcile-pending-refunds");
    },
  };
});
const reconcileStatus = jest.fn(async (_a: unknown) => ({ totalProcessed: 0 }));
jest.mock("../../scripts/payments/reconcile-payment-status", () => ({
  reconcilePaymentStatus: (a: unknown) => reconcileStatus(a),
}));
jest.mock("../../scripts/earnings/sync-payment-earnings", () => ({}));
const runLedger = jest.fn();
jest.mock("../../lib/backoffice/ledger-run", () => ({
  startLedgerReconciliation: (input: unknown) => runLedger(input),
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/reconcile/[job]/route";

beforeEach(() => jest.clearAllMocks());

it("answers 409 ALREADY_RUNNING and logs the attempt", async () => {
  const res = await POST(
    new NextRequest("https://x.test/api/admin/reconcile/refunds", {
      method: "POST",
      body: JSON.stringify({
        reason: "refund stuck since noon",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({ job: "refunds" }) },
  );
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("ALREADY_RUNNING");
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({
    data: {
      targetId: "refunds",
      after: { status: "FAILED", code: "CRON_LOCK_HELD" },
    },
  });
});

it("asks REFUND for the two checks whose job can refund, before any audit row", async () => {
  const check = (job: string, body: object) =>
    POST(
      new NextRequest(`https://x.test/api/admin/reconcile/${job}`, {
        method: "POST",
        body: JSON.stringify({ reason: "payments look stuck", ...body }),
      }),
      { params: Promise.resolve({ job }) },
    );
  for (const job of ["payment-status", "refunds"]) {
    const refused = await check(job, {});
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      code: "CONFIRM_WORD_REQUIRED",
    });
  }
  expect(create).not.toHaveBeenCalled();
  expect(reconcileStatus).not.toHaveBeenCalled();

  expect((await check("payment-status", { confirm: "REFUND" })).status).toBe(
    200,
  );
  expect(reconcileStatus).toHaveBeenCalledTimes(1);
});

it.each([
  ["RUNNING", 200],
  ["COMPLETED", 207],
  ["FAILED", 500],
])(
  "exposes ledger %s as HTTP %s with the authenticated actor",
  async (status, expected) => {
    runLedger.mockResolvedValueOnce({
      id: "report-1",
      isBalanced: false,
      summary: { status },
      findings: [],
      frozenWallets: [],
    });
    const response = await POST(
      new NextRequest("https://x.test/api/admin/reconcile/ledgers", {
        method: "POST",
        body: JSON.stringify({ reason: "Verify the repaired journal" }),
      }),
      { params: Promise.resolve({ job: "ledgers" }) },
    );
    expect(response.status).toBe(expected);
    expect(runLedger).toHaveBeenCalledWith({ triggeredById: "admin_1" });
  },
);
