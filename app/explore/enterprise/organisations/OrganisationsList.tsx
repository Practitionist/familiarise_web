"use client";

import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { ChevronDown, Search } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useDebouncedCallback } from "use-debounce";

import FilterChips, {
  type ActiveFilter,
} from "@/app/explore/components/FilterChips";
import { useUrlSyncedFilters } from "@/app/explore/hooks/useUrlSyncedFilters";
import { FOCUS, OUTLINE, TEXT_LINK } from "@/components/explore/details/styles";
import { LoadFailed } from "@/components/explore/LoadFailed";
import { PANEL_BUTTON, WarmPanel } from "@/components/explore/WarmPanel";
import {
  isOrgListNarrowed,
  ORG_DIRECTORY_TYPES,
  ORG_SORT_LABEL,
  orgFiltersFromSearchParams,
  orgFiltersToSearchParams,
} from "@/lib/explore/organisation-filters";
import {
  DEFAULT_ORGANISATION_FILTERS,
  ORG_BOOKABLE,
  ORG_SORT_OPTIONS,
  ORG_TOOLS_FROM,
  organisationsResponseSchema,
  ORGANISATIONS_PER_PAGE,
  type IOrganisationFilters,
  type OrganisationsResponse,
  type OrgBookable,
} from "@/lib/explore/organisation-types";
import { ORG_DIRECTORY_TYPE_LABEL } from "@/lib/labels/org-labels";
import { cn } from "@/utils/tailwind";

import { OrganisationRows, OrganisationsOpeningSoon } from "./OrganisationRows";

const BASE_PATH = "/explore/enterprise/organisations";

const BOOK_LABEL: Record<OrgBookable, string> = {
  call: "One-to-one calls",
  mentorship: "Mentorship",
  class: "Classes",
  webinar: "Webinars",
  product: "Digital products",
};

async function fetchOrganisations(
  query: string,
  page: number,
  signal: AbortSignal,
): Promise<OrganisationsResponse> {
  const params = new URLSearchParams(query);
  if (page > 1) params.set("page", String(page));
  const response = await fetch(`/api/organizations/public?${params}`, {
    signal,
  });
  if (!response.ok) throw new Error("Failed to load organisations");
  return organisationsResponseSchema.parse(await response.json());
}

function Pick({
  label,
  value,
  options,
  onChange,
  wide,
}: Readonly<{
  label: string;
  value: string;
  options: readonly (readonly [string, string])[];
  onChange: (value: string) => void;
  /** Takes the whole row on a phone. */
  wide?: boolean;
}>) {
  return (
    <div
      className={cn(
        "relative min-w-[9rem] flex-1 md:flex-none",
        wide && "basis-full md:basis-auto",
      )}
    >
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={cn(
          "h-14 w-full appearance-none rounded-xl border-[1.5px] border-zinc-500 bg-white pl-3.5 pr-10 text-[0.9375rem]",
          FOCUS,
        )}
      >
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2"
      />
    </div>
  );
}

function NoMatch({
  search,
  onClear,
}: Readonly<{ search: string; onClear: () => void }>) {
  return (
    <WarmPanel
      title={
        search
          ? `No organisation matches “${search}”`
          : "No organisation matches these filters"
      }
      text={
        search
          ? "Check the spelling, or look for a person instead. Many experts work on their own."
          : "Remove a filter to see more."
      }
    >
      {search && (
        <Link
          href={`/explore/experts?search=${encodeURIComponent(search)}`}
          className={PANEL_BUTTON}
        >
          Search experts instead
        </Link>
      )}
      <button
        type="button"
        onClick={onClear}
        className={search ? TEXT_LINK : PANEL_BUTTON}
      >
        Clear filters
      </button>
    </WarmPanel>
  );
}

export function OrganisationsList({
  initial,
}: Readonly<{ initial: OrganisationsResponse }>) {
  const { filters, updateFilters, clearFilters } =
    useUrlSyncedFilters<IOrganisationFilters>({
      basePath: BASE_PATH,
      defaults: DEFAULT_ORGANISATION_FILTERS,
      fromSearchParams: orgFiltersFromSearchParams,
      toSearchParams: orgFiltersToSearchParams,
    });

  // A local mirror, so typing stays responsive while the query debounces.
  const [searchInput, setSearchInput] = useState(filters.search);
  const pushSearch = useDebouncedCallback((search: string) => {
    updateFilters({ search });
  }, 300);
  useEffect(() => () => pushSearch.cancel(), [pushSearch]);

  const query = orgFiltersToSearchParams(filters);
  const { data, isError, isPlaceholderData, ...list } = useInfiniteQuery({
    queryKey: ["organisations", query],
    queryFn: ({ pageParam, signal }) =>
      fetchOrganisations(query, pageParam, signal),
    initialPageParam: 1,
    getNextPageParam: ({ meta }) =>
      meta.page < meta.totalPages ? meta.page + 1 : undefined,
    // The server rendered the first page of the whole list.
    initialData:
      query === "" ? { pages: [initial], pageParams: [1] } : undefined,
    placeholderData: keepPreviousData,
    staleTime: 2 * 60 * 1000,
  });

  const meta = data?.pages[0]?.meta ?? initial.meta;
  const items = data?.pages.flatMap((page) => page.data) ?? [];
  const narrowed = isOrgListNarrowed(filters);
  const tools = meta.directoryTotal >= ORG_TOOLS_FROM;
  const noun = meta.total === 1 ? "organisation" : "organisations";

  const clearAll = () => {
    pushSearch.cancel();
    setSearchInput("");
    clearFilters();
  };

  const chips: ActiveFilter[] = [
    ...(filters.search
      ? [{ key: "search", label: "Search", value: filters.search }]
      : []),
    ...filters.types.map((type) => ({
      key: type,
      label: "Type",
      value: ORG_DIRECTORY_TYPE_LABEL[type],
    })),
    ...(filters.book
      ? [
          {
            key: "book",
            label: "You can book",
            value: BOOK_LABEL[filters.book],
          },
        ]
      : []),
  ];
  const removeChip = (key: string) => {
    if (key === "search") {
      pushSearch.cancel();
      setSearchInput("");
      updateFilters({ search: "" });
    } else if (key === "book") {
      updateFilters({ book: null });
    } else {
      updateFilters({ types: filters.types.filter((type) => type !== key) });
    }
  };

  let results;
  if (!data) {
    results = isError ? (
      <LoadFailed
        title="We couldn’t load the colleges and academies"
        onRetry={() => list.refetch()}
      />
    ) : (
      <div aria-busy="true" className="space-y-4">
        {["first", "second", "third"].map((row) => (
          <div
            key={row}
            className="h-52 animate-pulse rounded-[20px] bg-zinc-100 motion-reduce:animate-none"
          />
        ))}
      </div>
    );
  } else if (meta.directoryTotal === 0 && !narrowed) {
    results = <OrganisationsOpeningSoon />;
  } else if (items.length === 0) {
    results = <NoMatch search={filters.search} onClear={clearAll} />;
  } else {
    results = (
      <div
        aria-busy={isPlaceholderData}
        className={cn("transition-opacity", isPlaceholderData && "opacity-40")}
      >
        <OrganisationRows items={items} />
      </div>
    );
  }

  return (
    <>
      {(tools || narrowed) && (
        <div className="space-y-4 pb-5">
          {tools && (
            <div
              role="search"
              aria-label="Search organisations"
              className="flex flex-wrap gap-3"
            >
              <div className="relative min-w-0 flex-[1_1_100%] lg:flex-[1_1_20rem]">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-zinc-600"
                />
                <input
                  type="search"
                  aria-label="Search organisations"
                  placeholder="Name, topic or person"
                  maxLength={100}
                  value={searchInput}
                  onChange={(event) => {
                    setSearchInput(event.target.value);
                    pushSearch(event.target.value);
                  }}
                  className={cn(
                    "h-14 w-full min-w-0 rounded-xl border-2 border-page-deep bg-white pl-12 pr-4 text-base placeholder:text-zinc-600",
                    FOCUS,
                  )}
                />
              </div>
              {meta.types.length > 1 && (
                <Pick
                  wide
                  label="Type"
                  value={filters.types.length === 1 ? filters.types[0] : ""}
                  options={[
                    ["", "All types"],
                    ...meta.types.map(
                      (type) => [type, ORG_DIRECTORY_TYPE_LABEL[type]] as const,
                    ),
                  ]}
                  onChange={(value) =>
                    updateFilters({
                      types: ORG_DIRECTORY_TYPES.filter((t) => t === value),
                    })
                  }
                />
              )}
              <Pick
                label="What you can book"
                value={filters.book ?? ""}
                options={[
                  ["", "Anything"],
                  ...ORG_BOOKABLE.map(
                    (kind) => [kind, BOOK_LABEL[kind]] as const,
                  ),
                ]}
                onChange={(value) =>
                  updateFilters({
                    book: ORG_BOOKABLE.find((kind) => kind === value) ?? null,
                  })
                }
              />
              <Pick
                label="Sort by"
                value={filters.sort}
                options={ORG_SORT_OPTIONS.map(
                  (sort) => [sort, ORG_SORT_LABEL[sort]] as const,
                )}
                onChange={(value) =>
                  updateFilters({
                    sort:
                      ORG_SORT_OPTIONS.find((sort) => sort === value) ?? "best",
                  })
                }
              />
            </div>
          )}
          <FilterChips
            filters={chips}
            onRemove={removeChip}
            onClearAll={clearAll}
          />
          {data && (
            <p
              aria-live="polite"
              className="font-headline text-[1.375rem] font-extrabold tracking-[-0.03em] md:text-[1.75rem]"
            >
              {narrowed
                ? `${meta.total} ${noun} of ${meta.directoryTotal}`
                : `${meta.total} ${noun}`}
            </p>
          )}
        </div>
      )}

      {results}

      {data && list.hasNextPage && !isPlaceholderData && (
        <div className="py-8 text-center">
          {list.isFetchNextPageError && (
            <p role="alert" className="mb-3">
              We couldn’t load more. Please try again.
            </p>
          )}
          <button
            type="button"
            disabled={list.isFetchingNextPage}
            onClick={() => list.fetchNextPage()}
            className={OUTLINE}
          >
            {list.isFetchNextPageError
              ? "Try again"
              : `Show ${Math.min(ORGANISATIONS_PER_PAGE, meta.total - items.length)} more`}
          </button>
          <p className="mt-2 text-sm text-zinc-600">
            You’re seeing {items.length} of {meta.total}
          </p>
        </div>
      )}
    </>
  );
}
