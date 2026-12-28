"use client";

import { useParams } from "next/navigation";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { dayAndMonth } from "@/lib/dashboard/org-commerce/days";
import type { OrgPendingRequest } from "@/lib/data/org-pending-requests";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  bookingStatus,
  bookingStatusBadge,
} from "@/lib/appointments/booking-status";
import { useOrgRole } from "../useOrgRole";
import { AllocateOrgBookingDialog } from "./AllocateOrgBookingDialog";

/**
 * The payer's view of org-funded requests with no time: Appointments › No time
 * yet. An owner or maintainer sets the time of a booking the expert has already
 * approved; one still awaiting the expert carries no button.
 */
export function PayerRequestsView({
  orgId: orgIdProp,
  requests,
  canAllocate: canAllocateProp,
}: Readonly<{
  orgId?: string;
  requests: OrgPendingRequest[];
  canAllocate?: boolean;
}>) {
  const params = useParams<{ orgId?: string }>();
  const orgId = orgIdProp ?? params?.orgId ?? "";
  const { can, orgName } = useOrgRole(orgId);
  const canAllocate =
    canAllocateProp ??
    (Boolean(orgId) && can("appointments.allocate.calendarRead"));

  if (requests.length === 0) {
    return (
      <Panel>
        <EmptyState
          className="px-5"
          title="Everything has a time"
          description={`Bookings ${orgName} pays for that are still waiting on a time show here.`}
        />
      </Panel>
    );
  }

  return (
    <>
      <p className="text-sm text-muted-foreground">
        {orgName} has paid for these and nobody has chosen a time.
      </p>
      <Panel title="No time yet" count={requests.length}>
        <PanelRows>
          {requests.map((row) => {
            const status = bookingStatus(
              {
                kind: row.kind,
                status: row.awaitingExpertApproval ? "PENDING" : "APPROVED",
                source: "REQUEST_SUBMITTED",
                sessions: { live: 0, allTentative: false, done: false },
                names: {
                  expert: row.expertName ?? "the expert",
                  payer: row.learnerName ?? "the learner",
                },
              },
              "ORG_ADMIN",
            );
            const ready = !row.awaitingExpertApproval;
            const settable = ready && !row.expertLeft;
            return (
              <PanelRow
                key={`${row.kind}:${row.id}`}
                title={row.planTitle}
                detail={[
                  `${row.learnerName ?? "A member"}, with ${row.expertName ?? "the expert"}`,
                  `asked ${dayAndMonth(new Date(row.requestedAt).toISOString())}`,
                  settable && !canAllocate
                    ? "an owner or maintainer can set the time"
                    : null,
                  ready && row.expertLeft
                    ? `${row.expertName ?? "the expert"} has left your organisation, so only they can set the time`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                status={
                  ready ? undefined : (
                    <StatusBadge {...bookingStatusBadge(status)} />
                  )
                }
                actions={
                  settable && canAllocate && orgId ? (
                    <AllocateOrgBookingDialog
                      orgId={orgId}
                      appointmentId={row.appointmentId ?? row.id}
                      planTitle={row.planTitle}
                      expertName={row.expertName}
                      learnerName={row.learnerName}
                      learnerUserId={row.learnerUserId}
                      expertProfileId={row.expertProfileId}
                      sessionMinutes={row.sessionMinutes}
                    />
                  ) : undefined
                }
              />
            );
          })}
        </PanelRows>
      </Panel>
    </>
  );
}
