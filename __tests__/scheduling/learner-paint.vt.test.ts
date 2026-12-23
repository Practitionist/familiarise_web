/**
 * A learner's grid paints every reason a time cannot be picked as one "Not
 * available" look. Paint only: no state resolves to it and nothing pickable hides.
 */
import { describe, expect, it } from "vitest";
import { buildGridBlocks } from "@/lib/scheduling/grid-blocks";
import {
  BUYER_LEGEND_KEYS,
  NOT_AVAILABLE_LABEL,
  SLOT_STATUS_KEYS,
  SLOT_STATUS_TOKENS,
  paintKeyFor,
  resolveSlotStatusKey,
  slotAudienceFor,
  type SlotStatusKey,
  type SlotVisualFlags,
} from "@/lib/scheduling/interval-status-tokens";
import { ATOM } from "../fixtures/grid-cells";

const ZONE = "America/New_York";
const T = Date.UTC(2030, 5, 12, 14, 0);

const KEPT: SlotStatusKey[] = [
  "available",
  "selected",
  "justTaken",
  "thisEvent",
  "past",
  "unavailable",
  "notAvailable",
];
const COLLAPSED = SLOT_STATUS_KEYS.filter((key) => !KEPT.includes(key));

describe("the paint collapse", () => {
  it("collapses every reason a time cannot be picked, and nothing else", () => {
    expect([...COLLAPSED].sort()).toEqual(
      [
        "fullyBooked",
        "onHold",
        "needsAttention",
        "partiallyBooked",
        "rescheduling",
        "tooSoon",
        "beyondHorizon",
        "limitReached",
        "outsidePeriod",
        "outsideCoHostHours",
      ].sort(),
    );
    for (const key of COLLAPSED) {
      expect(paintKeyFor(key, "learner")).toBe("notAvailable");
    }
    for (const key of KEPT) {
      expect(paintKeyFor(key, "learner")).toBe(key);
    }
  });

  it("leaves a host's grid exactly as resolved", () => {
    for (const key of SLOT_STATUS_KEYS) {
      expect(paintKeyFor(key, "host")).toBe(key);
    }
  });

  it("never hides a state a click can pick", () => {
    for (const key of COLLAPSED) {
      expect(SLOT_STATUS_TOKENS[key].interactive).toBe(false);
    }
    expect(SLOT_STATUS_TOKENS.notAvailable.interactive).toBe(false);
  });

  it("paints the one look in the not-available family with its own glyph", () => {
    expect(SLOT_STATUS_TOKENS.notAvailable).toMatchObject({
      label: NOT_AVAILABLE_LABEL,
      family: "notAvailable",
      icon: "minus",
      fill: "bg-slot-not-available-fill",
      border: "border-slot-not-available-border",
    });
    expect(SLOT_STATUS_TOKENS.notAvailable.pattern).toBeUndefined();
  });

  it("is a look, never a state: no combination of facts resolves to it", () => {
    const bit = (bits: number, index: number) => Boolean(bits & (1 << index));
    // `Required`, so a flag added to the resolver has to be added here too.
    const flagsOf = (bits: number): Required<SlotVisualFlags> => ({
      isSelected: bit(bits, 0),
      isJustTaken: bit(bits, 1),
      isThisEventSlot: bit(bits, 2),
      isRescheduling: bit(bits, 3),
      isBookedForDisplay: bit(bits, 4),
      isNeedsAttention: bit(bits, 5),
      isOnHold: bit(bits, 6),
      isPartiallyBooked: bit(bits, 7),
      isAvailable: bit(bits, 8),
      isOutsidePeriod: bit(bits, 9),
      isTooSoon: bit(bits, 10),
      isBeyondHorizon: bit(bits, 11),
      isLimitReached: bit(bits, 12),
      isOutsideCoHostHours: bit(bits, 13),
      isInPast: bit(bits, 14),
    });
    const seen = new Set<SlotStatusKey>();
    for (let bits = 0; bits < 1 << Object.keys(flagsOf(0)).length; bits += 1) {
      seen.add(resolveSlotStatusKey(flagsOf(bits)));
    }
    expect(seen.has("notAvailable")).toBe(false);
    expect([...seen].sort()).toEqual(
      SLOT_STATUS_KEYS.filter((key) => key !== "notAvailable").sort(),
    );
  });

  it("explains four looks to a learner", () => {
    expect(BUYER_LEGEND_KEYS).toEqual([
      "available",
      "selected",
      "justTaken",
      "notAvailable",
    ]);
  });

  it("reads the audience the way the legend always has", () => {
    expect(slotAudienceFor(undefined, "allocate")).toBe("host");
    expect(slotAudienceFor(undefined, "select")).toBe("learner");
    expect(slotAudienceFor(undefined, "view")).toBe("learner");
    expect(slotAudienceFor(true, "select")).toBe("host");
    expect(slotAudienceFor(false, "allocate")).toBe("learner");
  });
});

describe("blocks under the collapse", () => {
  const cell = (startMs: number, statusKey: SlotStatusKey) => ({
    startMs,
    endMs: startMs + ATOM,
    statusKey,
    stateLabel: SLOT_STATUS_TOKENS[statusKey].label,
    isRequested: false,
    overlapping: [],
  });
  const matrix = [
    [cell(T, "fullyBooked")],
    [cell(T + ATOM, "fullyBooked")],
    [cell(T + 2 * ATOM, "selected")],
  ];

  it("draws a learner no block for booked time, and still one for a pick", () => {
    const blocks = buildGridBlocks(matrix, ZONE, (key) =>
      paintKeyFor(key, "learner"),
    );
    expect(blocks.map((block) => block.statusKey)).toEqual(["selected"]);
  });

  it("draws a host both", () => {
    expect(
      buildGridBlocks(matrix, ZONE).map((block) => block.statusKey),
    ).toEqual(["fullyBooked", "selected"]);
  });
});
