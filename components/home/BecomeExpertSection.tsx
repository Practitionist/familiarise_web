import Link from "next/link";

import { cn } from "@/utils/tailwind";

import { EXPERT_POINTS } from "./data";
import { PriceTry } from "./PriceTry";
import { BUTTON, FOCUS, H2 } from "./ui";

export function BecomeExpertSection() {
  return (
    <section
      id="become"
      aria-labelledby="become-heading"
      className="flex scroll-mt-20 flex-col items-start gap-[22px] bg-[linear-gradient(140deg,#d9d9de,#fff_55%,#e9e9ee)] px-4 py-[clamp(3.5rem,6vw,6.25rem)] md:px-8 xl:px-12"
    >
      <h2
        id="become-heading"
        className={cn(H2, "md:text-[clamp(2.125rem,4.4vw,6.75rem)]")}
      >
        Know something worth sharing?
      </h2>
      <p className="max-w-[34em] md:text-[clamp(1.0625rem,1.2vw,1.75rem)]">
        Offer calls, mentorship, classes, webinars or digital products. You set
        your own price and your own hours.
      </p>
      <div className="self-stretch">
        <PriceTry />
      </div>
      <ul className="flex flex-wrap gap-x-7 gap-y-2.5 font-semibold">
        {EXPERT_POINTS.map((point) => (
          <li key={point}>
            <span aria-hidden="true" className="mr-2 text-page-deep">
              ✓
            </span>
            {point}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-3">
        <Link
          href="/become-an-expert"
          className={cn(
            BUTTON,
            FOCUS,
            "border-page-deep bg-page-deep text-white",
          )}
        >
          Apply as an expert
        </Link>
        <Link
          href="#how-it-works"
          className={cn(BUTTON, FOCUS, "border-page-deep text-page-deep")}
        >
          Learn more
        </Link>
      </div>
    </section>
  );
}
