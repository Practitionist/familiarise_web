import Link from "next/link";

import { formatMoment } from "@/components/dashboard/home/labels";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import {
  EXPERT_JOIN_WINDOW_MS,
  getOccurrenceJoinState,
  type OccurrenceJoinState,
} from "@/lib/appointments/occurrences";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import type { TExpertDashboardResponse } from "@/types/expert-events";

const WHEN = "EEE d MMM, h:mm a";

const ORG_JOIN_STATE_LABEL: Record<OccurrenceJoinState, string> = {
  joinable: "Open to join",
  countdown: "Upcoming",
  ended: "Ended",
  disabled: "Not joinable",
};

/**
 * Sessions that live in another dashboard: organisation-hosted ones this expert
 * delivers (metadata only) and ones they booked as a client.
 */
export function OtherSessions({
  orgSessions,
  clientBookings,
  orgMemberships,
  viewerZone,
  now,
}: Readonly<{
  orgSessions: TExpertDashboardResponse["orgSessions"];
  clientBookings: NonNullable<TExpertDashboardResponse["clientBookings"]>;
  orgMemberships: readonly { organizationId: string }[];
  viewerZone: ViewerZone;
  now: Date;
}>) {
  if (orgSessions.length + clientBookings.length === 0) return null;
  return (
    <Panel title="Your other sessions">
      <PanelRows>
        {orgSessions.map((session) => {
          const state =
            ORG_JOIN_STATE_LABEL[
              getOccurrenceJoinState(
                { id: session.occurrenceId, ...session },
                { joinWindowMs: EXPERT_JOIN_WINDOW_MS, now },
              )
            ];
          // The organisation's dashboard owns the session; only a member opens it.
          const member = orgMemberships.some(
            (m) => m.organizationId === session.organizationId,
          );
          const when = formatMoment(session.startsAt, viewerZone, WHEN);
          return (
            <PanelRow
              key={session.occurrenceId}
              title={session.organizationName}
              detail={`${when} · Organisation session${member ? "" : ` · ${state}`}`}
              actions={
                member && (
                  <Button asChild variant="outline" className="min-h-10">
                    <Link
                      href={`/dashboard/organization/${session.organizationId}/appointments`}
                      aria-label={`${state}: ${session.organizationName}, ${when}`}
                    >
                      {state}
                    </Link>
                  </Button>
                )
              }
            />
          );
        })}
        {clientBookings.map((booking) => {
          const when = formatMoment(booking.startsAt, viewerZone, WHEN);
          return (
            <PanelRow
              key={booking.occurrenceId}
              title={`Session with ${booking.expertName}`}
              detail={`${when} · Booked as a client`}
              actions={
                booking.href && (
                  <Button asChild variant="outline" className="min-h-10">
                    <Link
                      href={booking.href}
                      aria-label={`Open session with ${booking.expertName}, ${when}`}
                    >
                      Open
                    </Link>
                  </Button>
                )
              }
            />
          );
        })}
      </PanelRows>
    </Panel>
  );
}
