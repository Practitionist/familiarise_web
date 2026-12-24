"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { ChevronsUpDown, Search, X } from "lucide-react";
import { TopicWithCount, ProgramFilters } from "@/lib/explore/programs";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";
import { PlanLevel } from "@prisma/client";
import { memo, useState } from "react";

interface AdvancedFiltersProps {
  filters: ProgramFilters;
  onFiltersChange: (filters: Partial<ProgramFilters>) => void;
  localSearch: string;
  onLocalSearchChange: (value: string) => void;
  selectedLevel: string;
  onLevelChange: (level: string) => void;
  uniqueLevels: PlanLevel[];
  languages: string[];
  topics: TopicWithCount[];
}

/** Bounds in paise, the unit prices are stored and filtered in. */
const PRICE_BANDS = [
  { value: "0-0", min: 0, max: 0 },
  { value: "0-50000", min: 0, max: 50_000 },
  { value: "50000-200000", min: 50_000, max: 200_000 },
  { value: "200000-500000", min: 200_000, max: 500_000 },
  { value: "500000-", min: 500_000, max: undefined },
] as const;

const FIELD_LABEL = "mb-1.5 block text-sm font-semibold";
const FIELD_TRIGGER = "h-12 rounded-xl border-zinc-500 bg-white";

function AdvancedFiltersImpl({
  filters,
  onFiltersChange,
  localSearch,
  onLocalSearchChange,
  selectedLevel,
  onLevelChange,
  uniqueLevels,
  languages,
  topics,
}: AdvancedFiltersProps) {
  const [topicQuery, setTopicQuery] = useState("");
  const [sheetOpen, setSheetOpen] = useState(false);

  const selectedTopicIds = filters.topicIds ?? [];

  const priceFilterActive =
    filters.minPrice !== undefined || filters.maxPrice !== undefined;
  const activeBand = PRICE_BANDS.find(
    (b) => b.min === (filters.minPrice ?? 0) && b.max === filters.maxPrice,
  );
  // A range that is no band (an old bookmark, a hand-edited URL) still filters,
  // so it is shown as selected rather than as "Any price".
  const currentPriceRange = !priceFilterActive
    ? "all"
    : (activeBand?.value ?? "custom");

  const rangeLabel = (min: number, max: number | undefined) => {
    if (max === 0) return "Free";
    if (min === 0 && max !== undefined)
      return `Under ${formatCurrencyAmountDroppingZeroFraction(max, "INR")}`;
    if (max === undefined)
      return `${formatCurrencyAmountDroppingZeroFraction(min, "INR")}+`;
    return `${formatCurrencyAmountDroppingZeroFraction(min, "INR")} – ${formatCurrencyAmountDroppingZeroFraction(max, "INR")}`;
  };

  const handlePriceChange = (value: string) => {
    if (value === "all") {
      onFiltersChange({ minPrice: undefined, maxPrice: undefined });
      return;
    }
    const band = PRICE_BANDS.find((b) => b.value === value);
    if (band) onFiltersChange({ minPrice: band.min, maxPrice: band.max });
  };

  const handleTopicToggle = (topicId: string) => {
    const updated = selectedTopicIds.includes(topicId)
      ? selectedTopicIds.filter((id) => id !== topicId)
      : [...selectedTopicIds, topicId];
    onFiltersChange({ topicIds: updated.length > 0 ? updated : undefined });
  };

  const visibleTopics = topics.filter((t) =>
    t.name.toLowerCase().includes(topicQuery.trim().toLowerCase()),
  );

  const activeCount = [
    selectedTopicIds.length > 0,
    priceFilterActive,
    Boolean(filters.language),
    selectedLevel !== "all",
  ].filter(Boolean).length;

  const fields = (
    <>
      {/* Topics: pick any number without the list closing on each click. */}
      <div>
        <Label className={FIELD_LABEL}>Topics</Label>
        <Popover
          // Inside the phone sheet it must own scrolling, or its list cannot.
          modal={sheetOpen}
          onOpenChange={(open) => !open && setTopicQuery("")}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              className="flex h-12 w-full items-center justify-between gap-2 rounded-xl border border-zinc-500 bg-white px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            >
              <span className="truncate">
                {selectedTopicIds.length > 0
                  ? `${selectedTopicIds.length} selected`
                  : "All topics"}
              </span>
              <ChevronsUpDown
                className="h-4 w-4 shrink-0 opacity-50"
                aria-hidden="true"
              />
            </button>
          </PopoverTrigger>
          <PopoverContent className="z-[1200] w-72 p-2" align="start">
            <Input
              type="search"
              aria-label="Find a topic"
              placeholder="Find a topic"
              value={topicQuery}
              onChange={(e) => setTopicQuery(e.target.value)}
              className="h-9 rounded-lg border-border bg-card"
            />
            <fieldset className="mt-2 max-h-60 min-w-0 overflow-auto">
              <legend className="sr-only">Topics</legend>
              {visibleTopics.map((topic) => (
                <label
                  key={topic.id}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-sm text-foreground hover:bg-muted"
                >
                  <Checkbox
                    checked={selectedTopicIds.includes(topic.id)}
                    onCheckedChange={() => handleTopicToggle(topic.id)}
                  />
                  <span className="flex-1 truncate">{topic.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {topic.programCount}
                  </span>
                </label>
              ))}
              {visibleTopics.length === 0 && (
                <p className="px-2 py-3 text-sm text-muted-foreground">
                  No topics match.
                </p>
              )}
            </fieldset>
          </PopoverContent>
        </Popover>
      </div>

      <div>
        <Label className={FIELD_LABEL}>Price</Label>
        <Select value={currentPriceRange} onValueChange={handlePriceChange}>
          <SelectTrigger aria-label="Price" className={FIELD_TRIGGER}>
            <SelectValue placeholder="Any price" />
          </SelectTrigger>
          <SelectContent className="z-[1200]">
            <SelectItem value="all">Any price</SelectItem>
            {PRICE_BANDS.map((band) => (
              <SelectItem key={band.value} value={band.value}>
                {rangeLabel(band.min, band.max)}
              </SelectItem>
            ))}
            {currentPriceRange === "custom" && (
              <SelectItem value="custom">
                {rangeLabel(filters.minPrice ?? 0, filters.maxPrice)}
              </SelectItem>
            )}
          </SelectContent>
        </Select>
      </div>

      <div>
        <Label className={FIELD_LABEL}>Language</Label>
        <Select
          value={filters.language || "all"}
          onValueChange={(v) =>
            onFiltersChange({ language: v === "all" ? undefined : v })
          }
        >
          <SelectTrigger aria-label="Language" className={FIELD_TRIGGER}>
            <SelectValue placeholder="All languages" />
          </SelectTrigger>
          <SelectContent className="z-[1200]">
            <SelectItem value="all">All languages</SelectItem>
            {languages.map((language) => (
              <SelectItem key={language} value={language}>
                {language}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div>
        <Label className={FIELD_LABEL}>Level</Label>
        <Select value={selectedLevel} onValueChange={onLevelChange}>
          <SelectTrigger aria-label="Level" className={FIELD_TRIGGER}>
            <SelectValue placeholder="All levels" />
          </SelectTrigger>
          <SelectContent className="z-[1200]">
            <SelectItem value="all">All levels</SelectItem>
            {uniqueLevels.map((level) => (
              <SelectItem key={level} value={level}>
                {planLevelLabel(level)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </>
  );

  return (
    <div className="grid gap-3.5 xl:grid-cols-[minmax(0,1fr)_minmax(0,2.4fr)] xl:items-end">
      <div className="flex min-w-0 gap-2">
        <div className="relative min-w-0 flex-1">
          <Search
            className="absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-zinc-500"
            aria-hidden="true"
          />
          <Input
            type="search"
            aria-label="Search programs"
            placeholder="Search programs or experts"
            value={localSearch}
            onChange={(e) => onLocalSearchChange(e.target.value)}
            className={`h-14 rounded-xl border-2 border-page-deep bg-white pl-12 text-base xl:h-12 [&::-webkit-search-cancel-button]:appearance-none ${localSearch ? "pr-12" : "pr-4"}`}
          />
          {localSearch && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => onLocalSearchChange("")}
              className="absolute right-1 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full text-zinc-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
          <SheetTrigger asChild>
            <button
              type="button"
              className="min-h-14 flex-none rounded-xl border-2 border-page-deep px-4 font-bold text-page-deep md:hidden"
            >
              Filters{activeCount > 0 && ` (${activeCount})`}
            </button>
          </SheetTrigger>
          <SheetContent side="bottom">
            <SheetHeader>
              <SheetTitle>Filters</SheetTitle>
            </SheetHeader>
            <div className="mt-4 grid gap-4">{fields}</div>
          </SheetContent>
        </Sheet>
      </div>
      <div className="hidden gap-3.5 md:grid md:grid-cols-4">{fields}</div>
    </div>
  );
}

const AdvancedFilters = memo(AdvancedFiltersImpl);
export default AdvancedFilters;
