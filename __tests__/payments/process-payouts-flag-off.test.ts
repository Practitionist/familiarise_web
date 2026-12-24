/**
 * @vitest-environment node
 */

/**
 * #1757 — the process-payouts job failed every weekly run with "processing
 * lock unavailable" while the live-payout freeze (ENABLE_LIVE_PAYOUTS off) was the
 * real reason the service returned []. Flag off + waiting rows is a parked
 * notice; flag on + waiting rows + nothing processed is still the lock/Redis
 * failure the guard was written for.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { expertPayout: { count: vi.fn() } },
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: vi.fn(),
}));
vi.mock("../../lib/payments/payouts/payout-service", () => ({
  createPayoutBatchSlice: vi.fn(),
  processApprovedPayouts: vi.fn(),
  REQUEST_PAYOUT_RUN_BOUNDS: {},
}));
vi.mock("../../lib/payments/payouts/org-payout-service", () => ({
  createOrgPayoutBatches: vi.fn(),
  processPendingOrgPayouts: vi.fn(),
}));

import { classifyEmptyRun } from "../../lib/payments/payouts/scheduled-runs";

describe("process-payouts job — flag off is not a failure (#1757)", () => {
  it("flag off + 3 APPROVED → parked notice, no error", () => {
    const v = classifyEmptyRun({
      waiting: 3,
      orgWaiting: 0,
      livePayoutsEnabled: false,
      payoutsStopped: false,
    });
    expect(v.kind).toBe("parked");
    expect(v).toMatchObject({ notice: expect.stringContaining("3 APPROVED") });
  });

  it("flag on + 3 APPROVED + [] → failed", () => {
    expect(
      classifyEmptyRun({
        waiting: 3,
        orgWaiting: 0,
        livePayoutsEnabled: true,
        payoutsStopped: false,
      }),
    ).toEqual({
      kind: "failed",
      error:
        "3 APPROVED payouts waiting; processing lock held or RazorpayX balance short",
    });
  });

  it("nothing waiting → ok regardless of the flag", () => {
    expect(
      classifyEmptyRun({
        waiting: 0,
        orgWaiting: 0,
        livePayoutsEnabled: false,
        payoutsStopped: false,
      }),
    ).toEqual({ kind: "ok" });
  });

  it("payouts stopped by an administrator + 3 APPROVED → parked notice, no error", () => {
    expect(
      classifyEmptyRun({
        waiting: 3,
        orgWaiting: 0,
        livePayoutsEnabled: true,
        payoutsStopped: true,
      }),
    ).toEqual({
      kind: "parked",
      notice:
        "payouts stopped by an administrator; 3 APPROVED payout(s) wait (3 expert, 0 organisation)",
    });
  });

  it("payouts stopped with only organisation payouts held → parked notice with their count", () => {
    expect(
      classifyEmptyRun({
        waiting: 0,
        orgWaiting: 2,
        livePayoutsEnabled: true,
        payoutsStopped: true,
      }),
    ).toEqual({
      kind: "parked",
      notice:
        "payouts stopped by an administrator; 2 APPROVED payout(s) wait (0 expert, 2 organisation)",
    });
  });

  it("payouts stopped with nothing held on either rail → ok", () => {
    expect(
      classifyEmptyRun({
        waiting: 0,
        orgWaiting: 0,
        livePayoutsEnabled: true,
        payoutsStopped: true,
      }),
    ).toEqual({ kind: "ok" });
  });
});
