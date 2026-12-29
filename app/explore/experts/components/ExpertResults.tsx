"use client";

import { memo, type RefObject } from "react";

import type { ActiveFilter } from "@/app/explore/components/FilterChips";
import { LoadFailed } from "@/components/explore/LoadFailed";
import type { IExpertCardData } from "@/types/expert";
import { cn } from "@/utils/tailwind";

import { ExpertCard } from "./ExpertCard";
import { FOCUS } from "./theme";
import { groupExpertsByDomain, type IExpertsMetaData } from "../utils";

interface ExpertResultsProps {
  experts: IExpertCardData[];
  metadata: IExpertsMetaData | null;
  isLoading: boolean;
  isRefetching: boolean;
  isLoadingMore: boolean;
  /** When non-null, results are grouped by domain header. */
  groupByDomainId: string | null;
  sentinelRef: RefObject<HTMLDivElement>;
  onSelect?: (expert: IExpertCardData) => void;
  chips: ActiveFilter[];
  onClearAll: () => void;
  /** The list could not be read. */
  failed: boolean;
  onRetry: () => void;
}

function EmptyState({
  chips,
  onClearAll,
}: Readonly<{ chips: ActiveFilter[]; onClearAll: () => void }>) {
  return (
    <div className="mt-5 animate-fade-in rounded-[20px] bg-page-soft px-7 py-12 motion-reduce:animate-none">
      <h3 className="font-headline text-[clamp(1.625rem,3vw,2.375rem)] font-extrabold leading-tight tracking-[-0.03em]">
        {chips.length > 0 ? "Nobody fits all of that" : "No experts found"}
      </h3>
      {chips.length > 0 && (
        <>
          <p className="mt-2">
            These are on:{" "}
            {chips.map((chip) => `${chip.label}: ${chip.value}`).join(", ")}.
          </p>
          <button
            type="button"
            onClick={onClearAll}
            className={cn(
              "mt-5 min-h-12 rounded-xl bg-page-deep px-5 font-bold text-white",
              FOCUS,
            )}
          >
            Clear filters
          </button>
        </>
      )}
    </div>
  );
}

function Skeleton({ rows }: Readonly<{ rows: number }>) {
  return (
    <div aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className="grid animate-pulse grid-cols-[4rem_minmax(0,1fr)] gap-4 border-b border-page-line py-6 motion-reduce:animate-none lg:grid-cols-[5rem_minmax(0,1fr)_12rem] lg:gap-6"
        >
          <div className="h-16 w-16 rounded-full bg-zinc-100 lg:h-20 lg:w-20" />
          <div className="space-y-3">
            <div className="h-7 w-1/2 rounded-lg bg-zinc-100" />
            <div className="h-4 w-3/4 rounded-lg bg-zinc-100" />
            <div className="h-7 w-11/12 rounded-lg bg-zinc-100" />
          </div>
          <div className="col-span-2 space-y-2 lg:col-span-1">
            <div className="h-10 rounded-xl bg-zinc-100" />
            <div className="h-12 rounded-xl bg-zinc-100" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The list: stale rows stay dimmed during a refetch, grouped by field while a
 * field is filtered, with the sentinel the parent's `useInfiniteScroll` watches.
 */
function ExpertResultsImpl({
  experts,
  metadata,
  isLoading,
  isRefetching,
  isLoadingMore,
  groupByDomainId,
  sentinelRef,
  onSelect,
  chips,
  onClearAll,
  failed,
  onRetry,
}: Readonly<ExpertResultsProps>) {
  if ((isLoading || isRefetching) && experts.length === 0) {
    return <Skeleton rows={4} />;
  }

  if (failed && experts.length === 0) {
    return (
      <div className="mt-5">
        <LoadFailed
          level="h3"
          title="We couldn’t load the experts"
          text="Something went wrong on our side. Your filters are still here."
          onRetry={onRetry}
        />
      </div>
    );
  }

  const grouped = groupExpertsByDomain(experts);
  const row = (expert: IExpertCardData, index: number) => (
    <ExpertCard
      key={expert.id}
      expert={expert}
      index={index}
      onSelect={onSelect}
    />
  );

  return (
    <div
      className={cn(
        "transition-opacity",
        isRefetching && experts.length > 0 && "opacity-40",
      )}
    >
      {groupByDomainId
        ? metadata?.domains.map((domain) => {
            const inDomain = grouped[domain.id] ?? [];
            if (inDomain.length === 0) return null;
            return (
              <div key={domain.id}>
                <h4 className="mt-5 rounded-xl bg-page-soft px-4 py-2.5 font-headline text-xl font-extrabold">
                  {domain.name}
                  <span className="ml-3 font-sans text-sm font-semibold">
                    {inDomain.length}{" "}
                    {inDomain.length === 1 ? "expert" : "experts"}
                  </span>
                </h4>
                {inDomain.map((expert) => row(expert, experts.indexOf(expert)))}
              </div>
            );
          })
        : experts.map((expert, index) => row(expert, index))}

      {experts.length === 0 && (
        <EmptyState chips={chips} onClearAll={onClearAll} />
      )}

      <div ref={sentinelRef} aria-hidden="true" />

      {isLoadingMore && <Skeleton rows={2} />}
    </div>
  );
}

const ExpertResults = memo(ExpertResultsImpl);
export default ExpertResults;
