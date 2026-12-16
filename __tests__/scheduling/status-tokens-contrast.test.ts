/**
 * WCAG 1.4.11 (non-text contrast) and 1.4.1 (use of colour) for the grid's
 * states, computed from the token table and the palette module it paints
 * from, in both themes, plus the vocabulary itself: labels, families, cues.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  NOT_AVAILABLE_REASON_KEYS,
  SLOT_STATUS_KEYS,
  SLOT_STATUS_TOKENS,
  type SlotStatusIconName,
  type SlotStatusKey,
} from "@/lib/scheduling/interval-status-tokens";
import {
  SLOT_PALETTE,
  SLOT_THEMES,
  type SlotFamily,
  type SlotTheme,
} from "@/lib/scheduling/slot-palette";
import { cardHexOf, contrast } from "../fixtures/slot-contrast";

const globalsCss = readFileSync(
  path.join(process.cwd(), "app", "globals.css"),
  "utf8",
);
const CARD: Record<SlotTheme, string> = {
  light: cardHexOf(globalsCss, "light"),
  dark: cardHexOf(globalsCss, "dark"),
};

const ACTIVE = SLOT_STATUS_KEYS.filter(
  (key) => !SLOT_STATUS_TOKENS[key].contrastExempt,
);
const PAINTED = SLOT_STATUS_KEYS.filter(
  (key) => SLOT_STATUS_TOKENS[key].family !== null,
);

const perTheme = (keys: SlotStatusKey[]) =>
  SLOT_THEMES.flatMap((theme) =>
    keys.map((key) => [theme, key] as [SlotTheme, SlotStatusKey]),
  );

const coloursOf = (theme: SlotTheme, key: SlotStatusKey) => {
  const family = SLOT_STATUS_TOKENS[key].family;
  if (!family) throw new Error(`${key} paints nothing`);
  return SLOT_PALETTE[theme][family];
};

describe("the vocabulary", () => {
  const EXPECTED: Record<
    SlotStatusKey,
    [
      label: string,
      family: SlotFamily | null,
      icon: SlotStatusIconName | null,
      selectable: boolean,
    ]
  > = {
    available: ["Open", "open", null, true],
    selected: ["Picked", "picked", "check", true],
    thisEvent: ["This booking", "thisBooking", "person", true],
    fullyBooked: ["Booked", "booked", "lock", false],
    partiallyBooked: ["Partly taken", "flux", null, false],
    rescheduling: ["Being moved", "flux", "move", false],
    justTaken: ["Just taken", "alert", null, false],
    onHold: ["On hold", "flux", "hourglass", false],
    needsAttention: ["Needs attention", "alert", "warning", false],
    tooSoon: ["Too soon", "notAvailable", "clock", false],
    beyondHorizon: ["Too far ahead", "notAvailable", "chevrons", false],
    limitReached: ["Limit reached", "notAvailable", "ban", false],
    outsidePeriod: [
      "Outside this booking's dates",
      "notAvailable",
      "calendar",
      false,
    ],
    outsideCoHostHours: [
      "Outside a co-host's hours",
      "notAvailable",
      "people",
      false,
    ],
    past: ["Past", "past", null, false],
    unavailable: ["Closed", null, null, false],
    // The learner's one look for every reason above; painted, never resolved.
    notAvailable: ["Not available", "notAvailable", "minus", false],
  };

  it("has exactly these states", () => {
    expect([...SLOT_STATUS_KEYS].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(Object.keys(EXPECTED) as SlotStatusKey[])(
    "%s: label, family, icon and whether a click can pick it",
    (key) => {
      const token = SLOT_STATUS_TOKENS[key];
      expect([
        token.label,
        token.family,
        token.icon ?? null,
        token.interactive,
      ]).toEqual(EXPECTED[key]);
    },
  );

  it("paints each family from the palette's own utilities", () => {
    const kebab = (name: string) =>
      name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    for (const key of PAINTED) {
      const token = SLOT_STATUS_TOKENS[key];
      const name = kebab(token.family as SlotFamily);
      expect(token.fill).toBe(`bg-slot-${name}-fill`);
      expect(token.text).toBe(`text-slot-${name}-text`);
      expect(token.border).toBe(
        token.family === "past"
          ? "border-transparent"
          : `border-slot-${name}-border`,
      );
    }
  });

  it("closed time paints nothing of its own", () => {
    expect(SLOT_STATUS_TOKENS.unavailable).toMatchObject({
      family: null,
      fill: "bg-transparent",
      border: "border-transparent",
    });
  });
});

describe("status tokens — non-text contrast (WCAG 1.4.11), both themes", () => {
  it("exempts only the inactive, decorative states", () => {
    expect(
      SLOT_STATUS_KEYS.filter((key) => SLOT_STATUS_TOKENS[key].contrastExempt),
    ).toEqual(["past", "unavailable"]);
  });

  it.each(perTheme(ACTIVE))(
    "%s %s: its border clears 3:1 against the card",
    (theme, key) => {
      const { border } = coloursOf(theme, key);
      expect(border).not.toBeNull();
      expect(contrast(border as string, CARD[theme])).toBeGreaterThanOrEqual(3);
    },
  );

  it.each(perTheme(PAINTED))(
    "%s %s: its text clears 4.5:1 against its own fill",
    (theme, key) => {
      const { fill, text } = coloursOf(theme, key);
      expect(contrast(text, fill)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it("fades no state with opacity, which would undo the measured contrast", () => {
    for (const key of SLOT_STATUS_KEYS) {
      expect(SLOT_STATUS_TOKENS[key].className).not.toMatch(/\bopacity-/);
    }
  });
});

describe("status tokens — never colour alone (WCAG 1.4.1)", () => {
  const cueOf = (key: SlotStatusKey) => {
    const token = SLOT_STATUS_TOKENS[key];
    return token.pattern || token.icon
      ? `${token.pattern ?? ""}|${token.icon ?? ""}`
      : null;
  };

  it.each(ACTIVE.filter((key) => key !== "available"))(
    "%s carries a pattern, a border style or a glyph",
    (key) => {
      expect(cueOf(key)).not.toBeNull();
    },
  );

  it("no two active states share the same non-colour cue", () => {
    const cues = ACTIVE.map(cueOf).filter(Boolean);
    expect(new Set(cues).size).toBe(cues.length);
  });

  it("no two states share a glyph", () => {
    const icons = SLOT_STATUS_KEYS.map(
      (key) => SLOT_STATUS_TOKENS[key].icon,
    ).filter(Boolean);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it("open is the only plain state, so plain itself is its cue", () => {
    expect(cueOf("available")).toBeNull();
  });
});

describe("the not-available reasons", () => {
  it("are too soon, too far ahead, limit reached, outside the dates and outside a co-host's hours", () => {
    expect(NOT_AVAILABLE_REASON_KEYS).toEqual([
      "tooSoon",
      "beyondHorizon",
      "limitReached",
      "outsidePeriod",
      "outsideCoHostHours",
    ]);
  });

  it("share one look and differ only by glyph and words", () => {
    const looks = NOT_AVAILABLE_REASON_KEYS.map((key) => {
      const token = SLOT_STATUS_TOKENS[key];
      return [token.fill, token.border, token.text, token.pattern ?? ""].join(
        " ",
      );
    });
    expect(new Set(looks)).toEqual(
      new Set([
        "bg-slot-not-available-fill border-slot-not-available-border text-slot-not-available-text ",
      ]),
    );
    const icons = NOT_AVAILABLE_REASON_KEYS.map(
      (key) => SLOT_STATUS_TOKENS[key].icon,
    );
    expect(new Set(icons).size).toBe(NOT_AVAILABLE_REASON_KEYS.length);
    const labels = NOT_AVAILABLE_REASON_KEYS.map(
      (key) => SLOT_STATUS_TOKENS[key].label,
    );
    expect(new Set(labels).size).toBe(NOT_AVAILABLE_REASON_KEYS.length);
  });
});
