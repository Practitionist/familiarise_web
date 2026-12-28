"use client";

import { PlanLevel } from "@prisma/client";
import Link from "next/link";
import { useCallback, useMemo } from "react";

import { Shell } from "@/components/marketing/Shell";
import { WRAP } from "@/components/marketing/Section";
import { useSession } from "@/lib/auth-client";
import { nextRunByPlan } from "@/lib/explore/upcoming";
import { type Program, type TopicWithCount } from "@/lib/explore/programs";
import {
  buildProgramHeroStats,
  type ProgramStatKey,
} from "@/lib/data/public-stats";
import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import { countsWorthShowing, showsShelves } from "@/lib/explore/shelves";
import { cn } from "@/utils/tailwind";
import {
  useCuratedPrograms,
  useInfiniteScroll,
  usePrograms,
  useProgramFilterChips,
  useProgramsFilters,
  useTopicsWithCount,
} from "./hooks";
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
  initialStats: ProgramStats | null;
  /** The viewer's ACTIVE organisation memberships as { orgId: orgName }. */
  viewerOrgs?: Record<string, string>;
  /** Every level in the catalog, read server-side — not just loaded rows. */
  availableLevels?: PlanLevel[];
  /** Every language a listed plan is taught in, read server-side. */
  availableLanguages?: string[];
  /** Classes and webinars that have not started, soonest first. */
  upcoming?: UpcomingProgram[];
}

const PALETTE = { deep: "#14264f", soft: "#fff0b8", line: "#e2c65a" };

const STAT_LABELS: Record<ProgramStatKey, string> = {
  classes: "classes",
  webinars: "webinars",
  learners: "learners enrolled",
};

/** The most rows "Coming up" lists for the open tab. */
const COMING_UP_ROWS = 24;
/** Fewer topics than this make a small catalogue look emptier, not fuller. */
const TOPICS_FROM = 4;

export default function ProgramsInteractiveContent({
  initialTrending,
  initialNewest,
  initialTopics,
  initialStats,
  viewerOrgs = {},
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

  // `null` means the count failed, and no number is the honest rendering of that.
  const stats = useMemo(
    () =>
      initialStats
        ? countsWorthShowing(buildProgramHeroStats(initialStats))
        : [],
    [initialStats],
  );

  // Data hooks. Curated and topics are pre-warmed via initialData for the
  // default `programType === "all"` query keys; tab switches still trigger
  // normal client fetches via the existing query-key plumbing.
  const { programs, error, isLoading, isRefreshing, hasMore, loadMore } =
    usePrograms(programType, { userId, filters });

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

  const tabUpcoming = useMemo(
    () =>
      upcoming
        .filter((p) => programType === "all" || p.type === programType)
        .slice(0, COMING_UP_ROWS),
    [upcoming, programType],
  );
  const nextRuns = useMemo(() => nextRunByPlan(upcoming), [upcoming]);

  const total = initialStats
    ? initialStats.publishedClassCount + initialStats.publishedWebinarCount
    : null;
  const tabTotal = initialStats
    ? {
        all: total,
        class: initialStats.publishedClassCount,
        webinar: initialStats.publishedWebinarCount,
      }[programType]
    : null;
  const bigCatalogue = total === null || showsShelves(total);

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
    <Shell
      palette={PALETTE}
      cta={
        total === 0
          ? { label: "Find an expert", href: "/explore/experts" }
          : { label: "See all programs", href: "#all-programs" }
      }
    >
      <header className={cn(WRAP, "pb-2 pt-8")}>
        <div className="grid items-end gap-x-14 gap-y-6 md:grid-cols-[minmax(0,1fr)_auto]">
          <div>
            <h1 className="text-balance font-headline text-[clamp(2.375rem,4.2vw,5.5rem)] font-extrabold leading-none tracking-[-0.045em]">
              Classes and webinars
            </h1>
            <p className="mt-2 max-w-[36em] text-fluid-lg">
              Live sessions with a teacher. Pick a date, or look through
              everything.
            </p>
          </div>
          {stats.length > 0 && (
            <ul className="flex flex-wrap gap-x-[clamp(1.5rem,4vw,6rem)] gap-y-3">
              {stats.map((stat) => (
                <li key={stat.key}>
                  <span className="block font-headline text-[clamp(1.875rem,3.4vw,3.125rem)] font-extrabold leading-none tracking-[-0.04em]">
                    {stat.display}
                  </span>
                  <span className="text-sm text-zinc-600">
                    {STAT_LABELS[stat.key]}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="mt-5">
          <ProgramTabs activeTab={programType} onTabChange={handleTabChange} />
        </div>
      </header>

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
    </Shell>
  );
}
