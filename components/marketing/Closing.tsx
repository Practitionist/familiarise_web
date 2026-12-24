import { cn } from "@/utils/tailwind";

import { CtaLink } from "./CtaLink";
import { LEAD, WRAP } from "./Section";
import type { Cta } from "./types";

export function Closing({
  title,
  description,
  cta,
  ctaClassName,
}: Readonly<{
  title: string;
  description: string;
  cta: Cta;
  ctaClassName?: string;
}>) {
  return (
    <section className="bg-page-deep py-[clamp(5rem,10vw,9.375rem)] text-white">
      <div className={WRAP}>
        <h2 className="max-w-[10em] text-balance font-headline text-[clamp(2.875rem,7.4vw,7.125rem)] font-extrabold leading-none tracking-[-0.045em]">
          {title}
        </h2>
        <p className={cn(LEAD, "mb-8 mt-6")}>{description}</p>
        <CtaLink cta={cta} inverted className={ctaClassName} />
      </div>
    </section>
  );
}
