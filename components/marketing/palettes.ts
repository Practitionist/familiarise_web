import type { Palette } from "./types";

export const PALETTES = {
  wine: { deep: "#6a1030", soft: "#fde4e8", line: "#e9b7c1" },
  blush: { deep: "#17131a", soft: "#fde4e8", line: "#e9b7c1" },
  cobalt: { deep: "#1b45b4", soft: "#dfe9ff", line: "#a9c1f5" },
  navy: { deep: "#14264f", soft: "#fff0b8", line: "#e2c65a" },
  rose: { deep: "#b3173f", soft: "#ffe3e8", line: "#f2a5b5" },
  ink: { deep: "#2b0a2e", soft: "#ffd6ea", line: "#ff5fa8" },
  butter: { deep: "#1c1a17", soft: "#ffe27a", line: "#e0b92e" },
  charcoal: { deep: "#17131a", soft: "#f3eff1", line: "#cdbfc5" },
} as const satisfies Record<string, Palette>;
