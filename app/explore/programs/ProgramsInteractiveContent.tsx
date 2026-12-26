"use client";

import { PlanLevel } from "@prisma/client";
import Link from "next/link";
import { useCallback, useMemo, useState } from "react";

import { WRAP } from "@/components/marketing/Section";
import { useSession } from "@/lib/auth-client";
import { COMING_UP_ROWS, nextRunByPlan } from "@/lib/explore/upcoming";
import { type Program, type TopicWithCount } from "@/lib/explore/programs";
import type { IPublicStat, ProgramStatKey } from "@/lib/data/public-stats";
import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import { showsShelves } from "@/lib/explore/shelves";
import { cn } from "@/utils/tailwind";
import {
  useCuratedPrograms,
  useInfiniteScroll,
  usePrograms,
  useProgramFilterChips,
  useProgramsFilters,
  useTopicsWithCount,
} from "./hooks";
import type { FirstProgramsPage } from "./hooks/usePrograms";
import { ProgramsHead } from "./components/ProgramsHead";
import ProgramTabs from "./components/ProgramTabs";
import AdvancedFilters from "./components/AdvancedFilters";
import ComingUp from "./components/ComingUp";
import FilterChips from "./components/FilterChips";
import StaticTopRows from "./components/StaticTopRows";
import ProgramResults from "./components/ProgramResults";
import ResultsToolbar from "./components/ResultsToolbar";
import { OpeningSoon } from "@/components/explore/OpeningSoon";
import { PANEL_BUTTON, PANEL_LINK } from "@/components/explore/WarmPanel";
import { SECTION_SPACE, SHELF_HEADING } from "./components/styles";

interface ProgramStats {
  publishedClassCount: number;
  publishedWebinarCount: number;
  enrolledLearnerCount: number;
}

interface ProgramsInteractiveContentProps {
  initialTrending: Program[];
  initialNewest: Program[];
  initialTopics: TopicWithCount[];
  initialStats: ProgramStats;
  /** The figures worth saying at the top of the page. */
  stats?: IPublicStat<ProgramStatKey>[];
  firstPage?: FirstProgramsPage;
  /** Every level in the catalog, read server-side — not just loaded rows. */
  availableLevels?: PlanLevel[];
  /** Every language a listed plan is taught in, read server-side. */
  availableLanguages?: string[];
  /** Classes and webinars that have not started, soonest first. */
  upcoming?: UpcomingProgram[];
}

/** Fewer topics than this make a small catalogue look emptier, not fuller. */
const TOPICS_FROM = 4;

export default function ProgramsInteractiveContent({
  initialTrending,
  initialNewest,
  initialTopics,
  initialStats,
  stats = [],
  firstPage,
  availableLevels = [],
  availableLanguages = [],
  upcoming = [],
}: ProgramsInteractiveContentProps) {
  const { data: session } = useSession();
  const userId = session?.user?.id;

  // All UI state lives in one hook so the orchestrator stays thin.
  const {
    programType,
    handleTabChange,
    filters,
    updateFilters,
    localSearchValue,
    onLocalSearchChange,
    selectedLevel,
    setSelectedLevel,
    viewMode,
    setViewMode,
    clearAll: clearAllFilters,
  } = useProgramsFilters();

  // The viewer's own organisations come from their session, never from the shared page.
  const memberships = session?.user?.organizationMemberships;
  const viewerOrgs = useMemo(
    () =>
      Object.fromEntries(
        (memberships ?? []).map((m) => [m.organizationId, m.organizationName]),
      ),
    [memberships],
  );

  // Data hooks. Curated and topics are pre-warmed via initialData for the
  // default `programType === "all"` query keys; tab switches still trigger
  // normal client fetches via the existing query-key plumbing.
  const { programs, error, isLoading, isRefreshing, hasMore, loadMore } =
    usePrograms(programType, { userId, filters, firstPage });

  const { programs: trendingPrograms, isLoading: trendingLoading } =
    useCuratedPrograms(
      programType,
      "trending",
      8,
      programType === "all" ? initialTrending : undefined,
    );

  const { programs: newPrograms, isLoading: newLoading } = useCuratedPrograms(
    programType,
    "newest",
    8,
    programType === "all" ? initialNewest : undefined,
  );

  const { topics: topicsWithCount, isLoading: topicsLoading } =
    useTopicsWithCount(
      programType,
      programType === "all" ? initialTopics : undefined,
    );

  // Sentinel-driven infinite scroll. Hook owns the IntersectionObserver
  // lifecycle, no per-render disconnect/reconnect.
  const sentinelRef = useInfiniteScroll({
    hasMore,
    isLoading,
    onLoadMore: loadMore,
  });

  // Active filter chips with structured-key removal.
  const clearSearch = useCallback(() => {
    onLocalSearchChange("");
  }, [onLocalSearchChange]);

  const {
    chips,
    removeChip,
    clearAll: clearAllChips,
  } = useProgramFilterChips({
    filters,
    topics: topicsWithCount,
    selectedLevel,
    searchTerm: filters.search ?? "",
    updateFilters,
    setSelectedLevel,
    clearSearch,
    clearAll: clearAllFilters,
  });

  const handleTopicSelect = useCallback(
    (topicId: string) => {
      updateFilters({
        topicIds: filters.topicIds?.includes(topicId)
          ? filters.topicIds
          : [...(filters.topicIds || []), topicId],
      });
      document
        .getElementById("all-programs")
        ?.scrollIntoView({ behavior: "smooth" });
    },
    [filters.topicIds, updateFilters],
  );

  const handleSeeAll = useCallback(
    (sort: "trending" | "newest") => {
      clearAllFilters();
      updateFilters({ sort });
      document
        .getElementById("all-programs")
        ?.scrollIntoView({ behavior: "smooth" });
    },
    [clearAllFilters, updateFilters],
  );

  // The page is cached, so a run in it may have started before this visit.
  const [openedAt] = useState(() => new Date().toISOString());
  const notStarted = useMemo(
    () => upcoming.filter((run) => run.startsAt > openedAt),
    [upcoming, openedAt],
  );
  const tabUpcoming = useMemo(
    () =>
      notStarted
        .filter((p) => programType === "all" || p.type === programType)
        .slice(0, COMING_UP_ROWS),
    [notStarted, programType],
  );
  const nextRuns = useMemo(() => nextRunByPlan(notStarted), [notStarted]);

  const total =
    initialStats.publishedClassCount + initialStats.publishedWebinarCount;
  const tabTotal = {
    all: total,
    class: initialStats.publishedClassCount,
    webinar: initialStats.publishedWebinarCount,
  }[programType];
  const bigCatalogue = showsShelves(total);

  const filtered =
    Boolean(
      filters.topicIds?.length ||
      filters.language ||
      filters.domainId ||
      filters.search ||
      filters.level,
    ) ||
    filters.minPrice !== undefined ||
    filters.maxPrice !== undefined;
  const nothingToFilter =
    !filtered &&
    programs.length === 0 &&
    (tabTotal === 0 || (!isLoading && !isRefreshing && !error));

  const openingSoon = {
    all: "Classes and webinars",
    class: "Classes",
    webinar: "Webinars",
  }[programType];

  return (
    <>
      <ProgramsHead stats={stats}>
        <ProgramTabs activeTab={programType} onTabChange={handleTabChange} />
      </ProgramsHead>

      <ComingUp programs={tabUpcoming} />

      <StaticTopRows
        trendingPrograms={trendingPrograms}
        newPrograms={newPrograms}
        topics={topicsWithCount}
        trendingLoading={trendingLoading}
        newLoading={newLoading}
        topicsLoading={topicsLoading}
        showShelves={bigCatalogue}
        showTopics={bigCatalogue || topicsWithCount.length >= TOPICS_FROM}
        viewerOrgs={viewerOrgs}
        onTopicSelect={handleTopicSelect}
        onSeeAll={handleSeeAll}
      />

      <section
        id="all-programs"
        aria-labelledby="all-programs-heading"
        className={cn(
          WRAP,
          SECTION_SPACE,
          "scroll-mt-[var(--header-height,5rem)]",
        )}
      >
        <h2 id="all-programs-heading" className={cn(SHELF_HEADING, "mb-5")}>
          All programs
        </h2>
        {nothingToFilter ? (
          <OpeningSoon
            level="h3"
            text={`${openingSoon} will be listed here with their dates. Until then, you can talk something through one to one.`}
          >
            <Link href="/explore/experts" className={PANEL_BUTTON}>
              Find an expert for a one-to-one call
            </Link>
            <Link href="/become-an-expert" className={PANEL_LINK}>
              Teach a class or webinar
            </Link>
          </OpeningSoon>
        ) : (
          <>
            <AdvancedFilters
              filters={filters}
              onFiltersChange={updateFilters}
              localSearch={localSearchValue}
              onLocalSearchChange={onLocalSearchChange}
              selectedLevel={selectedLevel}
              onLevelChange={setSelectedLevel}
              uniqueLevels={availableLevels}
              languages={availableLanguages}
              topics={topicsWithCount}
            />
            {chips.length > 0 && (
              <div className="my-3">
                <FilterChips
                  filters={chips}
                  onRemove={removeChip}
                  onClearAll={clearAllChips}
                />
              </div>
            )}
            <ResultsToolbar
              count={programs.length}
              hasMore={hasMore}
              isLoading={isLoading}
              sort={filters.sort}
              onSortChange={(sort) => updateFilters({ sort })}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
            />
            <ProgramResults
              programs={programs}
              isLoading={isLoading}
              isRefreshing={isRefreshing}
              failed={Boolean(error)}
              viewMode={viewMode}
              sentinelRef={sentinelRef}
              viewerOrgs={viewerOrgs}
              upcoming={nextRuns}
              activeFilters={chips.map((chip) => chip.value)}
              onClearFilters={clearAllChips}
            />
          </>
        )}
      </section>
    </>
  );
}
