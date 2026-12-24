/**
 * @vitest-environment node
 */

// Invariant: only the plan's consultant, a host-org operator or staff may allocate; a consultee gets 403 ALLOCATE_FORBIDDEN.

import { beforeEach, describe, expect, it, vi } from "vitest";
const allocate = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/booking/allocation", () => ({
  allocate: (...a: unknown[]) => allocate(...a),
}));
const resolveEventHostActor = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "u-consultee", role: "LEARNER" } },
  }),
  authorizeEventAccess: async () => null,
  resolveEventHostActor: (...a: unknown[]) => resolveEventHostActor(...a),
}));
vi.mock("../../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  eventMutationLimiter: {},
}));
vi.mock("../../../lib/booking/approve-request", () => ({
  mintApprovalPaymentAfterCommit: vi.fn(),
  approvalMintConflict: () => null,
}));
vi.mock("../../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn().mockResolvedValue(undefined),
}));

import { NextRequest } from "next/server";
import { handleAllocate } from "../../../lib/scheduling/allocate-route";

const C_ID = "0193b2c4-fe9e-747c-8bf2-c90a177ef274";
const patch = () =>
  handleAllocate(
    new NextRequest("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify({ isAuto: false, useRequestedSlots: true }),
      headers: { "content-type": "application/json" },
    }),
    "consultation",
    C_ID,
  );

beforeEach(() => {
  vi.clearAllMocks();
  allocate.mockResolvedValue({
    success: true,
    outcome: "approved",
    appointments: [],
  });
});

describe("handleAllocate actor check", () => {
  it("consultee approving their own request is refused with 403 ALLOCATE_FORBIDDEN", async () => {
    resolveEventHostActor.mockResolvedValue(null);
    const res = await patch();
    expect(allocate).not.toHaveBeenCalled();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ errorCode: "ALLOCATE_FORBIDDEN" });
  });

  it("the plan's consultant may allocate", async () => {
    resolveEventHostActor.mockResolvedValue("consultant");
    const res = await patch();
    expect(res.status).toBe(200);
    expect(allocate).toHaveBeenCalledTimes(1);
  });
});
