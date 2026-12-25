"use client";

import { memo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import ExpertMiniCard from "@/components/explore/ExpertMiniCard";
import { SHELF, WRAP } from "@/components/marketing/Section";
import type { RowLayout } from "@/lib/explore/shelves";
import type { IExpertCardData } from "@/types/expert";
import { cn } from "@/utils/tailwind";

import { FOCUS, TEXT_BUTTON } from "./theme";

interface ExpertRowProps {
  title: string;
  /** The section's full name, for screen readers. */
  label: string;
  intro?: string;
  experts: IExpertCardData[];
  badge: "trending" | "new";
  layout: Exclude<RowLayout, "none">;
  onSeeAll: () => void;
}

const ROUND = cn(
  "grid h-12 w-12 place-items-center rounded-full border-2 border-zinc-950",
  FOCUS,
);

/** A shelf of experts: "recently reviewed" drifts past, "newly joined" is scrolled by hand. */
function ExpertRowImpl({
  title,
  label,
  intro,
  experts,
  badge,
  layout,
  onSeeAll,
}: Readonly<ExpertRowProps>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(false);
  const moving = layout === "moving" && badge === "trending";

  const scroll = (direction: 1 | -1) => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollBy({
      left: direction * node.clientWidth * 0.8,
      behavior: "smooth",
    });
  };

  const cards = (copy: boolean) => (
    <ul
      className="flex shrink-0 gap-5 pr-5"
      aria-hidden={copy || undefined}
      // React 18 has no `inert` prop, so the repeat is taken out of the tab order here.
      ref={copy ? (node) => node?.setAttribute("inert", "") : undefined}
    >
      {experts.map((expert) => (
        <li
          key={expert.id}
          className={cn("flex", copy && "motion-reduce:hidden")}
        >
          <ExpertMiniCard expert={expert} badge={badge} className="w-[19rem]" />
        </li>
      ))}
    </ul>
  );

  return (
    <section aria-label={label} className="py-9 md:py-12">
      <div
        className={cn(
          WRAP,
          "mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-2",
        )}
      >
        <div>
          <h2 className="font-headline text-[clamp(1.875rem,3vw,2.875rem)] font-extrabold leading-none tracking-[-0.045em]">
            {title}
          </h2>
          {intro && <p className="mt-1.5 text-zinc-600">{intro}</p>}
        </div>
        <div className="flex items-center gap-3.5">
          {moving && (
            <button
              type="button"
              aria-pressed={paused}
              onClick={() => setPaused((was) => !was)}
              className={cn(TEXT_BUTTON, "motion-reduce:hidden")}
            >
              {paused ? "Play" : "Pause"}
            </button>
          )}
          <button
            type="button"
            onClick={onSeeAll}
            aria-label={`See all: ${label}`}
            className={TEXT_BUTTON}
          >
            See all
          </button>
          {layout === "moving" && badge === "new" && (
            <>
              <button
                type="button"
                onClick={() => scroll(-1)}
                aria-label={`Previous: ${label}`}
                className={ROUND}
              >
                <ChevronLeft aria-hidden className="h-5 w-5" />
              </button>
              <button
                type="button"
                onClick={() => scroll(1)}
                aria-label={`Next: ${label}`}
                className={ROUND}
              >
                <ChevronRight aria-hidden className="h-5 w-5" />
              </button>
            </>
          )}
        </div>
      </div>

      {moving ? (
        <div className="overflow-hidden py-1 motion-reduce:overflow-x-auto">
          <div
            className="animate-marquee flex w-max hover:[animation-play-state:paused] focus-within:[animation-play-state:paused]"
            style={{
              animationDuration: `${experts.length * 9}s`,
              animationPlayState: paused ? "paused" : undefined,
            }}
          >
            {cards(false)}
            {cards(true)}
          </div>
        </div>
      ) : (
        <div className={WRAP}>
          <div ref={scrollRef} className={SHELF}>
            {experts.map((expert) => (
              <ExpertMiniCard
                key={expert.id}
                expert={expert}
                badge={badge}
                className="w-auto snap-start"
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

const ExpertRow = memo(ExpertRowImpl);
export default ExpertRow;
