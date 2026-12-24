"use client";

import { memo } from "react";

import { WRAP } from "@/components/marketing/Section";
import type { Program, TopicWithCount } from "@/lib/explore/programs";
import { rowLayout } from "@/lib/explore/shelves";
import { cn } from "@/utils/tailwind";

import CategoryGrid from "./CategoryGrid";
import ProgramShelf from "./ProgramShelf";
import { SECTION_SPACE } from "./styles";

interface StaticTopRowsProps {
  trendingPrograms: Program[];
  newPrograms: Program[];
  topics: TopicWithCount[];
  trendingLoading: boolean;
  newLoading: boolean;
  topicsLoading: boolean;
  /** False while the catalogue is too small for shelves to differ from the list. */
  showShelves: boolean;
  showTopics: boolean;
  viewerOrgs?: Record<string, string>;
  onTopicSelect: (topicId: string) => void;
  onSeeAll: (sort: "trending" | "newest") => void;
}

/**
 * The shelves and topics above the list. Memoised so that filtering the list
 * never re-renders them.
 */
function StaticTopRowsImpl({
  trendingPrograms,
  newPrograms,
  topics,
  trendingLoading,
  newLoading,
  topicsLoading,
  showShelves,
  showTopics,
  viewerOrgs,
  onTopicSelect,
  onSeeAll,
}: StaticTopRowsProps) {
  const activeRow =
    showShelves &&
    (trendingLoading || rowLayout(trendingPrograms.length) !== "none");
  const newRow =
    showShelves && (newLoading || rowLayout(newPrograms.length) !== "none");
  return (
    <>
      {activeRow && (
        <div className={cn(WRAP, "bg-black py-12 text-white")}>
          <ProgramShelf
            id="most-active"
            title="Most active this month"
            programs={trendingPrograms}
            variant="active"
            badge="trending"
            isLoading={trendingLoading}
            viewerOrgs={viewerOrgs}
            onSeeAll={() => onSeeAll("trending")}
            seeAllLabel="See all most active"
            dark
          />
        </div>
      )}
      {newRow && (
        <div className={cn(WRAP, SECTION_SPACE)}>
          <ProgramShelf
            id="newly-added"
            title="Newly added"
            programs={newPrograms}
            variant="added"
            badge="new"
            isLoading={newLoading}
            viewerOrgs={viewerOrgs}
            onSeeAll={() => onSeeAll("newest")}
            seeAllLabel="See all newly added"
          />
        </div>
      )}
      {showTopics && (
        <div className={cn(WRAP, SECTION_SPACE)}>
          <CategoryGrid
            topics={topics}
            isLoading={topicsLoading}
            onTopicSelect={onTopicSelect}
          />
        </div>
      )}
    </>
  );
}

const StaticTopRows = memo(StaticTopRowsImpl);
export default StaticTopRows;
