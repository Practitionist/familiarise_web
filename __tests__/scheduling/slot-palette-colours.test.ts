/**
 * @jest-environment node
 */

/**
 * The scheduling grid's colours are written once, in `slot-palette.ts`. This
 * suite reads that module for both themes: WCAG contrast against each theme's
 * card, and that Tailwind emits the variables and utilities from it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import postcss from "postcss";
import tailwindcss from "tailwindcss";

import {
  FIT_COUNT_TEXT_CLASS,
  REQUESTED_OUTLINE,
  SLOT_CELL_BASE_CLASS,
  SLOT_STATUS_KEYS,
  SLOT_STATUS_TOKENS,
} from "@/lib/scheduling/interval-status-tokens";
import {
  SLOT_CLOSED_HATCH,
  SLOT_DARK_SCOPE,
  SLOT_FAMILIES,
  SLOT_PALETTE,
  SLOT_THEMES,
  slotCssVariables,
  type SlotFamily,
  type SlotTheme,
} from "@/lib/scheduling/slot-palette";
import tailwindConfig from "@/tailwind.config";
import {
  CARD,
  contrast,
  darkScopeSelector,
  over,
  themeGrey,
} from "../fixtures/slot-contrast";

const CASES = SLOT_THEMES.flatMap((theme) =>
  SLOT_FAMILIES.map((family) => [theme, family] as [SlotTheme, SlotFamily]),
);

describe("slot palette: the cards the grid sits on", () => {
  it("reads white in light and near-black in dark from globals.css", () => {
    expect(CARD).toEqual({ light: "#ffffff", dark: "#121212" });
  });
});

describe("slot palette: contrast in both themes", () => {
  it("only past has no border", () => {
    for (const theme of SLOT_THEMES) {
      expect(
        SLOT_FAMILIES.filter((family) => !SLOT_PALETTE[family][theme].border),
      ).toEqual(["past"]);
    }
  });

  it.each(CASES.filter(([, family]) => family !== "past"))(
    "%s %s: the border clears 3:1 against the card",
    (theme, family) => {
      const { border } = SLOT_PALETTE[family][theme];
      expect(border).not.toBeNull();
      expect(contrast(border as string, CARD[theme])).toBeGreaterThanOrEqual(3);
    },
  );

  it.each(CASES)(
    "%s %s: the text clears 4.5:1 against its fill",
    (theme, family) => {
      const { fill, text } = SLOT_PALETTE[family][theme];
      expect(contrast(text, fill)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(SLOT_THEMES)(
    "%s: the picked fill itself stands out from the card",
    (theme) => {
      expect(
        contrast(SLOT_PALETTE.picked[theme].fill, CARD[theme]),
      ).toBeGreaterThanOrEqual(3);
    },
  );

  it.each(SLOT_THEMES)(
    "%s: this booking is an outline on the card's own tone",
    (theme) => {
      const { fill, border } = SLOT_PALETTE.thisBooking[theme];
      expect(contrast(fill, CARD[theme])).toBeLessThan(1.1);
      expect(contrast(border as string, fill)).toBeGreaterThanOrEqual(7);
    },
  );

  // The "N fit" count is 11px text on the header: the page's background, the
  // muted tint of a day inside the booking's dates, today's 10% primary tint.
  describe.each(SLOT_THEMES)("%s: the fit count", (theme) => {
    // `text-slot-open-text` names the family and which of its colours.
    const [, family, part] =
      /^text-slot-(open)-(border|text)$/.exec(FIT_COUNT_TEXT_CLASS) ?? [];
    const colour =
      part === "border" || part === "text"
        ? SLOT_PALETTE.open[theme][part]
        : null;
    const background = themeGrey(theme, "background");

    it.each([
      ["the header", background],
      ["a day inside the booking's dates", themeGrey(theme, "muted")],
      ["today's column", over(themeGrey(theme, "primary"), background, 0.1)],
      ["a month cell", CARD[theme]],
    ])("clears 4.5:1 on %s", (_where, surface) => {
      expect(family).toBe("open");
      expect(contrast(colour as string, surface)).toBeGreaterThanOrEqual(4.5);
    });
  });

  it.each(SLOT_THEMES)(
    "%s: the closed hatch is decorative, fainter than any border",
    (theme) => {
      expect(contrast(SLOT_CLOSED_HATCH[theme], CARD[theme])).toBeLessThan(3);
    },
  );
});

describe("slot palette: variables", () => {
  it("writes each colour as space-separated channels, per theme", () => {
    expect(slotCssVariables("light")).toMatchObject({
      "--slot-open-fill": "188 246 218",
      "--slot-not-available-border": "82 82 91",
      "--slot-this-booking-text": "24 24 27",
      "--slot-closed-hatch": "212 212 216",
    });
    expect(slotCssVariables("dark")).toMatchObject({
      "--slot-open-fill": "6 86 64",
      "--slot-closed-hatch": "63 63 70",
    });
  });

  it("declares the same variable names in both themes, and none for a missing border", () => {
    const light = Object.keys(slotCssVariables("light"));
    expect(Object.keys(slotCssVariables("dark"))).toEqual(light);
    expect(light).not.toContain("--slot-past-border");
    expect(light).toHaveLength(SLOT_FAMILIES.length * 3 - 1 + 1);
  });

  it("switches to dark under the selector globals.css declares its dark card on", () => {
    expect(SLOT_DARK_SCOPE).toBe(darkScopeSelector());
  });
});

describe("slot palette: Tailwind emits it from the one module", () => {
  const UTILITIES = [
    "bg-slot-open-fill",
    "border-slot-flux-border",
    "text-slot-alert-text",
    "bg-slot-not-available-fill",
    "border-slot-this-booking-border",
    "hover:bg-slot-picked-fill/90",
  ];

  // The app's own config, scanning only the classes named here. Tailwind keeps
  // a class-scoped base rule only when content uses one of its classes, as the
  // app's does for the dark scope.
  let css = "";
  beforeAll(async () => {
    const result = await postcss([
      tailwindcss({
        ...tailwindConfig,
        content: [{ raw: [...UTILITIES, "dark"].join(" ") }],
      }),
    ]).process("@tailwind base;\n@tailwind utilities;", { from: undefined });
    css = result.css;
  }, 60_000);

  const blockOf = (selector: string): string => {
    const start = css.indexOf(`${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf("}", start));
  };

  it.each([["light", ":root"] as const, ["dark", SLOT_DARK_SCOPE] as const])(
    "declares every %s variable under %s",
    (theme, selector) => {
      const block = blockOf(selector);
      for (const [name, channels] of Object.entries(slotCssVariables(theme))) {
        expect(block).toContain(`${name}: ${channels}`);
      }
    },
  );

  it("exposes the families as colour utilities that read the variables", () => {
    expect(css).toMatch(
      /\.bg-slot-open-fill \{[^}]*background-color: rgb\(var\(--slot-open-fill\) \/ var\(--tw-bg-opacity, 1\)\)/,
    );
    expect(css).toMatch(
      /\.border-slot-flux-border \{[^}]*border-color: rgb\(var\(--slot-flux-border\) \/ var\(--tw-border-opacity, 1\)\)/,
    );
    expect(css).toMatch(
      /\.hover\\:bg-slot-picked-fill\\\/90:hover \{[^}]*rgb\(var\(--slot-picked-fill\) \/ 0\.9\)/,
    );
  });

  it("emits a rule for every utility named", () => {
    for (const utility of UTILITIES) {
      expect(css).toContain(utility.replace(/[:/]/g, (c) => `\\${c}`));
    }
  });

  it("scans lib/, where the token classes are written", () => {
    expect(tailwindConfig.content).toContain("./lib/**/*.{js,ts,jsx,tsx,mdx}");
  });
});

describe("slot palette: every class the token table writes is a real utility", () => {
  const written = [
    SLOT_CELL_BASE_CLASS,
    REQUESTED_OUTLINE.className,
    REQUESTED_OUTLINE.swatchClassName,
    ...SLOT_STATUS_KEYS.flatMap((key) => [
      SLOT_STATUS_TOKENS[key].className,
      SLOT_STATUS_TOKENS[key].swatchClassName,
    ]),
  ].join(" ");
  const classes = [...new Set(written.split(/\s+/).filter(Boolean))];

  // A selector with its CSS escapes removed starts with the class it styles:
  // `\2c ` is a comma, any other backslash escapes the character after it.
  const unescape = (selector: string) =>
    selector
      .replace(/\\([0-9a-f]{1,6}) /g, (_, hex: string) =>
        String.fromCodePoint(parseInt(hex, 16)),
      )
      .replace(/\\(.)/g, "$1");
  let selectors: string[] = [];
  beforeAll(async () => {
    const result = await postcss([
      tailwindcss({ ...tailwindConfig, content: [{ raw: written }] }),
    ]).process("@tailwind utilities;", { from: undefined });
    selectors = [];
    result.root.walkRules((rule) => {
      selectors.push(unescape(rule.selector));
    });
  }, 60_000);

  it("names slot utilities at all", () => {
    expect(
      classes.filter((name) => name.includes("slot-")).length,
    ).toBeGreaterThan(20);
  });

  it.each(classes)("%s", (name) => {
    expect(
      selectors.some(
        (selector) =>
          selector === `.${name}` || selector.startsWith(`.${name}:`),
      ),
    ).toBe(true);
  });
});

describe("slot palette: the closed canvas hatch", () => {
  it("draws the palette's hatch line at 135 degrees", async () => {
    const source = readFileSync(
      path.join(process.cwd(), "components", "scheduling", "WeekGrid.tsx"),
      "utf8",
    );
    const hatch = /"(bg-\[repeating-linear-gradient\(135deg[^"]+\])"/.exec(
      source,
    )?.[1];
    expect(hatch).toBeDefined();
    const result = await postcss([
      tailwindcss({ ...tailwindConfig, content: [{ raw: hatch as string }] }),
    ]).process("@tailwind utilities;", { from: undefined });
    expect(result.css).toContain(
      "background-image: repeating-linear-gradient(135deg,rgb(var(--slot-closed-hatch)) 0 1.5px,transparent 1.5px 6px)",
    );
  });
});
