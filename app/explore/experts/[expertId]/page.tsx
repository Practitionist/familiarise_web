import { PageTiming, timePageReads } from "@/lib/observability/page-timing";
import type { Metadata } from "next";
import { Suspense } from "react";
import { notFound } from "next/navigation";
import {
  getExpertDetail,
  getExpertReviewSummary,
  getExpertReviews,
} from "@/lib/data/expert-detail";
import { getExpertDigitalProducts } from "@/lib/data/digital-products-public";
import { runBounded } from "@/lib/db/bounded";
import { JsonLd } from "@/components/seo/JsonLd";
import {
  expertProfileJsonLd,
  expertProfileMetadata,
} from "@/lib/seo/expert-profile";
import { ExpertProfileClient } from "./ExpertProfileClient";
import { ExpertSkeletonLoader } from "./components/ExpertSkeletonLoader";
import { isId } from "@/schemas/common/id";

// ISR per expertId, not force-dynamic. The cache key is the expert being
// viewed, never the viewer: this page reads no session, and the layout above it
// reads none either. Real-time bookability is NOT in this HTML — the client
// fetches /api/scheduling/availability-with-allocation on mount, so a cached
// document can't show a stale "free" slot.
//
// 5 minutes, and the read underneath is uncached (lib/data/expert-detail.ts
// is React.cache, i.e. per-request only), so this is the largest saving in the
// change. An expert's own edits purge this path on demand at the write site, so
// they don't watch their changes sit stale.
export const revalidate = 300;

// Required for `revalidate` above to be anything other than dead config: Next
// renders a dynamic segment dynamically unless generateStaticParams exists, and
// silently ignores the interval. The empty array is the documented "all paths at
// runtime" shape — nothing is prerendered during `next build`, which is what we
// want here twice over: expert cardinality is unbounded (prerendering every
// profile would bloat the build) and it keeps these reads off the build-time
// cross-region pooler connect (#932). dynamicParams defaults to true, so a slug
// not in the array still renders on demand rather than 404ing.
// https://nextjs.org/docs/15/app/api-reference/functions/generate-static-params
export function generateStaticParams() {
  return [];
}

type Params = Promise<{ expertId: string }>;

const BASE_URL = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

// getExpertDetail is React.cache, so this and the page body share one read.
export async function generateMetadata({
  params,
}: Readonly<{ params: Params }>): Promise<Metadata> {
  const { expertId } = await params;
  const expert = await timePageReads(() => getExpertDetail(expertId)).catch(
    () => null,
  );
  if (!expert?.user) return { robots: { index: false } };
  return expertProfileMetadata(expert);
}

export default async function ExpertProfile({
  params,
}: Readonly<{ params: Params }>) {
  const { expertId } = await params;
  if (!isId(expertId)) notFound();

  // This render is cacheable, so it must never swallow a failure: a 200 carrying
  // the old "taking a moment to load" shell was written to the Netlify durable
  // cache and replayed to everyone for the rest of the window (#1119). A transient
  // pooler timeout now reaches error.tsx instead, which caches nothing.
  //
  // Note what that costs, because it is not free: `generateStaticParams` returns
  // [], so a parameter being rendered for the first time has NO cached copy to
  // fall back on and its visitor gets the error boundary. Only a *revalidation*
  // of an already-cached profile keeps serving the last good copy.
  const [expert, reviews, reviewSummary, digitalProducts] = await timePageReads(
    () =>
      runBounded([
        () => getExpertDetail(expertId),
        () => getExpertReviews(expertId),
        () => getExpertReviewSummary(expertId),
        () => getExpertDigitalProducts(expertId),
      ] as const),
  );

  if (!expert || !expert.user) {
    notFound();
  }

  return (
    <Suspense fallback={<ExpertSkeletonLoader />}>
      <PageTiming />
      <JsonLd data={expertProfileJsonLd(expert, BASE_URL)} />
      <ExpertProfileClient
        expertDetails={expert}
        userDetails={expert.user}
        reviews={reviews}
        reviewSummary={reviewSummary}
        digitalProducts={digitalProducts}
      />
    </Suspense>
  );
}
