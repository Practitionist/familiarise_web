import type { Metadata } from "next";
import { PageTiming } from "@/components/PageTiming";
import { Suspense } from "react";

import { BandsSection } from "@/components/home/BandsSection";
import { BecomeExpertSection } from "@/components/home/BecomeExpertSection";
import { BenefitsSection } from "@/components/home/BenefitsSection";
import { CategoriesSection } from "@/components/home/CategoriesSection";
import { ClosingSection } from "@/components/home/ClosingSection";
import { EnterpriseSection } from "@/components/home/EnterpriseSection";
import { FAQSection } from "@/components/home/FAQSection";
import { FeaturedExpertsSection } from "@/components/home/FeaturedExpertsSection";
import { HeroSection } from "@/components/home/HeroSection";
import {
  FeaturedExpertsSkeleton,
  TestimonialsSkeleton,
  UpcomingSkeleton,
} from "@/components/home/HomeSectionSkeletons";
import { HowItWorksSection } from "@/components/home/HowItWorksSection";
import { PickerSection } from "@/components/home/PickerSection";
import { PlatformFeaturesSection } from "@/components/home/PlatformFeaturesSection";
import { PromisesSection } from "@/components/home/PromisesSection";
import { SituationsSection } from "@/components/home/SituationsSection";
import { TestimonialsSection } from "@/components/home/TestimonialsSection";
import { UpcomingSection } from "@/components/home/UpcomingSection";
import { UPCOMING_ROWS } from "@/components/home/data";
import { WaysSection } from "@/components/home/WaysSection";
import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";
import { getCuratedExperts } from "@/lib/data/explore-experts";
import { withBuildTimeRetry } from "@/lib/data/fail-open";
import { getHomeReviews, getHomeStats } from "@/lib/data/home";
import { buildExpertHeroStats } from "@/lib/data/public-stats";
import { getUpcomingPrograms } from "@/lib/data/upcoming-programs";
import { soonestForFilters } from "@/lib/explore/upcoming";
import { hostOrgsOpen, orgBillingOpen } from "@/lib/enterprise/availability";
import { countsWorthShowing } from "@/lib/explore/shelves";

// ISR, not force-dynamic. Nothing here is per-viewer — the root layout reads no
// session (the Navbar is a client component on useSession()), and every section
// below renders the same curated marketing data for signed-in and anonymous
// visitors alike — so one cached HTML document is correct for everyone.
//
// force-dynamic was actively harmful on this route: Next marks a dynamic page
// `private, no-cache, no-store, max-age=0, must-revalidate`, which is uncacheable
// at every CDN, so every first-time visitor paid a Netlify ap-southeast-1 ->
// Supabase ap-south-1 round trip behind a cold function boot. Prerendered HTML is
// served straight off the CDN with no function invocation at all, on the one page
// where LCP matters most.
//
// This route IS prerendered during `next build` and its reads therefore run in
// the build environment — the #932 risk. That is deliberate and guarded: these
// reads no longer degrade at all (#1119), so a transient pooler failure fails the
// build loudly instead of baking an empty landing page into static HTML for a
// whole window. `withBuildTimeRetry` gives the build two extra attempts first.
//
export const metadata: Metadata = { alternates: { canonical: "/" } };

// 5 minutes, the window of the expert and upcoming-program lists it reads. Publishing
// a featured expert or review purges this path on demand (revalidateTag/
// revalidatePath at the write sites), so the interval is a backstop, not the SLA.
export const revalidate = 300;

// Each section reads independently. A transient pooler timeout (cross-region cold
// connect, #932) now throws past its Suspense boundary rather than rendering the
// section empty, because this route is ISR and an empty section would be cached
// and replayed for the whole window (#1119).
//
// Be clear about the trade, because it is worse for one visitor than it used to
// be: this replaces the entire landing page with app/error.tsx, hero and all, not
// just the section that failed. It is the right trade only because `/` is
// prerendered at build, so a cached copy almost always exists and a failed
// revalidation keeps serving it. The exposed window is a regeneration with no
// cached copy — i.e. straight after a revalidatePath purge from a write site.
// (FAMILIARISE_WEB-A)
async function FeaturedExpertsLoader() {
  const experts = await withBuildTimeRetry(() =>
    getCuratedExperts("rating", 10),
  );
  return <FeaturedExpertsSection experts={experts} />;
}

async function UpcomingLoader() {
  const programs = await withBuildTimeRetry(getUpcomingPrograms);
  return (
    <UpcomingSection programs={soonestForFilters(programs, UPCOMING_ROWS)} />
  );
}

async function ReviewsLoader() {
  const reviews = await withBuildTimeRetry(getHomeReviews);
  return <TestimonialsSection reviews={reviews} />;
}

// The hero and the field tiles print real figures, so the page awaits them: `/`
// is prerendered and the read is cached, so no visitor waits on it.
export default async function Home() {
  const stats = await withBuildTimeRetry(getHomeStats);

  return (
    <Shell
      palette={PALETTES.wine}
      cta={{ label: "Find your expert", href: "/explore/experts" }}
    >
      <PageTiming />
      {/* One black area: its light and dot grid fade out inside it, and it closes with its own padding whichever parts are hidden. */}
      <div className="relative isolate overflow-hidden bg-black pb-[clamp(3rem,6vw,5.5rem)] text-white">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[min(1500px,100%)] bg-[radial-gradient(#ffffff38_1px,transparent_1.5px)] bg-[length:24px_24px] [-webkit-mask-composite:source-in] [mask-composite:intersect] [mask-image:linear-gradient(#000,#000_45%,transparent),radial-gradient(ellipse_75%_60%_at_50%_25%,#000_30%,transparent_90%)]"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[min(1300px,100%)] bg-[radial-gradient(ellipse_60%_75%_at_50%_0,#ffffff2b,#ffffff14_40%,transparent)]"
        />
        <HeroSection stats={countsWorthShowing(buildExpertHeroStats(stats))} />
        <WaysSection />
        <Suspense fallback={<FeaturedExpertsSkeleton />}>
          <FeaturedExpertsLoader />
        </Suspense>
      </div>

      <div className="cv-auto">
        <CategoriesSection expertsByDomain={stats.expertsByDomain} />
      </div>
      <div className="cv-auto">
        <BenefitsSection />
      </div>
      <div className="cv-auto">
        <BandsSection />
      </div>
      <div className="cv-auto">
        <Suspense fallback={<UpcomingSkeleton />}>
          <UpcomingLoader />
        </Suspense>
      </div>
      <div className="cv-auto">
        <HowItWorksSection />
      </div>
      <div className="cv-auto">
        <PlatformFeaturesSection />
      </div>
      <div className="cv-auto">
        <PickerSection />
      </div>
      <div className="cv-auto">
        <Suspense fallback={<TestimonialsSkeleton />}>
          <ReviewsLoader />
        </Suspense>
      </div>
      <div className="cv-auto">
        <PromisesSection />
      </div>
      <div className="cv-auto">
        <SituationsSection />
      </div>
      <div className="cv-auto grid lg:grid-cols-[1.1fr_1fr]">
        <EnterpriseSection
          orgBillingOpen={orgBillingOpen}
          hostOrgsOpen={hostOrgsOpen}
        />
        <BecomeExpertSection />
      </div>
      <div className="cv-auto">
        <FAQSection />
      </div>
      <ClosingSection />
    </Shell>
  );
}
