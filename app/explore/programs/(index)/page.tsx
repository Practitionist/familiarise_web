import type { Metadata } from "next";
import { Suspense } from "react";
import {
  getCuratedPrograms,
  getTopicsWithCount,
  getProgramCounts,
} from "@/lib/data/explore-programs";
import { withBuildTimeRetry } from "@/lib/data/fail-open";
import { buildProgramHeroStats } from "@/lib/data/public-stats";
import { getFirstProgramsPage } from "@/app/api/plans/shared/plan-lists";
import { eventPlanDiscoverableWhere } from "@/lib/api/plans/visibility";
import { sortPlanLevels } from "@/lib/labels/plan-labels";
import { unstable_cache } from "next/cache";
import prisma from "@/lib/prisma";
import { PageTiming, timePageReads } from "@/lib/observability/page-timing";
import { ProgramsHero } from "../components/ProgramsHero";
import ProgramsInteractiveContent from "../ProgramsInteractiveContent";
import { ProgramsListSkeleton } from "../ProgramsExploreSkeleton";

// ISR: the render reads no session and no searchParams, so every visitor gets the same HTML and a
// cached copy needs no function. What belongs to the viewer (seats held, organisation badges) loads
// in the browser. Two minutes is the shortest window of the reads below; a plan write purges sooner.
export const revalidate = 120;

export const metadata: Metadata = {
  title: "Live classes and webinars | Familiarise",
  description:
    "Join multi-session classes and one-off webinars led by experts on Familiarise. Filter by topic, level, language and price.",
  alternates: { canonical: "/explore/programs" },
};

/**
 * A failed read throws instead of rendering an empty row: this page is cached, so an empty row would
 * be replayed to every visitor. The last good copy keeps serving while a refresh fails.
 */
export default async function ExplorePrograms() {
  const [trending, newest, topics, stats, levels, languages, firstPage] =
    await timePageReads(() =>
      Promise.all([
        withBuildTimeRetry(() => getCuratedPrograms("all", "trending", 8)),
        withBuildTimeRetry(() => getCuratedPrograms("all", "newest", 8)),
        withBuildTimeRetry(() => getTopicsWithCount("all")),
        withBuildTimeRetry(getProgramCounts),
        withBuildTimeRetry(getCachedProgramLevels),
        withBuildTimeRetry(getCachedProgramLanguages),
        withBuildTimeRetry(getFirstProgramsPage),
      ]),
    );

  return (
    <main className="min-h-screen bg-background">
      <PageTiming />
      <ProgramsHero stats={buildProgramHeroStats(stats)} />
      {/* The filters read the URL, so on a cached page this part renders in the browser. */}
      <Suspense fallback={<ProgramsListSkeleton />}>
        <ProgramsInteractiveContent
          initialTrending={trending}
          initialNewest={newest}
          initialTopics={topics}
          firstPage={firstPage}
          availableLevels={levels}
          availableLanguages={languages}
        />
      </Suspense>
    </main>
  );
}

// Marketing counts change slowly (a few plans/day) — cache cross-request for an
// hour rather than re-running the aggregates on every explore visit (#932 perf).
//
// #1490 — the plan counts are of PUBLISHED plans only. They used to count every
// row, including the org-only ones this page cannot show a visitor, which made
// the number on the page larger than the catalogue behind it. The third figure
// replaces a hardcoded "25K+ Students Enrolled" that was read from nothing: it
// counts distinct LEARNERS holding a seat that was actually paid for and not
// given back (CONFIRMED or ATTENDED), so one person across four webinars counts
// once, and a held-but-unpaid seat does not count at all.

/** Every level that exists across both plan families.
 *
 *  The level dropdown used to be derived from whatever infinite-scroll had
 *  already loaded (`getUniqueLevels(programs)`), so a level that only appeared
 *  on a later page was not offerable — and picking one then filtered only the
 *  loaded rows. Levels are a small, slow-moving set; read them once. */
// Not exported: Next.js allows only a fixed set of exports from a page module,
// and a stray one fails `next build` (which `tsc --noEmit` cannot catch).
const getCachedProgramLevels = unstable_cache(
  async () => {
    const [classLevels, webinarLevels] = await Promise.all([
      prisma.classPlan.findMany({
        select: { level: true },
        distinct: ["level"],
      }),
      prisma.webinarPlan.findMany({
        select: { level: true },
        distinct: ["level"],
      }),
    ]);
    // Still read from the DB rather than listing the enum: the facet should
    // only offer levels that some plan actually has.
    return sortPlanLevels([
      ...new Set([...classLevels, ...webinarLevels].map((row) => row.level)),
    ]);
  },
  ["program-levels"],
  { revalidate: 3600, tags: ["programs"] },
);

/** Every language a listed plan is taught in, so the dropdown never offers one
 *  that returns nothing. Same discovery gates as the listing itself. */
const getCachedProgramLanguages = unstable_cache(
  async () => {
    const where = eventPlanDiscoverableWhere();
    const [classLanguages, webinarLanguages] = await Promise.all([
      prisma.classPlan.findMany({
        where,
        select: { language: true },
        distinct: ["language"],
      }),
      prisma.webinarPlan.findMany({
        where,
        select: { language: true },
        distinct: ["language"],
      }),
    ]);
    return [
      ...new Set(
        [...classLanguages, ...webinarLanguages]
          .map((row) => row.language)
          .filter(Boolean),
      ),
    ].sort((a, b) => a.localeCompare(b));
  },
  ["program-languages"],
  { revalidate: 3600, tags: ["programs"] },
);
