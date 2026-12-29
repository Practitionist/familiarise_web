import type { ReactNode } from "react";

export const PANEL_BUTTON =
  "inline-flex min-h-12 items-center rounded-xl bg-page-deep px-5 py-2.5 font-bold text-white focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep";
export const PANEL_LINK =
  "inline-flex min-h-11 items-center font-bold underline underline-offset-[5px] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep";

/** What stands where a list would, when there is nothing to list. */
export function WarmPanel({
  title,
  text,
  level: Heading = "h2",
  children,
}: Readonly<{
  title: string;
  text: string;
  level?: "h2" | "h3";
  children: ReactNode;
}>) {
  return (
    <div className="rounded-[20px] bg-page-soft px-7 py-12">
      <Heading className="mb-2 font-headline text-[clamp(1.625rem,3vw,2.375rem)] font-extrabold leading-tight tracking-[-0.03em]">
        {title}
      </Heading>
      <p>{text}</p>
      <div className="mt-5 flex flex-wrap items-center gap-4">{children}</div>
    </div>
  );
}
