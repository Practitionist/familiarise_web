"use client";

import { memo, useEffect, useState, type FormEvent } from "react";
import { useDebouncedCallback } from "use-debounce";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/utils/tailwind";

import { FOCUS } from "./theme";

export type SortOption =
  | "recommended"
  | "nameAsc"
  | "nameDesc"
  | "reviewCount"
  | "rating"
  | "trending"
  | "newest";

const SORT_OPTIONS: [SortOption, string][] = [
  ["recommended", "Recommended"],
  ["nameAsc", "Name (A to Z)"],
  ["nameDesc", "Name (Z to A)"],
  ["reviewCount", "Most reviews"],
  ["rating", "Highest rating"],
  ["trending", "Recently reviewed"],
  ["newest", "Newest"],
];

interface SearchBarProps {
  onSearch: (value: string) => void;
  initialSearch?: string;
  label: string;
  placeholder: string;
  /** Adds a Search button, and runs this when the form is sent. */
  onSubmit?: () => void;
  className?: string;
  inputClassName?: string;
}

/**
 * Typing shows at once; `onSearch` waits 300 ms so the listing is fetched once
 * per burst. The text follows `initialSearch`, so removing the chip clears it.
 */
function SearchBarImpl({
  onSearch,
  initialSearch = "",
  label,
  placeholder,
  onSubmit,
  className,
  inputClassName,
}: Readonly<SearchBarProps>) {
  const [localValue, setLocalValue] = useState(initialSearch);

  useEffect(() => {
    setLocalValue(initialSearch);
  }, [initialSearch]);

  const debouncedOnSearch = useDebouncedCallback(onSearch, 300);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    debouncedOnSearch.flush();
    onSubmit?.();
  };

  return (
    <form
      role="search"
      aria-label={label}
      onSubmit={submit}
      className={cn("flex gap-2.5", className)}
    >
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={localValue}
        onChange={(e) => {
          setLocalValue(e.target.value);
          debouncedOnSearch(e.target.value);
        }}
        className={cn(
          "min-h-11 w-full min-w-0 rounded-xl border border-zinc-500 bg-white px-4 text-base placeholder:text-zinc-500",
          FOCUS,
          inputClassName,
        )}
      />
      {onSubmit && (
        <button
          type="submit"
          className={cn(
            "shrink-0 rounded-xl bg-page-deep px-5 font-bold text-white hover:opacity-90 md:min-w-[clamp(7rem,12vw,15rem)]",
            FOCUS,
          )}
        >
          Search
        </button>
      )}
    </form>
  );
}

export const SearchBar = memo(SearchBarImpl);

export function SortSelect({
  value,
  onSort,
}: Readonly<{ value: SortOption; onSort: (option: SortOption) => void }>) {
  return (
    <div className="flex items-center gap-2.5 text-sm font-semibold">
      <span aria-hidden="true" className="hidden md:inline">
        Sort by
      </span>
      <Select
        value={value}
        onValueChange={(next) => {
          const option = SORT_OPTIONS.find(([key]) => key === next);
          if (option) onSort(option[0]);
        }}
      >
        <SelectTrigger
          aria-label="Sort experts by"
          className="h-12 w-[11.5rem] rounded-xl border-zinc-500 bg-white"
        >
          <SelectValue placeholder="Sort by" />
        </SelectTrigger>
        <SelectContent>
          {SORT_OPTIONS.map(([key, label]) => (
            <SelectItem key={key} value={key} className="min-h-11">
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
