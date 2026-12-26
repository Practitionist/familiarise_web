import { cache } from "react";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { DashboardViewportFill } from "@/components/dashboard/DashboardViewportFill";
import { AlreadyScheduledNotice } from "@/components/scheduling/AlreadyScheduledNotice";
import { PanelHeader } from "@/components/dashboard/PageScaffold";
import Link from "next/link";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { allocatePageHref } from "@/lib/appointments/new-time-door";
import { allowsManageTimings } from "@/lib/appointments/occurrences";
import {
  readManageTimingsTarget,
  type ManageTimingsTarget,
} from "@/lib/data/manage-timings-target";
import {
  requirePersonalProfileAccess,
  viewerOwnsPersonalProfile,
} from "@/lib/auth/personal-dashboard-access";
import { buildManageTimingsSubject } from "@/lib/scheduling/manage-timings-subject";
import { isEventIdFormat } from "@/schemas/slotAllocation/validationSchemas";

import { planTypeLabel } from "@/lib/labels/plan-labels";
import { sellHomeHref } from "@/lib/dashboard/sell-pages";
import { soldEventMoveCopy } from "@/lib/scheduling/allocationMessages";
import { RESCHEDULE_MIN_LEAD_HOURS } from "@/lib/booking/lead-time";
import { ManageTimingsClient } from "./ManageTimingsClient";

/**
 * The host setting the times of their own webinar or class. A consultation or
 * mentorship has no grid here: its link leads on to the allocate page, or to
 * Reschedule while the learner holds a confirmed session that has not ended.
 *
 * `[appointmentId]` carries two different id shapes here, same as the list
 * that links here: a real `Appointment` row's id once one exists, or the
 * `unscheduled-class-<id>` / `unscheduled-webinar-<id>` synthetic id for an
 * offering that has never been scheduled — see manage-timings-target.ts.
 */
type PageProps = {
  params: Promise<{ expertId: string; appointmentId: string }>;
  searchParams?: Promise<{ from?: string }>;
};

// React.cache so generateMetadata() and the page body share one query per request.
const loadTarget = cache(readManageTimingsTarget);

type EventTimingsTarget = Extract<ManageTimingsTarget, { door: "timings" }>;

/**
 * The counterparty gate, server side. This surface writes new times with no
 * notice and no acceptance, which is honest only while nobody has committed to
 * one; the URL is linkable, so the menu is not the control. A webinar or class
 * is sold once a seat is live: the page then points at its move control, and
 * the allocator refuses the write with 409 `USE_RETIME` regardless.
 */
function isSold(target: EventTimingsTarget): boolean {
  return !allowsManageTimings(
    target.appointment.appointmentType,
    [],
    target.liveSeats,
  );
}

/** Names the offering, not the task, so several open tabs can be told apart. */
export async function generateMetadata({
  params,
}: Readonly<PageProps>): Promise<Metadata> {
  const { expertId, appointmentId } = await params;
  // Metadata runs beside the page's guards and is not covered by them.
  if (!(await viewerOwnsPersonalProfile("expert", expertId))) {
    return { title: "Set times — Familiarise" };
  }
  const target = await loadTarget(appointmentId).catch(() => null);
  // A tab is titled with the offering only where the body draws the grid.
  if (
    target?.door !== "timings" ||
    !target.planOwnerIds.includes(expertId) ||
    isSold(target)
  ) {
    return { title: "Set times — Familiarise" };
  }

  const resolved = buildManageTimingsSubject(expertId, target.appointment);
  return { title: `Set times: ${resolved.title} — Familiarise` };
}

export default async function ManageTimingsPage({
  params,
  searchParams,
}: Readonly<PageProps>) {
  const { expertId, appointmentId } = await params;
  // Enforced here rather than in the layout: the layout is a client component,
  // so its check runs only after this server render has already streamed.
  await requirePersonalProfileAccess("expert", expertId);

  const target = await loadTarget(appointmentId);
  if (!target) notFound();

  // The route's expert must be the plan's own expert; a co-host is not.
  // Binds the offering to the URL's expert; the guard above binds that
  // expert to the session.
  if (!target.planOwnerIds.includes(expertId)) notFound();

  if (target.door === "allocate") {
    // The learner holds a confirmed time, so only Reschedule moves it.
    if (target.scheduled) {
      return (
        <AlreadyScheduledNotice
          expertId={expertId}
          appointmentId={appointmentId}
        />
      );
    }
    const allocateHref = allocatePageHref({
      expertId,
      consultationId: target.consultationId,
      mentorshipId: target.mentorshipId,
    });
    if (!allocateHref) notFound();
    redirect(allocateHref);
  }

  if (isSold(target)) {
    const detailHref = `/dashboard/expert/${expertId}/appointments/${appointmentId}`;
    return (
      <DashboardViewportFill className="gap-4">
        <Alert className="max-w-2xl">
          <AlertTitle>This event already has booked seats</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>
              {soldEventMoveCopy(
                target.appointment.appointmentType === "CLASS"
                  ? "class"
                  : "webinar",
                RESCHEDULE_MIN_LEAD_HOURS,
              )}
            </p>
            <Button asChild size="sm">
              <Link href={detailHref}>Open the event</Link>
            </Button>
          </AlertDescription>
        </Alert>
      </DashboardViewportFill>
    );
  }

  const resolved = buildManageTimingsSubject(
    expertId,
    target.appointment,
    target.completedSessions,
    target.groupTotalSessions,
  );

  // Allocate APIs require UUID/CUID event ids. Hand-crafted mock PKs (legal
  // Prisma String @ids) would 400 on save — fail closed here instead of
  // mounting a picker that cannot submit.
  if (!isEventIdFormat(resolved.subject.eventId)) notFound();

  const backHref = `/dashboard/expert/${expertId}/appointments`;

  return (
    <DashboardViewportFill className="gap-4">
      {/* The OFFERING now lives in the breadcrumb (ManageTimingsClient sets it
          via useSetBreadcrumbLabel) — see the reschedule/allocate pages
          (#1064). */}
      <div className="shrink-0">
        <PanelHeader description={resolved.description} />
      </div>

      {/* Cadence, session length and the daily cap ride the grid's context row and tray. */}
      <ManageTimingsClient
        subject={resolved.subject}
        backHref={backHref}
        title={resolved.title}
        // The class editor's second step, which can wait.
        laterHref={
          (await searchParams)?.from === "editor" &&
          resolved.subject.eventType === "class"
            ? sellHomeHref(expertId, "class")
            : undefined
        }
        contextChips={
          resolved.classInfo
            ? [
                {
                  key: "class-plan",
                  label: "Class",
                  value: `${planTypeLabel(resolved.classInfo.planType)} · ${resolved.classInfo.durationInMonths} month${resolved.classInfo.durationInMonths === 1 ? "" : "s"}`,
                },
              ]
            : undefined
        }
      />
    </DashboardViewportFill>
  );
}
