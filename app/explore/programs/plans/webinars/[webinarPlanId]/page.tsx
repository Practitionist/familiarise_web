import { PlanBreadcrumb } from "@/components/explore/PublicBreadcrumb";
import { PlanReviews } from "@/app/explore/programs/plans/components/PlanReviews";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import { getOptionalSession } from "@/lib/auth-server";
import { PageTiming, timePageReads } from "@/lib/observability/page-timing";
import { reportSentryError } from "@/lib/observability/report";
import { getWebinarPlanDetail } from "@/lib/data/plan-details";
import { planTeamForViewer } from "@/lib/api/plans/public-team";
import {
  viewerSeatAppointmentIds,
  viewerWaitlistAppointmentIds,
} from "@/lib/data/viewer-seats";
import {
  eventPlanMetadata,
  hiddenPlanMetadata,
} from "@/lib/seo/event-plan-share";
import { registrationRun } from "@/lib/plans/webinar-run";
import { WebinarDetails } from "./components/WebinarDetails";

// Stream behind the static layout's instant skeleton; don't prerender at build (#932).
export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: Readonly<{
  params: Promise<{ webinarPlanId: string }>;
}>): Promise<Metadata> {
  const { webinarPlanId } = await params;
  const [plan, session] = await Promise.all([
    timePageReads(() => getWebinarPlanDetail(webinarPlanId)).catch(() => null),
    getOptionalSession().catch(() => null),
  ]);
  // The page's own gate: a draft, archived or ORG_ONLY plan must not leak its
  // title through the tab or a link preview.
  if (!plan || !(await timePageReads(() => canViewPlanDetail(plan, session)))) {
    return hiddenPlanMetadata();
  }
  return eventPlanMetadata(plan, "webinar");
}

export default async function WebinarDetailsPage({
  params,
}: Readonly<{
  params: Promise<{ webinarPlanId: string }>;
}>) {
  const { webinarPlanId } = await params;
  // The plan read is keyed on the URL id and the session read on the cookie —
  // independent, so they run concurrently; the gate reuses the session.
  const [webinarData, session] = await Promise.all([
    timePageReads(() => getWebinarPlanDetail(webinarPlanId)),
    getOptionalSession().catch((error) => {
      reportSentryError(error, { subsystem: "plans", expected: true });
      return null;
    }),
  ]);

  if (!webinarData) {
    notFound();
  }

  // #726 — a detail page is reachable by id, so it needs the same
  // gate the list surfaces get: ORG_ONLY stays inside the owning org, and an
  // archived plan is not a live page.
  if (!(await timePageReads(() => canViewPlanDetail(webinarData, session)))) {
    notFound();
  }

  const chosen = registrationRun(webinarData.webinars);
  const run = chosen?.run;
  const nextSession = chosen?.nextSession;
  const appointmentId = run?.appointment?.id;
  const viewerUserId = session?.user?.id ?? null;
  const [[seated, waiting], collaborators] = await timePageReads(() =>
    Promise.all([
      appointmentId
        ? Promise.all([
            viewerSeatAppointmentIds(viewerUserId, [appointmentId]),
            viewerWaitlistAppointmentIds(viewerUserId, [appointmentId]),
          ])
        : [[], []],
      planTeamForViewer(
        webinarData.collaborators,
        { planType: "webinar", planId: webinarPlanId },
        session,
      ),
    ]),
  );

  return (
    <>
      <PageTiming />
      <PlanBreadcrumb plan={webinarData} />
      <WebinarDetails
        plan={{ ...webinarData, collaborators }}
        nextSession={nextSession}
        webinarId={run?.id}
        seatsTaken={run?.appointment?._count.participants ?? 0}
        instanceMaxParticipants={run?.maxParticipants ?? null}
        isRegistered={seated.length > 0}
        isWaiting={waiting.length > 0}
        viewerUserId={viewerUserId}
        reviews={
          <PlanReviews
            plan={{ kind: "webinar", id: webinarData.id }}
            publishedRating={webinarData.publishedRating}
            ratedReviewerCount={webinarData.ratedReviewerCount}
            viewerSignedIn={viewerUserId !== null}
          />
        }
      />
    </>
  );
}
