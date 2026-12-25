import type { CSSProperties } from "react";

import { hanken } from "@/components/marketing/font";
import { PALETTES } from "@/components/marketing/palettes";

/** Sheets are portalled outside the page's Shell, so they carry its colours and headline font themselves. */
export const SHEET_THEME = {
  className: `${hanken.variable} bg-white text-zinc-950`,
  style: {
    "--page-deep": PALETTES.wine.deep,
    "--page-soft": PALETTES.wine.soft,
    "--page-line": PALETTES.wine.line,
  } as CSSProperties,
};
