import type { ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { SCROLL_MARGIN } from "./styles";

/** The black band that ends a page. It is the footer's black, so nothing may stand between them. */
export function ClosingBand({
  id,
  labelledBy,
  children,
}: Readonly<{ id?: string; labelledBy: string; children: ReactNode }>) {
  return (
    <section
      id={id}
      aria-labelledby={labelledBy}
      className={cn(
        SCROLL_MARGIN,
        "relative isolate overflow-hidden bg-black py-[clamp(3.5rem,6vw,6.875rem)] text-white",
      )}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(#ffffff38_1px,transparent_1.5px)] bg-[length:24px_24px] [mask-image:radial-gradient(ellipse_70%_60%_at_60%_0%,#000_20%,transparent_80%)]"
      />
      <div className={WRAP}>{children}</div>
    </section>
  );
}
