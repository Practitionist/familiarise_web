import { cache } from "react";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { DashboardViewportFill } from "@/components/dashboard/DashboardViewportFill";
import {
  requirePersonalProfileAccess,
  viewerOwnsPersonalProfile,
} from "@/lib/auth/personal-dashboard-access";
import {
  ALLOCATION_APPROVABLE_FROM,
  RESCHEDULE_OPEN_STATUSES,
} from "@/lib/booking/transitions";
import { readAllocationRequest } from "@/lib/data/allocation-request";
import {
  firstRequestHref,
  nextRequestHref,
} from "@/lib/dashboard/requests-inbox-state";
import { readRequestsInbox } from "@/lib/data/requests-inbox";
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { AlreadyScheduledNotice } from "@/components/scheduling/AlreadyScheduledNotice";
import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { isEventIdFormat } from "@/schemas/slotAllocation/validationSchemas";

import { AllocateClient } from "./AllocateClient";
import prisma from "@/lib/prisma";
import {
  assessExpertFeasibility,
  hostFeasibilityWarnings,
} from "@/lib/booking/feasibility";
import { holdsPlanWeek } from "@/lib/booking/entitlement";
import { leadMsFor } from "@/lib/booking/lead-time";
import { MAX_MENTORSHIP_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";

/** How far ahead the allocate page checks a mentorship's room. */
const HOST_FEASIBILITY_WEEKS = 8;

/**
 * The expert's slot-allocation surface.
 *
 * Placing N sessions across a scheduling period under per-day and per-week
 * caps is a page-sized task that was living in a dialog. The heatmap stays —
 * it is the right tool here, unlike on the buyer side — it simply gets room to
 * breathe, plus a URL that survives a refresh and can be linked from the
 * notification that says a request is waiting.
 */
type PageProps = {
  // `requestId` is the CONSULTATION/MENTORSHIP id, which is what the
  // allocation endpoints and the grid's event lookup are keyed by. The
  // `Appointment` row is downstream of it and does not exist at all for a
  // request that has never been scheduled — the ordinary case here.
  params: Promise<{ expertId: string; requestId: string }>;
  // `at` pins the grid on one instant — the confirm dialog's "Pick another
  // time" hand-off sends the learner's requested slot here.
  searchParams: Promise<{ type?: string; at?: string }>;
};

// React.cache so generateMetadata() and the page body share one query per request.
const loadRequest = cache(readAllocationRequest);

/** The two products this page can place. Anything else is not a type. */
type AllocationPageEventType = "mentorship" | "consultation";

/**
 * Parses ?type without a ternary train and without assertions: the explicit
 * return type narrows each case arm to its literal, and anything unlisted
 * (missing, garbage, wrong case) is null rather than silently consultation.
 */
function parseEventTypeParam(
  type: string | undefined,
): AllocationPageEventType | null {
  switch (type) {
    case "mentorship":
      return "mentorship";
    case "consultation":
      return "consultation";
    default:
      return null;
  }
}

/**
 * Where "Next request" goes, in the Requests list's own order: the rest of this
 * booking's tab, then the other tab, then back to the top of this one, so a
 * request left waiting never hides the ones after it. A failed read only loses the link.
 */
async function readNextRequestHref(
  expertId: string,
  current: { id: string; eventType: AllocationPageEventType },
): Promise<string | null> {
  const other: AllocationPageEventType =
    current.eventType === "mentorship" ? "consultation" : "mentorship";
  const rowsOf = async (type: AllocationPageEventType) =>
    (
      await readRequestsInbox({
        expertProfileId: expertId,
        type,
        sort: "priority",
        page: 1,
      })
    ).rows;
  try {
    const own = await rowsOf(current.eventType);
    return (
      nextRequestHref(own, current.id) ??
      firstRequestHref(await rowsOf(other), current.id) ??
      firstRequestHref(own, current.id)
    );
  } catch {
    return null;
  }
}

/** The pinned instant, or null when `?at` is absent or not a date. */
function parsePinnedAt(at: string | undefined): Date | null {
  if (!at) return null;
  const parsed = new Date(at);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/**
 * Names the booking, not the task. An expert working three requests has
 * three of these tabs open, and "Set times" on all of them tells them
 * nothing (#1064).
 */
export async function generateMetadata({
  params,
  searchParams,
}: Readonly<PageProps>): Promise<Metadata> {
  const { expertId, requestId } = await params;
  const { type } = await searchParams;
  // Metadata runs beside the page's guard and is not covered by it.
  if (!(await viewerOwnsPersonalProfile("expert", expertId))) {
    return { title: "Set times — Familiarise" };
  }
  const request = await loadRequest(
    requestId,
    type === "mentorship" ? "mentorship" : "consultation",
    expertId,
  );
  // Otherwise the title names the offering and the buyer of another expert's request.
  if (!request || request.expertProfileId !== expertId) {
    return { title: "Set times — Familiarise" };
  }

  const who = request.learnerName ? ` · ${request.learnerName}` : "";
  return { title: `Set times: ${request.title}${who} — Familiarise` };
}

export default async function AllocateSlotsPage({
  params,
  searchParams,
}: Readonly<PageProps>) {
  const { expertId, requestId } = await params;
  const { type, at } = await searchParams;
  // Enforced here rather than in the layout: the layout is a client component,
  // so its check runs only after this server render has already streamed.
  await requirePersonalProfileAccess("expert", expertId);

  // Malformed ids fail fast without a DB hit.
  if (!isEventIdFormat(requestId)) notFound();

  // The route cannot say which product this is, and every grid fetch is keyed
  // by it. The caller already knows, so it travels in the link — but links
  // get stripped and hand-edited, so a missing or wrong ?type resolves
  // canonically instead of 404ing a valid request: look under the named
  // table first, then the other one, redirecting to the canonical URL.
  // The grid subject below still comes from the DB read, never from ?type.
  const requestedType = parseEventTypeParam(type);
  const canonicalPath = (eventType: AllocationPageEventType) =>
    `/dashboard/expert/${encodeURIComponent(expertId)}/requests/${encodeURIComponent(requestId)}/allocate?type=${eventType}`;

  const request = requestedType
    ? await loadRequest(requestId, requestedType, expertId)
    : null;
  if (!request) {
    const fallbackType =
      requestedType === "mentorship" ? "consultation" : "mentorship";
    const fallback = await loadRequest(requestId, fallbackType, expertId);
    if (!fallback) notFound();
    redirect(canonicalPath(fallbackType));
  }

  // Binds the request to the URL's expert; the guard above binds that
  // expert to the session.
  if (request.expertProfileId !== expertId) notFound();
  // This URL outlives the work: it is linkable from a notification, survives a
  // refresh, and goBack() pushes, so the back button returns here once the
  // allocation is done. Without this an expert reopens a live grid for a
  // request that is already cancelled, rejected or fully placed.
  //
  // ALLOCATION_APPROVABLE_FROM, not `=== PENDING`: a partial reschedule is
  // allocated from this same page, and a mentorship is deliberately NOT
  // flipped back to PENDING when one of its sessions is released (#448), so it
  // arrives here still APPROVED.
  //
  // Friendly dead-link for the owner (reached only past the ownership gate
  // above, so no existence oracle for strangers): a stale notification link
  // explains itself instead of 404ing.
  const backHref = `/dashboard/expert/${encodeURIComponent(expertId)}/requests`;
  if (!ALLOCATION_APPROVABLE_FROM.includes(request.status)) {
    return (
      <DashboardViewportFill className="gap-4">
        <div className="shrink-0 rounded-lg border border-border bg-card p-6">
          <h1 className="text-lg font-semibold">
            This request is no longer available for allocation
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {request.status === "COMPLETED"
              ? "Its sessions already have times."
              : "It was cancelled, declined, or expired."}{" "}
            <a className="underline" href={backHref}>
              Back to requests
            </a>
          </p>
        </div>
      </DashboardViewportFill>
    );
  }

  // The allocator refuses a consultation with a confirmed live session, so
  // the grid is never offered for one.
  const scheduledAppointmentId =
    request.eventType === "consultation"
      ? request.slots.find(
          (slot) => !slot.isTentative && !isDeadOccurrence(slot),
        )?.appointmentId
      : null;
  if (scheduledAppointmentId) {
    return (
      <AlreadyScheduledNotice
        expertId={expertId}
        appointmentId={scheduledAppointmentId}
      />
    );
  }

  // The expert's own release of a paid session without times is answered with
  // proposed times, never placed here (the allocator refuses it).
  const bareExpertRelease = request.hasReleasedSlots
    ? await prisma.rescheduleRequest.findFirst({
        where: {
          status: { in: RESCHEDULE_OPEN_STATUSES },
          initiatorRole: "EXPERT",
          proposedTimes: { none: {} },
          appointment: {
            ...(request.eventType === "consultation"
              ? { consultationId: requestId }
              : { mentorshipId: requestId }),
            payments: { some: { paymentStatus: "SUCCEEDED", deletedAt: null } },
          },
        },
        select: { appointmentId: true },
      })
    : null;
  if (bareExpertRelease) {
    return (
      <DashboardViewportFill className="gap-4">
        <div className="shrink-0 rounded-lg border border-border bg-card p-6">
          <h1 className="text-lg font-semibold">
            Propose new times so your client can accept one
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            You asked to move this session without proposing times, so it
            can&apos;t be placed here. Open the booking, withdraw your request,
            then propose new times; if your client doesn&apos;t accept, the
            session keeps its original time.{" "}
            <a
              className="underline"
              href={`/dashboard/expert/${encodeURIComponent(expertId)}/appointments/${encodeURIComponent(bareExpertRelease.appointmentId)}`}
            >
              Open the booking
            </a>
          </p>
        </div>
      </DashboardViewportFill>
    );
  }

  // The same zone source as the Appointments pages (#1703 QA-1). Only a
  // profile zone travels; without one the grid falls back to the browser's.
  const [viewer, nextHref] = await Promise.all([
    getViewerZone(),
    readNextRequestHref(expertId, request),
  ]);

  // The coming plan weeks' room for a mentorship, counting today's bookings:
  // from the plan week being filled, never past the plan's end.
  const cycle = request.entitlement?.cycle;
  const feasibilityWeeks = cycle
    ? Math.min(HOST_FEASIBILITY_WEEKS, cycle.count - cycle.ordinal)
    : HOST_FEASIBILITY_WEEKS;
  const warnings =
    request.eventType === "mentorship" &&
    request.sessionsPerWeek &&
    request.entitlement
      ? hostFeasibilityWarnings(
          await assessExpertFeasibility(prisma, {
            expertProfileId: expertId,
            zone: request.schedulingTimezone ?? viewer.zone,
            sessionMinutes: Math.round(
              (request.sessionDurationInHours ?? 1) * 60,
            ),
            sessionsPerWeek: request.sessionsPerWeek,
            perDayCap: MAX_MENTORSHIP_SESSIONS_PER_DAY,
            notBeforeMs:
              Date.now() + leadMsFor("allocate", { settled: request.settled }),
            weeks: feasibilityWeeks,
            weeksFromMs: request.cycleStartsAt?.getTime(),
            countBookings: true,
            ownSessionStarts: request.slots
              .filter(holdsPlanWeek)
              .map((slot) => new Date(slot.startsAt).getTime()),
            planEndsMs: request.entitlement.planEndsAt.getTime(),
          }),
          request.sessionsPerWeek,
          request.entitlement.remaining,
        )
      : [];

  return (
    <DashboardViewportFill className="gap-4">
      <AllocateClient
        settled={request.settled}
        backHref={backHref}
        title={request.title}
        pinnedAt={parsePinnedAt(at)}
        viewerZone={viewer.own ? viewer.zone : null}
        warnings={warnings}
        planWeeks={request.planWeeks}
        nextRequestHref={nextHref}
        subject={{
          expertProfileId: expertId,
          eventType: request.eventType,
          eventId: request.id,
          counterpartUserId: request.learnerUserId,
          // Who the task is for — rendered into the picker's hint line now
          // that the page carries no separate heading for it.
          learnerName: request.learnerName,
          durationInHours: request.durationInHours,
          sessionDurationInHours: request.sessionDurationInHours,
          sessionsPerWeek: request.sessionsPerWeek,
          durationInMonths: request.durationInMonths,
          totalSessions: request.totalSessions,
          schedulingTimezone: request.schedulingTimezone,
          allowedStart: request.allowedStart,
          allowedEnd: request.allowedEnd,
          entitlement: request.entitlement,
          hasReleasedSlots: request.hasReleasedSlots,
          slots: request.slots,
        }}
      />
    </DashboardViewportFill>
  );
}
