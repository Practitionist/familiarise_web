import { Sparkle } from "lucide-react";
import Link from "next/link";

import { WRAP } from "@/components/marketing/Section";
import type { ExpertStatKey, IPublicStat } from "@/lib/data/public-stats";
import { cn } from "@/utils/tailwind";

import { BUTTON, FOCUS_LIGHT, SILVER } from "./ui";

const LABELS: Record<ExpertStatKey, string> = {
  experts: "Active experts",
  rating: "Average rating",
  sessions: "Sessions completed",
};

/** The opening of the black area; the light and dot grid behind it belong to the page. */
export function HeroSection({
  stats,
}: Readonly<{ stats: IPublicStat<ExpertStatKey>[] }>) {
  return (
    <section
      className={cn(
        WRAP,
        "grid min-h-[min(96vh,1200px)] content-center pb-[4.5rem] pt-[7.5rem] text-center",
      )}
    >
      <p className="mb-[30px] inline-flex items-center gap-2.5 justify-self-center rounded-full border border-white/15 bg-white/5 px-[18px] py-2.5 text-[0.9375rem] text-[#c9c9d1]">
        <Sparkle
          aria-hidden="true"
          className="h-4 w-4 flex-none fill-current"
        />
        Every expert is reviewed before they’re listed
      </p>
      <h1 className="text-balance font-headline text-[clamp(2.75rem,6.8vw,10.625rem)] font-extrabold leading-none tracking-[-0.045em]">
        Learn live from{" "}
        <span className={SILVER}>
          people
          <br className="hidden md:block" /> who do the work
        </span>{" "}
        in your field
      </h1>
      <p className="mx-auto mt-7 max-w-[34em] text-[clamp(1.125rem,1.4vw,1.5625rem)] text-[#b4b4bd]">
        Join live classes and webinars, or book one-to-one time with working
        professionals. Book, pay and learn in one place.
      </p>
      <div className="mt-10 flex flex-wrap justify-center gap-3">
        <Link
          href="/explore/experts"
          className={cn(
            BUTTON,
            FOCUS_LIGHT,
            "min-h-[58px] flex-[1_1_200px] border-white bg-white px-8 text-[#111] md:flex-none",
          )}
        >
          Find your expert
        </Link>
        <Link
          href="/become-an-expert"
          className={cn(
            BUTTON,
            FOCUS_LIGHT,
            "min-h-[58px] flex-[1_1_200px] border-white/40 px-8 md:flex-none",
          )}
        >
          Become an expert
        </Link>
      </div>
      {stats.length > 0 && (
        <dl className="mt-[clamp(2.75rem,5vw,5.25rem)] flex justify-center gap-[clamp(2rem,14vw,18.75rem)] border-t border-[#2c2c31] pt-9">
          {stats.map((stat) => (
            <div key={stat.key} className="flex flex-col-reverse">
              <dt className="mt-1.5 text-[0.9375rem] text-[#a9a9b2]">
                {LABELS[stat.key]}
              </dt>
              <dd className="font-headline text-[clamp(2.375rem,3.6vw,4.5rem)] font-extrabold tabular-nums leading-none tracking-[-0.04em]">
                {stat.display}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
