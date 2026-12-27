/**
 * @vitest-environment node
 */

/**
 * #1584 P1-GW01c — POST /api/organizations/[orgId]/payouts accepted
 * `paymentGateway: "STRIPE" | "CARD"`, and `submitOrgPayout` claims
 * PENDING→PROCESSING before it checks the gateway while the re-drive skips
 * non-RAZORPAY rows, so such a batch stranded in PROCESSING. The door now
 * refuses anything but RAZORPAY with a typed 400 (#1744 tracks the service-
 * side ordering; that file belongs to an open PR and is untouched here).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      org: { canHost: true },
      member: { id: "mem_1" },
      session: { session: { createdAt: new Date() }, user: { id: "user_1" } },
    };
  }),
}));
const createOrgPayoutBatch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/payouts/org-payout-service", () => ({
  createOrgPayoutBatch: (...a: unknown[]) => createOrgPayoutBatch(...a),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { organizationPayout: { findUnique: vi.fn() } },
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/organizations/[orgId]/payouts/route";
import { PayoutCreationStoppedError } from "../../lib/payments/payouts/payout-controls";

function post(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost/api/organizations/org_1/payouts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        periodStart: "2026-08-01T00:00:00.000Z",
        periodEnd: "2026-09-01T00:00:00.000Z",
        ...body,
      }),
    }),
    { params: Promise.resolve({ orgId: "org_1" }) },
  );
}

beforeEach(() => vi.clearAllMocks());

describe("org payout batches refuse non-RazorpayX gateways (#1584 P1-GW01c)", () => {
  it("answers 400 GATEWAY_UNSUPPORTED_FOR_PAYOUT for STRIPE and never creates the batch", async () => {
    const res = await post({ paymentGateway: "STRIPE" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("GATEWAY_UNSUPPORTED_FOR_PAYOUT");
    expect(createOrgPayoutBatch).not.toHaveBeenCalled();
  });
});

it("answers 409 with the paused sentence while payouts are stopped", async () => {
  createOrgPayoutBatch.mockRejectedValueOnce(new PayoutCreationStoppedError());
  const res = await post({ paymentGateway: "RAZORPAY" });
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    error:
      "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.",
    code: "PAYOUTS_STOPPED",
  });
});
