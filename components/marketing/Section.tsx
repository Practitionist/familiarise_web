import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

const TONES = {
  plain: "",
  soft: "bg-page-soft",
  deep: "bg-page-deep text-white",
} as const;

export const HEADING =
  "text-balance font-headline text-[clamp(2.25rem,4.7vw,6rem)] font-extrabold leading-none tracking-[-0.045em]";
export const SUBHEADING =
  "text-balance font-headline text-[clamp(1.75rem,3vw,3.75rem)] font-extrabold leading-[1.05] tracking-[-0.04em]";
export const LEAD =
  "max-w-[34em] text-fluid-lg md:text-xl md:leading-relaxed [@media(min-width:1700px)]:text-2xl";
/** The same gutters as the navbar, so content lines up with it at any width. */
export const WRAP = "w-full px-4 md:px-8 xl:px-12";

/** A row of cards that fills the width, and scrolls sideways when they do not all fit. */
export const SHELF =
  "-mx-4 grid snap-x auto-cols-[78%] grid-flow-col gap-5 overflow-x-auto px-4 py-1 sm:auto-cols-[minmax(17rem,1fr)] md:-mx-8 md:px-8 xl:-mx-12 xl:px-12";

export function Section({
  title,
  intro,
  tone = "plain",
  flush,
  split,
  children,
}: Readonly<{
  title: string;
  intro?: ReactNode;
  tone?: keyof typeof TONES;
  /** Drops the top padding when the section above is on the same ground. */
  flush?: boolean;
  /** Puts the heading beside the content on wide screens. */
  split?: boolean;
  children: ReactNode;
}>) {
  return (
    <section
      className={cn(
        "py-[clamp(4.25rem,8.5vw,8rem)]",
        flush && "pt-0 md:pt-0",
        TONES[tone],
      )}
    >
      <div
        className={cn(
          WRAP,
          split && "grid gap-8 lg:grid-cols-[1fr_1.5fr] lg:gap-[6vw]",
        )}
      >
        <div>
          <h2 className={cn(HEADING, "max-w-[13em]")}>{title}</h2>
          {intro && <p className={cn(LEAD, "mt-5")}>{intro}</p>}
        </div>
        <div className={cn(!split && "mt-9 md:mt-11")}>{children}</div>
      </div>
    </section>
  );
}
