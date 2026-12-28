"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { memo, useState, useCallback, useRef, useEffect, useId } from "react";
import { X } from "lucide-react";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";
import type {
  AffiliationType,
  IExpertFilters,
  IExpertsMetaData,
} from "../utils";
import { cn } from "@/utils/tailwind";

import { FOCUS } from "./theme";

const EXPERT_TYPES: {
  value: AffiliationType;
  label: string;
  countKey: "all" | "independent" | "agency";
}[] = [
  { value: null, label: "All experts", countKey: "all" },
  { value: "independent", label: "Independent", countKey: "independent" },
  { value: "agency", label: "Agency or organisation", countKey: "agency" },
];

// The slider works in INR paise, the API filter's unit. ₹50,000 covers the plan
// range with headroom; a ₹500 step keeps dragging snappy.
const MAX_PRICE_PAISE = 5_000_000;
const PRICE_STEP_PAISE = 50_000;

interface FilterPanelProps {
  metadata: IExpertsMetaData | null;
  filters: IExpertFilters;
  updateFilters: (partial: Partial<IExpertFilters>) => void;
}

/**
 * Renamed from FiltersSection. Accepts a single `filters` object plus
 * an `updateFilters(partial)` callback instead of 23 individual setters
 * with inconsistent naming. Internal local state for slider drag and
 * autocomplete dropdowns is unchanged.
 */
function FilterPanelImpl({
  metadata,
  filters,
  updateFilters,
}: FilterPanelProps) {
  const {
    domain: selectedDomain,
    subdomain: selectedSubdomain,
    tags: selectedTags,
    experience: experienceYears,
    minPrice,
    maxPrice,
    minRating,
    companies: selectedCompanies,
    language,
    affiliationType,
  } = filters;
  const affiliationCounts = metadata?.expertMetadata.affiliationCounts;
  // The rail and the sheet can both be mounted, so every id is per instance.
  const uid = useId();

  // Tag autocomplete state
  const [searchTerm, setSearchTerm] = useState("");
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const tagDropdownRef = useRef<HTMLDivElement>(null);

  // Company autocomplete state
  const [companySearchTerm, setCompanySearchTerm] = useState("");
  const [isCompanyDropdownOpen, setIsCompanyDropdownOpen] = useState(false);
  const companyDropdownRef = useRef<HTMLDivElement>(null);

  // Close dropdowns on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        tagDropdownRef.current &&
        !tagDropdownRef.current.contains(e.target as Node)
      ) {
        setIsDropdownOpen(false);
      }
      if (
        companyDropdownRef.current &&
        !companyDropdownRef.current.contains(e.target as Node)
      ) {
        setIsCompanyDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Local slider state for smooth dragging without triggering API calls on every tick
  const [localRange, setLocalRange] = useState<[number, number]>([
    minPrice ?? 0,
    maxPrice ?? MAX_PRICE_PAISE,
  ]);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Local experience state with debounce
  const [localExperience, setLocalExperience] = useState(experienceYears);
  const expDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync local state when external props change (e.g. filter chip removal)
  useEffect(() => {
    setLocalRange([minPrice ?? 0, maxPrice ?? MAX_PRICE_PAISE]);
  }, [minPrice, maxPrice]);

  useEffect(() => {
    setLocalExperience(experienceYears);
  }, [experienceYears]);

  const handleSliderChange = useCallback(
    (value: number[]) => {
      const [newMin, newMax] = value as [number, number];
      setLocalRange([newMin, newMax]);

      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        const isDefault = newMin === 0 && newMax === MAX_PRICE_PAISE;
        updateFilters({
          minPrice: isDefault ? undefined : newMin,
          maxPrice: isDefault ? undefined : newMax,
        });
      }, 300);
    },
    [updateFilters],
  );

  const handleDomainChange = (value: string) => {
    updateFilters({
      domain: value === "all" ? null : value,
      subdomain: null,
      tags: [],
    });
    setSearchTerm("");
  };

  const handleSubdomainChange = (value: string) => {
    updateFilters({ subdomain: value === "all" ? null : value });
  };

  const handleTagSelect = (tag: string) => {
    if (!selectedTags.includes(tag)) {
      updateFilters({ tags: [...selectedTags, tag] });
    }
    setIsDropdownOpen(false);
    setSearchTerm("");
  };

  const handleTagRemove = (tag: string) => {
    updateFilters({ tags: selectedTags.filter((t) => t !== tag) });
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearchTerm(e.target.value);
    setIsDropdownOpen(true);
  };

  const handleCompanySelect = (company: string) => {
    if (!selectedCompanies.includes(company)) {
      updateFilters({ companies: [...selectedCompanies, company] });
    }
    setIsCompanyDropdownOpen(false);
    setCompanySearchTerm("");
  };

  const handleCompanyRemove = (company: string) => {
    updateFilters({
      companies: selectedCompanies.filter((c) => c !== company),
    });
  };

  const handleCompanyInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setCompanySearchTerm(e.target.value);
    setIsCompanyDropdownOpen(true);
  };

  const RATING_OPTIONS = [4.5, 4.0, 3.5, 3.0] as const;

  const handleLanguageChange = (value: string) => {
    updateFilters({ language: value === "all" ? undefined : value });
  };

  const filteredTags =
    metadata?.tags.filter((tag) => {
      if (selectedDomain && tag.domainId !== selectedDomain) return false;
      if (!searchTerm) return true;
      if (selectedTags.includes(tag.name)) return false;
      return tag.name.toLowerCase().includes(searchTerm.toLowerCase());
    }) || [];

  const filteredCompanies =
    metadata?.availableCompanies?.filter((company) => {
      if (selectedCompanies.includes(company)) return false;
      if (!companySearchTerm) return true;
      return company.toLowerCase().includes(companySearchTerm.toLowerCase());
    }) || [];

  const facet = "border-b border-page-line py-4 first:pt-0";
  const label = "mb-1.5 block text-sm font-semibold";
  const control =
    "h-12 w-full rounded-xl border border-zinc-500 bg-white px-3 text-base";
  const listbox =
    "absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-xl border border-page-deep bg-white p-1.5 shadow-xl";
  const option = cn(
    "min-h-11 w-full rounded-lg px-3 text-left text-[0.9375rem] hover:bg-page-soft",
    FOCUS,
  );
  const picked = (values: string[], remove: (value: string) => void) =>
    values.length > 0 && (
      <div className="mt-2 flex flex-wrap gap-2">
        {values.map((value) => (
          <button
            key={value}
            type="button"
            aria-label={`Remove ${value}`}
            onClick={() => remove(value)}
            className={cn(
              "inline-flex min-h-11 items-center gap-1.5 rounded-full bg-page-deep px-3.5 text-sm font-semibold text-white",
              FOCUS,
            )}
          >
            {value}
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        ))}
      </div>
    );
  const ratingClass = (on: boolean) =>
    cn(
      "min-h-11 min-w-14 rounded-full border border-zinc-500 px-3 text-sm font-semibold",
      on && "border-page-deep bg-page-deep text-white",
      FOCUS,
    );
  const rupees = formatCurrencyAmountDroppingZeroFraction;

  return (
    <div>
      {/* Expert type: independent vs hosted by an agency or organisation */}
      <div className={facet}>
        <span className={label}>Expert type</span>
        <RadioGroup
          aria-label="Expert type"
          value={affiliationType ?? "all"}
          onValueChange={(next) =>
            updateFilters({
              affiliationType:
                EXPERT_TYPES.find((t) => (t.value ?? "all") === next)?.value ??
                null,
            })
          }
          className="gap-0"
        >
          {EXPERT_TYPES.map(({ value, label: text, countKey }) => {
            const id = `${uid}-type-${value ?? "all"}`;
            const count = affiliationCounts?.[countKey];
            return (
              <label
                key={id}
                htmlFor={id}
                className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[0.9375rem]"
              >
                <RadioGroupItem id={id} value={value ?? "all"} />
                <span className="flex-1">{text}</span>
                {typeof count === "number" && (
                  <span className="tabular-nums text-zinc-600">{count}</span>
                )}
              </label>
            );
          })}
        </RadioGroup>
      </div>

      <div className={facet}>
        <span className={label}>Field</span>
        <Select
          value={selectedDomain || "all"}
          onValueChange={handleDomainChange}
        >
          <SelectTrigger aria-label="Field" className={control}>
            <SelectValue placeholder="All fields" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All fields</SelectItem>
            {metadata?.domains.map((domain) => (
              <SelectItem key={domain.id} value={domain.id}>
                {domain.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className={facet}>
        <span className={label}>Specialty</span>
        <Select
          disabled={!selectedDomain}
          value={selectedSubdomain || "all"}
          onValueChange={handleSubdomainChange}
        >
          <SelectTrigger
            aria-label="Specialty"
            className={cn(control, "disabled:opacity-60")}
          >
            <SelectValue
              placeholder={
                selectedDomain ? "All specialties" : "Pick a field first"
              }
            />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All specialties</SelectItem>
            {metadata?.subdomains
              .filter((subdomain) => subdomain.domainId === selectedDomain)
              .map((subdomain) => (
                <SelectItem key={subdomain.id} value={subdomain.id}>
                  {subdomain.name}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      </div>

      <div className={facet}>
        <label htmlFor={`${uid}-skills`} className={label}>
          Skills
        </label>
        <div className="relative" ref={tagDropdownRef}>
          <input
            id={`${uid}-skills`}
            className={cn(control, "disabled:opacity-60", FOCUS)}
            placeholder={selectedDomain ? "Type a skill" : "Pick a field first"}
            type="text"
            autoComplete="off"
            value={searchTerm}
            onChange={handleInputChange}
            onFocus={() => setIsDropdownOpen(true)}
            disabled={!selectedDomain}
          />
          {isDropdownOpen && filteredTags.length > 0 && (
            <div className={listbox}>
              {filteredTags.map((tag) => (
                <button
                  key={tag.id}
                  type="button"
                  className={option}
                  onClick={() => handleTagSelect(tag.name)}
                >
                  {tag.name}
                </button>
              ))}
            </div>
          )}
        </div>
        {picked(selectedTags, handleTagRemove)}
      </div>

      <div className={facet}>
        <label htmlFor={`${uid}-years`} className={label}>
          Minimum years: {localExperience === 30 ? "30+" : localExperience}
        </label>
        <input
          id={`${uid}-years`}
          type="range"
          min="0"
          max="30"
          value={localExperience}
          onChange={(e) => {
            const val = Number(e.target.value);
            setLocalExperience(val);
            if (expDebounceRef.current) clearTimeout(expDebounceRef.current);
            expDebounceRef.current = setTimeout(() => {
              updateFilters({ experience: val });
            }, 300);
          }}
          className={cn("h-11 w-full cursor-pointer accent-page-deep", FOCUS)}
        />
      </div>

      <div className={facet}>
        <span className={label}>Minimum rating</span>
        <div className="flex flex-wrap gap-1.5">
          {RATING_OPTIONS.map((rating) => (
            <button
              key={rating}
              type="button"
              aria-pressed={minRating === rating}
              onClick={() =>
                updateFilters({
                  minRating: minRating === rating ? undefined : rating,
                })
              }
              className={ratingClass(minRating === rating)}
            >
              {rating.toFixed(1)}+
            </button>
          ))}
          <button
            type="button"
            aria-pressed={minRating === undefined}
            onClick={() => updateFilters({ minRating: undefined })}
            className={ratingClass(minRating === undefined)}
          >
            Any
          </button>
        </div>
      </div>

      <div className={facet}>
        <span className={label}>
          1:1 price: {rupees(localRange[0], "INR")} to{" "}
          {rupees(localRange[1], "INR")}
          {localRange[1] === MAX_PRICE_PAISE && "+"}
        </span>
        <Slider
          aria-label="1:1 price range"
          defaultValue={[0, MAX_PRICE_PAISE]}
          value={localRange}
          min={0}
          max={MAX_PRICE_PAISE}
          step={PRICE_STEP_PAISE}
          onValueChange={handleSliderChange}
          className="min-h-11"
        />
        <p className="text-sm text-zinc-600">Prices are in INR.</p>
      </div>

      <div className={facet}>
        <label htmlFor={`${uid}-company`} className={label}>
          Company, now or before
        </label>
        <div className="relative" ref={companyDropdownRef}>
          <input
            id={`${uid}-company`}
            className={cn(control, FOCUS)}
            placeholder="Type a company"
            type="text"
            autoComplete="off"
            value={companySearchTerm}
            onChange={handleCompanyInputChange}
            onFocus={() => setIsCompanyDropdownOpen(true)}
          />
          {isCompanyDropdownOpen && filteredCompanies.length > 0 && (
            <div className={listbox}>
              {filteredCompanies.map((company) => (
                <button
                  key={company}
                  type="button"
                  className={option}
                  onClick={() => handleCompanySelect(company)}
                >
                  {company}
                </button>
              ))}
            </div>
          )}
        </div>
        {picked(selectedCompanies, handleCompanyRemove)}
      </div>

      <div className={facet}>
        <span className={label}>Language</span>
        <Select value={language || "all"} onValueChange={handleLanguageChange}>
          <SelectTrigger aria-label="Language" className={control}>
            <SelectValue placeholder="Any language" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any language</SelectItem>
            {metadata?.availableLanguages?.map((lang) => (
              <SelectItem key={lang} value={lang}>
                {lang}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

export const FilterPanel = memo(FilterPanelImpl);
