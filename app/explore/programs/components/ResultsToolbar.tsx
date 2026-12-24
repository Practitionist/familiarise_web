"use client";

import { memo } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/utils/tailwind";

import { FOCUS } from "./styles";

type ViewMode = "grid" | "list";

interface ResultsToolbarProps {
  /** Programs loaded so far. */
  count: number;
  /** More pages exist, so `count` is a floor, not the total. */
  hasMore: boolean;
  isLoading: boolean;
  sort: string | undefined;
  onSortChange: (sort: string | undefined) => void;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
}

const SORT_OPTIONS = [
  { label: "Most active", value: "trending" },
  { label: "Newest", value: "newest" },
  { label: "Price: Low to High", value: "price-asc" },
  { label: "Price: High to Low", value: "price-desc" },
  { label: "Title: A to Z", value: "title-asc" },
  { label: "Title: Z to A", value: "title-desc" },
];

const VIEW_OPTIONS = [
  { mode: "list" as const, label: "List view", text: "List" },
  { mode: "grid" as const, label: "Grid view", text: "Grid" },
];

function resultsSummary(
  count: number,
  hasMore: boolean,
  isLoading: boolean,
): string {
  if (isLoading && count === 0) return "Loading programs…";
  const noun = count === 1 && !hasMore ? "program" : "programs";
  return `${count}${hasMore ? "+" : ""} ${noun}`;
}

/** What sits directly above the results: how many, in what order, shown how. */
function ResultsToolbarImpl({
  count,
  hasMore,
  isLoading,
  sort,
  onSortChange,
  viewMode,
  onViewModeChange,
}: Readonly<ResultsToolbarProps>) {
  return (
    <div className="sticky top-[calc(var(--maintenance-banner-height,0px)+var(--header-height,5rem))] z-10 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b-[1.5px] border-page-line bg-white py-2.5">
      <output className="font-headline text-2xl font-extrabold tracking-[-0.03em] md:text-[1.75rem]">
        {resultsSummary(count, hasMore, isLoading)}
      </output>

      <div className="flex flex-wrap items-center gap-2">
        <span aria-hidden="true" className="hidden text-sm md:inline">
          Sort by
        </span>
        <Select
          value={sort ?? "none"}
          onValueChange={(v) => onSortChange(v === "none" ? undefined : v)}
        >
          <SelectTrigger
            aria-label="Sort programs"
            className="h-11 w-[11.5rem] rounded-xl border-zinc-500 bg-white"
          >
            <SelectValue placeholder="Sort by" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">Default order</SelectItem>
            {SORT_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <fieldset className="flex min-w-0 gap-1.5">
          <legend className="sr-only">Layout</legend>
          {VIEW_OPTIONS.map(({ mode, label, text }) => (
            <button
              key={mode}
              type="button"
              aria-label={label}
              aria-pressed={viewMode === mode}
              className={cn(
                "min-h-11 min-w-14 rounded-full border-[1.5px] border-page-deep px-4 text-sm font-semibold",
                viewMode === mode && "bg-page-deep text-white",
                FOCUS,
              )}
              onClick={() => onViewModeChange(mode)}
            >
              {text}
            </button>
          ))}
        </fieldset>
      </div>
    </div>
  );
}

const ResultsToolbar = memo(ResultsToolbarImpl);
export default ResultsToolbar;
