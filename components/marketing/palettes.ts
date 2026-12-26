import type { Palette } from "./types";

export const PALETTES = {
  wine: { deep: "#6a1030", soft: "#fde4e8", line: "#e9b7c1" },
  blush: { deep: "#17131a", soft: "#fde4e8", line: "#e9b7c1" },
  cobalt: { deep: "#1b45b4", soft: "#dfe9ff", line: "#a9c1f5" },
  petrol: { deep: "#0b3d5c", soft: "#d3ecfd", line: "#8ac7e8" },
  cobaltPink: { deep: "#1b45b4", soft: "#fde4e8", line: "#f2a5b5" },
  navy: { deep: "#14264f", soft: "#fff0b8", line: "#e2c65a" },
  rose: { deep: "#b3173f", soft: "#ffe3e8", line: "#f2a5b5" },
  ink: { deep: "#2b0a2e", soft: "#ffd6ea", line: "#ff5fa8" },
  butter: { deep: "#1c1a17", soft: "#ffe27a", line: "#e0b92e" },
  pine: { deep: "#0f4a36", soft: "#dcf3e6", line: "#9ad1b4" },
  business: { deep: "#6a1030", soft: "#f8eef1", line: "#d9c3ca" },
} as const satisfies Record<string, Palette>;
