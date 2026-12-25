export const FOCUS =
  "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep";
export const FOCUS_LIGHT =
  "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white";
/** Add a ground, a text colour and a focus ring. */
export const BUTTON =
  "inline-flex min-h-[3.25rem] items-center justify-center gap-2 rounded-[14px] border-2 border-page-deep px-6 py-3 text-center font-bold leading-tight disabled:cursor-not-allowed disabled:opacity-60";
export const PRIMARY = `${BUTTON} ${FOCUS} bg-page-deep text-white hover:opacity-90`;
export const OUTLINE = `${BUTTON} ${FOCUS} bg-white text-page-deep hover:bg-page-soft`;
export const TEXT_LINK = `inline-flex min-h-11 min-w-11 items-center gap-1.5 font-bold underline underline-offset-[5px] hover:opacity-75 ${FOCUS}`;
export const DISPLAY =
  "font-headline font-extrabold leading-none tracking-[-0.045em]";
/** A heading inside a section. */
export const SUBTITLE =
  "font-headline text-[clamp(1.375rem,1.6vw,2rem)] font-extrabold leading-tight tracking-[-0.03em]";
/** The heading of a list inside a block, in the page's colour so it never reads as one of the points. */
export const LIST_HEADING =
  "font-headline text-[1.375rem] font-extrabold leading-tight tracking-[-0.025em] text-page-deep [@media(min-width:1700px)]:text-[1.625rem]";
/** The silver words of a heading on black. */
export const SILVER =
  "bg-gradient-to-br from-zinc-400 via-white to-zinc-400 bg-clip-text text-transparent";
/** Where a section stops under the header, and under the tabs that narrower screens have. */
export const SCROLL_MARGIN =
  "scroll-mt-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem)+4rem)] [@media(min-width:1600px)]:scroll-mt-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem)+1rem)]";
