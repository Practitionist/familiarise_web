import Link from "next/link";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { BUTTON, FOCUS } from "./ui";

export function ClosingSection() {
  return (
    <section
      className={cn(
        WRAP,
        "pb-[clamp(3.75rem,7.5vw,7.25rem)] pt-[clamp(4.375rem,9vw,8.75rem)] text-center",
      )}
    >
      <h2 className="text-balance font-headline text-[clamp(2.875rem,9.4vw,14.75rem)] font-extrabold leading-[0.98] tracking-[-0.045em]">
        Who do you wish you could ask?
      </h2>
      <Link
        href="/explore/experts"
        className={cn(
          BUTTON,
          FOCUS,
          "mt-8 border-page-deep bg-page-deep text-white md:text-[clamp(1rem,1vw,1.5rem)]",
        )}
      >
        Find your expert
      </Link>
    </section>
  );
}
