import { PlanBreadcrumb } from "@/components/explore/PublicBreadcrumb";
import { PlanReviews } from "@/app/explore/programs/plans/components/PlanReviews";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import { getOptionalSession } from "@/lib/auth-server";
import { PageTiming, timePageReads } from "@/lib/observability/page-timing";
import { reportSentryError } from "@/lib/observability/report";
import { getClassPlanDetail } from "@/lib/data/plan-details";
import { planTeamForViewer } from "@/lib/api/plans/public-team";
import {
  viewerSeatAppointmentIds,
  viewerWaitlistAppointmentIds,
} from "@/lib/data/viewer-seats";
import {
  eventPlanMetadata,
  hiddenPlanMetadata,
} from "@/lib/seo/event-plan-share";
import { ClassDetails } from "./components/ClassDetails";
import { generateProgramImageUrl } from "@/lib/explore/programs";
import { describeViewerZone } from "@/lib/time/viewer-zone";

// Stream behind the static layout's instant skeleton; don't prerender at build (#932).
export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: Readonly<{
  params: Promise<{ classPlanId: string }>;
}>): Promise<Metadata> {
  const { classPlanId } = await params;
  const [plan, session] = await Promise.all([
    timePageReads(() => getClassPlanDetail(classPlanId)).catch(() => null),
    getOptionalSession().catch(() => null),
  ]);
  // The page's own gate: a draft, archived or ORG_ONLY plan must not leak its
  // title through the tab or a link preview.
  if (!plan || !(await timePageReads(() => canViewPlanDetail(plan, session)))) {
    return hiddenPlanMetadata();
  }
  return eventPlanMetadata(plan, "class");
}

export default async function ClassDetailsPage({
  params,
}: Readonly<{
  params: Promise<{ classPlanId: string }>;
}>) {
  const { classPlanId } = await params;
  // The plan read is keyed on the URL id and the session read on the cookie —
  // independent, so they run concurrently; the gate reuses the session.
  const [classPlan, session] = await Promise.all([
    timePageReads(() => getClassPlanDetail(classPlanId)),
    getOptionalSession().catch((error) => {
      reportSentryError(error, { subsystem: "plans", expected: true });
      return null;
    }),
  ]);

  if (!classPlan) {
    notFound();
  }

  // #726 — a detail page is reachable by id, so it needs the same
  // gate the list surfaces get: ORG_ONLY stays inside the owning org, and an
  // archived plan is not a live page.
  if (!(await timePageReads(() => canViewPlanDetail(classPlan, session)))) {
    notFound();
  }

  const viewerUserId = session?.user?.id ?? null;
  // A saved profile zone is known here, so the first render already prints in it.
  const viewerZone = describeViewerZone({
    userTimezone: session?.user?.timezone ?? null,
  });
  const batchAppointmentIds = classPlan.classes.flatMap((c) =>
    c.appointment ? [c.appointment.id] : [],
  );
  const [enrolledAppointmentIds, waitingAppointmentIds, collaborators] =
    await timePageReads(() =>
      Promise.all([
        viewerSeatAppointmentIds(viewerUserId, batchAppointmentIds),
        viewerWaitlistAppointmentIds(viewerUserId, batchAppointmentIds),
        planTeamForViewer(
          classPlan.collaborators,
          { planType: "class", planId: classPlanId },
          session,
        ),
      ]),
    );

  const planWithDefaults = {
    ...classPlan,
    collaborators,
    type: "class" as const,
    imageUrl: generateProgramImageUrl(classPlan.imageUrl),
  };

  return (
    <>
      <PageTiming />
      <PlanBreadcrumb plan={classPlan} />
      <ClassDetails
        plan={planWithDefaults}
        enrolledAppointmentIds={enrolledAppointmentIds}
        waitingAppointmentIds={waitingAppointmentIds}
        viewerUserId={viewerUserId}
        profileZone={viewerZone.own ? viewerZone.zone : null}
        reviews={
          <PlanReviews
            plan={{ kind: "class", id: classPlan.id }}
            publishedRating={classPlan.publishedRating}
            ratedReviewerCount={classPlan.ratedReviewerCount}
            viewerSignedIn={viewerUserId !== null}
          />
        }
      />
    </>
  );
}
