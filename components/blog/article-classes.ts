/** Article text styles; there is no typography plugin. */
export const ARTICLE_BODY_CLASS =
  "space-y-4 break-words text-[1.0625rem] leading-[1.7]";
/** Keeps a heading clear of the fixed header, which grows with the announcement and maintenance bars. */
export const HEADING_OFFSET_CLASS =
  "scroll-mt-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem)+1rem)]";
export const ARTICLE_H2_CLASS = `${HEADING_OFFSET_CLASS} pt-6 font-headline text-[clamp(1.5rem,2vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em]`;
export const ARTICLE_UL_CLASS =
  "list-disc space-y-2 pl-6 marker:text-page-deep";
