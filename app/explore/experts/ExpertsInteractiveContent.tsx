"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { IExpertCardData } from "@/types/expert";
import { pushUrl } from "@/lib/navigation/history";
import { HEADING, WRAP } from "@/components/marketing/Section";
import type { ExpertStatKey, IPublicStat } from "@/lib/data/public-stats";
import { showsShelves } from "@/lib/explore/shelves";
import { cn } from "@/utils/tailwind";
import {
  useExperts,
  useExpertsFilters,
  useInfiniteScroll,
  useExpertFilterChips,
} from "./hooks";
import type { ExpertsPage } from "./hooks/useExperts";
import { resolveTaxonomyFilters, type IExpertsMetaData } from "./utils";
import StickyFilterBar from "./components/StickyFilterBar";
import StaticTopRows from "./components/StaticTopRows";
import ExpertResults from "./components/ExpertResults";
import ExpertDetailsSheet from "./components/ExpertDetailsSheet";
import { ExpertsHead } from "./components/ExpertsHead";
import { FeaturedExperts } from "./components/FeaturedExperts";
import { FieldGuideBanner } from "./components/FieldGuideBanner";
import { FilterPanel } from "./components/FilterPanel";
import { SearchBar, type SortOption } from "./components/SearchBar";
import { FOCUS } from "./components/theme";

interface ExpertsInteractiveContentProps {
  metadata: IExpertsMetaData | null;
  stats: IPublicStat<ExpertStatKey>[];
  featuredExperts: IExpertCardData[];
  trendingExperts: IExpertCardData[];
  newestExperts: IExpertCardData[];
  firstPage?: ExpertsPage;
}

/** Stands in for the list while nobody is listed. */
function NoExpertsYet() {
  const button = cn(
    "inline-flex min-h-12 items-center rounded-xl border-2 border-page-deep px-5 font-bold",
    FOCUS,
  );
  return (
    <div className="rounded-[20px] bg-page-soft px-7 py-12 md:px-10">
      <h2 className="font-headline text-[clamp(1.625rem,3vw,2.375rem)] font-extrabold leading-tight tracking-[-0.03em]">
        Who are you looking for?
      </h2>
      <p className="mt-2 max-w-[34em]">
        Tell us what you need and we’ll help you look. And if you’re the one
        people ask at work, you can become an expert here.
      </p>
      <div className="mt-6 flex flex-wrap gap-3">
        <Link
          href="/contactus"
          className={cn(button, "bg-page-deep text-white")}
        >
          Tell us what you need
        </Link>
        <Link href="/become-an-expert" className={cn(button, "text-page-deep")}>
          Become an expert
        </Link>
      </div>
    </div>
  );
}

export default function ExpertsInteractiveContent({
  metadata,
  stats,
  featuredExperts,
  trendingExperts,
  newestExperts,
  firstPage,
}: Readonly<ExpertsInteractiveContentProps>) {
  const { filters, updateFilters, clearFilters } = useExpertsFilters();
  const resultsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!metadata) return;
    const patch = resolveTaxonomyFilters(filters, metadata);
    if (patch) updateFilters(patch);
  }, [filters, metadata, updateFilters]);

  // Main listing — keepPreviousData inside the hook keeps stale results
  // visible during refetch.
  const { experts, isLoading, isLoadingMore, isRefetching, hasMore, loadMore } =
    useExperts(filters, firstPage);

  // Sentinel-driven infinite scroll. The hook owns the IntersectionObserver
  // lifecycle (one observer per hasMore/isLoading transition, not one per
  // render).
  const sentinelRef = useInfiniteScroll({
    hasMore,
    isLoading: isLoading || isLoadingMore,
    onLoadMore: loadMore,
  });

  // Active chip array + structured-key removal handler.
  const { chips, removeChip, clearAll } = useExpertFilterChips(
    filters,
    metadata,
    updateFilters,
    clearFilters,
  );

  // Details drawer: selected expert id synced to ?expert=<id> (shareable,
  // back-button closable). Opening/closing pushes a history entry so browser
  // Back closes (or reopens) the sheet, and a popstate listener syncs
  // selectedId both ways. The drawer resolves the id against the loaded list,
  // so list scroll + infinite-query cache are preserved. Deep links to experts
  // beyond the loaded pages resolve once their page loads (or stay closed if
  // the id matches nothing — no single-expert endpoint exists yet).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => {
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      setSelectedId(params.get("expert"));
    };
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, []);
  const selectedExpert = useMemo(
    () =>
      experts.find((c) => c.id === selectedId) ??
      featuredExperts.find((c) => c.id === selectedId) ??
      null,
    [experts, featuredExperts, selectedId],
  );
  const openDetails = useCallback((expert: IExpertCardData) => {
    setSelectedId(expert.id);
    const url = new URL(window.location.href);
    url.searchParams.set("expert", expert.id);
    pushUrl(url.toString());
  }, []);
  const closeDetails = useCallback(() => {
    setSelectedId(null);
    const url = new URL(window.location.href);
    url.searchParams.delete("expert");
    pushUrl(`${url.pathname}${url.search}${url.hash}`);
  }, []);

  // Scroll to the filter bar and results, optionally setting a sort first.
  const scrollToBrowse = useCallback(
    (sort?: SortOption) => {
      if (sort) updateFilters({ sort });
      resultsRef.current?.scrollIntoView({ behavior: "smooth" });
    },
    [updateFilters],
  );

  // Domain grid click → set domain filter + scroll to the results.
  const handleDomainSelect = useCallback(
    (domainId: string) => {
      updateFilters({ domain: domainId, subdomain: null, tags: [] });
      resultsRef.current?.scrollIntoView({ behavior: "smooth" });
    },
    [updateFilters],
  );

  // A link that arrives already filtered (a category page's topic or "Filter all" button) lands on the results.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const arrivesFiltered = ["domain", "subdomain", "tags", "search"].some(
      (key) => params.get(key),
    );
    if (!arrivesFiltered) return;
    const frame = requestAnimationFrame(() =>
      resultsRef.current?.scrollIntoView({ behavior: "auto" }),
    );
    return () => cancelAnimationFrame(frame);
  }, []);

  const selectedFieldName = useMemo(
    () =>
      metadata?.domains.find((domain) => domain.id === filters.domain)?.name ??
      null,
    [metadata, filters.domain],
  );

  const total = metadata?.expertMetadata.totalExperts;
  const resultSummary = useMemo(() => {
    const noun = (n: number) => `${n} ${n === 1 ? "expert" : "experts"}`;
    if (experts.length === 0 && (isLoading || isRefetching)) {
      return "Loading experts";
    }
    // The global total is only honest when NO filter is active. Every filter,
    // expert type included, emits a chip, so none of them can be missed here.
    if (typeof total === "number" && chips.length === 0) return noun(total);
    if (experts.length === 0) return "No experts found";
    return `${experts.length}${hasMore ? "+" : ""} shown`;
  }, [total, chips.length, experts.length, hasMore, isLoading, isRefetching]);

  const nobodyListed = total === 0 && experts.length === 0;
  const shelves = showsShelves(total ?? 0);

  return (
    <>
      <ExpertsHead stats={stats}>
        {!nobodyListed && (
          <SearchBar
            label="Search experts"
            placeholder="Name, skill or specialty"
            initialSearch={filters.search}
            onSearch={(search) => updateFilters({ search })}
            onSubmit={() => scrollToBrowse()}
            inputClassName="min-h-[3.75rem] border-2 border-page-deep text-lg"
          />
        )}
      </ExpertsHead>

      {shelves && (
        <>
          <FeaturedExperts
            experts={featuredExperts}
            onQuickView={openDetails}
          />
          <StaticTopRows
            metadata={metadata}
            trendingExperts={trendingExperts}
            newestExperts={newestExperts}
            onSeeAllSort={scrollToBrowse}
            onDomainSelect={handleDomainSelect}
          />
        </>
      )}
      {/* With no field tiles, a link to #domains still lands on the list. */}
      {!shelves && (
        <div
          id="domains"
          className="scroll-mt-[calc(var(--header-height,5rem)+1rem)]"
        />
      )}

      <section
        id="all-experts"
        aria-label="All experts"
        className={cn(WRAP, "pb-16 pt-9 md:pt-12")}
        style={{
          scrollMarginTop:
            "calc(var(--maintenance-banner-height, 0px) + var(--header-height, 5rem))",
        }}
      >
        {nobodyListed ? (
          <NoExpertsYet />
        ) : (
          <>
            <h2 className={cn(HEADING, "text-[clamp(1.875rem,3vw,2.875rem)]")}>
              All experts
            </h2>
            <p className="mt-1.5 text-zinc-600">
              Compare who they are, what they say and what it costs.
            </p>
            <div
              ref={resultsRef}
              aria-hidden="true"
              className="h-5"
              style={{
                scrollMarginTop:
                  "calc(var(--maintenance-banner-height, 0px) + var(--header-height, 5rem))",
              }}
            />
            <div className="grid gap-x-[clamp(1.75rem,2.4vw,3rem)] lg:grid-cols-[17.5rem_minmax(0,1fr)]">
              <aside aria-label="Filters" className="hidden lg:block">
                <FilterPanel
                  metadata={metadata}
                  filters={filters}
                  updateFilters={updateFilters}
                />
              </aside>
              <div className="min-h-[400px] min-w-0">
                <StickyFilterBar
                  metadata={metadata}
                  filters={filters}
                  updateFilters={updateFilters}
                  chips={chips}
                  onRemoveChip={removeChip}
                  onClearAll={clearAll}
                  resultSummary={resultSummary}
                />
                {selectedFieldName && (
                  <FieldGuideBanner fieldName={selectedFieldName} />
                )}
                <ExpertResults
                  experts={experts}
                  metadata={metadata}
                  isLoading={isLoading}
                  isRefetching={isRefetching}
                  isLoadingMore={isLoadingMore}
                  groupByDomainId={filters.domain}
                  sentinelRef={sentinelRef}
                  onSelect={openDetails}
                  chips={chips}
                  onClearAll={clearAll}
                />
              </div>
            </div>
          </>
        )}
      </section>

      <ExpertDetailsSheet expert={selectedExpert} onClose={closeDetails} />
    </>
  );
}
