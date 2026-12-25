"use client";

import Link from "next/link";
import { useMemo, type ReactNode } from "react";
import { Video } from "lucide-react";

import { formatRole } from "@/components/collaborators/format";
import { ComingDays } from "@/components/dashboard/home/ComingDays";
import { clockTime, dayAndTime } from "@/components/dashboard/home/labels";
import { NeedsList } from "@/components/dashboard/home/NeedsList";
import { NextSession } from "@/components/dashboard/home/NextSession";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { SetupChecklist } from "@/components/dashboard/SetupChecklist";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
// The Stream SDK stays off the Home bundle: the join hook loads it on click.
import { useLazyJoinMeeting } from "@/hooks/scheduling/useLazyJoinMeeting";
import { useNowTick } from "@/hooks/use-now-tick";
import { useSession } from "@/lib/auth-client";
import { bookingStatusBadge } from "@/lib/appointments/booking-status";
import {
  expertHomeStatus,
  getAppointmentLifecycleStatus,
} from "@/lib/appointments/map-expert";
import {
  calendarDaysUntil,
  EXPERT_JOIN_WINDOW_MS,
  getProximityLabel,
} from "@/lib/appointments/occurrences";
import { isConfirmedStatus } from "@/lib/appointments/status";
import { deriveExpertActionItems } from "@/lib/dashboard/action-items";
import { resolveSponsoringOrgName } from "@/lib/labels/session-labels";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import type { TAppointment } from "@/types/appointment";
import type {
  TExpertDashboardResponse,
  TFinancialSummary,
  TPerformanceSnapshot,
} from "@/types/expert-events";

import {
  getCollaboratorRole,
  getConsumeeImage,
  getRoleBadgeStyle,
  homeRowLabels,
} from "../../utils/appointmentHelpers";
import { DemandPanel } from "./DemandPanel";
import { OtherSessions } from "./OtherSessions";
import { homeSessions, type HomeSession } from "./sessions";
import { ShareProfilePrompt, ThisMonthCard } from "./ThisMonthCard";

const COMING_LIMIT = 5;
// Explicit opt-in, not any non-production build.
const isDev = process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS === "true";

interface HomeTabProps {
  appointments: TAppointment[];
  expertId: string;
  /** False for staff looking at someone else's Home. */
  viewerIsOwner?: boolean;
  orgSessions?: TExpertDashboardResponse["orgSessions"];
  clientBookings?: TExpertDashboardResponse["clientBookings"];
  payoutSetup: TExpertDashboardResponse["payoutSetup"];
  /** Absent when its read failed. */
  needsYou?: TExpertDashboardResponse["needsYou"];
  sessionsDelivered?: TExpertDashboardResponse["sessionsDelivered"];
  /** The setup checklist; absent once every step is done. */
  firstRun?: TExpertDashboardResponse["firstRun"];
  responseRate?: TExpertDashboardResponse["responseRate"];
  /** From the server page, so server and client format one wall clock. */
  viewerZone: ViewerZone;
  performanceSnapshot?: TPerformanceSnapshot;
  financialSummary?: TFinancialSummary;
  /** Bookings waiting in the expert's other dashboards. */
  elsewhere?: ReactNode;
}

/** How long until it starts, in words. */
function awayLabel(session: HomeSession, zone: string, now: Date): string {
  const minutes = Math.ceil(
    (session.startsAt.getTime() - now.getTime()) / 60_000,
  );
  if (minutes <= 0) {
    return session.endsAt > now ? "in progress" : "room still open";
  }
  if (minutes < 60) return `in ${minutes} min`;
  const proximity =
    getProximityLabel(session.startsAt, zone, now) ?? "coming up";
  if (proximity !== "Today") return proximity.replace("Tomorrow", "tomorrow");
  const rest = minutes % 60;
  return `in ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

function joinOpensNote(startsAt: Date, viewer: ViewerZone, now: Date): string {
  const opensAt = new Date(startsAt.getTime() - EXPERT_JOIN_WINDOW_MS);
  return calendarDaysUntil(opensAt, viewer.zone, now) === 0
    ? `Join opens at ${clockTime(opensAt, viewer)}`
    : "Join opens 15 minutes before";
}

export function HomeTab({
  appointments,
  expertId,
  viewerIsOwner = true,
  orgSessions = [],
  clientBookings = [],
  payoutSetup,
  needsYou,
  sessionsDelivered,
  firstRun,
  responseRate,
  viewerZone,
  performanceSnapshot,
  financialSummary,
  elsewhere,
}: Readonly<HomeTabProps>) {
  const joinMeeting = useLazyJoinMeeting();
  const now = useNowTick();
  const { data: session } = useSession();
  const orgMemberships = session?.user?.organizationMemberships ?? [];
  const base = `/dashboard/expert/${expertId}`;

  const { next, later } = useMemo(
    () => homeSessions(appointments ?? [], now),
    [appointments, now],
  );
  const actionItems = deriveExpertActionItems({
    // The Requests badge's own count: one number on every surface.
    pendingApprovals: needsYou?.requestsToAnswer ?? 0,
    documentsAwaitingReview: needsYou?.documentsAwaitingReview ?? 0,
    rescheduleReplies: needsYou?.rescheduleReplies ?? [],
    owedMakeUps: needsYou?.owedMakeUps ?? [],
    missedWebinars: needsYou?.missedWebinars ?? [],
    collabInvites: needsYou?.collabInvites ?? 0,
    reviewsToReply: needsYou?.reviewsToReply ?? 0,
    basePath: base,
    payoutSetupNeeded: payoutSetup?.needed ?? false,
    livePayoutsEnabled: payoutSetup?.livePayoutsEnabled ?? true,
    viewerTimezone: viewerZone.zone,
  });

  const describe = (entry: HomeSession) => {
    const { appointment } = entry;
    const labels = homeRowLabels(appointment, expertId);
    const role = getCollaboratorRole(appointment, expertId);
    const sponsor = resolveSponsoringOrgName(
      appointment.organizationId,
      orgMemberships,
    );
    // Join only on a confirmed booking: the Appointments page's own guard.
    const confirmed = isConfirmedStatus(
      getAppointmentLifecycleStatus(appointment),
    );
    const isJoinable = entry.joinable && confirmed;
    const join = () => void joinMeeting(appointment, entry.occurrence);
    return {
      ...labels,
      confirmed,
      join: isJoinable ? join : undefined,
      devJoin: isDev && !isJoinable ? join : undefined,
      avatar: {
        name: labels.name ?? labels.title,
        image: getConsumeeImage(appointment),
        audience: labels.audience,
      },
      sponsor: sponsor ? `Sponsored by ${sponsor}` : null,
      progress: entry.progress
        ? `${entry.progress.completed} of ${entry.progress.total} sessions`
        : null,
      roleBadge: role ? (
        <Badge className={`text-[11px] ${getRoleBadgeStyle(role)}`}>
          {formatRole(role)}
        </Badge>
      ) : null,
      statusBadge: (
        <StatusBadge
          {...bookingStatusBadge(expertHomeStatus(appointment))}
          withDot
          size="sm"
        />
      ),
    };
  };

  const renderNext = (entry: HomeSession) => {
    const row = describe(entry);
    return (
      <NextSession
        away={awayLabel(entry, viewerZone.zone, now)}
        when={dayAndTime(entry.startsAt, viewerZone, now)}
        title={row.title}
        person={row.avatar}
        detail={[
          row.person ?? row.kind,
          `until ${clockTime(entry.endsAt, viewerZone)}`,
          row.progress,
          row.sponsor,
        ]
          .filter(Boolean)
          .join(" · ")}
        badges={
          <>
            {row.roleBadge}
            {!row.confirmed && row.statusBadge}
          </>
        }
        openHref={`${base}/appointments/${entry.appointment.id}`}
        onJoin={row.join}
        joinNote={
          row.confirmed && !entry.joinable
            ? joinOpensNote(entry.startsAt, viewerZone, now)
            : undefined
        }
        extraActions={
          row.devJoin && (
            <Button
              variant="secondary"
              className="min-h-10"
              onClick={row.devJoin}
            >
              Join (Dev)
            </Button>
          )
        }
      />
    );
  };

  const comingRows = later.slice(0, COMING_LIMIT).map((entry) => {
    const row = describe(entry);
    const join = row.join ?? row.devJoin;
    return {
      key: entry.key,
      startsAt: entry.startsAt,
      endsAt: entry.endsAt,
      title: row.title,
      href: `${base}/appointments/${entry.appointment.id}`,
      person: row.avatar,
      detail: [row.kind, row.person, row.progress, row.sponsor]
        .filter(Boolean)
        .join(" · "),
      badges: row.roleBadge,
      statusBadge: row.statusBadge,
      action: join && (
        <Button
          className="min-h-10 gap-1.5"
          variant={row.join ? "default" : "outline"}
          aria-label={`${row.join ? "Join" : "Join (Dev)"} ${row.title}`}
          onClick={join}
        >
          <Video className="h-4 w-4" aria-hidden />
          {row.join ? "Join" : "Join (Dev)"}
        </Button>
      ),
    };
  });

  const setup = firstRun && <SetupChecklist steps={firstRun.steps} />;
  // A new account has nothing to clear, so the list waits for its first item.
  const showNeeds = !firstRun || actionItems.length > 0 || !needsYou;

  return (
    <DashboardContent>
      {next && setup}
      {next && renderNext(next)}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-6">
          {!next && setup}
          {showNeeds && (
            <NeedsList
              items={actionItems}
              incomplete={!needsYou}
              emptyText={
                viewerIsOwner
                  ? "Nothing is waiting on you right now."
                  : "Nothing is waiting on this expert right now."
              }
            />
          )}
          {elsewhere}
          <ComingDays
            rows={comingRows}
            viewerZone={viewerZone}
            now={now}
            allHref={`${base}/appointments`}
            empty={
              <EmptyState
                className="px-5"
                title={next ? "Nothing else booked" : "No upcoming sessions"}
                description={
                  next
                    ? undefined
                    : `When someone books ${viewerIsOwner ? "you" : "this expert"}, the session shows up here with a button to join.`
                }
                action={
                  next ? undefined : (
                    <Button variant="outline" className="min-h-10" asChild>
                      <Link href={`${base}/availability`}>
                        Set up availability
                      </Link>
                    </Button>
                  )
                }
              />
            }
          />
        </div>
        <div className="min-w-0 space-y-6">
          <ThisMonthCard
            expertId={expertId}
            sessionsThisMonth={sessionsDelivered?.thisMonth ?? null}
            sessionsDelivered={sessionsDelivered?.lifetime ?? null}
            availablePaise={financialSummary?.availableEarnings ?? null}
            rating={performanceSnapshot}
            responseRate={responseRate}
          />
          <DemandPanel expertId={expertId} />
          <ShareProfilePrompt expertId={expertId} />
          <OtherSessions
            orgSessions={orgSessions}
            clientBookings={clientBookings}
            orgMemberships={orgMemberships}
            viewerZone={viewerZone}
            now={now}
          />
        </div>
      </div>
    </DashboardContent>
  );
}
