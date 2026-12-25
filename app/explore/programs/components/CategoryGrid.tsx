"use client";

import { memo, useState } from "react";

import type { TopicWithCount } from "@/lib/explore/programs";
import { cn } from "@/utils/tailwind";

import { FOCUS, SHELF_HEADING, TEXT_LINK } from "./styles";

interface CategoryGridProps {
  topics: TopicWithCount[];
  isLoading?: boolean;
  onTopicSelect: (topicId: string) => void;
}

const INITIAL_DISPLAY = 8;

function CategoryGridImpl({
  topics,
  isLoading,
  onTopicSelect,
}: CategoryGridProps) {
  const [expanded, setExpanded] = useState(false);
  if (!isLoading && topics.length === 0) return null;
  const displayed = expanded ? topics : topics.slice(0, INITIAL_DISPLAY);

  return (
    <section aria-labelledby="browse-topics">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <h2 id="browse-topics" className={SHELF_HEADING}>
          Browse by topic
        </h2>
        {topics.length > INITIAL_DISPLAY && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className={TEXT_LINK}
          >
            {expanded
              ? "Show fewer topics"
              : `View all ${topics.length} topics`}
          </button>
        )}
      </div>
      {isLoading ? (
        <div aria-hidden="true" className="grid gap-3 md:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-24 rounded-[18px] bg-zinc-100 motion-safe:animate-pulse"
            />
          ))}
        </div>
      ) : (
        <ul className="flex flex-wrap gap-x-9 gap-y-1 md:grid md:grid-cols-4 md:gap-3">
          {displayed.map((topic) => (
            <li key={topic.id} className="min-w-0">
              <button
                type="button"
                onClick={() => onTopicSelect(topic.id)}
                className={cn(
                  "min-h-14 text-left font-headline text-2xl font-extrabold tracking-[-0.03em] underline decoration-page-line underline-offset-8 md:flex md:h-full md:min-h-[clamp(6rem,7vw,9.5rem)] md:w-full md:items-end md:justify-between md:gap-3 md:rounded-[18px] md:bg-page-soft md:px-5 md:py-4 md:text-[clamp(1.5rem,2.1vw,2.5rem)] md:no-underline md:hover:bg-page-deep md:hover:text-white",
                  FOCUS,
                )}
              >
                {topic.name}
                <sup className="ml-1 font-sans text-[0.8125rem] font-semibold tracking-normal md:static">
                  {topic.programCount}
                  <span className="sr-only">
                    {topic.programCount === 1 ? " program" : " programs"}
                  </span>
                </sup>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const CategoryGrid = memo(CategoryGridImpl);
export default CategoryGrid;
