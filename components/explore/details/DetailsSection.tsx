import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import { SCROLL_MARGIN } from "./styles";

/**
 * One section at a time: its heading on the left, its content on the right from
 * `xl`, and the heading on top below that.
 */
export function DetailsSection({
  id,
  title,
  count,
  intro,
  full = false,
  children,
}: Readonly<{
  id: string;
  title: string;
  /** Shown beside the title: how many entries the section lists. */
  count?: number;
  intro?: ReactNode;
  /** Keeps the heading on top at every width, for content that needs the whole column. */
  full?: boolean;
  children: ReactNode;
}>) {
  const headingId = `${id}-heading`;
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className={cn(
        SCROLL_MARGIN,
        "pt-[clamp(3rem,5vw,5.25rem)]",
        !full &&
          "xl:grid xl:grid-cols-[clamp(13.75rem,15.6vw,21.25rem)_minmax(0,1fr)] xl:items-start xl:gap-x-[clamp(1.75rem,2.4vw,3.25rem)]",
      )}
    >
      <h2
        id={headingId}
        className={cn(
          "text-balance font-headline text-[clamp(2rem,2.1vw,3rem)] font-extrabold leading-[1.04] tracking-[-0.04em]",
          full ? "mb-6" : "mb-6 xl:mb-0",
        )}
      >
        {title}
        {count !== undefined && (
          <span className="ml-[0.3em] text-page-deep">{count}</span>
        )}
      </h2>
      <div className="min-w-0">
        {intro && <p className="mb-5 max-w-[34em] text-zinc-600">{intro}</p>}
        {children}
      </div>
    </section>
  );
}
