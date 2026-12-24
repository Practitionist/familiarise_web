import type { CSSProperties } from "react";

import { SHEET_THEME } from "@/app/explore/experts/components/sheet-theme";

/**
 * The booking dialogs are portalled outside the page's Shell, so they carry its
 * colours themselves, and keep the light tokens in the shared pickers.
 */
export const DIALOG_THEME = {
  className: SHEET_THEME.className,
  style: {
    ...SHEET_THEME.style,
    "--background": "0 0% 100%",
    "--foreground": "0 0% 9%",
    "--card": "0 0% 100%",
    "--primary": "339 74% 24%",
    "--primary-foreground": "0 0% 100%",
    "--muted": "0 0% 96%",
    "--muted-foreground": "0 0% 36%",
    "--border": "0 0% 86%",
    "--input": "0 0% 55%",
    "--ring": "339 74% 24%",
  } as CSSProperties,
};

/** The dialog's box: centred, inside a gutter, only its middle scrolling. */
export const DIALOG_BOX =
  "flex max-h-[min(calc(100dvh-1.25rem),52rem)] w-[calc(100vw-1.25rem)] flex-col gap-0 overflow-hidden rounded-[26px] border-0 p-0 shadow-2xl sm:rounded-[26px] [&>button]:right-3 [&>button]:top-3 [&>button]:flex [&>button]:h-11 [&>button]:w-11 [&>button]:items-center [&>button]:justify-center [&>button_svg]:h-6 [&>button_svg]:w-6";

export const DIALOG_TITLE =
  "font-headline text-[1.75rem] font-extrabold leading-tight tracking-[-0.03em] sm:text-[2rem]";

export const DIALOG_FOOTER =
  "flex shrink-0 flex-col-reverse gap-2.5 border-t-[1.5px] border-page-line px-4 py-4 sm:flex-row sm:justify-end sm:px-6";
