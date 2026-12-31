import type { PlanScreenShare } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  assertPlanPriceWithinBounds,
  defaultPriceForSession,
  minPriceForClass,
  minPriceForPack,
  minPriceForSession,
  minPriceForWebinarSeat,
  PlanPriceBelowFloorError,
  type PlanPriceInput,
} from "@/lib/payments/pricing/price-bounds";

describe("one-to-one minimums", () => {
  it.each([
    [30, 49_900, 79_900],
    [31, 79_900, 119_900],
    [45, 79_900, 119_900],
    [46, 99_900, 149_900],
    [60, 99_900, 149_900],
    // Past an hour both grow by the minute, rounded up to the rupee.
    [61, 101_600, 152_400],
    [90, 149_900, 224_900],
    [120, 199_800, 299_800],
  ])("a %i-minute session floors at %i and suggests %i", (min, floor, dflt) => {
    for (const share of ["NONE", "P720"] as const) {
      expect(minPriceForSession(min, share)).toBe(floor);
      expect(defaultPriceForSession(min, share)).toBe(dflt);
    }
  });

  it.each([
    [30, "P1080", 59_900],
    [45, "P1080", 94_900],
    [60, "P1080", 119_900],
    [30, "P1440", 89_900],
    [45, "P1440", 139_900],
    [60, "P1440", 179_900],
  ] as const)("%i minutes shared at %s floors at %i", (min, share, floor) => {
    expect(minPriceForSession(min, share)).toBe(floor);
  });

  it("allows any plan at most 20% under the single-session floor, whatever its length", () => {
    expect(minPriceForPack(45, 3, "P720")).toBe(191_800);
    expect(minPriceForPack(45, 8, "P720")).toBe(511_400);
    expect(minPriceForPack(60, 4, "P720")).toBe(319_700);
    expect(minPriceForPack(60, 144, "P720")).toBe(11_508_500);
    expect(minPriceForPack(60, 4, "P1080")).toBe(383_700);
  });
});

describe("group minimums", () => {
  it.each([
    ["NONE", 34_900, 150_000],
    ["P720", 49_900, 200_000],
    ["P1080", 79_900, 340_000],
    ["P1440", 144_900, 580_000],
  ] as const)(
    "shared at %s: a webinar seat %i, a class of four lessons %i",
    (share, seat, cls) => {
      expect(minPriceForWebinarSeat(60, share)).toBe(seat);
      expect(minPriceForClass(60, 4, share)).toBe(cls);
    },
  );

  it("costs the same up to an hour, then grows by the minute", () => {
    expect(minPriceForWebinarSeat(30, "P720")).toBe(49_900);
    expect(minPriceForWebinarSeat(61, "P720")).toBe(50_800);
    expect(minPriceForWebinarSeat(120, "P720")).toBe(99_800);
    expect(minPriceForClass(90, 4, "P720")).toBe(300_000);
  });
});

describe("what a save is refused for", () => {
  const share: PlanScreenShare = "P720";
  const plans: [string, Omit<PlanPriceInput, "pricePaise">, number, string][] =
    [
      [
        "a session",
        { kind: "SESSION", durationInHours: 0.5, screenShare: share },
        49_900,
        "A 30-minute session must be priced at ₹499 or more.",
      ],
      [
        "a pack",
        {
          kind: "PACK",
          sessionDurationInHours: 1,
          totalSessions: 4,
          screenShare: share,
        },
        319_700,
        "A plan of 4 60-minute sessions must be priced at ₹3,197 or more.",
      ],
      [
        "a webinar",
        { kind: "WEBINAR", durationInHours: 1, screenShare: share },
        49_900,
        "A seat in a 60-minute webinar must be priced at ₹499 or more, or be free.",
      ],
      [
        "a class",
        {
          kind: "CLASS",
          sessionDurationInHours: 1,
          totalSessions: 4,
          screenShare: share,
        },
        200_000,
        "A class of 4 60-minute lessons must be priced at ₹2,000 or more.",
      ],
    ] as never;

  it.each(plans)(
    "%s takes its minimum and refuses one paisa less",
    (_name, plan, floor, message) => {
      const at = (pricePaise: number) => () =>
        assertPlanPriceWithinBounds({ ...plan, pricePaise } as PlanPriceInput);
      expect(at(floor)).not.toThrow();
      expect(at(100_000_000)).not.toThrow();
      expect(at(floor - 1)).toThrow(PlanPriceBelowFloorError);
      expect(at(floor - 1)).toThrow(message);
    },
  );

  it("lets only a webinar be free", () => {
    for (const [name, plan] of plans) {
      const free = () =>
        assertPlanPriceWithinBounds({
          ...plan,
          pricePaise: 0,
        } as PlanPriceInput);
      if (name === "a webinar") expect(free).not.toThrow();
      else expect(free).toThrow(PlanPriceBelowFloorError);
    }
  });

  it("refuses a price sent in rupees", () => {
    expect(() =>
      assertPlanPriceWithinBounds({
        kind: "WEBINAR",
        pricePaise: 499,
        durationInHours: 1,
        screenShare: share,
      }),
    ).toThrow(PlanPriceBelowFloorError);
  });

  it("rejects a non-positive length or session count", () => {
    expect(() => minPriceForSession(0, share)).toThrow(RangeError);
    expect(() => minPriceForPack(60, 0, share)).toThrow(RangeError);
    expect(() => minPriceForClass(60, 1.5, share)).toThrow(RangeError);
  });
});
