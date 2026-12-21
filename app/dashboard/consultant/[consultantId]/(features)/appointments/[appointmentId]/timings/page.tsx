import { cache } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { DashboardViewportFill } from "@/components/dashboard/DashboardViewportFill";
import { AlreadyScheduledNotice } from "@/components/scheduling/AlreadyScheduledNotice";
import { PanelHeader } from "@/components/dashboard/PageScaffold";
import Link from "next/link";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  allowsManageTimings,
  upcomingOccurrences,
} from "@/lib/appointments/occurrences";
import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import {
  readManageTimingsTarget,
  type ManageTimingsTarget,
} from "@/lib/data/manage-timings-target";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { buildManageTimingsSubject } from "@/lib/scheduling/manage-timings-subject";
import { isEventIdFormat } from "@/schemas/slotAllocation/validationSchemas";

import { planTypeLabel } from "@/lib/labels/plan-labels";
import { soldEventMoveCopy } from "@/lib/scheduling/allocationMessages";
import { RESCHEDULE_MIN_LEAD_HOURS } from "@/lib/booking/lead-time";
import { ManageTimingsClient } from "./ManageTimingsClient";

/**
 * The consultant setting the times of their own event instance — the fourth
 * caller of the shared slot-picker surface, and the one `TimePicker` was
 * generalised FROM. It stayed a dialog the longest because nothing here felt
 * per-appointment enough to deserve a URL; cramped on a real calendar grid
 * regardless, so it gets the same page treatment as the other three.
 *
 * `[appointmentId]` carries two different id shapes here, same as the list
 * that links here: a real `Appointment` row's id once one exists, or the
 * `unscheduled-class-<id>` / `unscheduled-webinar-<id>` synthetic id for an
 * offering that has never been scheduled — see manage-timings-target.ts.
 */
type PageProps = {
  params: Promise<{ consultantId: string; appointmentId: string }>;
};

// React.cache so generateMetadata() and the page body share one query per request.
const loadTarget = cache(readManageTimingsTarget);
const loadDetail = cache(readAppointmentDetail);

type TimingsGate = "allowed" | "sold" | "scheduled" | "refused";

/**
 * The counterparty gate, server side. This surface writes new times with no
 * notice and no acceptance, which is honest only while nobody has committed to
 * one; the URL is linkable, so the menu is not the control.
 *
 * A 1:1 is "scheduled" once its learner holds a confirmed session: the page
 * points at Reschedule, which owns that move. A webinar or class is "sold" once
 * a seat is live: the page points at its move control, and the allocator
 * refuses the write with 409 `USE_RETIME` regardless. A never-scheduled
 * offering has no seats.
 */
async function manageTimingsGate(
  target: ManageTimingsTarget,
  appointmentId: string,
): Promise<TimingsGate> {
  const kind = target.appointment.appointmentType;
  if (
    (kind === "WEBINAR" || kind === "CLASS") &&
    appointmentId.startsWith("unscheduled-")
  ) {
    return "allowed";
  }

  const detail = await loadDetail(appointmentId);
  if (!detail) return "refused";
  const allowed = allowsManageTimings(
    kind,
    upcomingOccurrences(detail.appointment.occurrences),
    // Buyers only: the host and co-hosts hold participant rows too.
    detail.appointment.participants.filter((p) => p.role === "LEARNER").length,
  );
  if (allowed) return "allowed";
  return kind === "WEBINAR" || kind === "CLASS" ? "sold" : "scheduled";
}

/**
 * Names the offering, not the task. A consultant with several unscheduled
 * classes had identical "Manage timings" tabs otherwise (#1064).
 */
export async function generateMetadata({
  params,
}: Readonly<PageProps>): Promise<Metadata> {
  const { consultantId, appointmentId } = await params;
  const target = await loadTarget(appointmentId).catch(() => null);
  // Metadata runs BEFORE the body's guards and is not covered by them, so the
  // same ownership check runs here — otherwise the tab title named the
  // offering for any id a signed-in consultant cared to try. The counterparty
  // gate joins it so a route that 404s never gets a titled tab either.
  if (!target || !target.planOwnerIds.includes(consultantId)) {
    return { title: "Manage timings — Familiarise" };
  }
  const allowed = await manageTimingsGate(target, appointmentId).catch(
    (): TimingsGate => "refused",
  );
  if (allowed !== "allowed") return { title: "Manage timings — Familiarise" };

  const resolved = buildManageTimingsSubject(consultantId, target.appointment);
  return { title: `Manage timings: ${resolved.title} — Familiarise` };
}

export default async function ManageTimingsPage({
  params,
}: Readonly<PageProps>) {
  const { consultantId, appointmentId } = await params;
  // Enforced here rather than in the layout: the layout is a client component,
  // so its check runs only after this server render has already streamed.
  await requirePersonalProfileAccess("consultant", consultantId);

  const target = await loadTarget(appointmentId);
  if (!target) notFound();

  // The route's consultant must be the plan's own expert; a co-host is not.
  // Binds the offering to the URL's consultant; the guard above binds that
  // consultant to the session.
  if (!target.planOwnerIds.includes(consultantId)) notFound();

  // Ownership is not the question a booked consultee cares about — see
  // manageTimingsGate. Reschedule (1:1) or the move control (sold event) owns that move.
  const gate = await manageTimingsGate(target, appointmentId);
  if (gate === "refused") notFound();
  if (gate === "scheduled") {
    return (
      <AlreadyScheduledNotice
        consultantId={consultantId}
        appointmentId={appointmentId}
      />
    );
  }
  if (gate === "sold") {
    const detailHref = `/dashboard/consultant/${consultantId}/appointments/${appointmentId}`;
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
    consultantId,
    target.appointment,
    target.completedSessions,
    target.groupTotalSessions,
  );

  // Allocate APIs require UUID/CUID event ids. Hand-crafted mock PKs (legal
  // Prisma String @ids) would 400 on save — fail closed here instead of
  // mounting a picker that cannot submit.
  if (!isEventIdFormat(resolved.subject.eventId)) notFound();

  const backHref = `/dashboard/consultant/${consultantId}/appointments`;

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
