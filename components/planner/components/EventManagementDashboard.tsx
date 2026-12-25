"use client";

import { useMemo, useState, useEffect, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { LayoutGrid, List, SearchX } from "lucide-react";
// #248 bundle discipline: never statically import the Stream SDK or
// @/lib/meeting (which imports it) — the client singleton is read at
// click time and the meeting helper is lazy-imported on demand.
import {
  describeVideoClientWait,
  waitForGlobalVideoClient,
} from "@/lib/stream/disconnect";
import { reportSentryMessage } from "@/lib/observability/report";
import { reportClientFailure } from "@/lib/errors/classification/client-failure";
import { failureToast } from "@/components/ui/failure-toast";
import { useInFlightGuard } from "@/hooks/scheduling/useInFlightGuard";
import type { MeetingSlot } from "@/lib/meeting";
import {
  EXPERT_JOIN_WINDOW_MS,
  getCurrentOrNextOccurrence,
  getJoinableOccurrence,
  getOccurrenceJoinState,
} from "@/lib/appointments/occurrences";
import { isConfirmedStatus } from "@/lib/appointments/status";
import type {
  ConsultationPlanEvent,
  PlannerClassEvent,
  PlannerWebinarEvent,
  MentorshipPlanEvent,
} from "@/types/planner-events";
import type { ConsultationPlan, MentorshipPlan } from "@/schemas/plans";
import { useToast } from "@/hooks/use-toast";
import { useExpertShareHref } from "@/hooks/useExpertShareHref";
import { useOfferingsListed } from "@/hooks/useVerificationStatus";
import { useSession } from "@/lib/auth-client";
import { useListParams } from "@/hooks/useListParams";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar, TOOLBAR_FILTERS } from "@/components/dashboard/FilterBar";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { Segmented } from "@/components/dashboard/Segmented";
import { Button } from "@/components/ui/button";
import {
  fetchOfferingStats,
  offeringStatsQueryKey,
  type OfferingPlanType,
} from "@/lib/offerings/stats";
import { OfferingCard } from "@/components/offerings/list/OfferingCard";
import { OfferingListSkeleton } from "@/components/offerings/list/OfferingListSkeleton";
import { OfferingRowItem } from "@/components/offerings/list/OfferingRowItem";
import { SellViewSchema } from "@/lib/dashboard/sell-pages";
import {
  buildOfferingRows,
  filterOfferingRows,
  type OfferingRow,
} from "@/components/offerings/list/offering-rows";
import {
  useArchiveOffering,
  useConsultationPlans,
  useDeleteOffering,
  useMentorshipPlans,
} from "../hooks/usePlanner";

interface PlannerData {
  webinars: PlannerWebinarEvent[];
  classes: PlannerClassEvent[];
  participantCounts: Record<string, number>;
}

interface Props {
  expertId: string;
  /**
   * Planner payload from the page's ["expert-planner", …] query — the
   * SINGLE source of truth for webinar/class instances. Mutations invalidate
   * that key (usePlanner.ts) and fresh data flows back down.
   */
  data: PlannerData;
  /** The one plan kind this Sell tab lists. */
  type: OfferingPlanType;
}

const VIEW_OPTIONS = [
  { value: "list", label: "List", icon: List },
  { value: "grid", label: "Grid", icon: LayoutGrid },
] as const;

const EMPTY_COPY: Record<
  OfferingPlanType,
  { title: string; description: string; action: string }
> = {
  consultation: {
    title: "No 1:1 consultations yet",
    description: "Create a 1:1 consultation to start taking bookings.",
    action: "New 1:1 consultation",
  },
  mentorship: {
    title: "No mentorships yet",
    description: "Create a mentorship for clients who meet you every week.",
    action: "New mentorship",
  },
  webinar: {
    title: "No webinars yet",
    description: "Create a webinar to run one session for many attendees.",
    action: "New webinar",
  },
  class: {
    title: "No classes yet",
    description: "Create a class to teach a group across several sessions.",
    action: "New class",
  },
};

/**
 * One Sell tab's offerings as a list or a grid, with the view and search held in
 * the URL. Webinars and classes keep the host's Join.
 */
export function EventManagementDashboard({
  expertId,
  data,
  type,
}: Readonly<Props>) {
  const webinars = data.webinars;
  const classes = data.classes;
  const { toast } = useToast();
  const router = useRouter();
  const basePath = `/dashboard/expert/${expertId}`;

  const [joiningEventId, setJoiningEventId] = useState<string | null>(null);
  // #1280 2.7 — `joiningEventId` is state, and it is set AFTER the first await
  // (`waitForGlobalVideoClient`, which can take a second on a cold provider),
  // so a second click reads a stale `null` and runs the whole chain again.
  // A ref is written synchronously and is what actually closes the window;
  // the state stays because it is what renders the spinner.
  const guardJoin = useInFlightGuard();

  // The join window closes with the clock, not with a re-render. Without a
  // tick the memo below keeps whatever answer it computed when the planner
  // mounted, so Join stays lit after a session ends (#1061). Thirty seconds is
  // fine for a window measured in minutes.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // Compute which webinar/class events are currently joinable (inside the
  // shared host window before start, through to end). #1270 — the planner
  // used to declare its own 10-minute constant, so the SAME host got in five
  // minutes later here than from the appointments list. #1554 — measured over
  // the occurrence's own bounds.
  const joinableEventIds = useMemo(() => {
    const ids = new Set<string>();

    for (const webinar of webinars) {
      if (!isConfirmedStatus(webinar.status)) continue;
      const run = getJoinableOccurrence(
        webinar.appointment?.occurrences ?? [],
        {
          joinWindowMs: EXPERT_JOIN_WINDOW_MS,
          now,
        },
      );
      if (run && webinar.id) ids.add(webinar.id);
    }

    for (const cls of classes) {
      if (!isConfirmedStatus(cls.status)) continue;
      const run = getJoinableOccurrence(cls.appointment?.occurrences ?? [], {
        joinWindowMs: EXPERT_JOIN_WINDOW_MS,
        now,
      });
      if (run && cls.id) ids.add(cls.id);
    }

    return ids;
  }, [webinars, classes, now]);

  // Handle joining a meeting from the planner. Reads the connected video
  // client singleton at click time (HomeTab idiom, #248) so the Stream SDK
  // stays off the planner bundle.
  const handleJoinWebinarMeeting = (webinar: PlannerWebinarEvent) =>
    guardJoin(`webinar:${webinar.id}`, () => joinWebinarMeeting(webinar));

  const joinWebinarMeeting = async (webinar: PlannerWebinarEvent) => {
    const waitStartedAt = Date.now();
    const streamClient = await waitForGlobalVideoClient();
    if (!streamClient) {
      // Kept distinct from a chunk failure in Sentry as well as in the toast;
      // the extras are what tell a cold start from a provider that never
      // connected at all.
      reportSentryMessage("Video client not ready at Join", {
        subsystem: "client",
        op: "join-webinar",
        expected: true,
        extra: describeVideoClientWait(Date.now() - waitStartedAt),
      });
      toast({
        title: "Connecting…",
        description: "Setting up your meeting client. Please try Join again.",
        variant: "warning",
      });
      return;
    }

    // The live occurrence, not whichever row happens to be first in the
    // payload: `occurrences` arrives unsorted, so `[0]` could hand an
    // arbitrary row's startsAt to the Stream call.
    const slots = webinar.appointment?.occurrences ?? [];
    const slot =
      getJoinableOccurrence(slots, {
        joinWindowMs: EXPERT_JOIN_WINDOW_MS,
      }) ?? getCurrentOrNextOccurrence(slots);
    if (!slot || !webinar.appointment) {
      toast({
        title: "No session to join yet",
        description: "Meeting slot information is not available.",
        variant: "destructive",
      });
      return;
    }

    // `getJoinableOccurrence` returns null for three different reasons —
    // countdown, disabled and ended — and the fallback fires for all of them.
    // Only `ended` must actually refuse: opening a room for a session the host
    // has already closed, or whose time has passed, walks straight through the
    // guard this change exists to build. Countdown still gets in, because
    // hosts have always been able to open the room a little early.
    if (
      getOccurrenceJoinState(slot, {
        joinWindowMs: EXPERT_JOIN_WINDOW_MS,
      }) === "ended"
    ) {
      toast({
        title: "Session has ended",
        description: "This session is over, so its meeting room is closed.",
        variant: "destructive",
      });
      return;
    }

    setJoiningEventId(webinar.id ?? null);
    try {
      const meetingSlot: MeetingSlot = {
        id: slot.id,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        appointmentId: webinar.appointment.id,
      };
      const { getOrCreateAppointmentMeeting } = await import("@/lib/meeting");
      const meetingId = await getOrCreateAppointmentMeeting(meetingSlot);
      toast({
        title: "Joining meeting",
        description: "Redirecting to the meeting room.",
      });
      router.push(`/meetings/${meetingId}`);
    } catch (error) {
      console.error("Error joining webinar meeting:", error);
      toast(
        failureToast(
          reportClientFailure(error, {
            subsystem: "client",
            op: "join-webinar",
            title: "Error joining meeting",
            extra: { appointmentId: webinar.appointment.id, slotId: slot.id },
          }),
        ),
      );
      setJoiningEventId(null);
    }
  };

  const handleJoinClassMeeting = (classEvent: PlannerClassEvent) =>
    guardJoin(`class:${classEvent.id}`, () => joinClassMeeting(classEvent));

  const joinClassMeeting = async (classEvent: PlannerClassEvent) => {
    const waitStartedAt = Date.now();
    const streamClient = await waitForGlobalVideoClient();
    if (!streamClient) {
      // Kept distinct from a chunk failure in Sentry as well as in the toast;
      // the extras are what tell a cold start from a provider that never
      // connected at all.
      reportSentryMessage("Video client not ready at Join", {
        subsystem: "client",
        op: "join-class",
        expected: true,
        extra: describeVideoClientWait(Date.now() - waitStartedAt),
      });
      toast({
        title: "Connecting…",
        description: "Setting up your meeting client. Please try Join again.",
        variant: "warning",
      });
      return;
    }

    // Find the nearest joinable session for this class. #1061 — evaluated over
    // the whole run of slot rows, so a two-hour class stays joinable (and in
    // the same room) past its first half hour instead of reporting "No
    // joinable session found".
    const now = new Date();
    const targetAppt = classEvent.appointment;
    const targetSlot = getJoinableOccurrence(targetAppt?.occurrences ?? [], {
      joinWindowMs: EXPERT_JOIN_WINDOW_MS,
      now,
    });

    if (!targetAppt || !targetSlot) {
      toast({
        title: "No session to join yet",
        description: "No joinable session found for this class.",
        variant: "destructive",
      });
      return;
    }

    setJoiningEventId(classEvent.id ?? null);
    try {
      const meetingSlot: MeetingSlot = {
        id: targetSlot.id,
        startsAt: targetSlot.startsAt,
        endsAt: targetSlot.endsAt,
        appointmentId: targetAppt.id,
      };
      const { getOrCreateAppointmentMeeting } = await import("@/lib/meeting");
      const meetingId = await getOrCreateAppointmentMeeting(meetingSlot);
      toast({
        title: "Joining meeting",
        description: "Redirecting to the meeting room.",
      });
      router.push(`/meetings/${meetingId}`);
    } catch (error) {
      console.error("Error joining class meeting:", error);
      toast(
        failureToast(
          reportClientFailure(error, {
            subsystem: "client",
            op: "join-class",
            title: "Error joining meeting",
            extra: { appointmentId: targetAppt.id, slotId: targetSlot.id },
          }),
        ),
      );
      setJoiningEventId(null);
    }
  };

  // The stats route is session-derived: only the owner's own stats are theirs.
  const { data: session } = useSession();
  const isOwner =
    (session?.user as { expertProfileId?: string } | undefined)
      ?.expertProfileId === expertId;
  const stats = useQuery({
    queryKey: offeringStatsQueryKey(expertId),
    queryFn: fetchOfferingStats,
    enabled: isOwner,
    staleTime: 60_000,
  });
  const statByKey = useMemo(
    () =>
      new Map(
        (stats.data?.rows ?? []).map((r) => [`${r.planType}:${r.planId}`, r]),
      ),
    [stats.data],
  );

  const consultationPlans = useConsultationPlans(
    expertId,
    type === "consultation",
  );
  const mentorshipPlans = useMentorshipPlans(expertId, type === "mentorship");
  const expertShareHref = useExpertShareHref(expertId);
  // The owner's own standing: unverified, their published offerings are hidden from learners.
  const ownsPlanner = session?.user?.expertProfileId === expertId;
  const listed = useOfferingsListed(session?.user?.id, ownsPlanner);

  const archive: Record<
    OfferingPlanType,
    ReturnType<typeof useArchiveOffering>
  > = {
    consultation: useArchiveOffering(expertId, "consultation"),
    mentorship: useArchiveOffering(expertId, "mentorship"),
    webinar: useArchiveOffering(expertId, "webinar"),
    class: useArchiveOffering(expertId, "class"),
  };
  const remove: Record<
    OfferingPlanType,
    ReturnType<typeof useDeleteOffering>
  > = {
    consultation: useDeleteOffering(expertId, "consultation"),
    mentorship: useDeleteOffering(expertId, "mentorship"),
    webinar: useDeleteOffering(expertId, "webinar"),
    class: useDeleteOffering(expertId, "class"),
  };

  const list = useListParams({ filterKeys: ["view"] });
  const view = SellViewSchema.parse(list.filters.view);
  // Clearing the search keeps the chosen view.
  const clearSearch = () => list.setQ("");
  const rows = useMemo(
    () =>
      buildOfferingRows({
        consultationPlans: (consultationPlans.data ?? []).map(
          (plan: ConsultationPlan & { id: string }): ConsultationPlanEvent => ({
            type: "consultation",
            id: plan.id,
            consultationPlan: plan as ConsultationPlanEvent["consultationPlan"],
          }),
        ),
        mentorshipPlans: (mentorshipPlans.data ?? []).map(
          (plan: MentorshipPlan & { id: string }): MentorshipPlanEvent => ({
            type: "mentorship",
            id: plan.id,
            mentorshipPlan: plan as MentorshipPlanEvent["mentorshipPlan"],
          }),
        ),
        webinars,
        classes,
        participantCounts: data.participantCounts ?? {},
      }),
    [
      consultationPlans.data,
      mentorshipPlans.data,
      webinars,
      classes,
      data.participantCounts,
    ],
  );
  const hasAny = rows.some((r) => r.type === type);
  const visible = filterOfferingRows(rows, type, list.q);

  const itemProps = (row: OfferingRow) => {
    const planId = row.planId;
    // The editor loads plans by id; a group card also names its instance so
    // the save lands on this batch, not the plan's first one.
    const instanceQuery = row.instanceId ? `?instance=${row.instanceId}` : "";
    const joinable =
      row.type === "webinar" || row.type === "class"
        ? {
            canJoin: joinableEventIds.has(row.instanceId ?? ""),
            isJoining: joiningEventId === row.instanceId,
            onJoin: () =>
              row.type === "webinar"
                ? handleJoinWebinarMeeting(row.event as PlannerWebinarEvent)
                : handleJoinClassMeeting(row.event as PlannerClassEvent),
          }
        : undefined;
    const deleteId = row.instanceId ?? planId;
    return {
      row,
      now,
      stat: row.statKey ? statByKey.get(row.statKey) : undefined,
      editHref: planId
        ? `${basePath}/offerings/${row.type}/${planId}/edit${instanceQuery}`
        : null,
      duplicateHref: planId
        ? `${basePath}/offerings/${row.type}/new?from=${planId}`
        : null,
      shareAttributionHref: expertShareHref,
      listed,
      // A published class can't be sold until its sessions have times.
      scheduleHref:
        (row.type === "webinar" || row.type === "class") &&
        row.instanceId &&
        !row.startsAt &&
        !row.isCollaborated
          ? `/dashboard/expert/${expertId}/appointments/unscheduled-${row.type}-${row.instanceId}/timings`
          : null,
      trials:
        row.type === "mentorship" && planId
          ? {
              // Trials are a type tab of the Requests inbox.
              href: `${basePath}/requests?type=trial`,
            }
          : undefined,
      join: joinable,
      onArchiveToggle: planId
        ? () =>
            archive[row.type].mutateAsync({
              id: planId,
              archived: !row.isArchived,
            })
        : undefined,
      onDelete: deleteId
        ? () => remove[row.type].mutateAsync(deleteId)
        : undefined,
    };
  };

  const plansLoading =
    (consultationPlans.isLoading && !consultationPlans.data) ||
    (mentorshipPlans.isLoading && !mentorshipPlans.data);
  const plansError = consultationPlans.error ?? mentorshipPlans.error;

  let body: ReactNode;
  if (plansLoading) {
    body = <OfferingListSkeleton view={view} />;
  } else if (!hasAny) {
    const copy = EMPTY_COPY[type];
    body = (
      <Panel padded>
        <EmptyState
          icon={LayoutGrid}
          title={copy.title}
          description={copy.description}
          action={
            <Button asChild className="min-h-10">
              <Link href={`${basePath}/offerings/${type}/new`}>
                {copy.action}
              </Link>
            </Button>
          }
        />
      </Panel>
    );
  } else if (visible.length === 0) {
    body = (
      <Panel padded>
        <EmptyState
          icon={SearchX}
          title="Nothing matches"
          description="Try another search."
          action={
            <Button
              variant="outline"
              className="min-h-10"
              onClick={clearSearch}
            >
              Clear filters
            </Button>
          }
        />
      </Panel>
    );
  } else if (view === "grid") {
    body = (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {visible.map((row) => (
          <OfferingCard key={row.key} {...itemProps(row)} />
        ))}
      </div>
    );
  } else {
    body = (
      <Panel>
        <PanelRows>
          {visible.map((row) => (
            <OfferingRowItem key={row.key} {...itemProps(row)} />
          ))}
        </PanelRows>
      </Panel>
    );
  }

  return (
    <div className="space-y-4">
      {plansError && (
        <ErrorState
          variant="inline"
          title="Some of your plans didn't load"
          description="Your 1:1 and mentorship plans may be missing below."
          onRetry={() => {
            void consultationPlans.refetch();
            void mentorshipPlans.refetch();
          }}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <FilterBar
          className={TOOLBAR_FILTERS}
          search={{
            label: "Search offerings",
            placeholder: "Search by title",
            value: list.q,
            onChange: list.setQ,
          }}
          onClear={clearSearch}
        />
        <Segmented
          label="View"
          value={view}
          options={VIEW_OPTIONS}
          onChange={(next) =>
            list.setFilter("view", next === "grid" ? next : null)
          }
        />
      </div>
      {body}
    </div>
  );
}
