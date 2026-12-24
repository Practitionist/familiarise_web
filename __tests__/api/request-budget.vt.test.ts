/**
 * @vitest-environment node
 */

// One 22 s budget per request, from the instant it started: a write gets what
// is left, a replay needs 3 s of it, and a lock wait leaves the write its 2 s.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertTimeToWrite,
  endingEarlier,
  lockWaitUntil,
  REQUEST_DEADLINE_MS,
  RequestBudgetSpentError,
  requestDeadline,
  timeLeft,
  writeTxOptions,
} from "../../lib/api/request-budget";

const T0 = Date.UTC(2026, 11, 17, 9);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

/** Moves the request clock to `ms` after route entry. */
const at = (ms: number) => vi.setSystemTime(T0 + ms);

describe("the budget runs from the instant the request started", () => {
  it("ends 22 s after the start it is given, not after it is minted", () => {
    at(5_000);
    const deadline = requestDeadline(T0);
    expect(deadline.until).toBe(T0 + REQUEST_DEADLINE_MS);
    expect(timeLeft(deadline)).toBe(17_000);
    at(21_999);
    expect(deadline()).toBe(false);
    at(22_000);
    expect(deadline()).toBe(true);
    expect(timeLeft(deadline)).toBe(0);
  });

  it("a deadline brought forward leaves the reserve for the work after it", () => {
    const commitBy = endingEarlier(requestDeadline(T0), 6_000);
    expect(commitBy.until).toBe(T0 + 16_000);
    at(15_999);
    expect(commitBy()).toBe(false);
    at(16_000);
    expect(commitBy()).toBe(true);
  });
});

describe("a write gets what is left of the budget", () => {
  it.each([
    // [started at, connection wait, run]
    [0, 2_000, 20_000],
    [11_000, 2_000, 9_000],
    [17_000, 1_000, 4_000],
    [18_000, 500, 3_500],
    [20_000, 500, 1_500],
  ])("started at %i ms it waits %i ms and runs %i ms", (now, maxWait, run) => {
    const deadline = requestDeadline(T0);
    at(now);
    expect(writeTxOptions(deadline, "the cancel")).toEqual({
      maxWait,
      timeout: run,
    });
    // The wait and the run together never pass the deadline.
    expect(T0 + now + maxWait + run).toBeLessThanOrEqual(deadline.until);
  });

  it("a first attempt left under 2 s is refused, naming the write", () => {
    const deadline = requestDeadline(T0);
    at(20_001);
    expect(() => writeTxOptions(deadline, "the cancel")).toThrow(
      RequestBudgetSpentError,
    );
    expect(() => writeTxOptions(deadline, "the cancel")).toThrow(
      /before the cancel/,
    );
  });

  it("a replay with 3 s left starts; with less it is refused", () => {
    const deadline = requestDeadline(T0);
    at(19_000);
    expect(writeTxOptions(deadline, "the cancel", 1)).toEqual({
      maxWait: 500,
      timeout: 2_500,
    });
    at(19_001);
    expect(() => writeTxOptions(deadline, "the cancel", 1)).toThrow(
      RequestBudgetSpentError,
    );
  });

  it("an attempt whose connection arrived past the deadline writes nothing", () => {
    const deadline = requestDeadline(T0);
    at(21_999);
    expect(() => assertTimeToWrite(deadline, "the cancel")).not.toThrow();
    at(22_000);
    expect(() => assertTimeToWrite(deadline, "the cancel")).toThrow(
      RequestBudgetSpentError,
    );
  });
});

describe("a lock wait leaves the write its floor", () => {
  it("ends 2 s before the deadline", () => {
    const deadline = requestDeadline(T0);
    at(3_000);
    expect(lockWaitUntil(deadline, "the appointment lock")).toBe(T0 + 20_000);
  });

  it("is refused once the write could no longer start after it", () => {
    const deadline = requestDeadline(T0);
    at(20_001);
    expect(() => lockWaitUntil(deadline, "the appointment lock")).toThrow(
      RequestBudgetSpentError,
    );
  });
});
