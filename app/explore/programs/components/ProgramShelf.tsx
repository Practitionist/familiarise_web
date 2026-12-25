"use client";

import { memo, useRef, type ReactNode } from "react";

import { rowLayout } from "@/lib/explore/shelves";
import type { Program } from "@/lib/explore/programs";
import { cn } from "@/utils/tailwind";

import ProgramCard, { type ProgramBadge } from "./ProgramCard";
import { FOCUS, SHELF_HEADING, TEXT_LINK } from "./styles";

const STRIP =
  "grid snap-x snap-mandatory auto-cols-[84%] grid-flow-col gap-4 overflow-x-auto p-1 md:auto-cols-[calc((100%-1rem)/2)] lg:auto-cols-[calc((100%-3rem)/4)] [@media(min-width:1700px)]:auto-cols-[calc((100%-4rem)/5)]";

const ROUND =
  "inline-grid h-12 w-12 place-items-center rounded-full border-2 border-current text-xl font-bold";

interface ProgramShelfProps {
  title: string;
  id: string;
  programs: Program[];
  variant: "active" | "added";
  badge: ProgramBadge;
  isLoading: boolean;
  viewerOrgs?: Record<string, string>;
  onSeeAll: () => void;
  seeAllLabel: string;
  dark?: boolean;
}

function ProgramShelfImpl({
  title,
  id,
  programs,
  variant,
  badge,
  isLoading,
  viewerOrgs,
  onSeeAll,
  seeAllLabel,
  dark = false,
}: Readonly<ProgramShelfProps>) {
  const strip = useRef<HTMLUListElement>(null);
  const layout = rowLayout(programs.length);
  if (!isLoading && layout === "none") return null;

  const page = (direction: 1 | -1) => {
    const node = strip.current;
    node?.scrollBy({
      left: direction * node.clientWidth * 0.8,
      behavior: "smooth",
    });
  };

  const focus = dark ? "focus-visible:outline-white" : "";
  let items: ReactNode;
  if (isLoading) {
    items = [1, 2, 3, 4].map((i) => (
      <li
        key={i}
        aria-hidden="true"
        className={cn(
          "h-64 rounded-[22px] motion-safe:animate-pulse",
          dark ? "bg-zinc-800" : "bg-zinc-100",
        )}
      />
    ));
  } else {
    items = programs.map((program) => (
      <li key={program.id} className="min-w-0 snap-start">
        <ProgramCard
          program={program}
          variant={variant}
          badge={badge}
          viewerOrgs={viewerOrgs}
        />
      </li>
    ));
  }

  return (
    <section aria-labelledby={id}>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <h2 id={id} className={SHELF_HEADING}>
          {title}
        </h2>
        <div className="flex items-center gap-3.5">
          <button
            type="button"
            onClick={onSeeAll}
            aria-label={seeAllLabel}
            className={cn(TEXT_LINK, focus)}
          >
            See all
          </button>
          {layout === "moving" && (
            <>
              <button
                type="button"
                onClick={() => page(-1)}
                aria-label={`Scroll ${title} back`}
                className={cn(ROUND, FOCUS, focus)}
              >
                ←
              </button>
              <button
                type="button"
                onClick={() => page(1)}
                aria-label={`Scroll ${title} on`}
                className={cn(ROUND, FOCUS, focus)}
              >
                →
              </button>
            </>
          )}
        </div>
      </div>
      <ul ref={strip} className={STRIP}>
        {items}
      </ul>
    </section>
  );
}

const ProgramShelf = memo(ProgramShelfImpl);
export default ProgramShelf;
