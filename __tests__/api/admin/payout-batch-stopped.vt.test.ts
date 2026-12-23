/**
 * @vitest-environment node
 */

/** An administrator's batch while payouts are stopped answers 409 PAYOUTS_STOPPED, not a 500. */
import { expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "admin_1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("../../../lib/backoffice/money-limit", () => ({
  assertMoneyOpsBudget: async () => undefined,
}));
vi.mock("../../../lib/payments/payouts", async () => {
  const { PayoutCreationStoppedError } = await vi.importActual<
    typeof import("../../../lib/payments/payouts/payout-controls")
  >("../../../lib/payments/payouts/payout-controls");
  return {
    createPayoutBatch: async () => {
      throw new PayoutCreationStoppedError();
    },
  };
});
const mockOps = vi.hoisted(() =>
  vi.fn(async function (_a: unknown) {
    return { id: "row" };
  }),
);
vi.mock("../../../lib/prisma", () => ({
  __esModule: true,
  default: { opsActionLog: { create: (a: unknown) => mockOps(a) } },
}));

import { NextRequest } from "next/server";
import { POST } from "../../../app/api/admin/payouts/route";

it("answers 409 PAYOUTS_STOPPED with the paused sentence", async () => {
  const res = await POST(
    new NextRequest("https://x.test/api/admin/payouts", {
      method: "POST",
      body: JSON.stringify({
        consultantProfileIds: ["0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"],
        reason: "canary batch for the owner",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "PAYOUTS_STOPPED",
    error:
      "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.",
  });
});
