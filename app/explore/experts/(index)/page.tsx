import type { Metadata } from "next";
import { Suspense } from "react";
import { Shell } from "@/components/marketing/Shell";
import { PALETTES } from "@/components/marketing/palettes";
import { PageTiming } from "@/components/PageTiming";
import { WRAP } from "@/components/marketing/Section";
import { countsWorthShowing, showsShelves } from "@/lib/explore/shelves";
import { cn } from "@/utils/tailwind";
import { ExpertsHead } from "../components/ExpertsHead";
import { FeaturedExperts } from "../components/FeaturedExperts";
import ExpertsInteractiveContent from "../ExpertsInteractiveContent";
import { DEFAULT_EXPERT_FILTERS, EXPERTS_PER_PAGE } from "../utils";
import {
  getExpertsMetadata,
  getCuratedExperts,
  getDefaultExpertsPage,
} from "@/lib/data/explore-experts";
import { withBuildTimeRetry } from "@/lib/data/fail-open";
import { buildExpertHeroStats } from "@/lib/data/public-stats";

// ISR, not force-dynamic. This listing reads no session and takes no
// searchParams (filtering happens in the client component below), so the
// rendered HTML is identical for every visitor and safe to share.
//
// force-dynamic made this route uncacheable at the CDN (Next sends dynamic pages
// `private, no-store`), so every visitor paid a cross-region cold DB round trip.
// Prerendered HTML is served off the CDN with no function invocation.
//
// This route IS prerendered during `next build`, which is exactly the read #932
// saw fail on a cold cross-region pooler connect. That is guarded rather than
// avoided: these reads no longer degrade at all (#1119), so a flaky build fails
// loudly instead of shipping an empty experts directory. `withBuildTimeRetry`
// gives the build two extra attempts before it gives up.
//
// 5 minutes, matched by the unstable_cache windows on the reads below so the
// declared interval is the effective one — Next resolves a route's revalidate to
// the MINIMUM of the segment value and every data-cache entry read during the
// render, so a shorter window underneath would silently win. New and updated
// profiles purge this path on demand at the write sites.
export const revalidate = 300;

export const metadata: Metadata = {
  title: "Find experts | Familiarise",
  description:
    "Browse vetted experts across technology, business, design and more. Compare ratings, experience and prices, then book a session.",
  alternates: { canonical: "/explore/experts" },
};

/** Stands in for the list until the browser has read the address. */
function ListLoading({
  stats,
  featuredExperts,
}: Readonly<{
  stats: ReturnType<typeof buildExpertHeroStats>;
  featuredExperts: Awaited<ReturnType<typeof getCuratedExperts>>;
}>) {
  return (
    <>
      <ExpertsHead stats={stats}>
        <div className="h-[3.75rem] rounded-xl border-2 border-page-line" />
      </ExpertsHead>
      {featuredExperts.length > 0 && (
        <FeaturedExperts experts={featuredExperts} />
      )}
      <div className={cn(WRAP, "space-y-4 py-9")} aria-busy="true">
        {["first", "second", "third", "fourth"].map((row) => (
          <div
            key={row}
            className="h-44 animate-pulse rounded-[20px] bg-zinc-100 motion-reduce:animate-none"
          />
        ))}
      </div>
    </>
  );
}

export default async function ExploreExperts() {
  // These used to degrade to empty rows on a transient timeout. This route is ISR,
  // so that empty page would be cached and served to everyone until the window
  // expired; retry once and otherwise throw, which caches nothing (#1119).
  const [metadata, featuredExperts, trendingExperts, newestExperts, firstPage] =
    await Promise.all([
      withBuildTimeRetry(getExpertsMetadata),
      withBuildTimeRetry(() => getCuratedExperts("rating", 5)),
      withBuildTimeRetry(() => getCuratedExperts("trending", 8)),
      withBuildTimeRetry(() => getCuratedExperts("newest", 8)),
      withBuildTimeRetry(() =>
        getDefaultExpertsPage(DEFAULT_EXPERT_FILTERS.sort, EXPERTS_PER_PAGE),
      ),
    ]);

  const stats = countsWorthShowing(
    buildExpertHeroStats(metadata.expertMetadata),
  );
  const shelves = showsShelves(metadata.expertMetadata.totalExperts);

  return (
    <Shell
      palette={PALETTES.wine}
      cta={{ label: "Find your person", href: "#all-experts" }}
    >
      <PageTiming />
      {/* The list reads the address, so it renders in the browser; the fallback keeps the top of the page in the HTML. */}
      <Suspense
        fallback={
          <ListLoading
            stats={stats}
            featuredExperts={shelves ? featuredExperts : []}
          />
        }
      >
        <ExpertsInteractiveContent
          metadata={metadata}
          stats={stats}
          featuredExperts={featuredExperts}
          trendingExperts={trendingExperts}
          newestExperts={newestExperts}
          firstPage={firstPage}
        />
      </Suspense>
    </Shell>
  );
}
