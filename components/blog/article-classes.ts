/** Article text styles shared by the blog and the help centre; there is no typography plugin. */
export const ARTICLE_BODY_CLASS = "space-y-4 break-words leading-relaxed";
/** Keeps a heading clear of the fixed header, which grows with the announcement and maintenance bars. */
export const HEADING_OFFSET_CLASS =
  "scroll-mt-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem)+1rem)]";
export const ARTICLE_H2_CLASS = `${HEADING_OFFSET_CLASS} pt-4 text-fluid-2xl font-semibold tracking-tight`;
export const ARTICLE_UL_CLASS = "list-disc space-y-2 pl-6";
