import Link from "next/link";
import { notFound } from "next/navigation";

import { ManageTimingsClient } from "@/app/dashboard/expert/[expertId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient";
import { DashboardViewportFill } from "@/components/dashboard/DashboardViewportFill";
import { PanelHeader } from "@/components/dashboard/PageScaffold";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasAnyOrgPermission } from "@/lib/auth/org-permissions";
import {
  readManageTimingsTarget,
  UNSCHEDULED_CLASS_PREFIX,
} from "@/lib/data/manage-timings-target";
import { RESCHEDULE_MIN_LEAD_HOURS } from "@/lib/booking/lead-time";
import prisma from "@/lib/prisma";
import { soldEventMoveCopy } from "@/lib/scheduling/allocationMessages";
import { buildManageTimingsSubject } from "@/lib/scheduling/manage-timings-subject";

interface PageProps {
  params: Promise<{ orgId: string; classId: string }>;
  searchParams: Promise<{ from?: string }>;
}

/**
 * "Set times" for the organisation that owns a class, until a learner buys.
 * The gate is the one the allocate route reads for its operators, and that
 * route keeps them inside the expert's published hours.
 */
export default async function OrgClassTimingsPage({
  params,
  searchParams,
}: Readonly<PageProps>) {
  const { orgId, classId } = await params;
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (
    access.error ||
    !hasAnyOrgPermission(access.member, [
      "catalog.manage",
      "appointments.actForOrg.reschedule",
    ])
  ) {
    notFound();
  }

  const owned = await prisma.class.findFirst({
    where: { id: classId, classPlan: { organizationId: orgId } },
    select: { id: true, appointment: { select: { id: true } } },
  });
  if (!owned) notFound();
  const target = await readManageTimingsTarget(
    owned.appointment?.id ?? `${UNSCHEDULED_CLASS_PREFIX}${owned.id}`,
  );
  // A class whose expert has left has nobody's calendar to plan on.
  const expertId = target?.planOwnerIds[0];
  if (target?.door !== "timings" || !expertId) notFound();

  if (target.liveSeats > 0 && owned.appointment) {
    return (
      <DashboardViewportFill className="gap-4">
        <Alert className="max-w-2xl">
          <AlertTitle>This event already has booked seats</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>{soldEventMoveCopy("class", RESCHEDULE_MIN_LEAD_HOURS)}</p>
            <Button asChild size="sm">
              <Link
                href={`/dashboard/organization/${orgId}/appointments/${owned.appointment.id}`}
              >
                Open the event
              </Link>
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
  const catalogHref = `/dashboard/organization/${orgId}/catalog`;
  return (
    <DashboardViewportFill className="gap-4">
      <div className="shrink-0">
        <PanelHeader description={resolved.description} />
      </div>
      <ManageTimingsClient
        subject={resolved.subject}
        backHref={catalogHref}
        title={resolved.title}
        actsForHost
        laterHref={
          (await searchParams).from === "editor" ? catalogHref : undefined
        }
      />
    </DashboardViewportFill>
  );
}
