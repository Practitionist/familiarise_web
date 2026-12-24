"use client";

import { PlanLevel } from "@prisma/client";
import { useCallback, useMemo } from "react";
import { motion } from "framer-motion";
import { useSession } from "@/lib/auth-client";
import { type Program, type TopicWithCount } from "@/lib/explore/programs";
import {
  useCuratedPrograms,
  useInfiniteScroll,
  usePrograms,
  useProgramFilterChips,
  useProgramsFilters,
  useTopicsWithCount,
} from "./hooks";
import type { FirstProgramsPage } from "./hooks/usePrograms";
import ProgramTabs from "./components/ProgramTabs";
import SectionHeader from "./components/SectionHeader";
import AdvancedFilters from "./components/AdvancedFilters";
import FilterChips from "./components/FilterChips";
import StaticTopRows from "./components/StaticTopRows";
import ProgramResults from "./components/ProgramResults";
import ResultsToolbar from "./components/ResultsToolbar";

interface ProgramsInteractiveContentProps {
  initialTrending: Program[];
  initialNewest: Program[];
  initialTopics: TopicWithCount[];
  firstPage?: FirstProgramsPage;
  /** Every level in the catalog, read server-side — not just loaded rows. */
  availableLevels?: PlanLevel[];
  /** Every language a listed plan is taught in, read server-side. */
  availableLanguages?: string[];
}

export default function ProgramsInteractiveContent({
  initialTrending,
  initialNewest,
  initialTopics,
  firstPage,
  availableLevels = [],
  availableLanguages = [],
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
  const { programs, isLoading, isRefreshing, hasMore, loadMore } = usePrograms(
    programType,
    {
      userId,
      filters,
      firstPage,
    },
  );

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

  // `programs` is already fully filtered by the API — search and level used to
  // be re-applied here over the loaded page only, which silently dropped
  // matches that lived on later pages.
  const filteredAndSortedPrograms = programs;

  const uniqueLevels = availableLevels;

  return (
    <section className="py-10 md:py-16">
      <div className="max-w-[1600px] mx-auto px-4 md:px-8 lg:px-12">
        {/* Tabs */}
        <div className="mb-10">
          <ProgramTabs activeTab={programType} onTabChange={handleTabChange} />
        </div>

        <StaticTopRows
          trendingPrograms={trendingPrograms}
          newPrograms={newPrograms}
          topics={topicsWithCount}
          trendingLoading={trendingLoading}
          newLoading={newLoading}
          topicsLoading={topicsLoading}
          onTopicSelect={handleTopicSelect}
        />

        {/* All Programs Section */}
        <div id="all-programs">
          <SectionHeader title="All Programs" />

          {/* Advanced Filters */}
          <motion.div
            className="mb-8"
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.5 }}
          >
            <AdvancedFilters
              filters={filters}
              onFiltersChange={updateFilters}
              localSearch={localSearchValue}
              onLocalSearchChange={onLocalSearchChange}
              selectedLevel={selectedLevel}
              onLevelChange={setSelectedLevel}
              uniqueLevels={uniqueLevels}
              languages={availableLanguages}
              topics={topicsWithCount}
            />
          </motion.div>

          {/* Active Filter Chips */}
          {chips.length > 0 && (
            <div className="mb-6">
              <FilterChips
                filters={chips}
                onRemove={removeChip}
                onClearAll={clearAllChips}
              />
            </div>
          )}

          <ResultsToolbar
            count={filteredAndSortedPrograms.length}
            hasMore={hasMore}
            isLoading={isLoading}
            sort={filters.sort}
            onSortChange={(sort) => updateFilters({ sort })}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
          />

          <ProgramResults
            programs={filteredAndSortedPrograms}
            isLoading={isLoading}
            isRefreshing={isRefreshing}
            viewMode={viewMode}
            sentinelRef={sentinelRef}
            viewerOrgs={viewerOrgs}
          />
        </div>
      </div>
    </section>
  );
}
