/** WCAG contrast maths and the theme cards from `app/globals.css`, shared by the slot palette suites. */

function luminance(hex: string): number {
  const channels = [1, 3, 5].map(
    (i) => parseInt(hex.slice(i, i + 2), 16) / 255,
  );
  const [r, g, b] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio between two `#rrggbb` colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** A grey written as shadcn channels (`0 0% 7%`) → `#121212`. */
function greyHex(lightnessPercent: number): string {
  const channel = Math.round((lightnessPercent / 100) * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${channel}${channel}${channel}`;
}

const CARD_DECLARATION = /--card:\s*0 0% (\d+(?:\.\d+)?)%;/g;

/** The `--card` colour of a theme: the first declaration is light, the second dark. */
export function cardHexOf(globalsCss: string, theme: "light" | "dark"): string {
  const declarations = [...globalsCss.matchAll(CARD_DECLARATION)];
  if (declarations.length !== 2) {
    throw new Error(
      `Expected a light and a dark neutral --card, found ${declarations.length}`,
    );
  }
  return greyHex(Number(declarations[theme === "light" ? 0 : 1][1]));
}

/** The selector list of the rule that declares the dark `--card`. */
export function darkScopeSelectorOf(globalsCss: string): string {
  const declarations = [...globalsCss.matchAll(CARD_DECLARATION)];
  const dark = declarations[1];
  if (dark?.index === undefined) throw new Error("No dark --card declaration");
  const ruleStart = globalsCss.lastIndexOf("{", dark.index);
  const previousEnd = Math.max(
    globalsCss.lastIndexOf("}", ruleStart),
    globalsCss.lastIndexOf("*/", ruleStart) + 1,
  );
  return globalsCss
    .slice(previousEnd + 1, ruleStart)
    .trim()
    .split(/\s*,\s*/)
    .join(", ");
}
