/** WCAG contrast maths and the theme's neutral tokens from `app/globals.css`, shared by the slot palette suites. */
import { readFileSync } from "node:fs";
import path from "node:path";

type Theme = "light" | "dark";

const globalsCss = readFileSync(
  path.join(process.cwd(), "app", "globals.css"),
  "utf8",
);

const channelsOf = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

const hexOf = (channels: number[]) =>
  `#${channels.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;

function luminance(hex: string): number {
  const [r, g, b] = channelsOf(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio between two `#rrggbb` colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `fg` at `alpha` over an opaque `bg`, as the browser composites it. */
export function over(fg: string, bg: string, alpha: number): string {
  const back = channelsOf(bg);
  return hexOf(channelsOf(fg).map((c, i) => alpha * c + (1 - alpha) * back[i]));
}

/** Both declarations of a neutral token (`--card: 0 0% 7%;`): light first, then dark. */
function declarationsOf(token: string): RegExpMatchArray[] {
  const found = [
    ...globalsCss.matchAll(
      new RegExp(`(?<![\\w-])--${token}:\\s*0 0% (\\d+(?:\\.\\d+)?)%;`, "g"),
    ),
  ];
  if (found.length !== 2) {
    throw new Error(
      `Expected a light and a dark neutral --${token}, found ${found.length}`,
    );
  }
  return found;
}

/** A neutral theme token (`card`, `background`, `muted`, `primary`) as `#rrggbb`. */
export function themeGrey(theme: Theme, token: string): string {
  const lightness = Number(declarationsOf(token)[theme === "light" ? 0 : 1][1]);
  const channel = (lightness / 100) * 255;
  return hexOf([channel, channel, channel]);
}

/** The card each theme draws on. */
export const CARD: Record<Theme, string> = {
  light: themeGrey("light", "card"),
  dark: themeGrey("dark", "card"),
};

/** The selector list of the rule that declares the dark `--card`. */
export function darkScopeSelector(): string {
  const dark = declarationsOf("card")[1];
  if (dark.index === undefined) throw new Error("No dark --card declaration");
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
