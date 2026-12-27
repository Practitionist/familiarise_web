/** How Metrics prints a rate, a count and a length of time. */
import { describe, expect, it } from "vitest";
import {
  countLabel,
  durationWords,
  rateLabel,
} from "../../lib/backoffice/support-metrics-format";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("rateLabel", () => {
  it("prints the share with what it counted", () => {
    expect(rateLabel(184, 200)).toBe("92% (184 of 200)");
    expect(rateLabel(0, 12)).toBe("0% (0 of 12)");
    expect(rateLabel(1250, 1250)).toBe("100% (1,250 of 1,250)");
  });

  it("is null when nothing was counted", () => {
    expect(rateLabel(0, 0)).toBeNull();
  });
});

describe("durationWords", () => {
  it.each([
    [20_000, "under 1 min"],
    [45 * MINUTE, "45 min"],
    [HOUR, "1 h"],
    [HOUR + 40 * MINUTE, "1 h 40 min"],
    [19 * HOUR, "19 h"],
    [24 * HOUR - 20_000, "1 d"],
    [51 * HOUR, "2 d 3 h"],
  ])("prints %i ms as %s", (ms, words) => {
    expect(durationWords(ms)).toBe(words);
  });
});

describe("countLabel", () => {
  it("groups digits the Indian way", () => {
    expect(countLabel(124500)).toBe("1,24,500");
  });
});
