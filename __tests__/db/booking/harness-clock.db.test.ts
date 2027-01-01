/**
 * A suite that crosses midnight UTC keeps one set of days: a time it builds
 * after midnight is the one its fixtures got before it.
 */
import { afterEach, expect, it, vi } from "vitest";
import { freezeDateAt } from "../../fixtures/frozen-date";
import { futureAt } from "./harness";

afterEach(() => vi.useRealTimers());

it("futureAt answers the same instant on both sides of midnight", () => {
  const before = futureAt(3, 9);
  const nextMidnight = new Date();
  nextMidnight.setUTCHours(24, 0, 0, 0);
  freezeDateAt(nextMidnight.toISOString());

  expect(futureAt(3, 9)).toEqual(before);
});
