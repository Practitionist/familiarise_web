"use client";

import { memo, type RefObject } from "react";

import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import type { Program } from "@/lib/explore/programs";
import { cn } from "@/utils/tailwind";

import ProgramCard from "./ProgramCard";
import { PANEL_BUTTON, WarmPanel } from "@/components/explore/WarmPanel";

interface ProgramResultsProps {
  programs: Program[];
  isLoading: boolean;
  /** The list shows the previous results while a changed search or filter loads. */
  isRefreshing?: boolean;
  failed: boolean;
  viewMode: "grid" | "list";
  sentinelRef: RefObject<HTMLDivElement>;
  viewerOrgs?: Record<string, string>;
  /** Each plan's soonest run, keyed by the plan's page address. */
  upcoming: ReadonlyMap<string, UpcomingProgram>;
  /** The filters that are on, as a visitor reads them. */
  activeFilters: string[];
  onClearFilters: () => void;
}

const nextRun = (
  upcoming: ReadonlyMap<string, UpcomingProgram>,
  program: Program,
) =>
  upcoming.get(
    `/explore/programs/plans/${program.type === "class" ? "classes" : "webinars"}/${program.id}`,
  );

function ProgramResultsImpl({
  programs,
  isLoading,
  isRefreshing = false,
  failed,
  viewMode,
  sentinelRef,
  viewerOrgs,
  upcoming,
  activeFilters,
  onClearFilters,
}: ProgramResultsProps) {
  const grid = viewMode === "grid";
  const empty = programs.length === 0 && !isLoading && !isRefreshing;
  return (
    <>
      <div
        aria-busy={isRefreshing}
        className={cn("transition-opacity", isRefreshing && "opacity-40")}
      >
        <ul
          className={cn(
            grid &&
              "grid gap-5 pt-5 md:grid-cols-2 lg:grid-cols-3 [@media(min-width:1700px)]:grid-cols-4",
          )}
        >
          {programs.map((program, index) => (
            <li
              key={program.id}
              className="min-w-0 duration-500 fill-mode-both motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-4"
              style={{ animationDelay: `${Math.min(index % 12, 5) * 45}ms` }}
            >
              <ProgramCard
                program={program}
                variant={viewMode}
                viewerOrgs={viewerOrgs}
                next={nextRun(upcoming, program)}
              />
            </li>
          ))}
        </ul>
      </div>

      {empty && failed && (
        <div role="alert" className="mt-5">
          <WarmPanel
            level="h3"
            title="We couldn’t load the programs"
            text="Something went wrong on our side. Your filters are still here."
          >
            <button
              type="button"
              className={PANEL_BUTTON}
              onClick={() => window.location.reload()}
            >
              Try again
            </button>
          </WarmPanel>
        </div>
      )}
      {empty && !failed && (
        <div className="mt-5">
          <WarmPanel
            level="h3"
            title="Nothing matches all of that"
            text={
              activeFilters.length > 0
                ? `You’re filtering by ${activeFilters.join(", ")}.`
                : "Try another search."
            }
          >
            <button
              type="button"
              className={PANEL_BUTTON}
              onClick={onClearFilters}
            >
              Clear filters
            </button>
          </WarmPanel>
        </div>
      )}

      {/* Sentinel for infinite scroll. */}
      <div ref={sentinelRef} aria-hidden="true" />

      {isLoading && programs.length === 0 && (
        <div aria-hidden="true" className="grid gap-5 pt-5">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-44 rounded-2xl bg-zinc-100 motion-safe:animate-pulse"
            />
          ))}
        </div>
      )}
      {isLoading && (
        <p className="py-8 text-center text-zinc-600">Loading programs…</p>
      )}
    </>
  );
}

const ProgramResults = memo(ProgramResultsImpl);
export default ProgramResults;
