"use client";

/**
 * The Everyone tab: every booking of this organisation, for `operations.read`.
 * Type, status, search and page are server filters, kept in the address. Rows
 * show when and with whom, never what was shared.
 *
 * The server page prefetches page 1 unfiltered into the queryKey
 * ["org-appointments", orgId, 1, undefined].
 */

import { useZoneClock } from "@/lib/time/use-zone-clock";
import { withLapsedMoveRestored } from "@/lib/appointments/lapsed-move";
import { useMemo } from "react";
import { requireJsonResponse } from "@/lib/fetch-helpers";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useRouter, useSearchParams, usePathname } from "next/navigation";
import { ChevronRight } from "lucide-react";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  isDeadOccurrence,
  isDeliberateEnd,
  isOccurrenceHeld,
} from "@/lib/appointments/occurrences";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { OrgAppointmentStatusSchema } from "@/lib/appointments/org-list-filters";
import { formatInViewerZone, zoneLabel } from "@/lib/time/viewer-zone";
import { humanizeEnum, type Tone } from "@/lib/ui/tone";
import {
  bookingStatus,
  missedSessionOf,
  type OpenRescheduleInput,
} from "@/lib/appointments/booking-status";
import { moveSide } from "@/lib/appointments/move-side";
import type { PayerAttendance } from "@/lib/booking/payer-attendance";

interface AppointmentSlot {
  id: string;
  startsAt: string;
  endsAt: string | null;
  isTentative: boolean;
  completionStatus: string | null;
  outcome?: string | null;
  deletedAt?: string | null;
  meeting?: { endedAt: string | null; endedReason: string | null } | null;
}

type ExpertOf = {
  user: { name: string | null } | null;
} | null;

export interface AppointmentRow {
  id: string;
  /** Settled charges on the booking; the open move, when there is one. */
  _count?: { payments?: number };
  /** Sessions parked for ops (stamped by the list read). */
  parkedSessions?: number;
  /** A mentorship's plan end has passed (stamped by the list read). */
  planEnded?: boolean;
  rescheduleRequests?: {
    initiatorRole: string;
    expiresAt: string;
    originStatus?: string | null;
  }[];
  appointmentType: string;
  createdAt: string;
  organizationId: string | null;
  occurrences: AppointmentSlot[];
  consultation: {
    status: string;
    bookingSource?: string | null;
    consultationPlan: { title: string; expertProfile?: ExpertOf };
    requestedBy: { user: { id: string; name: string | null; email: string } };
  } | null;
  mentorship: {
    status: string;
    bookingSource?: string | null;
    mentorshipPlan: { title: string; expertProfile?: ExpertOf };
    requestedBy: { user: { id: string; name: string | null; email: string } };
  } | null;
  webinar: {
    status: string;
    webinarPlan: { title: string; expertProfile?: ExpertOf };
  } | null;
  class: {
    status: string;
    classPlan: { title: string; expertProfile?: ExpertOf };
  } | null;
  /** A trial on one of this organisation's mentorship plans. */
  trial?: {
    status: string;
    mentorshipPlan: { title: string };
    expertProfile: ExpertOf;
    learnerProfile: {
      user: { id: string; name: string | null; email: string };
    };
  } | null;
  /**
   * Seats in this session that THIS org funded, pre-filtered server-side to the
   * viewing org. Present on the "Everyone" scope only; a group event shares one
   * appointment across every registrant, so this is how a sponsor learns which
   * of its own people were in it without learning who else was.
   */
  payments?: {
    id: string;
    user: { id: string; name: string | null; email: string } | null;
  }[];
  /** Delivered by one of this org's owners (shown so finance can review it). */
  relatedParty?: boolean;
  /** Set on a booking this organisation pays for and does not host. */
  attendance?: PayerAttendance;
  /** The row's own member is suspended here. */
  suspendedMember?: boolean;
}

interface AppointmentsResponse {
  items: AppointmentRow[];
  total: number;
  page: number;
  perPage: number;
}

const APPOINTMENT_TYPES = [
  "CONSULTATION",
  "MENTORSHIP",
  "WEBINAR",
  "CLASS",
  "TRIAL",
] as const;

const KIND: Record<string, string> = {
  CONSULTATION: "One-to-one call",
  MENTORSHIP: "Mentorship",
  WEBINAR: "Webinar",
  CLASS: "Class",
  TRIAL: "Trial",
};

const TYPE_OPTIONS = [
  { value: "all", label: "Every type" },
  ...APPOINTMENT_TYPES.map((t) => ({ value: t, label: KIND[t] })),
];

const STATUS_OPTIONS = [
  { value: "all", label: "Any status" },
  { value: "waiting", label: "Waiting" },
  { value: "confirmed", label: "Confirmed" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled or expired" },
];

function getPlanTitle(row: AppointmentRow): string {
  return (
    row.consultation?.consultationPlan?.title ??
    row.mentorship?.mentorshipPlan?.title ??
    row.webinar?.webinarPlan?.title ??
    row.class?.classPlan?.title ??
    row.trial?.mentorshipPlan.title ??
    "—"
  );
}

function expertName(row: AppointmentRow): string | null {
  const plan =
    row.consultation?.consultationPlan ??
    row.mentorship?.mentorshipPlan ??
    row.webinar?.webinarPlan ??
    row.class?.classPlan;
  return (plan ?? row.trial)?.expertProfile?.user?.name ?? null;
}

/** Who the row is with: a one-to-one's member and expert, or an event's expert and our own seats. */
function whoLine(row: AppointmentRow): string {
  const member =
    row.consultation?.requestedBy?.user ??
    row.mentorship?.requestedBy?.user ??
    row.trial?.learnerProfile.user;
  const expert = expertName(row);
  if (member) {
    const name = member.name || member.email;
    return expert ? `${name}, with ${expert}` : name;
  }
  // A group event is shared by every registrant; `payments` is already this
  // organisation's seats only.
  const ours = (row.payments ?? [])
    .map((p) => p.user?.name || p.user?.email)
    .filter((n): n is string => Boolean(n));
  let seats: string | null = null;
  if (ours.length === 1) seats = ours[0];
  else if (ours.length > 1) seats = `${ours.length} of your members`;
  return [expert, seats].filter(Boolean).join(" · ");
}

/** Earliest live slot that hasn't ended yet, else the latest live slot (or latest dead slot if all dead). */
function displaySlot(slots: AppointmentSlot[]): AppointmentSlot | null {
  if (!slots || slots.length === 0) return null;
  const now = Date.now();
  const live = slots.filter((s) => !isDeadOccurrence(s));
  const candidates = live.length > 0 ? live : slots;
  const sorted = [...candidates].sort(
    (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
  );
  const upcoming = sorted.find((s) => {
    const end = s.endsAt
      ? new Date(s.endsAt).getTime()
      : new Date(s.startsAt).getTime();
    return end >= now;
  });
  return upcoming ?? sorted[sorted.length - 1];
}

/** The row's open reschedule as the status function reads it. */
function openMove(row: AppointmentRow): OpenRescheduleInput | null {
  const open = row.rescheduleRequests?.[0];
  if (!open) return null;
  return {
    by: moveSide(open.initiatorRole),
    proposedStartsAt: null,
    originalStartsAt: null,
    expiresAt: open.expiresAt,
  };
}

/** The row's one booking status, as the organisation sees it. */
export function rowStatus(stored: AppointmentRow): {
  label: string;
  tone: Tone;
} {
  // A move past its deadline reads as the original until the sweep ends it.
  const row = withLapsedMoveRestored(stored);
  const live = row.occurrences.filter((o) => !isDeadOccurrence(o));
  // Completed by evidence (a recorded outcome or a host-ended call), never the clock.
  const done =
    live.length > 0 &&
    live.every((o) => isOccurrenceHeld(o) || isDeliberateEnd(o.meeting));
  const timePassed = (o: AppointmentSlot) =>
    new Date(o.endsAt ?? o.startsAt).getTime() < Date.now();
  const { label, tone } = bookingStatus(
    {
      kind: row.appointmentType,
      status:
        row.consultation?.status ??
        row.mentorship?.status ??
        row.webinar?.status ??
        row.class?.status ??
        row.trial?.status,
      source: row.consultation?.bookingSource ?? row.mentorship?.bookingSource,
      paid: (row._count?.payments ?? 0) > 0,
      reschedule: openMove(row),
      parkedSessions: row.parkedSessions,
      planEnded: row.planEnded,
      missed: missedSessionOf(row.appointmentType, live),
      attendance: row.attendance,
      sessions: {
        live: live.length,
        allTentative: live.length > 0 && live.every((o) => o.isTentative),
        done,
        awaitingOutcome: !done && live.length > 0 && live.every(timePassed),
      },
    },
    "ORG_ADMIN",
  );
  return { label, tone };
}

function Row({
  row,
  orgId,
  zone,
}: Readonly<{ row: AppointmentRow; orgId: string; zone: string }>) {
  const slot = displaySlot(row.occurrences);
  const at = (pattern: string) =>
    slot ? formatInViewerZone(slot.startsAt, zone, pattern) : "";
  const detail = [
    KIND[row.appointmentType] ?? humanizeEnum(row.appointmentType),
    whoLine(row),
    row.suspendedMember ? "suspended" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className="relative flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-muted/50 sm:flex-nowrap sm:px-5">
      <div className="w-24 shrink-0 text-sm tabular-nums">
        <p className="font-medium">{slot ? at("d MMM yyyy") : "No time"}</p>
        <p className="text-xs text-muted-foreground">
          {slot
            ? `${at("h:mm a")} ${zoneLabel(slot.startsAt, zone)}`
            : "not set"}
        </p>
      </div>
      <div className="min-w-0 flex-1">
        <Link
          href={`/dashboard/organization/${orgId}/appointments/${row.id}`}
          className="break-words rounded-sm text-sm font-medium after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        >
          {getPlanTitle(row)}
        </Link>
        <p className="break-words text-[13px] leading-5 text-muted-foreground">
          {detail}
        </p>
      </div>
      <div className="order-last flex w-full flex-wrap items-center gap-2 pl-28 sm:order-none sm:w-auto sm:pl-0">
        {row.relatedParty && (
          <StatusBadge label="Owner is the expert" tone="neutral" size="sm" />
        )}
        <StatusBadge {...rowStatus(row)} size="sm" />
      </div>
      <ChevronRight
        className="h-4 w-4 shrink-0 text-muted-foreground"
        aria-hidden
      />
    </li>
  );
}

export function AppointmentsPageClient({ orgId }: Readonly<{ orgId: string }>) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // `?page=-1` and `?page=abc` read as page 1.
  const rawPage = Number(searchParams?.get("page") ?? "1");
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const rawType = searchParams?.get("appointmentType");
  const typeFilter = APPOINTMENT_TYPES.find((t) => t === rawType);
  const status = OrgAppointmentStatusSchema.safeParse(
    searchParams?.get("status"),
  ).data;
  const q = searchParams?.get("q")?.trim() ?? "";
  const suspendedOnly = searchParams?.get("members") === "suspended";

  const extras = [
    ...(suspendedOnly ? ["suspended"] : []),
    ...(q ? [`q:${q}`] : []),
    ...(status ? [`status:${status}`] : []),
  ];
  const list = useQuery<AppointmentsResponse>({
    queryKey: ["org-appointments", orgId, page, typeFilter, ...extras],
    queryFn: async () => {
      const sp = new URLSearchParams({ page: String(page) });
      if (typeFilter) sp.set("appointmentType", typeFilter);
      if (suspendedOnly) sp.set("members", "suspended");
      if (q) sp.set("q", q);
      if (status) sp.set("status", status);
      const res = await fetch(
        `/api/organizations/${orgId}/appointments?${sp.toString()}`,
      );
      return (await requireJsonResponse(
        res,
        "We couldn't load appointments",
      )) as AppointmentsResponse;
    },
  });

  // Every filter applies across the whole list, so it starts again at page 1.
  const setParams = (changes: Record<string, string | null>) => {
    const params = new URLSearchParams(searchParams?.toString() ?? "");
    params.delete("page");
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === "" || value === "all") params.delete(key);
      else params.set(key, value);
    }
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };
  const goTo = (next: number) => {
    const params = new URLSearchParams(searchParams?.toString() ?? "");
    params.set("page", String(next));
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  const { zone } = useZoneClock();
  const items = useMemo(() => list.data?.items ?? [], [list.data?.items]);
  const narrowed = Boolean(q || status || typeFilter || suspendedOnly);
  const clear = () =>
    setParams({
      q: null,
      status: null,
      appointmentType: null,
      members: null,
    });

  const body = () => {
    if (list.isError && !list.data) {
      return (
        <ErrorState
          title="We couldn’t load appointments"
          description="Your bookings are safe. Check your connection and try again."
          onRetry={() => void list.refetch()}
        />
      );
    }
    if (!list.data) return <PanelSkeleton />;
    if (items.length === 0) {
      return narrowed ? (
        <NoResults title="Nothing matches these filters" onClear={clear} />
      ) : (
        <EmptyState
          className="px-5"
          title="No sessions yet"
          description="Sessions people book through your organisation show here."
        />
      );
    }
    return (
      <PanelRows>
        {items.map((row) => (
          <Row key={row.id} row={row} orgId={orgId} zone={zone} />
        ))}
      </PanelRows>
    );
  };

  return (
    <>
      <Panel>
        <div
          role="search"
          aria-label="Filter organization appointments"
          className="border-b border-border px-4 py-3 sm:px-5 [&_button]:min-h-10 [&_input]:min-h-10"
        >
          <FilterBar
            search={{
              label: "Search by person or session",
              value: q,
              onChange: (value) => setParams({ q: value }),
            }}
            selects={[
              {
                key: "type",
                label: "Type",
                value: typeFilter ?? "all",
                options: TYPE_OPTIONS,
                onChange: (value) => setParams({ appointmentType: value }),
              },
              {
                key: "status",
                label: "Status",
                value: status ?? "all",
                options: STATUS_OPTIONS,
                onChange: (value) => setParams({ status: value }),
              },
              {
                key: "members",
                label: "People",
                value: suspendedOnly ? "suspended" : "all",
                options: [
                  { value: "all", label: "Everyone" },
                  { value: "suspended", label: "Suspended members" },
                ],
                onChange: (value) => setParams({ members: value }),
              },
            ]}
            onClear={clear}
            canClear={narrowed}
          />
        </div>
        {body()}
        {list.data && list.data.total > 0 && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={list.data.page}
            pageSize={list.data.perPage}
            total={list.data.total}
            onPageChange={goTo}
          />
        )}
      </Panel>
    </>
  );
}
