/**
 * @vitest-environment node
 */

// One 22 s deadline per checkout request: the checks end by 12 s, the gateway
// order waits at most 6 s and leaves the commit 4 s, a commit retry needs 3 s.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertChecksInTime,
  checkoutDeadline,
  CheckoutDeadlineError,
  commitTxOptions,
  gatewayOrderTimeout,
  seatCommitDeadline,
  stageLockBudget,
  stageTxOptions,
  withinChecks,
} from "../../lib/payments/checkout/request-deadline";
import { REQUEST_PATH_RETRY_CONFIG } from "../../utils/appointmentlock";

const T0 = Date.UTC(2026, 11, 3, 9);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

/** Moves the request clock to `ms` after route entry. */
const at = (ms: number) => vi.setSystemTime(T0 + ms);

describe("the checks end by 12 s", () => {
  it("a stage started at 10 s runs on what is left of the 12 s, not of the 22 s", () => {
    const deadline = checkoutDeadline(T0);
    at(10_000);
    expect(stageTxOptions(deadline, "pricing")).toEqual({
      maxWait: 1_000,
      timeout: 1_000,
    });
  });

  it("a stage left under 2 s of the checks is refused", () => {
    const deadline = checkoutDeadline(T0);
    at(10_001);
    expect(() => stageTxOptions(deadline, "pricing")).toThrow(
      CheckoutDeadlineError,
    );
  });

  it("the lock tiers' wait ends at 12 s", () => {
    const deadline = checkoutDeadline(T0);
    at(3_000);
    expect(
      stageLockBudget(deadline, REQUEST_PATH_RETRY_CONFIG).deadlineAt,
    ).toBe(T0 + 12_000);
    at(10_500);
    expect(() => stageLockBudget(deadline, REQUEST_PATH_RETRY_CONFIG)).toThrow(
      CheckoutDeadlineError,
    );
  });

  it("the first irreversible act is refused once 12 s have passed", () => {
    const deadline = checkoutDeadline(T0);
    at(11_999);
    expect(() => assertChecksInTime(deadline)).not.toThrow();
    at(12_000);
    expect(() => assertChecksInTime(deadline)).toThrow(CheckoutDeadlineError);
  });
});

describe("the gateway order waits min(6 s, time left - the commit's 4 s)", () => {
  it.each([
    [9_000, 6_000],
    [12_000, 6_000],
    [14_000, 4_000],
    [16_000, 2_000],
  ])("ordered at %i ms it waits %i ms", (now, wait) => {
    const deadline = checkoutDeadline(T0);
    at(now);
    expect(gatewayOrderTimeout(deadline)).toBe(wait);
  });

  it("ordered with under 2 s beyond the commit's reserve it is refused", () => {
    const deadline = checkoutDeadline(T0);
    at(16_001);
    expect(() => gatewayOrderTimeout(deadline)).toThrow(CheckoutDeadlineError);
  });
});

describe("the commit gets what is left; a retry only with 3 s", () => {
  it("a first attempt at 11 s ends by 22 s", () => {
    const deadline = checkoutDeadline(T0);
    at(11_000);
    expect(commitTxOptions(deadline, 0)).toEqual({
      maxWait: 2_000,
      timeout: 9_000,
    });
  });

  it("a first attempt after a 6 s order at 18 s runs 3.5 s of its 4 s, behind a 500 ms connection wait", () => {
    const deadline = checkoutDeadline(T0);
    at(18_000);
    expect(commitTxOptions(deadline, 0)).toEqual({
      maxWait: 500,
      timeout: 3_500,
    });
  });

  it("a retry with 3 s left starts; with less it is refused", () => {
    const deadline = checkoutDeadline(T0);
    at(19_000);
    expect(commitTxOptions(deadline, 1)).toEqual({
      maxWait: 500,
      timeout: 2_500,
    });
    at(19_001);
    expect(() => commitTxOptions(deadline, 1)).toThrow(CheckoutDeadlineError);
  });

  it("a first attempt left under 2 s is refused", () => {
    const deadline = checkoutDeadline(T0);
    at(20_001);
    expect(() => commitTxOptions(deadline, 0)).toThrow(CheckoutDeadlineError);
  });
});

describe("a seat commits first, so its commit leaves the mint 2 s and the fill 4 s", () => {
  it("a seat commit at 12 s ends by 16 s", () => {
    const seat = seatCommitDeadline(checkoutDeadline(T0));
    at(12_000);
    const { maxWait, timeout } = commitTxOptions(seat, 0);
    expect(maxWait + timeout).toBe(4_000);
  });

  it("a seat commit retry after a conflict at 14 s is refused before it writes", () => {
    const seat = seatCommitDeadline(checkoutDeadline(T0));
    at(14_050);
    expect(() => commitTxOptions(seat, 1)).toThrow(CheckoutDeadlineError);
  });

  it("a seat committed by 16 s still mints with its 2 s wait", () => {
    const deadline = checkoutDeadline(T0);
    const seat = seatCommitDeadline(deadline);
    at(15_999);
    expect(seat()).toBe(false);
    at(16_000);
    expect(seat()).toBe(true);
    expect(gatewayOrderTimeout(deadline)).toBe(2_000);
  });
});

describe("an optional call between pricing and the locks", () => {
  it("is cut at 10 s, leaving the lock stage its 2 s, and answers its fallback", async () => {
    const deadline = checkoutDeadline(T0);
    at(9_000);
    const never = vi.fn(() => new Promise<string>(() => {}));

    const answer = withinChecks(deadline, never, "fallback");
    vi.advanceTimersByTime(999);
    await Promise.resolve();
    let settled = false;
    void answer.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    vi.advanceTimersByTime(1);

    await expect(answer).resolves.toBe("fallback");
    expect(never).toHaveBeenCalledTimes(1);
  });

  it("keeps its answer when it is in time, and its fallback when it fails", async () => {
    const deadline = checkoutDeadline(T0);
    await expect(
      withinChecks(deadline, async () => "rates", null),
    ).resolves.toBe("rates");
    await expect(
      withinChecks(deadline, () => Promise.reject(new Error("down")), null),
    ).resolves.toBeNull();
  });

  it("is not called at all once it would eat into the lock stage's 2 s", async () => {
    const deadline = checkoutDeadline(T0);
    at(10_000);
    const call = vi.fn(async () => "late");
    await expect(withinChecks(deadline, call, null)).resolves.toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
});
