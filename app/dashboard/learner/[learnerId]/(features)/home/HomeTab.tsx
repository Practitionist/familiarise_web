"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LifeBuoy, MessageSquareText, Search, Video } from "lucide-react";

import {
  NOTHING_HELD,
  useMyAlerts,
} from "@/components/appointments/learner/MyAlerts";
import { ComingDays } from "@/components/dashboard/home/ComingDays";
import { Figure } from "@/components/dashboard/home/Figure";
import {
  awayLabel,
  dayAndTime,
  joinOpensNote,
  untilLabel,
} from "@/components/dashboard/home/labels";
import {
  NeedsList,
  type NeedsRow,
} from "@/components/dashboard/home/NeedsList";
import { NextSession } from "@/components/dashboard/home/NextSession";
import { EmptyState } from "@/components/dashboard/EmptyState";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { fetchReviewableSessions } from "@/components/reviews/reviewable-sessions";
import { Button } from "@/components/ui/button";
// The Stream SDK stays off the Home bundle: the join hook loads it on click.
import { useLazyJoinMeeting } from "@/hooks/scheduling/useLazyJoinMeeting";
import { useNowTick } from "@/hooks/use-now-tick";
import { useSession } from "@/lib/auth-client";
import { groupProgressLabel } from "@/lib/appointments/class-progress";
import {
  LEARNER_JOIN_WINDOW_MS,
  appointmentStatusChip,
} from "@/lib/appointments/occurrences";
import type { AppointmentKind } from "@/lib/appointments/view-model";
import { deriveLearnerActionItems } from "@/lib/dashboard/action-items";
import {
  personalHomeTitle,
  type ViewedPerson,
} from "@/lib/dashboard/operator-view";
import type { LearnerMoneySummary } from "@/lib/data/learner-payments";
import { resolveDashboardFacets } from "@/lib/labels/personal-dashboard";
import { resolveSponsoringOrgName } from "@/lib/labels/session-labels";
import type { LibraryDocument, LibraryPage } from "@/lib/library/library-query";
import { formatInViewerZone, type ViewerZone } from "@/lib/time/viewer-zone";
import type { TLearnerEventsResponse } from "@/types/learner-events";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  getUpcomingEvents,
  processAllEvents,
  sessionsThisMonth,
  type ProcessedEvent,
} from "./event-processor";
import {
  lowSessionMentorships,
  openRemovalReviews,
  payRows,
  proposalsAwaiting,
  withWhom,
  type SessionCaseRow,
} from "./needs";
import { pendingPaymentsQuery } from "./PendingPaymentsWidget";
import { isBooked, learnerSessions, type LearnerSession } from "./sessions";

const COMING_LIMIT = 5;
const RATE_PROMPT_LIMIT = 2;
/** Alert buttons stay 40px high here, at every width. */
const ALERT_ACTION = "h-10 px-4 text-sm";

const KIND_OF: Record<ProcessedEvent["type"], AppointmentKind> = {
  consultation: "CONSULTATION",
  mentorship: "MENTORSHIP",
  webinar: "WEBINAR",
  class: "CLASS",
  trial: "TRIAL",
};

const TYPE_LABEL: Record<ProcessedEvent["type"], string> = {
  consultation: "Consultation",
  mentorship: "Mentorship",
  class: "Class",
  webinar: "Webinar",
  trial: "Trial",
};

/** The shared Appointments chip. */
function homeStatusChip(event: ProcessedEvent) {
  return appointmentStatusChip(
    {
      status: event.status.toUpperCase(),
      kind: KIND_OF[event.type],
      bookingSource: event.bookingSource,
      seatStatus: event.seatStatus,
      paid: event.paid,
      payDeadline: event.payDeadline,
      payLapsed: event.payLapsed,
      reschedule: event.reschedule,
    },
    "learner",
  );
}

interface HomeTabProps {
  /**
   * The route's learner, never the signed-in operator. Nullable: the profile
   * fetch may land after the events query; only the greeting waits.
   */
  learner: ViewedPerson | null;
  /** Session-keyed reads (alerts, reviews, own cases, org links) answer only for the owner. */
  viewerOwnsProfile: boolean;
  eventsData: TLearnerEventsResponse;
  learnerId: string;
  /** From the RSC page, so server and client format one wall clock. */
  viewerZone: ViewerZone;
}

async function fetchJson<T>(url: string, unwrap: boolean): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Request failed: ${res.status}`);
  const json = await res.json();
  return (unwrap ? json.data : json) as T;
}

function formatSpend(summary: LearnerMoneySummary | undefined): string {
  if (!summary) return "—";
  if (summary.spentThisMonth.length === 0)
    return formatCurrencyAmount(0, "INR");
  // Totalled per currency, never converted.
  return summary.spentThisMonth
    .map((s) => formatCurrencyAmount(s.paise, s.currency))
    .join(" + ");
}

export default function HomeTab({
  learner,
  viewerOwnsProfile: isOwner,
  eventsData,
  learnerId,
  viewerZone,
}: Readonly<HomeTabProps>) {
  const basePath = `/dashboard/learner/${learnerId}`;
  const [joiningKey, setJoiningKey] = useState<string | null>(null);
  const joinMeeting = useLazyJoinMeeting();
  const { data: session } = useSession();
  const orgMemberships = session?.user?.organizationMemberships;

  const now = useNowTick();
  const events = useMemo(
    () => processAllEvents(eventsData, now),
    [eventsData, now],
  );
  const upcoming = useMemo(() => getUpcomingEvents(events, now), [events, now]);
  const { next, later } = useMemo(
    () => learnerSessions(upcoming, now),
    [upcoming, now],
  );

  // Same key (and cache entry) as the Billing page's Needs-you band.
  const moneyRead = useQuery(pendingPaymentsQuery(learnerId));
  const money = moneyRead.data;
  const reviewsRead = useQuery({
    queryKey: ["reviewable-sessions"],
    staleTime: 5 * 60_000,
    enabled: isOwner,
    queryFn: () => fetchReviewableSessions({ unreviewed: "1" }),
  });
  const revisionsRead = useQuery({
    queryKey: ["documents", "library", "learner", learnerId, "your-turn"],
    staleTime: 2 * 60_000,
    queryFn: () =>
      fetchJson<LibraryPage<LibraryDocument>>(
        `/api/dashboard/learner/${learnerId}/documents?status=your-turn`,
        false,
      ),
  });
  const { data: summary } = useQuery({
    queryKey: ["learner-payments", learnerId, "summary"],
    staleTime: 2 * 60_000,
    queryFn: () =>
      fetchJson<LearnerMoneySummary>(
        `/api/dashboard/learner/${learnerId}/payments?view=summary`,
        true,
      ),
  });
  const casesRead = useQuery({
    queryKey: ["support-requests", "session", "home"],
    staleTime: 2 * 60_000,
    enabled: isOwner,
    queryFn: () =>
      fetchJson<SessionCaseRow[]>("/api/support/requests?scope=session", true),
  });
  const { rows: alerts, ...alertsRead } = useMyAlerts(viewerZone, {
    enabled: isOwner,
    actionClass: ALERT_ACTION,
  });

  const reviewable = reviewsRead.data;
  const revisions = revisionsRead.data;
  const sessionCases = casesRead.data;
  // "Nothing is waiting" is only true once every read behind the list has answered.
  const needsReads = [
    moneyRead,
    reviewsRead,
    revisionsRead,
    casesRead,
    alertsRead,
  ];

  const payments = payRows({
    payments: money?.pendingPayments ?? [],
    events: upcoming,
    basePath,
    viewerZone,
    now,
  });
  const openAlerts: NeedsRow[] = alerts.flatMap((alert) =>
    alert.openTitle
      ? [
          {
            key: `alert:${alert.key}`,
            title: alert.openTitle,
            body: `${alert.detail}. First to book gets it.`,
            actions: alert.actions,
          },
        ]
      : [],
  );
  const waitingAlerts = alerts.filter((alert) => !alert.openTitle);

  const derived = deriveLearnerActionItems({
    basePath,
    lapsedPayLinks: (money?.lapsedPayLinks ?? []).map((link) => ({
      id: link.id,
      expertName: link.expertName,
      title: link.title,
      expiredOn: formatInViewerZone(
        link.expiredAt,
        viewerZone.zone,
        "d MMM yyyy",
      ),
      href: link.requestAgainHref,
    })),
    rescheduleProposals: proposalsAwaiting(eventsData, learner?.userId),
    // Both keys are session-scoped and not per learner: a cached owner read must not reach an operator view.
    sessionsToRate: (isOwner ? (reviewable ?? []) : [])
      .filter((s) => !s.existingReview)
      .slice(0, RATE_PROMPT_LIMIT)
      .map((s) => ({
        appointmentId: s.appointmentId,
        expertName: s.expertName ?? "your expert",
        profileIsPublic: s.profileIsPublic,
      })),
    documentsToRevise: (revisions?.groups ?? [])
      .flatMap((g) =>
        g.files
          .filter((f) => f.needsYou)
          .map((f) => ({
            id: f.id,
            name: f.title,
            appointmentId: g.session.appointmentId,
          })),
      )
      .slice(0, 5),
    failedRefunds: (money?.failedRefunds ?? []).map((r) => ({
      paymentId: r.paymentId,
      amountText: formatCurrencyAmount(r.amountPaise, r.currency),
    })),
    removalReviews: isOwner ? openRemovalReviews(sessionCases) : [],
  });
  const isRemoval = (key: string) => key.startsWith("removal-review:");
  const needs = [
    ...derived.filter((item) => isRemoval(item.key)),
    ...payments,
    ...openAlerts,
    ...derived.filter((item) => !isRemoval(item.key)),
    // Renewing buys a new plan as the signed-in viewer: the owner's action only.
    ...(isOwner ? lowSessionMentorships(eventsData) : []),
  ];

  const orgDashboards = useMemo(
    () =>
      isOwner
        ? resolveDashboardFacets({
            role: session?.user.role,
            memberships: session?.user.organizationMemberships ?? [],
          }).organizations.filter((f) => f.kind === "organization")
        : [],
    [isOwner, session?.user.role, session?.user.organizationMemberships],
  );
  const title = personalHomeTitle(learner, isOwner);
  const monthSessions = useMemo(
    () => sessionsThisMonth(events, viewerZone.zone, now),
    [events, viewerZone.zone, now],
  );

  const describe = (entry: LearnerSession) => {
    const { event, joinable, slot } = entry;
    const sponsor = resolveSponsoringOrgName(
      event.organizationId,
      orgMemberships,
    );
    const booked = isBooked(event);
    const { joinableAppointment } = event;
    const join =
      joinable && booked && joinableAppointment && slot && !slot.isTentative
        ? async () => {
            setJoiningKey(entry.key);
            await joinMeeting(joinableAppointment, slot);
            setJoiningKey(null);
          }
        : undefined;
    return {
      booked,
      join: join && (() => void join()),
      joining: joiningKey === entry.key,
      href: event.appointmentId
        ? `${basePath}/appointments/${event.appointmentId}`
        : `${basePath}/appointments`,
      person: {
        name: event.expertName,
        image: event.expertImage ?? null,
      },
      with: withWhom(event),
      progress:
        event.progress && event.progress.total > 0
          ? groupProgressLabel({
              completed: event.progress.completed,
              total: event.progress.total,
            })
          : null,
      sponsor: sponsor ? `Sponsored by ${sponsor}` : null,
      statusBadge: <StatusBadge {...homeStatusChip(event)} withDot size="sm" />,
    };
  };

  const renderNext = (entry: LearnerSession) => {
    const row = describe(entry);
    return (
      <NextSession
        away={awayLabel(entry, viewerZone.zone, now)}
        when={dayAndTime(entry.startsAt, viewerZone, now)}
        title={entry.event.title}
        person={row.person}
        detail={[
          row.with,
          untilLabel(entry, viewerZone),
          row.progress,
          row.sponsor,
        ]
          .filter(Boolean)
          .join(" · ")}
        badges={!row.booked && row.statusBadge}
        openHref={row.href}
        onJoin={row.join}
        joining={row.joining}
        joinNote={
          row.booked && !entry.joinable
            ? joinOpensNote(
                entry.startsAt,
                LEARNER_JOIN_WINDOW_MS,
                viewerZone,
                now,
              )
            : undefined
        }
      />
    );
  };

  const comingRows = later.slice(0, COMING_LIMIT).map((entry) => {
    const row = describe(entry);
    return {
      key: entry.key,
      startsAt: entry.startsAt,
      endsAt: entry.endsAt,
      title: entry.event.title,
      href: row.href,
      person: row.person,
      detail: [
        TYPE_LABEL[entry.event.type],
        row.with,
        row.progress,
        row.sponsor,
      ]
        .filter(Boolean)
        .join(" · "),
      statusBadge: row.statusBadge,
      action: row.join && (
        <Button
          className="min-h-10 gap-1.5"
          aria-label={`Join ${entry.event.title}`}
          disabled={row.joining}
          onClick={row.join}
        >
          <Video className="h-4 w-4" aria-hidden />
          {row.joining ? "Joining…" : "Join"}
        </Button>
      ),
    };
  });

  return (
    <DashboardContent>
      <PageHeader
        className="mb-0"
        title={
          title ?? (
            <span
              className="inline-block h-7 w-48 motion-safe:animate-pulse rounded-md bg-muted align-middle"
              aria-label="Loading greeting"
            />
          )
        }
        description="What needs you, and what's next."
      />
      {next && renderNext(next)}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-6">
          <NeedsList
            items={needs}
            incomplete={needsReads.some((read) => read.isError)}
            checking={needsReads.some((read) => read.isLoading)}
            emptyText={
              isOwner
                ? "Nothing is waiting on you right now."
                : `Nothing to show here. Items only ${learner?.name ?? "the learner"} can see, such as rating prompts, support cases and renewals, are not shown.`
            }
            footer={
              (money?.pendingPayments.length ?? 0) > 0 && (
                <p className="border-t border-border px-4 sm:px-5">
                  <Link
                    href={`${basePath}/payments?tab=needs-you`}
                    className="inline-flex min-h-11 items-center rounded-sm text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Cancel or check a payment in Billing
                  </Link>
                </p>
              )
            }
          />
          <ComingDays
            rows={comingRows}
            viewerZone={viewerZone}
            now={now}
            allHref={`${basePath}/appointments`}
            empty={
              next ? (
                <EmptyState className="px-5" title="Nothing else booked" />
              ) : (
                <EmptyState
                  className="px-5"
                  title="No upcoming sessions"
                  description={
                    isOwner
                      ? "Find someone who has done what you're trying to do, and book a time that suits you."
                      : "Their upcoming sessions will show up here."
                  }
                  action={
                    isOwner ? (
                      <Button className="min-h-10 gap-2" asChild>
                        <Link href="/explore/experts">
                          <Search className="h-4 w-4" aria-hidden />
                          Find experts
                        </Link>
                      </Button>
                    ) : undefined
                  }
                />
              )
            }
          />
        </div>
        <div className="min-w-0 space-y-6">
          <Panel title="This month">
            <ul className="divide-y divide-border">
              <Figure
                label="Sessions"
                value={String(monthSessions)}
                hint={`${isOwner ? "Your" : "Their"} own, scheduled or held this month`}
                href={`${basePath}/appointments`}
              />
              <Figure
                label="Spent personally"
                value={formatSpend(summary)}
                hint="Net of refunds"
                href={`${basePath}/payments?tab=history`}
              />
              <Figure
                label="Credits"
                value={
                  summary
                    ? formatCurrencyAmount(summary.creditBalancePaise, "INR")
                    : "—"
                }
                hint="Available to use"
                href={`${basePath}/payments?tab=credits`}
              />
            </ul>
            {orgDashboards.length > 0 && (
              <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
                Sessions and payments you made yourself. Organization-funded
                sessions appear on your organization dashboard:{" "}
                {orgDashboards.map((org, i) => (
                  <span key={org.key}>
                    {i > 0 && ", "}
                    <Link
                      href={org.href}
                      className="font-medium text-foreground underline underline-offset-4"
                    >
                      {org.label}
                    </Link>
                  </span>
                ))}
                .
              </p>
            )}
          </Panel>
          {waitingAlerts.length > 0 && (
            <div data-testid="my-alerts">
              <Panel title="My alerts">
                <p className="border-b border-border px-4 py-2.5 text-[13px] text-muted-foreground sm:px-5">
                  {NOTHING_HELD}
                </p>
                <PanelRows>
                  {waitingAlerts.map((alert) => (
                    <PanelRow
                      key={alert.key}
                      title={alert.title}
                      detail={alert.detail}
                      actions={alert.actions}
                    />
                  ))}
                </PanelRows>
              </Panel>
            </div>
          )}
          {/* Answers are public in the Help Center; conversations with us are support cases. */}
          <Panel title="Help">
            <ul className="divide-y divide-border">
              <HelpLink
                href="/support"
                icon={LifeBuoy}
                title="Browse the Help Center"
                body="Answers about bookings, payments, and sessions."
              />
              <HelpLink
                href={`${basePath}/support`}
                icon={MessageSquareText}
                title="Open a support case"
                body="Ask our team about a booking or a payment."
              />
            </ul>
          </Panel>
        </div>
      </div>
    </DashboardContent>
  );
}

function HelpLink({
  href,
  icon: Icon,
  title,
  body,
}: Readonly<{
  href: string;
  icon: typeof LifeBuoy;
  title: string;
  body: string;
}>) {
  return (
    <li>
      <Link
        href={href}
        className="flex min-h-[60px] items-start gap-3 px-4 py-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
      >
        <Icon
          className="mt-0.5 h-[18px] w-[18px] shrink-0 text-muted-foreground"
          aria-hidden
        />
        <span>
          <span className="block text-sm font-medium">{title}</span>
          <span className="block text-[13px] text-muted-foreground">
            {body}
          </span>
        </span>
      </Link>
    </li>
  );
}
