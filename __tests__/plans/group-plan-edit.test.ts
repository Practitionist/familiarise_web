/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest";

import {
  assertGroupEditPrice,
  minSeatsRefusal,
} from "@/lib/api/plans/group-plan-edit";
import {
  assertScreenShareNotLowered,
  ScreenShareLoweredError,
} from "@/lib/api/plans/screen-share";
import { planEditRefusal } from "@/lib/api/plans/plan-edit-guard";
import {
  PlanPriceBelowFloorError,
  type PlanPriceInput,
} from "@/lib/payments/pricing/price-bounds";

describe("a webinar or class edit", () => {
  const old: PlanPriceInput = {
    kind: "WEBINAR",
    pricePaise: 10_000,
    durationInHours: 1,
    screenShare: "P720",
  };

  it("saves an older plan whose price, length and screen share stay as they are", () => {
    expect(() =>
      assertGroupEditPrice(old, { pricePaise: 10_000 }, false),
    ).not.toThrow();
  });

  it.each([
    ["the price", { pricePaise: 20_000 }],
    ["the length", { durationInHours: 2 }],
    ["the screen share", { screenShare: "P1080" as const }],
  ])("is held to the minimum when it changes %s", (_what, edited) => {
    expect(() => assertGroupEditPrice(old, edited, false)).toThrow(
      PlanPriceBelowFloorError,
    );
  });

  it("is held to the minimum when it publishes a draft unchanged", () => {
    expect(() => assertGroupEditPrice(old, {}, true)).toThrow(
      PlanPriceBelowFloorError,
    );
  });

  it("refuses a minimum group larger than the event", () => {
    expect(minSeatsRefusal(null, 10)).toBeNull();
    expect(minSeatsRefusal(10, 10)).toBeNull();
    expect(minSeatsRefusal(11, 10)?.status).toBe(400);
  });
});

describe("a plan's screen share once it has buyers", () => {
  const db = (buyer: boolean) => ({
    appointment: {
      findFirst: vi.fn(async () => (buyer ? { id: "apt-1" } : null)),
    },
  });
  const change = (
    stored: "P720" | "P1080",
    edited: "NONE" | "P720" | "P1440",
    buyer: boolean,
  ) => {
    const world = db(buyer);
    return {
      world,
      result: assertScreenShareNotLowered(
        world as never,
        { kind: "webinar", id: "plan-1" },
        { stored, edited },
      ),
    };
  };

  it("goes up without asking who bought it", async () => {
    const { world, result } = change("P1080", "P1440", true);
    await expect(result).resolves.toBeUndefined();
    expect(world.appointment.findFirst).not.toHaveBeenCalled();
  });

  it("goes down only while nobody has paid", async () => {
    await expect(change("P1080", "P720", false).result).resolves.toBe(
      undefined,
    );
    await expect(change("P720", "NONE", true).result).rejects.toBeInstanceOf(
      ScreenShareLoweredError,
    );
    expect(planEditRefusal(new ScreenShareLoweredError())?.status).toBe(409);
  });
});
