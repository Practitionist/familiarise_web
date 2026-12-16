/**
 * The scheduling grid's colours, written once: a hex per theme for each
 * family's fill, border and text. `tailwind.config.ts` turns them into
 * `--slot-*` variables (light on `:root`, dark under the app's dark scope) and
 * `slot-*` colour utilities, so no component names a hue or a `dark:` variant.
 *
 * Imported by the Tailwind config, so it must stay free of `@/` imports.
 */

export const SLOT_THEMES = ["light", "dark"] as const;
export type SlotTheme = (typeof SLOT_THEMES)[number];

/**
 * What a colour means: green is bookable, amber is in flux, red is act now,
 * ink is yours (solid when picked, an outline for this booking), neutral is
 * not available.
 */
export const SLOT_FAMILIES = [
  "open",
  "flux",
  "alert",
  "booked",
  "notAvailable",
  "past",
  "picked",
  "thisBooking",
] as const;
export type SlotFamily = (typeof SLOT_FAMILIES)[number];

export interface SlotFamilyColours {
  fill: string;
  /** Null where the family draws no border. */
  border: string | null;
  text: string;
}

/** Each family in light and in dark, as the owner approved them. */
export const SLOT_PALETTE: Record<
  SlotFamily,
  Record<SlotTheme, SlotFamilyColours>
> = {
  open: {
    light: { fill: "#bcf6da", border: "#047857", text: "#022c22" },
    dark: { fill: "#065640", border: "#6ee7b7", text: "#ffffff" },
  },
  flux: {
    light: { fill: "#feeca8", border: "#92400e", text: "#451a03" },
    dark: { fill: "#853a0e", border: "#fcd34d", text: "#ffffff" },
  },
  alert: {
    light: { fill: "#fed8dc", border: "#9f1239", text: "#4c0519" },
    dark: { fill: "#941238", border: "#fda4af", text: "#ffffff" },
  },
  booked: {
    light: { fill: "#babac1", border: "#3f3f46", text: "#09090b" },
    dark: { fill: "#62626a", border: "#e4e4e7", text: "#ffffff" },
  },
  notAvailable: {
    light: { fill: "#dcdce0", border: "#52525b", text: "#27272a" },
    dark: { fill: "#484850", border: "#a1a1aa", text: "#f4f4f5" },
  },
  past: {
    light: { fill: "#ececee", border: null, text: "#3f3f46" },
    dark: { fill: "#333338", border: null, text: "#d4d4d8" },
  },
  picked: {
    light: { fill: "#18181b", border: "#18181b", text: "#ffffff" },
    dark: { fill: "#fafafa", border: "#fafafa", text: "#18181b" },
  },
  thisBooking: {
    light: { fill: "#ffffff", border: "#18181b", text: "#18181b" },
    dark: { fill: "#18181b", border: "#fafafa", text: "#fafafa" },
  },
};

/** The line of the hatch drawn on closed time. Decorative, so it sits under 3:1. */
export const SLOT_CLOSED_HATCH: Record<SlotTheme, string> = {
  light: "#d4d4d8",
  dark: "#3f3f46",
};

/** The selector `app/globals.css` declares its dark tokens under. */
export const SLOT_DARK_SCOPE = ".dark, body:has(.onboarding-shell)";

const PARTS = ["fill", "border", "text"] as const;

const kebab = (name: string) =>
  name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** `#bcf6da` → `188 246 218`, the form `rgb(var(--x) / <alpha-value>)` reads. */
function channelsOf(hex: string): string {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(" ");
}

/** One theme's `--slot-*` declarations, for the Tailwind base layer. */
export function slotCssVariables(theme: SlotTheme): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const family of SLOT_FAMILIES) {
    for (const part of PARTS) {
      const hex = SLOT_PALETTE[family][theme][part];
      if (hex) variables[`--slot-${kebab(family)}-${part}`] = channelsOf(hex);
    }
  }
  variables["--slot-closed-hatch"] = channelsOf(SLOT_CLOSED_HATCH[theme]);
  return variables;
}

/**
 * The `slot` entry of Tailwind's colours: `bg-slot-open-fill`,
 * `border-slot-flux-border`, `text-slot-not-available-text` and so on.
 */
export function slotTailwindColors(): Record<
  string,
  string | Record<string, string>
> {
  const colour = (variable: string) => `rgb(var(${variable}) / <alpha-value>)`;
  const colors: Record<string, string | Record<string, string>> = {
    "closed-hatch": colour("--slot-closed-hatch"),
  };
  for (const family of SLOT_FAMILIES) {
    const name = kebab(family);
    const parts: Record<string, string> = {};
    for (const part of PARTS) {
      if (SLOT_PALETTE[family].light[part]) {
        parts[part] = colour(`--slot-${name}-${part}`);
      }
    }
    colors[name] = parts;
  }
  return colors;
}
