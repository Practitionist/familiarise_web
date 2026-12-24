/**
 * @vitest-environment node
 */

/**
 * RazorpayX balance preflight: a short balance, an unread one or a missing live
 * setting holds the batch (ok:false) and pages ops; a disabled flag passes it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetBalance = vi.hoisted(() => vi.fn());
const mockMissing = vi.hoisted(() => vi.fn<(...args: []) => string[]>());
const mockRecordSystemError = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
let liveEnabled = vi.hoisted(() => true);

vi.mock("../../lib/feature-flags", () => ({
  get ENABLE_LIVE_PAYOUTS() {
    return liveEnabled;
  },
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: () => ({ getAccountBalance: mockGetBalance }),
  missingLivePayoutSettings: () => mockMissing(),
  LIVE_SETTINGS_MISSING: "RAZORPAYX_LIVE_SETTINGS_MISSING",
}));
vi.mock("../../lib/enterprise/system-events", () => {
  return {
    recordSystemError: (...a: unknown[]) => mockRecordSystemError(...a),
    recordSystemErrorSafe: (...a: unknown[]) => mockRecordSystemError(...a),
  };
});

import { assertPayoutBalance } from "@/lib/payments/payouts/balance-preflight";

beforeEach(() => {
  mockGetBalance.mockReset();
  mockRecordSystemError.mockClear();
  mockMissing.mockReturnValue([]);
  liveEnabled = true;
});

describe("assertPayoutBalance (#863)", () => {
  it("holds the batch and pages ops when the balance is known-insufficient", async () => {
    mockGetBalance.mockResolvedValue(500);
    const r = await assertPayoutBalance(1000);
    expect(r.ok).toBe(false);
    expect(r.balancePaise).toBe(500);
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
    expect(mockRecordSystemError.mock.calls[0][0].summary).toMatch(
      /RAZORPAYX_BALANCE_INSUFFICIENT/,
    );
  });

  it("passes when the balance covers the batch", async () => {
    mockGetBalance.mockResolvedValue(2000);
    const r = await assertPayoutBalance(1000);
    expect(r.ok).toBe(true);
    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });

  it("holds the batch and pages ops when the balance cannot be read", async () => {
    mockGetBalance.mockResolvedValue(null);
    const r = await assertPayoutBalance(1000);

    expect(r).toMatchObject({ ok: false, balancePaise: null });
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
    expect(mockRecordSystemError.mock.calls[0][0].summary).toMatch(
      /RAZORPAYX_BALANCE_UNKNOWN/,
    );
  });

  it("passes unread when there is nothing to send", async () => {
    const r = await assertPayoutBalance(0);
    expect(r.ok).toBe(true);
    expect(mockGetBalance).not.toHaveBeenCalled();
  });

  it("is a no-op ok when live payouts are disabled (never reads the balance)", async () => {
    liveEnabled = false;
    const r = await assertPayoutBalance(1000);
    expect(r.ok).toBe(true);
    expect(mockGetBalance).not.toHaveBeenCalled();
  });

  it("holds the batch and names what is missing when the live settings are incomplete", async () => {
    mockMissing.mockReturnValue(["RAZORPAYX_KEY_ID"]);
    const r = await assertPayoutBalance(1000);
    expect(r.ok).toBe(false);
    expect(mockGetBalance).not.toHaveBeenCalled();
    expect(mockRecordSystemError.mock.calls[0][0].summary).toMatch(
      /RAZORPAYX_LIVE_SETTINGS_MISSING.*RAZORPAYX_KEY_ID/,
    );
  });
});
