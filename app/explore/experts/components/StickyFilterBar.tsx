"use client";

import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import FilterChips, {
  type ActiveFilter,
} from "@/app/explore/components/FilterChips";
import { cn } from "@/utils/tailwind";

import { SearchBar, SortSelect } from "./SearchBar";
import { FilterPanel } from "./FilterPanel";
import { SHEET_THEME } from "./sheet-theme";
import { FOCUS, TEXT_BUTTON } from "./theme";
import type { IExpertFilters, IExpertsMetaData } from "../utils";

interface StickyFilterBarProps {
  metadata: IExpertsMetaData | null;
  filters: IExpertFilters;
  updateFilters: (partial: Partial<IExpertFilters>) => void;
  chips: ActiveFilter[];
  onRemoveChip: (key: string) => void;
  onClearAll: () => void;
  resultSummary: string;
}

/**
 * The count, sort, filters and chips, pinned under the navbar. Plain elements
 * only: a transformed ancestor would break `position: sticky`.
 */
export default function StickyFilterBar({
  metadata,
  filters,
  updateFilters,
  chips,
  onRemoveChip,
  onClearAll,
  resultSummary,
}: Readonly<StickyFilterBarProps>) {
  return (
    <div
      className="sticky z-30 space-y-2 border-b border-page-line bg-white py-2.5"
      style={{
        top: "calc(var(--maintenance-banner-height, 0px) + var(--header-height, 5rem))",
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3
          aria-live="polite"
          className="font-headline text-[1.375rem] font-extrabold tracking-[-0.03em] md:text-[1.75rem]"
        >
          {resultSummary}
        </h3>
        <div className="flex flex-wrap items-center gap-3">
          <SearchBar
            label="Search this list"
            placeholder="Search this list"
            initialSearch={filters.search}
            onSearch={(search) => updateFilters({ search })}
            className="hidden w-56 lg:flex"
          />
          <Sheet>
            <SheetTrigger
              className={cn(
                "min-h-12 rounded-xl border-2 border-page-deep px-4 font-bold text-page-deep lg:hidden",
                FOCUS,
              )}
            >
              Filters{chips.length > 0 && ` (${chips.length})`}
            </SheetTrigger>
            <SheetContent
              side="bottom"
              hideClose
              aria-describedby={undefined}
              style={SHEET_THEME.style}
              className={SHEET_THEME.className}
            >
              <SheetHeader className="flex-row items-center justify-between space-y-0 px-5 py-3 text-left">
                <SheetTitle className="font-headline text-3xl font-extrabold">
                  Filters
                </SheetTitle>
                <SheetClose className={TEXT_BUTTON}>Close</SheetClose>
              </SheetHeader>
              <div className="px-5 pb-6">
                <FilterPanel
                  metadata={metadata}
                  filters={filters}
                  updateFilters={updateFilters}
                />
                <SheetClose
                  className={cn(
                    "mt-4 min-h-12 w-full rounded-xl bg-page-deep font-bold text-white",
                    FOCUS,
                  )}
                >
                  Show results
                </SheetClose>
              </div>
            </SheetContent>
          </Sheet>
          <SortSelect
            value={filters.sort}
            onSort={(sort) => updateFilters({ sort })}
          />
        </div>
      </div>
      <FilterChips
        filters={chips}
        onRemove={onRemoveChip}
        onClearAll={onClearAll}
      />
    </div>
  );
}
