import type { Metadata } from "next";
import {
  getCuratedPrograms,
  getTopicsWithCount,
  getProgramCounts,
} from "@/lib/data/explore-programs";
import {
  emptyOnTransientDbError,
  fallbackOnTransientDbError,
} from "@/lib/data/fail-open";
import { getFirstProgramsPage } from "@/app/api/plans/shared/plan-lists";
import { eventPlanDiscoverableWhere } from "@/lib/api/plans/visibility";
import { sortPlanLevels } from "@/lib/labels/plan-labels";
import { unstable_cache } from "next/cache";
import prisma from "@/lib/prisma";
import { getOptionalSession } from "@/lib/auth-server";
import { PageTiming, timePageReads } from "@/lib/observability/page-timing";
import ProgramsInteractiveContent from "../ProgramsInteractiveContent";

// #664 — the viewer's ACTIVE org memberships, as { orgId: orgName }. Viewer-
// specific, so it must NOT enter the shared curated cache — it's fetched
// per-request here and prop-drilled to the card, which badges a plan
// "Recommended by <org>" when the viewer's org sponsors that plan's program.
//
// Signed-out returns {} here because that is an ANSWER, not a failure. Failure
// is handled at the call site by the same fail-open helper the four sibling
// reads use — this used to be a bare `catch { return {} }`, which swallowed
// every error class and would have silently dropped every org badge on a mapper
// or schema regression, indefinitely and with no signal. (#1125)
async function getViewerOrgs(): Promise<Record<string, string>> {
  const session = await getOptionalSession();
  const userId = session?.user?.id;
  if (!userId) return {};
  const memberships = await prisma.orgMembership.findMany({
    where: { userId, status: "ACTIVE" },
    select: { organization: { select: { id: true, name: true } } },
  });
  return Object.fromEntries(
    memberships.map((m) => [m.organization.id, m.organization.name]),
  );
}

// Stream behind the static layout's instant skeleton; don't prerender at build (#932).
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Live classes and webinars | Familiarise",
  description:
    "Join multi-session classes and one-off webinars led by experts on Familiarise. Filter by topic, level, language and price.",
  alternates: { canonical: "/explore/programs" },
};

/**
 * Server-fetch the trending / newest curated rows, the topic list, and the
 * stats counts in parallel. The interactive client component receives them
 * as props and uses them as `initialData` for its React Query hooks, so the
 * first paint after navigation doesn't wait on a client fetch.
 *
 * Mirrors the architecture of `/explore/experts/page.tsx`. Tab switches
 * still trigger client-side React Query refetches via the existing
 * `useCuratedPrograms` / `useTopicsWithCount` hooks.
 */
export default async function ExplorePrograms() {
  // Degrade gracefully: a heavy curated read that times out (cold query brushing
  // the pg query budget) renders an empty row instead of erroring the whole page.
  const [
    trendingPrograms,
    newestPrograms,
    topicsWithCount,
    stats,
    viewerOrgs,
    levels,
    languages,
    firstPage,
  ] = await timePageReads(() =>
    Promise.all([
      getCuratedPrograms("all", "trending", 8).catch(
        emptyOnTransientDbError("trending programs", { perRequest: true }),
      ),
      getCuratedPrograms("all", "newest", 8).catch(
        emptyOnTransientDbError("newest programs", { perRequest: true }),
      ),
      getTopicsWithCount("all").catch(
        emptyOnTransientDbError("topics", { perRequest: true }),
      ),
      // #1490 — `null` now means "show no numbers", not "show the marketing
      // numbers": there are no placeholder figures left to fall back to. Routed
      // through the helper rather than a local catch so a real defect surfaces.
      getProgramCounts().catch(
        fallbackOnTransientDbError("program stats", null, { perRequest: true }),
      ),
      getViewerOrgs().catch(
        fallbackOnTransientDbError<Record<string, string>>(
          "viewer orgs",
          {},
          {
            perRequest: true,
          },
        ),
      ),
      getCachedProgramLevels().catch(
        emptyOnTransientDbError("program levels", { perRequest: true }),
      ),
      getCachedProgramLanguages().catch(
        emptyOnTransientDbError("program languages", { perRequest: true }),
      ),
      // Without it the list loads from the browser, as it does for any filter.
      getFirstProgramsPage().catch(
        fallbackOnTransientDbError("first programs page", undefined, {
          perRequest: true,
        }),
      ),
    ]),
  );

  return (
    <>
      <PageTiming />
      <ProgramsInteractiveContent
        initialTrending={trendingPrograms}
        initialNewest={newestPrograms}
        initialTopics={topicsWithCount}
        initialStats={stats}
        firstPage={firstPage}
        viewerOrgs={viewerOrgs}
        availableLevels={levels}
        availableLanguages={languages}
      />
    </>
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
