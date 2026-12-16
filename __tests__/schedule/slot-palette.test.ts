/**
 * The legend and the grid paint from one table: a swatch can never document a
 * paint the cells do not use, the base cell string cannot fight a token, and
 * no scheduling file names a hue of its own.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  SLOT_CELL_BASE_CLASS,
  SLOT_STATUS_TOKENS,
  BUYER_LEGEND_KEYS,
  CONSULTANT_LEGEND_KEYS,
  NOT_AVAILABLE_REASON_KEYS,
  REQUESTED_OUTLINE,
  legendKeysFor,
  resolveSlotStatusKey,
  slotCellClassName,
  type SlotStatusKey,
} from "@/lib/scheduling/interval-status-tokens";

const KEYS = Object.keys(SLOT_STATUS_TOKENS) as SlotStatusKey[];

const classesOf = (value: string) => value.split(/\s+/).filter(Boolean);

/** Border style and width utilities are a cue, not a colour. */
const BORDER_SHAPES = new Set([
  "border",
  "border-2",
  "border-dashed",
  "border-solid",
  "border-dotted",
]);

/** Every colour utility on an element, ignoring variants like `hover:`. */
const colourUtilities = (value: string, prefix: string) =>
  classesOf(value).filter(
    (name) =>
      !name.includes(":") &&
      name.startsWith(prefix) &&
      !name.startsWith("bg-[") &&
      !BORDER_SHAPES.has(name),
  );

describe("slot palette — cells and legend render the same colours", () => {
  it.each(KEYS)("%s: the cell and its legend swatch share one fill", (key) => {
    const token = SLOT_STATUS_TOKENS[key];
    const swatch = colourUtilities(token.swatchClassName, "bg-");

    expect(swatch).toEqual([token.fill]);
    expect(colourUtilities(slotCellClassName(key), "bg-")).toEqual(swatch);
  });

  it.each(KEYS)(
    "%s: the cell and its legend swatch share one border",
    (key) => {
      const token = SLOT_STATUS_TOKENS[key];
      expect(colourUtilities(slotCellClassName(key), "border-")).toEqual([
        token.border,
      ]);
      expect(colourUtilities(token.swatchClassName, "border-")).toEqual([
        token.border,
      ]);
    },
  );

  it.each(KEYS)("%s: the cell and its swatch share one pattern", (key) => {
    const token = SLOT_STATUS_TOKENS[key];
    for (const name of classesOf(token.pattern ?? "")) {
      expect(classesOf(slotCellClassName(key))).toContain(name);
      expect(classesOf(token.swatchClassName)).toContain(name);
    }
  });

  it("no two states are painted the same way", () => {
    const paints = KEYS.map((key) => {
      const token = SLOT_STATUS_TOKENS[key];
      return `${token.fill}|${token.pattern ?? ""}|${token.icon ?? ""}`;
    });
    expect(new Set(paints).size).toBe(paints.length);
  });

  it("the requested outline is the ink outline, not a hue of its own", () => {
    expect(REQUESTED_OUTLINE.className).toBe(
      "ring-2 ring-inset ring-slot-this-booking-border",
    );
    expect(classesOf(REQUESTED_OUTLINE.swatchClassName)).toEqual([
      "border-2",
      "border-slot-this-booking-border",
      "bg-slot-this-booking-fill",
    ]);
  });
});

describe("slot palette — the base cell string cannot fight the token", () => {
  // Two same-specificity colour utilities resolve by stylesheet order, so a
  // colour in the base string would silently beat the token's.
  it("carries a border width but no border colour", () => {
    expect(classesOf(SLOT_CELL_BASE_CLASS)).toContain("border");
    expect(colourUtilities(SLOT_CELL_BASE_CLASS, "border-")).toEqual([]);
  });

  it("carries no background of its own", () => {
    expect(colourUtilities(SLOT_CELL_BASE_CLASS, "bg-")).toEqual([]);
  });

  // Every non-selectable cell is disabled; a disabled fade would paint the
  // cell weaker than its legend swatch.
  it("does not fade every disabled cell", () => {
    const faders = classesOf(SLOT_CELL_BASE_CLASS).filter((name) =>
      name.startsWith("disabled:opacity-"),
    );
    expect(faders).toEqual([]);
  });

  it("still stops disabled cells being clicked", () => {
    expect(classesOf(SLOT_CELL_BASE_CLASS)).toContain(
      "disabled:pointer-events-none",
    );
  });

  it("gives a selectable cell a pointer and any other the not-allowed cursor", () => {
    expect(classesOf(slotCellClassName("available"))).toContain(
      "cursor-pointer",
    );
    expect(classesOf(slotCellClassName("fullyBooked"))).toContain(
      "cursor-not-allowed",
    );
  });
});

describe("slot palette — closed is flat and off the legend", () => {
  it("carries no fill and no border", () => {
    expect(SLOT_STATUS_TOKENS.unavailable.fill).toBe("bg-transparent");
    expect(SLOT_STATUS_TOKENS.unavailable.border).toBe("border-transparent");
  });

  it("has no legend row", () => {
    expect(CONSULTANT_LEGEND_KEYS).not.toContain("unavailable");
    expect(BUYER_LEGEND_KEYS).not.toContain("unavailable");
  });
});

describe("slot palette — states of one family are told apart without a hue", () => {
  it("the amber states: a hatch, a dashed border with a glyph, a glyph alone", () => {
    expect(SLOT_STATUS_TOKENS.partiallyBooked.pattern).toMatch(
      /repeating-linear-gradient\(45deg/,
    );
    expect(classesOf(slotCellClassName("rescheduling"))).toContain(
      "border-dashed",
    );
    expect(
      classesOf(SLOT_STATUS_TOKENS.rescheduling.swatchClassName),
    ).toContain("border-dashed");
    expect(classesOf(slotCellClassName("partiallyBooked"))).not.toContain(
      "border-dashed",
    );
    expect(SLOT_STATUS_TOKENS.onHold.pattern).toBeUndefined();
    expect(SLOT_STATUS_TOKENS.onHold.icon).toBe("hourglass");
  });

  it("the red states: a strike-through, a warning glyph", () => {
    expect(SLOT_STATUS_TOKENS.justTaken.pattern).toMatch(/linear-gradient/);
    expect(classesOf(slotCellClassName("justTaken"))).toContain("line-through");
    expect(SLOT_STATUS_TOKENS.needsAttention.icon).toBe("warning");
  });

  it("this booking is a 2 px outline on cell and swatch alike", () => {
    expect(classesOf(slotCellClassName("thisEvent"))).toContain("border-2");
    expect(classesOf(slotCellClassName("thisEvent"))).not.toContain("border");
    expect(classesOf(SLOT_STATUS_TOKENS.thisEvent.swatchClassName)).toContain(
      "border-2",
    );
  });

  it("the old per-reason textures are gone", () => {
    for (const key of NOT_AVAILABLE_REASON_KEYS) {
      expect(SLOT_STATUS_TOKENS[key].pattern).toBeUndefined();
    }
  });
});

describe("slot palette — the legend", () => {
  it("lists the host's states with the not-available reasons together, then past", () => {
    expect(CONSULTANT_LEGEND_KEYS).toEqual([
      "available",
      "selected",
      "justTaken",
      "thisEvent",
      "fullyBooked",
      "needsAttention",
      "onHold",
      "partiallyBooked",
      "rescheduling",
      ...NOT_AVAILABLE_REASON_KEYS,
      "past",
    ]);
  });

  it("lists exactly the painted states, in legend order", () => {
    const painted = new Set<SlotStatusKey>([
      "thisEvent",
      "available",
      "unavailable",
    ]);
    expect(legendKeysFor(CONSULTANT_LEGEND_KEYS, painted)).toEqual([
      "available",
      "thisEvent",
    ]);
    expect(legendKeysFor(CONSULTANT_LEGEND_KEYS, null)).toEqual(
      CONSULTANT_LEGEND_KEYS,
    );
  });
});

describe("slot palette — the grid resolves states through the tokens", () => {
  const flags = {
    isSelected: false,
    isThisEventSlot: false,
    isRescheduling: false,
    isBookedForDisplay: false,
    isPartiallyBooked: false,
    isAvailable: false,
    isInPast: false,
  };

  it.each([
    ["selected" as const, { isSelected: true }],
    ["thisEvent" as const, { isThisEventSlot: true }],
    ["rescheduling" as const, { isRescheduling: true }],
    ["fullyBooked" as const, { isBookedForDisplay: true }],
    ["partiallyBooked" as const, { isPartiallyBooked: true }],
    ["available" as const, { isAvailable: true }],
    ["past" as const, { isAvailable: true, isInPast: true }],
    ["outsidePeriod" as const, { isAvailable: true, isOutsidePeriod: true }],
    // Gone is gone, whatever the window.
    [
      "past" as const,
      { isAvailable: true, isOutsidePeriod: true, isInPast: true },
    ],
    ["unavailable" as const, { isOutsidePeriod: true }],
    ["unavailable" as const, {}],
    ["justTaken" as const, { isSelected: true, isJustTaken: true }],
    ["tooSoon" as const, { isAvailable: true, isTooSoon: true }],
    ["limitReached" as const, { isAvailable: true, isLimitReached: true }],
    [
      "outsidePeriod" as const,
      { isAvailable: true, isOutsidePeriod: true, isLimitReached: true },
    ],
    ["past" as const, { isAvailable: true, isInPast: true, isTooSoon: true }],
  ])("resolves to %s", (expected, overrides) => {
    expect(resolveSlotStatusKey({ ...flags, ...overrides })).toBe(expected);
  });
});

describe("slot palette — no scheduling file names a hue of its own", () => {
  // A source scan, deliberately: no assertion about the tokens can see a
  // component writing a colour by hand beside them.
  const HUE =
    /\b(?:bg|text|border|ring|from|to|via|fill|stroke)-(?:emerald|green|rose|red|amber|yellow|orange|indigo|sky|blue|slate|gray|zinc)-\d{2,3}\b|theme\(colors\./;

  it.each([
    ["lib", "scheduling", "interval-status-tokens.ts"],
    ["components", "scheduling", "SlotStatusLegend.tsx"],
    ["components", "scheduling", "SlotStatusIcon.tsx"],
    ["components", "scheduling", "MobileDayListPicker.tsx"],
    ["components", "scheduling", "WeekGrid.tsx"],
    ["components", "scheduling", "CalendarSkeletons.tsx"],
  ])("%s/%s/%s", (...segments) => {
    const source = readFileSync(path.join(process.cwd(), ...segments), "utf8");
    expect(source.match(HUE)).toBeNull();
    // The palette's variables and the app's semantic colours switch themes.
    expect(source).not.toMatch(/\bdark:/);
  });

  it("UnifiedCalendar hardcodes none of the retired slot colours", () => {
    const source = readFileSync(
      path.join(
        process.cwd(),
        "components",
        "scheduling",
        "UnifiedCalendar.tsx",
      ),
      "utf8",
    );

    for (const retired of [
      "bg-green-300",
      "bg-green-700",
      "bg-yellow-400",
      "bg-slate-400",
      "bg-gray-300",
      "bg-amber-400",
      "bg-black",
      "text-emerald-800",
      "border border-transparent",
    ]) {
      expect(source).not.toContain(retired);
    }
  });
});
