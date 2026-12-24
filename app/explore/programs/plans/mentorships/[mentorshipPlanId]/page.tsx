import { PlanBreadcrumb } from "@/components/explore/PublicBreadcrumb";
import { notFound } from "next/navigation";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import { getOptionalSession } from "@/lib/auth-server";
import { PageTiming, timePageReads } from "@/lib/observability/page-timing";
import { reportSentryError } from "@/lib/observability/report";
import type { Metadata } from "next";
import { hiddenPlanMetadata } from "@/lib/seo/event-plan-share";
import {
  getPlanBuyBlockedFor,
  getMentorshipPlanDetail,
} from "@/lib/data/plan-details";
import prisma from "@/lib/prisma";
import { trialOfferFor } from "@/lib/trials/plan-offer";
import { MentorshipDetails } from "./components/MentorshipDetails";

// Stream behind the static layout's instant skeleton; don't prerender at build (#932).
export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: Readonly<{
  params: Promise<{ mentorshipPlanId: string }>;
}>): Promise<Metadata> {
  const { mentorshipPlanId } = await params;
  const [plan, session] = await Promise.all([
    timePageReads(() => getMentorshipPlanDetail(mentorshipPlanId)).catch(
      () => null,
    ),
    getOptionalSession().catch(() => null),
  ]);
  // #1527 Q4 — the page's own gate: a draft, archived or ORG_ONLY plan must
  // not leak its title through the tab or link previews.
  if (!plan || !(await timePageReads(() => canViewPlanDetail(plan, session)))) {
    return hiddenPlanMetadata();
  }
  const mentor = plan.expertProfile?.user?.name;
  return {
    title: `${plan.title}${mentor ? ` with ${mentor}` : ""} — Familiarise`,
    description:
      plan.subtitle ??
      plan.description?.slice(0, 155) ??
      `${plan.durationInMonths}-month mentorship programme on Familiarise.`,
  };
}

export default async function MentorshipDetailsPage({
  params,
}: Readonly<{
  params: Promise<{ mentorshipPlanId: string }>;
}>) {
  const { mentorshipPlanId } = await params;
  // The plan read is keyed on the URL id and the session read on the cookie —
  // independent, so they run concurrently; the gate reuses the session.
  const [plan, session] = await Promise.all([
    timePageReads(() => getMentorshipPlanDetail(mentorshipPlanId)),
    getOptionalSession().catch((error) => {
      reportSentryError(error, { subsystem: "plans", expected: true });
      return null;
    }),
  ]);

  if (!plan) {
    notFound();
  }

  // #726 — a detail page is reachable by id, so it needs the same
  // gate the list surfaces get: ORG_ONLY stays inside the owning org, and an
  // archived plan is not a live page.
  if (!(await timePageReads(() => canViewPlanDetail(plan, session)))) {
    notFound();
  }

  // Read per request (the page is dynamic), so the flag is never stale.
  const [fullyBooked, trialOffer] = await timePageReads(() =>
    Promise.all([
      getPlanBuyBlockedFor(plan.expertProfileId, session?.user?.id ?? null),
      trialOfferFor(prisma, plan, session?.user ?? null),
    ]),
  );

  return (
    <>
      <PageTiming />
      <PlanBreadcrumb plan={plan} />
      <MentorshipDetails
        plan={plan}
        fullyBooked={fullyBooked}
        trialOffer={trialOffer}
      />
    </>
  );
}
