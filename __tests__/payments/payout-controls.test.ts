/**
 * @vitest-environment node
 */

/**
 * The payout controls: the IST day the daily caps count, the starting values a
 * missing row reads as, and the bounds a stored change must keep.
 */
import { describe, expect, it, vi } from "vitest";
import {
  istDayWindow,
  payoutControlsProblem,
  readPayoutControls,
} from "../../lib/payments/payouts/payout-controls";
import { payoutControlsPatchSchema } from "../../schemas/payout-controls";

const START = {
  payoutsStopped: false,
  autoApproveLimitPaise: 0,
  perPayoutCapPaise: 500_000,
  platformDailyCapPaise: 2_500_000,
  expertDailyCapPaise: 1_000_000,
};

describe("istDayWindow", () => {
  it("18:29 UTC is still the IST day that began at 18:30 UTC the day before", () => {
    expect(istDayWindow(new Date("2026-12-14T18:29:59.999Z"))).toEqual({
      start: new Date("2026-12-13T18:30:00.000Z"),
      end: new Date("2026-12-14T18:30:00.000Z"),
    });
  });

  it("18:30 UTC starts the next IST day", () => {
    expect(istDayWindow(new Date("2026-12-14T18:30:00.000Z"))).toEqual({
      start: new Date("2026-12-14T18:30:00.000Z"),
      end: new Date("2026-12-15T18:30:00.000Z"),
    });
  });
});

describe("readPayoutControls", () => {
  it("a missing row reads as the starting values: nothing is approved automatically", async () => {
    const db = {
      platformPayoutConfig: { findUnique: vi.fn(async () => null) },
    };
    await expect(
      readPayoutControls(
        db as unknown as Parameters<typeof readPayoutControls>[0],
      ),
    ).resolves.toEqual({ ...START, stored: false, updatedAt: null });
  });

  it("a read error is not swallowed", async () => {
    const db = {
      platformPayoutConfig: {
        findUnique: vi.fn(async () => {
          throw new Error("connection lost");
        }),
      },
    };
    await expect(
      readPayoutControls(
        db as unknown as Parameters<typeof readPayoutControls>[0],
      ),
    ).rejects.toThrow("connection lost");
  });
});

describe("payoutControlsProblem", () => {
  it.each([
    ["the starting values", START, null],
    [
      "no caps at all",
      {
        ...START,
        perPayoutCapPaise: null,
        platformDailyCapPaise: null,
        expertDailyCapPaise: null,
        autoApproveLimitPaise: 10_000_000,
      },
      null,
    ],
    [
      "a cap below ₹250",
      { ...START, expertDailyCapPaise: 24_999 },
      "A cap cannot be below ₹250, the smallest payout.",
    ],
    [
      "a limit above the cap per payout",
      { ...START, autoApproveLimitPaise: 500_001 },
      "The automatic-approval limit cannot be above the cap per payout.",
    ],
    [
      "a daily cap below the cap per payout",
      { ...START, expertDailyCapPaise: 400_000 },
      "A daily cap cannot be below the cap per payout.",
    ],
  ])("%s", (_name, values, expected) => {
    expect(payoutControlsProblem(values)).toBe(expected);
  });
});

describe("payoutControlsPatchSchema", () => {
  const parse = (body: unknown) => payoutControlsPatchSchema.safeParse(body);

  it("takes whole paise and NULL for no cap", () => {
    expect(
      parse({
        autoApproveLimitPaise: 250_000,
        perPayoutCapPaise: null,
        reason: "raise for everyone",
      }).success,
    ).toBe(true);
  });

  it.each([
    ["a cap below ₹250", { perPayoutCapPaise: 24_999 }],
    ["a fractional paise amount", { platformDailyCapPaise: 2_500_000.5 }],
    ["a NULL automatic limit", { autoApproveLimitPaise: null }],
    ["an unknown key", { payoutsStopped: true }],
  ])("refuses %s", (_name, body) => {
    expect(parse({ ...body, reason: "bounds check" }).success).toBe(false);
  });
});
