import type { CSSProperties } from "react";

import { BUTTON, FOCUS_LIGHT } from "@/components/explore/details/styles";
import { hanken } from "@/components/marketing/font";

/**
 * The booking dialogs are black. They are portalled outside the page's Shell,
 * so they carry their colours and headline font themselves, and the tokens the
 * shared steps, summary and pickers read.
 */
export const DIALOG_THEME = {
  className: `${hanken.variable} dark bg-[#111113] text-white ring-1 ring-white/15`,
  style: {
    "--page-deep": "#d4d4d8",
    "--page-soft": "#1f1f23",
    "--page-line": "#34343b",
    "--background": "240 6% 7%",
    "--foreground": "0 0% 98%",
    "--card": "240 5% 11%",
    "--primary": "0 0% 100%",
    "--primary-foreground": "240 6% 7%",
    "--muted": "240 5% 16%",
    "--muted-foreground": "240 5% 72%",
    "--border": "240 5% 22%",
    "--input": "240 4% 46%",
    "--ring": "0 0% 100%",
  } as CSSProperties,
};

export const DIALOG_PRIMARY = `${BUTTON} ${FOCUS_LIGHT} border-white bg-white text-zinc-950 hover:bg-zinc-200`;
export const DIALOG_OUTLINE = `${BUTTON} ${FOCUS_LIGHT} border-zinc-500 bg-transparent text-white hover:bg-white/10`;

/** The dialog's box: centred, inside a gutter, only its middle scrolling. */
export const DIALOG_BOX =
  "flex max-h-[min(calc(100dvh-1.25rem),52rem)] w-[calc(100vw-1.25rem)] flex-col gap-0 overflow-hidden rounded-[26px] border-0 p-0 shadow-2xl sm:rounded-[26px] [&>button]:right-3 [&>button]:top-3 [&>button]:flex [&>button]:h-11 [&>button]:w-11 [&>button]:items-center [&>button]:justify-center [&>button_svg]:h-6 [&>button_svg]:w-6";

export const DIALOG_TITLE =
  "font-headline text-[1.75rem] font-extrabold leading-tight tracking-[-0.03em] sm:text-[2rem]";

export const DIALOG_FOOTER =
  "flex shrink-0 flex-col-reverse gap-2.5 border-t-[1.5px] border-page-line px-4 py-4 sm:flex-row sm:justify-end sm:px-6";
