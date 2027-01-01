/**
 * @vitest-environment node
 */

/** The go-live moment is read strictly, and live payouts name it as a missing setting while it is not usable. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ on: true }));
vi.mock("../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../lib/feature-flags")>(
    "../../lib/feature-flags",
  )),
  get ENABLE_LIVE_PAYOUTS() {
    return live.on;
  },
}));

import {
  isPracticePayment,
  readGoLive,
  payablePaymentWhere,
  realPaymentWhere,
} from "@/lib/payments/go-live";
import { missingLivePayoutSettings } from "@/lib/payments/payouts/razorpay-payouts";

const set = (value: string | undefined) =>
  vi.stubEnv("PAYMENTS_LIVE_FROM", value);

beforeEach(() => {
  live.on = true;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("reading the moment", () => {
  it.each([
    ["2027-01-10T18:00:00+05:30", "2027-01-10T12:30:00.000Z"],
    ["2027-01-10T12:30:00Z", "2027-01-10T12:30:00.000Z"],
  ])("reads %s", (value, at) => {
    set(value);
    expect(readGoLive()).toEqual({ state: "set", at: new Date(at) });
  });

  it.each([
    "2027-01-10T18:00:00", // no zone
    "2027-01-10",
    "10/01/2027 18:00",
    "1799584200",
    "true",
    // The gateway dates a payment by whole seconds.
    "2027-01-10T18:00:00.100+05:30",
    // The platform still ran on test keys: the year was typed wrong.
    "2026-01-10T18:00:00+05:30",
  ])("refuses %s, and pays nothing under it", (value) => {
    set(value);
    expect(readGoLive()).toEqual({ state: "invalid" });
    expect(payablePaymentWhere()).toEqual({ id: { in: [] } });
    expect(realPaymentWhere()).toEqual({});
  });
});

describe("live payouts without a usable moment", () => {
  const named = () =>
    missingLivePayoutSettings().filter((s) =>
      s.startsWith("PAYMENTS_LIVE_FROM"),
    );

  it("name it as missing when it is unset or wrong, and not once it is set", () => {
    set(undefined);
    expect(named()).toEqual(["PAYMENTS_LIVE_FROM"]);
    set("tomorrow");
    expect(named()).toHaveLength(1);
    set("2027-01-10T18:00:00+05:30");
    expect(named()).toEqual([]);
  });

  it("test-mode payouts need no moment and leave nothing out", () => {
    live.on = false;
    set(undefined);
    expect(missingLivePayoutSettings()).toEqual([]);
    expect(payablePaymentWhere()).toEqual({});
  });
});

it("dates a payment by its capture, or by its creation without one", () => {
  set("2027-01-10T18:00:00+05:30");
  const before = new Date("2027-01-10T12:29:59Z");
  const after = new Date("2027-01-10T12:30:00Z");
  const practice = (capturedAt: Date | null, createdAt: Date) =>
    isPracticePayment({ capturedAt, createdAt });

  expect(practice(after, before)).toBe(false);
  expect(practice(before, after)).toBe(true);
  expect(practice(null, before)).toBe(true);
  expect(practice(null, after)).toBe(false);
});
