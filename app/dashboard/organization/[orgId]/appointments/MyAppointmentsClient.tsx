"use client";

/**
 * #org-appts — the member-facing list for an org's per-user appointments
 * (sessions they booked as a learner OR deliver as an expert; trials
 * excluded). Renders a responsive card list rather than the ScopedListTable
 * used by the operator Appointments page: each row needs its own in-context
 * Join button with per-row busy state, which a plain column-accessor table
 * doesn't host cleanly.
 *
 * The Join path mirrors the expert adapter (useLazyJoinMeeting): it reads
 * the already-connected global Stream video client at click time and stamps
 * per-appointment identity (expertUserId / learnerUserId) into the call
 * so the meeting room derives host/guest from WHICH SIDE the viewer is on —
 * correct even for a dual-profile user booked as a learner into someone
 * else's session.
 */

import { useState } from "react";
import Link from "next/link";
import { ChevronRight, Loader2, Video } from "lucide-react";
import type { AppointmentsType } from "@prisma/client";

import { useZoneClock } from "@/lib/time/use-zone-clock";
import { formatInViewerZone, zoneLabel } from "@/lib/time/viewer-zone";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  EXPERT_JOIN_WINDOW_MS,
  LEARNER_JOIN_WINDOW_MS,
  getCurrentOrNextOccurrence,
  getJoinableOccurrence,
  getOccurrenceJoinState,
  isDeadOccurrence,
  REJOIN_GRACE_MS,
} from "@/lib/appointments/occurrences";
import { isConfirmedStatus } from "@/lib/appointments/status";
import type { MeetingAppointment } from "@/lib/meeting";
import { useLazyJoinMeeting } from "@/hooks/scheduling/useLazyJoinMeeting";
import { useNowTick } from "@/hooks/use-now-tick";
import { rowStatus, type AppointmentRow } from "./AppointmentsPageClient";

// Slot shape as delivered by getOrgMemberAppointments (see the include in
// lib/api/scope/list-appointments.ts). Dates survive the RSC boundary as
// Date instances (toPlain preserves them); typed loosely so either survives.
type SlotTimestamp = string | Date;

export interface MyAppointmentSlot {
  id: string;
  startsAt: SlotTimestamp;
  endsAt: SlotTimestamp | null;
  isTentative: boolean;
  completionStatus: string | null;
  deletedAt?: SlotTimestamp | null;
  meeting?: {
    id: string;
    endedAt: SlotTimestamp | null;
    endedReason: string | null;
  } | null;
}

interface PlanSide {
  title: string | null;
  expertProfile: {
    user: { id: string; name: string | null; email: string } | null;
  } | null;
}

interface RequestedBySide {
  user: { id: string; name: string | null; email: string } | null;
}

export interface MyAppointmentItem {
  id: string;
  appointmentType: AppointmentsType;
  createdAt: string | Date;
  occurrences: MyAppointmentSlot[];
  consultation: {
    status?: string | null;
    consultationPlan: PlanSide | null;
    requestedBy: RequestedBySide | null;
  } | null;
  mentorship: {
    status?: string | null;
    mentorshipPlan: PlanSide | null;
    requestedBy: RequestedBySide | null;
  } | null;
  webinar: { status?: string | null; webinarPlan: PlanSide | null } | null;
  class: { status?: string | null; classPlan: PlanSide | null } | null;
}

const TYPE_LABEL: Record<string, string> = {
  CONSULTATION: "One-to-one call",
  MENTORSHIP: "Mentorship",
  WEBINAR: "Webinar",
  CLASS: "Class",
  TRIAL: "Trial",
};

interface ResolvedIdentity {
  title: string;
  counterpart: string | null;
  expertUserId: string | null;
  learnerUserId: string | null;
}

/**
 * Resolve the display title + the two identity user-ids from whichever of
 * consultation / mentorship / webinar / class is populated on the row.
 * The counterpart is the OTHER party relative to the viewer: a learner sees the
 * expert, the delivering expert sees the learner. learnerUserId is
 * null for webinar/class (no single requester).
 */
export function resolveIdentity(
  item: MyAppointmentItem,
  viewerId: string,
): ResolvedIdentity {
  const pick = (
    title: string,
    plan: PlanSide | null,
    requestedBy: RequestedBySide | null,
  ): ResolvedIdentity => {
    const expertUser = plan?.expertProfile?.user ?? null;
    const learnerUser = requestedBy?.user ?? null;
    const learnerUserId = learnerUser?.id ?? null;
    // If the viewer is the learner, the counterpart is the expert;
    // otherwise (viewer delivers, or webinar/class with no single requester)
    // it's the learner.
    const counterpart =
      viewerId === learnerUserId
        ? (expertUser?.name ?? expertUser?.email ?? null)
        : (learnerUser?.name ?? learnerUser?.email ?? null);
    return {
      title,
      counterpart,
      expertUserId: expertUser?.id ?? null,
      learnerUserId,
    };
  };
  if (item.consultation) {
    return pick(
      item.consultation.consultationPlan?.title ?? "Consultation",
      item.consultation.consultationPlan,
      item.consultation.requestedBy,
    );
  }
  if (item.mentorship) {
    return pick(
      item.mentorship.mentorshipPlan?.title ?? "Mentorship",
      item.mentorship.mentorshipPlan,
      item.mentorship.requestedBy,
    );
  }
  if (item.webinar) {
    return pick(
      item.webinar.webinarPlan?.title ?? "Webinar",
      item.webinar.webinarPlan,
      null,
    );
  }
  if (item.class) {
    return pick(
      item.class.classPlan?.title ?? "Class",
      item.class.classPlan,
      null,
    );
  }
  return {
    title: "Session",
    counterpart: null,
    expertUserId: null,
    learnerUserId: null,
  };
}

/** Earliest live slot that hasn't ended yet, else the latest live slot (for display). */
function displaySlot(
  slots: MyAppointmentSlot[],
  nowMs: number = Date.now(),
): MyAppointmentSlot | null {
  const live = slots.filter((s) => !isDeadOccurrence(s));
  if (live.length === 0) return null;
  const sorted = [...live].sort(
    (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
  );
  const upcoming = sorted.find((s) => {
    const end = s.endsAt
      ? new Date(s.endsAt).getTime() + REJOIN_GRACE_MS
      : new Date(s.startsAt).getTime();
    return end >= nowMs;
  });
  return upcoming ?? sorted[sorted.length - 1];
}

export function MyAppointmentsClient({
  orgId,
  viewerId,
  items,
  total,
  page,
  perPage,
}: {
  orgId: string;
  viewerId: string;
  items: MyAppointmentItem[];
  total: number;
  page: number;
  perPage: number;
}) {
  const joinMeeting = useLazyJoinMeeting();
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const now = useNowTick();
  const { zone } = useZoneClock();

  const totalPages = Math.max(1, Math.ceil(total / perPage));

  const handleJoin = async (
    item: MyAppointmentItem,
    slot: MyAppointmentSlot,
  ) => {
    setJoiningId(item.id);
    const identity = resolveIdentity(item, viewerId);
    const appointment: MeetingAppointment = {
      id: item.id,
      appointmentType: item.appointmentType,
      occurrences: item.occurrences.map((s) => ({
        id: s.id,
        startsAt: s.startsAt,
        endsAt: s.endsAt,
        isTentative: s.isTentative,
      })),
      organizationId: orgId,
      expertUserId: identity.expertUserId,
      learnerUserId: identity.learnerUserId,
    };
    const navigating = await joinMeeting(appointment, {
      id: slot.id,
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
      isTentative: slot.isTentative,
    });
    if (!navigating) setJoiningId(null);
  };

  if (total === 0) {
    return (
      <Panel>
        <EmptyState
          className="px-5"
          title="No sessions yet"
          description="Sessions you book or give here show on this page."
        />
      </Panel>
    );
  }

  // A stale `?page=` past the end has rows elsewhere.
  if (items.length === 0) {
    return (
      <Panel>
        <EmptyState
          className="px-5"
          title="Nothing on this page"
          action={
            <Button asChild variant="outline" className="min-h-10">
              <Link href="?page=1">Back to the first page</Link>
            </Button>
          }
        />
      </Panel>
    );
  }

  // Keyed by page so `?page=` navigation remounts the rows and their Join state.
  return (
    <div key={page} className="space-y-4">
      <Panel>
        <PanelRows>
          {items.map((item) => {
            const identity = resolveIdentity(item, viewerId);
            const bookingStatus =
              item.consultation?.status ??
              item.mentorship?.status ??
              item.webinar?.status ??
              item.class?.status ??
              "SCHEDULED";
            const confirmed = isConfirmedStatus(bookingStatus);
            const viewerIsExpert =
              identity.expertUserId === viewerId ||
              (identity.learnerUserId !== null &&
                identity.learnerUserId !== viewerId);
            const joinWindowMs = viewerIsExpert
              ? EXPERT_JOIN_WINDOW_MS
              : LEARNER_JOIN_WINDOW_MS;
            const joinable = confirmed
              ? getJoinableOccurrence(item.occurrences, { joinWindowMs, now })
              : null;
            const nextSlot = confirmed
              ? getCurrentOrNextOccurrence(item.occurrences, now)
              : null;
            const hasUpcomingCountdown =
              nextSlot !== null &&
              getOccurrenceJoinState(nextSlot, { joinWindowMs, now }) ===
                "countdown";
            const shown = displaySlot(item.occurrences, now.getTime());
            const at = (pattern: string) =>
              shown ? formatInViewerZone(shown.startsAt, zone, pattern) : "";
            const busy = joiningId === item.id;
            return (
              <li
                key={item.id}
                className="relative flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-muted/50 sm:flex-nowrap sm:px-5"
              >
                <div className="w-24 shrink-0 text-sm tabular-nums">
                  <p className="font-medium">
                    {shown ? at("d MMM yyyy") : "No time"}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {shown
                      ? `${at("h:mm a")} ${zoneLabel(shown.startsAt, zone)}`
                      : "not set"}
                  </p>
                </div>
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/dashboard/organization/${orgId}/appointments/${item.id}`}
                    className="break-words rounded-sm text-sm font-medium after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                  >
                    {identity.title}
                  </Link>
                  <p className="break-words text-[13px] leading-5 text-muted-foreground">
                    {[
                      identity.counterpart,
                      TYPE_LABEL[item.appointmentType] ?? item.appointmentType,
                      !joinable && hasUpcomingCountdown
                        ? "Join opens near the start time"
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div className="order-last flex w-full items-center gap-2 pl-28 sm:order-none sm:w-auto sm:pl-0">
                  <StatusBadge
                    {...rowStatus(item as unknown as AppointmentRow)}
                    size="sm"
                  />
                  {joinable && (
                    <Button
                      className="relative z-10 min-h-10"
                      disabled={busy}
                      onClick={() => void handleJoin(item, joinable)}
                    >
                      {busy ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : (
                        <Video className="mr-2 h-4 w-4" />
                      )}
                      Join
                    </Button>
                  )}
                </div>
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-muted-foreground"
                  aria-hidden
                />
              </li>
            );
          })}
        </PanelRows>
      </Panel>

      {total > perPage && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            {(page - 1) * perPage + 1}–{Math.min(page * perPage, total)} of{" "}
            {total}
          </span>
          <div className="flex gap-2">
            <Button
              asChild
              variant="outline"
              className="min-h-10"
              disabled={page <= 1}
            >
              <Link href={`?page=${Math.max(1, page - 1)}`}>Prev</Link>
            </Button>
            <Button
              asChild
              variant="outline"
              className="min-h-10"
              disabled={page >= totalPages}
            >
              <Link href={`?page=${Math.min(totalPages, page + 1)}`}>Next</Link>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
