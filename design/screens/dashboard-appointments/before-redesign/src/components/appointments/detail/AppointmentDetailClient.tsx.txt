"use client";

import { useCallback, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useProvidedZone, useZonedFormat } from "@/lib/time/zoned-format";
import { useZoneClock } from "@/lib/time/use-zone-clock";
import {
  formatInViewerZone,
  isValidTimeZone,
  zoneLabel,
} from "@/lib/time/viewer-zone";
import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "@/components/ui/use-toast";
import type { ShownCancelQuote } from "@/lib/appointments/cancel-requote";
import {
  sendSeatLeave,
  type SeatLeaveOutcome,
} from "@/lib/appointments/seat-leave-requote";
import {
  ArrowLeft,
  CalendarClock,
  CalendarX,
  ChevronDown,
  CreditCard,
  LifeBuoy,
  Video,
  MessageSquare,
  Receipt,
  Users,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { EmptyState } from "@/components/dashboard/DataCard";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { AppointmentDetailSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { requireJsonResponse } from "@/lib/fetch-helpers";
import { formatRole } from "@/components/collaborators/format";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import type {
  AppointmentActionAdapter,
  AppointmentChatTarget,
  OverflowItem,
} from "@/lib/appointments/adapter";
import { hostClassCountLine } from "@/lib/appointments/class-progress";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import {
  presentationNames,
  toPresentationInput,
} from "@/lib/appointments/presentation-input";
import {
  deriveBookingPresentation,
  toneBadge,
  type BookingStateKind,
} from "@/lib/dashboard/money-state";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { bookingPayHref } from "@/lib/appointments/trial-checkout-href";
import { isExternalPayHref } from "@/lib/payments/pay-link-href";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import {
  paymentStatusBadge,
  paymentStatusDot,
  resolveSponsoringOrgName,
} from "@/lib/labels/session-labels";
import { AppointmentsType } from "@prisma/client";
import { useSession } from "@/lib/auth-client";
import { formatCurrencyAmount } from "@/utils/formatting";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";
import {
  isGroupKind,
  isSingleSessionKind,
  supportsDocuments,
} from "@/lib/appointments/kind-capabilities";
import {
  formatFundingBreakdown,
  isSponsoredPayment,
  paymentFundingBreakdown,
  paymentRailLabel,
  receiptHref,
  viewerWasCharged,
  type PaymentDisplayLike,
} from "@/lib/appointments/payment-display";
import {
  paymentDisplayStatus,
  seatPaymentBadge,
  seatPaymentsByUser,
  summarizeSeatPayments,
} from "@/lib/appointments/seat-payments";
import { useNowTick } from "@/hooks/use-now-tick";
import {
  LEARNER_JOIN_WINDOW_MS,
  getOccurrenceVMJoinState,
  isDeadOccurrence,
  isDeliberateEnd,
  isOccurrenceOver,
} from "@/lib/appointments/occurrences";
import { SERIES_MOVE_KEY } from "@/lib/appointments/adapter";
import { NeedsYouCallout } from "./NeedsYouCallout";
import { TimelineStrip } from "./TimelineStrip";
import { CountdownBadge } from "../CountdownBadge";
import { KIND_LABEL } from "../AppointmentRow";
import { RowPrimaryAction } from "../RowPrimaryAction";
import { ClassSeriesRetimeButton } from "./ClassSeriesRetimeButton";
import { useClassSessionActions } from "./ClassSessionControls";
import { ClassEndedEarly, EndClassEarly } from "./EndClassEarly";
import { ExtraSessions } from "./ExtraSessions";
import { useClassSessionMoves } from "./ClassSessionMove";
import {
  storedSessionNumbers,
  makeUpOf,
} from "@/lib/appointments/stored-session-numbers";
import { useMentorshipReturnActions } from "./MentorshipReturnControls";
import { useMentorshipDropActions } from "./MentorshipDropControls";
import { SessionSchedule, type SessionRowAction } from "./SessionSchedule";
import { sessionTakesRating } from "@/components/appointments/SessionTimeline";
import { SessionAttendance } from "./SessionAttendance";
import {
  RescheduleProposalCard,
  useRescheduleAnswer,
} from "./RescheduleProposalCard";
import {
  rescheduleAnswersFor,
  type RescheduleSide,
} from "@/lib/appointments/reschedule-answer";
import { LazyAppointmentChatSheet } from "../LazyAppointmentChatSheet";
import { caseKeyOf } from "@/lib/support/case-key";
import { sessionReportHref } from "@/lib/support/report-link";
import { AppointmentSupportStatusCard } from "@/components/support/AppointmentSupportStatusCard";
import { SessionRatingRow } from "@/components/reviews/SessionRatingRow";
import { SessionReviewCard } from "@/components/reviews/SessionReviewCard";
import { useSessionFeedback } from "@/hooks/useSessionFeedback";
import {
  ResourceSnapshot,
  SessionFiles,
  type ResourceHrefs,
  type ResourcesWithheld,
} from "./ResourceSnapshot";
import { cn } from "@/utils/tailwind";
import { SeatTrailNote } from "./SeatTrailNote";
import {
  detailAccessLost,
  useAppointmentDetailQuery,
} from "./use-appointment-detail-query";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { timeRangeParts, clockTime } from "@/lib/time/time-range";

const PARTICIPANTS_PREVIEW = 5;

/** Overflow actions that change when sessions happen; they sit with the sessions. */
const SCHEDULE_KEYS = new Set([
  SERIES_MOVE_KEY,
  "reschedule",
  "new-time",
  "place-remaining",
  "retime",
  "timings",
]);

// #1675 — booking states from which the booking is a sold, scheduled thing:
// the progress bar and "Cancel booking" appear from here on; a request has
// Decline (expert) instead.
const POST_APPROVAL = new Set<BookingStateKind>([
  "CONFIRMED",
  "AWAITING_ALLOCATION",
  "BEING_MOVED",
  "AWAITING_DECISION",
  "COMPLETED",
]);

/** Only a booking still waiting on approval or payment holds its sessions; an ended one has released them. */
const HOLDING_STATES = new Set<BookingStateKind>([
  "REQUESTED",
  "AWAITING_PAYMENT",
]);

/** Before confirmation a trial or a pay-first hold is cancelled; a submitted request is withdrawn. */
function preApprovalCancelLabel(vm: AppointmentVM): string {
  if (vm.kind === "TRIAL") return "Cancel trial";
  return vm.bookingSource === "DIRECT_CHECKOUT"
    ? "Cancel booking"
    : "Withdraw request";
}

/** A trial or a pay-first checkout is the learner's own hold, never an approval. */
function payFirstKind(vm: AppointmentVM): "trial" | "checkout" | null {
  if (vm.kind === "TRIAL") return "trial";
  return vm.bookingSource === "DIRECT_CHECKOUT" ? "checkout" : null;
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-border/80 bg-card p-5 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold tracking-tight text-foreground">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

type MoneyRow = PaymentDisplayLike & {
  amountPaise: number | string;
  createdAt: string | Date;
};

/** One line per charge: amount, status, the rail it rode, the date — and the receipt. */
function MoneyLine({ payment }: { payment: MoneyRow }) {
  const format = useZonedFormat();
  const rail = paymentRailLabel(payment);
  const receipt = receiptHref(payment);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border bg-muted px-3 py-2 text-sm">
      <CreditCard className="h-3.5 w-3.5 text-muted-foreground" />
      <span className="font-medium text-foreground tabular-nums">
        {formatCurrencyAmount(Number(payment.amountPaise), SETTLEMENT_CURRENCY)}
      </span>
      <StatusBadge
        {...paymentStatusBadge(paymentDisplayStatus(payment))}
        size="sm"
      />
      <span className="text-xs text-muted-foreground">
        {rail ? `via ${rail} · ` : ""}
        {format(new Date(payment.createdAt), "d MMM yyyy")}
      </span>
      {receipt && (
        <a
          href={receipt}
          target="_blank"
          rel="noopener noreferrer"
          className="ml-auto text-xs font-medium text-foreground underline underline-offset-4"
        >
          View receipt
        </a>
      )}
    </div>
  );
}

/** A failed ratings read must not render as "unrated" — say so, offer a retry. */
function RatingsUnavailable({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2">
      <p className="text-sm text-muted-foreground">
        Couldn&apos;t load the ratings for these sessions.
      </p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

/**
 * The rating of a single-sitting booking's one session, in the header's
 * primary slot once the Sessions card is folded away. Same gates as the
 * session row: stars only where a rating would be accepted, the expert
 * reads what it scored and sets nothing.
 */
function SoleSessionRating({
  appointmentId,
  session,
  role,
  feedback,
}: {
  appointmentId: string;
  session: AppointmentVM["occurrences"][number];
  role: "learner" | "expert";
  feedback: ReturnType<typeof useSessionFeedback>;
}) {
  const rating = feedback.ratings[session.occurrenceId] ?? null;
  const canRate = feedback.rateable.has(session.occurrenceId);
  const readOnly = role !== "learner" || !canRate;
  if (rating === null && readOnly) return null;
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-muted px-3 py-1.5 text-xs">
      <span className="font-medium text-foreground">
        {readOnly
          ? "Attendee's rating"
          : rating === null
            ? "Rate this session"
            : "Your rating"}
      </span>
      <SessionRatingRow
        appointmentId={session.appointmentId ?? appointmentId}
        bookingAppointmentId={appointmentId}
        occurrenceId={session.occurrenceId}
        existingRating={rating}
        readOnly={readOnly}
      />
    </div>
  );
}

interface AppointmentDetailClientProps {
  appointmentId: string;
  role: "learner" | "expert";
  adapter: AppointmentActionAdapter;
  backHref: string;
  /** This booking's Documents workspace and Recording details pages in the viewer's tree. */
  resourceHrefs: ResourceHrefs;
  /** Expert-only: participants management link resolver. */
  participantsHref?: (detail: TAppointmentDetail) => string | null;
  joinWindowMs?: number;
  /** Expert-only: the dashboard whose Requests/allocate pages answer a request. */
  expertId?: string;
  /** Extra buttons for the header action row, e.g. the learner's Book again / Add to calendar. */
  renderExtraActions?: (
    vm: AppointmentVM,
    actions: { openChat: (target: AppointmentChatTarget) => void },
  ) => ReactNode;
  /** Full-width banners above the sessions, e.g. a renewal nudge or an incident remedy. */
  renderNotices?: (vm: AppointmentVM) => ReactNode;
  /** `<tree>/support/requests` — "Get help" opens this booking's request page (#1527). */
  supportRequestsBase: string;
  /** Staff viewing someone else's personal dashboard: the owner-only resource reads are not sent. */
  operatorView: boolean;
}

export function AppointmentDetailClient({
  appointmentId,
  role,
  adapter,
  backHref,
  resourceHrefs,
  participantsHref,
  joinWindowMs,
  expertId,
  renderExtraActions,
  renderNotices,
  supportRequestsBase,
  operatorView,
}: AppointmentDetailClientProps) {
  const format = useZonedFormat();
  const { data: session } = useSession();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [chatTarget, setChatTarget] = useState<AppointmentChatTarget | null>(
    null,
  );
  const closeChat = useCallback(() => setChatTarget(null), []);
  const clickOf = (item: OverflowItem) => {
    const { chat } = item;
    return chat ? () => setChatTarget(chat) : item.onClick;
  };
  const {
    data: detail,
    isLoading,
    isFetching,
    isRefetchError,
    error,
    refetch,
  } = useAppointmentDetailQuery(appointmentId, role, session?.user?.id ?? null);

  // The expert's two actions on an unpaid approval, which only a 1:1 can be;
  // the callout reads the 429 / 409 answers off the ApiResponseError these throw.
  const requestPath = detail?.appointment.consultation
    ? `/api/bookings/consultations/${detail.appointment.consultation.id}`
    : null;
  const postRequestAction = async (action: "remind" | "withdraw-approval") => {
    if (!requestPath) throw new Error("No request to act on");
    const res = await fetch(`${requestPath}/${action}`, { method: "POST" });
    return requireJsonResponse(res, "Request action");
  };
  const remindMutation = useMutation({
    mutationFn: () =>
      postRequestAction("remind") as Promise<{ nextAllowedAt: string }>,
  });
  const withdrawMutation = useMutation({
    mutationFn: () => postRequestAction("withdraw-approval"),
  });

  const mapped = detail
    ? mapAppointmentDetail(
        detail,
        role,
        new Date(),
        expertId,
        session?.user?.id ?? null,
      )
    : null;
  // #1540 — which calls of this booking the viewer has already rated, in ONE
  // request; #1554 made the booking one Appointment, so that is one row.
  const sessionFeedback = useSessionFeedback(appointmentId);
  useSetBreadcrumbLabel(mapped?.vm.title);
  const viewerZone = useProvidedZone();
  // The page's zone, else the browser's once hydrated: every range and hold time reads in it.
  const { zone: clockZone } = useZoneClock();
  const now = useNowTick();
  const refreshDetail = () => {
    void queryClient.invalidateQueries({
      queryKey: ["appointment-detail", appointmentId],
    });
  };
  // The viewer's own paid order, newest first: a seat bought again has an older, refunded one.
  const ownSeatOrder = detail?.appointment.payments
    .filter(
      (p) => p.userId === session?.user?.id && p.paymentStatus === "SUCCEEDED",
    )
    .sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )[0];
  // Per-session actions live on the session rows; the hooks run before the
  // loading and error returns below, so they take the read as it stands.
  const classActions = useClassSessionActions({
    appointmentId,
    classId: detail?.appointment.classId ?? null,
    expertProfileId: mapped?.vm.expertProfileId ?? null,
    sessions: detail?.appointment.class ? detail.appointment.occurrences : [],
    role,
    liveSeats: mapped?.vm.raw.liveSeats ?? 0,
    schedulingZone: detail?.appointment.class?.schedulingTimezone ?? null,
    seatPriceFree: ownSeatOrder?.priceFree === true,
    // A seat's unit depends on when it was bought; the copy says "one
    // session" rather than guess a list price.
    unitLabel: null,
    onChanged: refreshDetail,
  });
  const moveActions = useClassSessionMoves({
    appointmentId,
    classId: detail?.appointment.classId ?? null,
    expertProfileId: mapped?.vm.expertProfileId ?? null,
    sessions: detail?.appointment.class ? detail.appointment.occurrences : [],
    role,
    liveSeats: mapped?.vm.raw.liveSeats ?? 0,
    schedulingZone: detail?.appointment.class?.schedulingTimezone ?? null,
    onChanged: refreshDetail,
  });
  // A class names each session by its stored number; other kinds are numbered by date.
  const classSessions = detail?.appointment.class
    ? detail.appointment.occurrences
    : undefined;
  const storedNumbers = useMemo(
    () => (classSessions ? storedSessionNumbers(classSessions) : undefined),
    [classSessions],
  );
  const returnActions = useMentorshipReturnActions({
    appointmentId,
    sessions: detail?.appointment.occurrences ?? [],
    sessionsReturned: detail?.appointment.mentorship?.sessionsReturned ?? 0,
    rescheduleOpen: !!detail?.appointment.rescheduleRequests?.[0],
    onChanged: refreshDetail,
    enabled:
      role === "learner" &&
      detail?.appointment.mentorship?.status === "APPROVED",
  });
  const dropActions = useMentorshipDropActions({
    appointmentId,
    sessions: detail?.appointment.occurrences ?? [],
    sessionsDropped:
      detail?.appointment.mentorship?.sessionsDroppedByExpert ?? 0,
    rescheduleOpen: !!detail?.appointment.rescheduleRequests?.[0],
    onChanged: refreshDetail,
    enabled:
      role === "expert" &&
      !operatorView &&
      detail?.appointment.mentorship?.status === "APPROVED",
  });

  const moveControl = useRescheduleAnswer(appointmentId, role);
  const payments = detail?.appointment.payments ?? [];
  // #1527 — one request page, two doors: "Get help" opens on the intent
  // options, "Problem with this charge" already on PAYMENT_STATUS.
  const supportHref = `${supportRequestsBase}/${caseKeyOf({ kind: "booking", id: appointmentId })}`;
  const openHelp = (intent?: string) =>
    router.push(intent ? `${supportHref}?intent=${intent}` : supportHref);
  // Each ended session has its own report, opened on that session whatever else is open on the booking.
  const reportRowAction = (session: {
    occurrenceId: string;
    appointmentId: string | null;
    endsAt: Date | null;
    isTentative: boolean;
    completionStatus: string | null;
  }): SessionRowAction[] => {
    const href = sessionReportHref(
      supportRequestsBase,
      appointmentId,
      session,
      new Date(),
    );
    return href
      ? [
          {
            key: `report-${session.occurrenceId}`,
            label: "Report a problem with this session",
            href,
            onSelect: () => router.push(href),
          },
        ]
      : [];
  };

  if (isLoading && !detail) {
    return <AppointmentDetailSkeleton />;
  }

  // A failed refresh keeps the last read on screen; only an access answer replaces it.
  if (!detail || !mapped || detailAccessLost(error)) {
    return (
      <EmptyState
        icon={CalendarX}
        title="Couldn't load this appointment"
        description={
          error instanceof Error ? error.message : "Please try again."
        }
        action={
          <Button variant="outline" onClick={() => void refetch()}>
            Retry
          </Button>
        }
      />
    );
  }

  const { vm } = mapped;
  // Class host controls are for the plan's host and whoever acts on that
  // host's dashboard; the routes refuse co-hosts and co-instructors. A class
  // with no session ahead still owes the make-up of a session its host cancelled.
  const classControls =
    vm.bucket !== "cancelled" &&
    (role === "learner" || !expertId || vm.expertProfileId === expertId);
  // Extras are for a class with a sold seat, or a plan that is under way or has run its course.
  const planStatus = detail.appointment.mentorship?.status;
  const managesExtras =
    classControls &&
    (planStatus
      ? planStatus === "APPROVED" || planStatus === "COMPLETED"
      : (vm.raw.liveSeats ?? 0) > 0);
  const classRow = detail.appointment.class;
  const heldNumbers = new Set(
    detail.appointment.occurrences
      .filter((o) => o.completionStatus === "COMPLETED")
      .map((o) => o.ordinal),
  ).size;
  const action = adapter.primaryAction(vm);
  const orgName =
    detail.appointment.organization?.name ??
    resolveSponsoringOrgName(
      vm.organizationId,
      session?.user?.organizationMemberships ?? [],
    );
  const viewerId = session?.user?.id ?? null;
  const pendingRow =
    payments.find((p) => p.paymentStatus === "PENDING") ?? null;
  const paidRow = payments.find((p) => p.paymentStatus === "SUCCEEDED") ?? null;
  const paidBreakdown = paidRow ? paymentFundingBreakdown(paidRow.legs) : [];
  // Who funded THIS row. A seat on someone else's webinar is sponsored by the
  // attendee's own organisation, which is not the event's tag.
  const sponsorOf = (p: { organizationId: string | null }) =>
    (p.organizationId &&
    p.organizationId !== detail.appointment.organization?.id
      ? resolveSponsoringOrgName(
          p.organizationId,
          session?.user?.organizationMemberships ?? [],
        )
      : orgName) ?? "the organisation";
  // #1675 — ONE derivation of the booking's state, its money and this
  // viewer's next action; every block below reads it, none reads an enum.
  const names = presentationNames(detail, {
    role,
    name: session?.user?.name ?? null,
  });
  const presentation = deriveBookingPresentation(
    toPresentationInput(detail, {
      viewerId,
      names,
      sponsorOrgName: paidRow ? sponsorOf(paidRow) : orgName,
    }),
    role === "expert" ? "EXPERT" : "LEARNER",
    // Every deadline and time on the page reads in the one zone it shows.
    {
      joinWindowMs,
      viewerZone: clockZone,
      heldOccurrenceIds: sessionFeedback.rateable,
    },
  );
  const { bookingState, moneyState, nextAction } = presentation;
  const postApproval = POST_APPROVAL.has(bookingState.state);
  const headerChip = toneBadge(bookingState.tone, bookingState.label);
  // #1163 — the proposal card below IS the answer surface; the adapter's
  // "Review reschedule request" list affordance would only link back here.
  // "Report issue" opens the same per-appointment support thread as the
  // "Get help" button beside it — one entry point on this page.
  // "Cancel booking" only from CONFIRMED on: the expert answers
  // a request with Decline, and the payer's exit from one is a withdrawal.
  const overflow = adapter
    .overflowItems(vm)
    .filter(
      (item) =>
        item.key !== "reschedule-proposal" &&
        item.key !== "report" &&
        // This page has the move itself.
        (item.key !== SERIES_MOVE_KEY || item.disabled),
    )
    .filter(
      (item) => item.key !== "cancel" || postApproval || role === "learner",
    )
    // A hold whose pay window closed is over; the sweep ends it.
    .filter(
      (item) =>
        item.key !== "cancel" || bookingState.state !== "PAYMENT_LAPSED",
    )
    .map((item) =>
      item.key === "cancel" && !postApproval
        ? { ...item, label: preApprovalCancelLabel(vm) }
        : item,
    );
  const heldCount = detail.appointment.occurrences.filter(
    (o) => o.isTentative && !isDeadOccurrence(o),
  ).length;
  // #1675 — one session-count story: a plan's own header reads the held/plan
  // progress the money line no longer repeats, instead of a second, plain
  // total. SonarCloud (PR #1767) flagged the inline nested ternary this
  // replaced.
  const usesSessionProgress =
    (vm.kind === "MENTORSHIP" || vm.kind === "CLASS") &&
    !!presentation.sessionProgress;
  const hostClassGroup =
    vm.kind === "CLASS" && vm.group?.scheduled !== undefined
      ? { ...vm.group, scheduled: vm.group.scheduled }
      : null;
  // A class counts by session number, as its list row does; a plan by its entitlement.
  const groupTotal = vm.group?.total ?? 0;
  const done =
    vm.kind === "CLASS" && vm.group?.completed
      ? ` · ${vm.group.completed} completed`
      : "";
  const groupCountLine = hostClassGroup
    ? hostClassCountLine(hostClassGroup)
    : usesSessionProgress && vm.kind === "MENTORSHIP"
      ? presentation.sessionProgress
      : `${groupTotal} session${groupTotal === 1 ? "" : "s"}${done}`;
  const headerFacts = [
    vm.meta,
    vm.group && vm.group.total > 0 ? groupCountLine : null,
  ].filter((fact): fact is string => Boolean(fact));
  // The expert's answer to a request, through the Requests page's own
  // mutations (request-decision.ts); no times → the allocator sets them.
  const request =
    detail.appointment.consultation ?? detail.appointment.mentorship;
  const requestKind = detail.appointment.consultation
    ? AppointmentsType.CONSULTATION
    : AppointmentsType.MENTORSHIP;
  const decision =
    role === "expert" && request && expertId
      ? {
          request: {
            id: request.id,
            type: requestKind,
            tentativeSlotCount: detail.appointment.occurrences.filter(
              (o) => o.isTentative,
            ).length,
          },
          canApproveRequestedTimes:
            request.bookingSource === "REQUEST_SUBMITTED" &&
            heldCount > 0 &&
            !detail.appointment.occurrences.some(isReleasedForReschedule),
          allocateHref: `/dashboard/expert/${expertId}/requests/${request.id}/allocate?type=${detail.appointment.consultation ? "consultation" : "mentorship"}`,
          requestsHref: `/dashboard/expert/${expertId}/requests`,
          onDecided: () => {
            void queryClient.invalidateQueries({
              queryKey: ["appointment-detail", appointmentId],
            });
          },
        }
      : undefined;
  // Attendees only: the host and co-hosts sit on the roster but hold no seat.
  const participants = Array.from(
    new Map(
      detail.appointment.participants
        .filter((seat) => seat.role === "LEARNER")
        .map((seat) => [seat.user.id, seat.user]),
    ).values(),
  );
  const previewParticipants = participants.slice(0, PARTICIPANTS_PREVIEW);
  const hiddenParticipantCount = Math.max(
    0,
    participants.length - PARTICIPANTS_PREVIEW,
  );
  // The roster and the seat payments are drawn only when the detail carries
  // them whole; a list withheld from this viewer is not an empty list.
  const { rosterVisible, paymentsVisible } = detail;
  const manageHref = rosterVisible
    ? (participantsHref?.(detail) ?? null)
    : null;
  // A group event's money is one row per attendee. The host reads it as a
  // status on each seat plus a total; an attendee's `payments` is already
  // just their own (scopeAppointmentDetail).
  const isGroup = isGroupKind(vm.kind);
  // Every resource route refuses a closed (soft-deleted) booking and a non-party.
  let resourcesWithheld: ResourcesWithheld | null = null;
  if (operatorView) resourcesWithheld = "operator";
  else if (detail.appointment.deletedAt) resourcesWithheld = "closed";
  const seatPayments = seatPaymentsByUser(payments);
  const seatSummary = summarizeSeatPayments(seatPayments);
  // #1163 — the read narrows to open statuses and takes one, so [0] is THE
  // live proposal; the card is the answer surface "Awaiting schedule
  // confirmation" never offered.
  const openProposal = detail.appointment.rescheduleRequests?.[0] ?? null;
  const showSeatSummary = role === "expert" && isGroup;
  // Which side of a 1:1 the viewer is a party to; an operator is neither.
  const requesterUserId =
    detail.appointment.consultation?.requestedBy?.userId ??
    detail.appointment.mentorship?.requestedBy?.userId ??
    detail.appointment.trial?.learnerProfile?.userId;
  const hostUserId =
    detail.appointment.consultation?.consultationPlan?.expertProfile?.userId ??
    detail.appointment.mentorship?.mentorshipPlan?.expertProfile?.userId ??
    detail.appointment.trial?.expertProfile?.userId ??
    detail.appointment.trial?.mentorshipPlan?.expertProfile?.userId;
  let viewerSide: RescheduleSide | null = null;
  if (viewerId && viewerId === requesterUserId) viewerSide = "LEARNER";
  else if (viewerId && viewerId === hostUserId) viewerSide = "EXPERT";
  const moveAnswers = openProposal
    ? rescheduleAnswersFor({
        viewerId,
        viewerSide,
        proposal: openProposal,
        readOnly: adapter.readOnly,
      })
    : [];
  // Sponsorship is what the money says, not the org tag: checkout stamps
  // `Appointment.organizationId` on a PERSONAL-funded booking too, and that
  // member paid their own card. A group event keeps the tag as its label.
  const sponsoredBy =
    orgName && (isGroup || payments.some(isSponsoredPayment)) ? orgName : null;
  // Names the money door: "charge" only where the money state says money was taken.
  const hasOwnCharge = viewerWasCharged(moneyState.state, payments, viewerId);
  const liveVmOccurrences = vm.occurrences.filter((s) => !isDeadOccurrence(s));
  // An open move keeps its released session's time until the new one is accepted.
  const keptSession = openProposal
    ? vm.occurrences.find((s) => isReleasedForReschedule(s))
    : undefined;
  // A single-sitting booking's one confirmed session is already the header's
  // date line; the Sessions card stays only while it carries something the
  // header cannot — a held row awaiting payment, or an open proposal.
  const soleSession =
    isSingleSessionKind(vm.kind) &&
    liveVmOccurrences.length === 1 &&
    !liveVmOccurrences[0].isTentative &&
    !openProposal
      ? liveVmOccurrences[0]
      : null;
  const soleSessionOver =
    !!soleSession &&
    !isDeadOccurrence(soleSession) &&
    getOccurrenceVMJoinState(soleSession, { joinWindowMs }) !== "joinable" &&
    isOccurrenceOver(soleSession);
  // The one session's stars belong in the needs-you slot only while a rating
  // would be accepted (or one exists to show); otherwise nothing is due.
  const rateableSole =
    !!soleSession &&
    soleSessionOver &&
    !sessionFeedback.isError &&
    (sessionFeedback.rateable.has(soleSession.occurrenceId) ||
      (sessionFeedback.ratings[soleSession.occurrenceId] ?? null) !== null)
      ? soleSession
      : null;
  const anchorSession = vm.nextAt
    ? liveVmOccurrences.find(
        (s) => s.startsAt.getTime() === vm.nextAt?.getTime(),
      )
    : undefined;
  const hasConfirmedSessions = liveVmOccurrences.some((s) => !s.isTentative);
  const hasTentativeSessions = liveVmOccurrences.some((s) => s.isTentative);
  // #1429 F2 / #1775 P-1 — both Pay Now entry points ask the one shared
  // helper: the trial's branded page or our pay page (SPA push), else a hosted link.
  const payHref = bookingPayHref(vm);
  const openPendingPayment = () => {
    if (!payHref) return;
    // Coming back from the pay page reads the paid state, not this cache.
    refreshDetail();
    if (isExternalPayHref(payHref)) {
      window.open(payHref, "_blank", "noopener,noreferrer");
      return;
    }
    router.push(payHref);
  };

  // Each overflow action is placed where it belongs on the page; items the
  // page already covers (Resources, Participants, the Set times button) drop.
  const coveredKeys = new Set<string>(["documents"]);
  if (manageHref || !rosterVisible) coveredKeys.add("participants");
  if (action.kind === "schedule") coveredKeys.add("timings");
  // The banner's "Set times" already leads to the allocate page.
  if (nextAction.kind === "ALLOCATE") coveredKeys.add("place-remaining");
  const placed = overflow.filter((item) => !coveredKeys.has(item.key));
  const chatItems = placed.filter((item) => item.chat && !item.destructive);
  const scheduleItems = placed.filter(
    (item) => !item.chat && !item.destructive && SCHEDULE_KEYS.has(item.key),
  );
  const manageItems = placed.filter(
    (item) => !chatItems.includes(item) && !scheduleItems.includes(item),
  );
  // An action that leads to another page is a real link, as in the list's row
  // menu and sheet; one that opens a dialog or the chat sheet stays a button.
  const renderActionButton = (item: OverflowItem) => {
    const className = cn(
      item.destructive &&
        "border-red-200 text-red-600 hover:bg-red-50 hover:text-red-700 dark:border-red-900/40 dark:text-red-400 dark:hover:bg-red-900/20",
    );
    if (item.href && !item.chat && !item.disabled) {
      return (
        <Button
          key={item.key}
          variant="outline"
          size="sm"
          asChild
          className={className}
        >
          <Link href={item.href}>{item.label}</Link>
        </Button>
      );
    }
    const reasonId = item.blockedBecause ? `why-${item.key}` : undefined;
    const button = (
      <Button
        key={item.key}
        variant="outline"
        size="sm"
        disabled={item.disabled}
        aria-describedby={reasonId}
        onClick={clickOf(item)}
        className={className}
      >
        {item.label}
      </Button>
    );
    if (!item.blockedBecause) return button;
    return (
      <div key={item.key} className="space-y-1">
        {button}
        <p id={reasonId} className="max-w-xs text-xs text-muted-foreground">
          {item.blockedBecause}
        </p>
      </div>
    );
  };
  const scheduleActions =
    scheduleItems.length > 0 ? (
      <div className="flex flex-wrap items-center gap-2">
        {scheduleItems.map(renderActionButton)}
      </div>
    ) : null;
  const showProgress =
    !!vm.group && vm.group.total > 0 && postApproval && !usesSessionProgress;
  const hasDetails =
    vm.kind === "TRIAL" || !!sponsoredBy || vm.collaborators.length > 0;
  // A one-sitting learner booking has nothing for a main column once the
  // header carries its session, so its cards flow as one grid instead.
  const compactLayout = !!soleSession && role === "learner";
  // The other party's wall clock for the next session, when their zone is
  // known and differs, so neither side has to convert a time in their head.
  const counterpartZone = (() => {
    const seats = detail.appointment.participants as Array<{
      role: string;
      user: { id: string; timezone?: string | null };
    }>;
    if (isGroup) {
      return role === "learner"
        ? (seats.find((s) => s.role === "EXPERT")?.user.timezone ?? null)
        : null;
    }
    const other = seats.filter((s) =>
      role === "learner" ? s.role === "EXPERT" : s.role === "LEARNER",
    );
    return other.length === 1 ? (other[0].user.timezone ?? null) : null;
  })();
  const theirTime =
    vm.nextAt &&
    viewerZone &&
    isValidTimeZone(counterpartZone) &&
    formatInViewerZone(vm.nextAt, counterpartZone, "xxx") !==
      formatInViewerZone(vm.nextAt, viewerZone, "xxx")
      ? `${formatInViewerZone(vm.nextAt, counterpartZone, "EEE h:mm a")} for ${vm.counterpart.name.split(" ")[0]} (${zoneLabel(vm.nextAt, counterpartZone)})`
      : null;
  const nextHours =
    vm.nextAt && anchorSession?.endsAt
      ? timeRangeParts(vm.nextAt, anchorSession.endsAt, clockZone)
      : null;
  // The next session's Join lives in the Next up panel the whole time: live
  // once the join window opens, and until then a disabled button that says
  // when it opens, so nobody hunts for it at the last minute.
  const joinWindow = joinWindowMs ?? LEARNER_JOIN_WINDOW_MS;
  const joinOpensAt = anchorSession
    ? new Date(anchorSession.startsAt.getTime() - joinWindow)
    : null;
  const canJoinNow = action.kind === "join";
  const joinNotYet =
    !canJoinNow &&
    !!joinOpensAt &&
    !anchorSession?.isTentative &&
    bookingState.state === "CONFIRMED" &&
    vm.bucket !== "past" &&
    vm.bucket !== "cancelled" &&
    now.getTime() < joinOpensAt.getTime();

  // With nothing upcoming the anchor is the last session held, whatever tab the booking is in.
  const lastHeld =
    vm.bucket === "past" ||
    (!!anchorSession && isOccurrenceOver(anchorSession, now));
  const heroCaption = canJoinNow
    ? "Your session is open"
    : lastHeld
      ? "Last session"
      : isGroup || (vm.group?.total ?? 0) > 1
        ? "Next session"
        : "Session";

  let stickyCta: ReactNode = null;
  if (nextAction.kind === "PAY" && payHref) {
    stickyCta = (
      <Button
        className="w-full bg-amber-500 text-white hover:bg-amber-600 dark:bg-amber-600 dark:hover:bg-amber-500"
        onClick={openPendingPayment}
      >
        <CreditCard className="mr-1.5 h-4 w-4" />
        {nextAction.label}
      </Button>
    );
  } else if (
    action.kind !== "view" &&
    (nextAction.kind === "NONE" ||
      (nextAction.kind === "JOIN" && action.kind === "join"))
  ) {
    stickyCta = <RowPrimaryAction action={action} size="default" />;
  }

  // A class session the host cancelled stays listed with its make-up state.
  const classRows = detail.appointment.class
    ? detail.appointment.occurrences
    : [];
  const classCancelledNote = (session: { occurrenceId: string }) => {
    const row = classRows.find((r) => r.id === session.occurrenceId);
    if (!row?.hostCancelledAt || row.deletedAt) return null;
    if (row.seatsSettledAt) return "Cancelled by the host · refunded instead";
    const makeUp = makeUpOf(classRows, row);
    return makeUp
      ? `Cancelled by the host · make-up ${format(new Date(makeUp.startsAt), "EEE d MMM, h:mm a")}`
      : "Cancelled by the host · make-up owed";
  };
  // The plan's weekly count, so the schedule can call out a short week.
  const sessionsPerWeek =
    detail.appointment.mentorship?.sessionsPerWeek ??
    detail.appointment.mentorship?.mentorshipPlan?.sessionsPerWeek ??
    detail.appointment.class?.classPlan?.sessionsPerWeek ??
    null;
  // Move every session 24 h or more away to a new weekly pattern: a sold class
  // with one to move. An unsold class is planned again with Set times.
  const seriesMove =
    role === "expert" &&
    classControls &&
    adapter
      .overflowItems(vm)
      .some((item) => item.key === SERIES_MOVE_KEY && !item.disabled) &&
    detail.appointment.class &&
    vm.expertProfileId ? (
      <ClassSeriesRetimeButton
        appointmentId={appointmentId}
        classId={detail.appointment.class.id}
        expertProfileId={vm.expertProfileId}
        schedulingTimezone={detail.appointment.class.schedulingTimezone}
        sessionsPerWeek={
          detail.appointment.class.classPlan?.sessionsPerWeek ?? 1
        }
        onMoved={refreshDetail}
      />
    ) : null;
  const sessionsCard = !soleSession && (
    <Section
      title={
        heldCount > 0 && !postApproval && HOLDING_STATES.has(bookingState.state)
          ? `Sessions · ${heldCount} held`
          : "Sessions"
      }
      action={
        scheduleActions || seriesMove ? (
          <div className="flex flex-wrap items-center gap-2">
            {scheduleActions}
            {seriesMove}
          </div>
        ) : null
      }
    >
      {/* Without this the stars below simply disappeared (or showed empty)
          on a call the viewer had already rated. */}
      {sessionFeedback.isError ? (
        <div className="mb-3">
          <RatingsUnavailable onRetry={() => sessionFeedback.retry()} />
        </div>
      ) : null}
      {showProgress && vm.group && (
        <div className="mb-5">
          <div className="mb-1.5 flex items-center justify-between text-xs">
            <span className="font-medium text-foreground tabular-nums">
              {vm.group.completed} of {vm.group.total} done
            </span>
            <span className="text-muted-foreground tabular-nums">
              {Math.max(0, vm.group.total - vm.group.completed)} to go
            </span>
          </div>
          <Progress
            value={(vm.group.completed / vm.group.total) * 100}
            className="h-1.5"
          />
        </div>
      )}
      {classControls && classActions.notices && (
        <div className="mb-4">{classActions.notices}</div>
      )}
      {hasConfirmedSessions ||
      hasTentativeSessions ||
      vm.occurrences.some((o) => classCancelledNote(o) !== null) ? (
        <SessionSchedule
          renderSessionExtra={(session) => {
            // The host side sees who attended each session.
            const attendance =
              role === "expert" ? (
                <SessionAttendance
                  appointmentId={session.appointmentId ?? appointmentId}
                  occurrenceId={session.occurrenceId}
                />
              ) : null;
            const rating =
              sessionFeedback.ratings[session.occurrenceId] ?? null;
            // Stars only where a rating would be accepted: the viewer
            // attended, or nobody could have recorded attendance.
            const canRate = sessionFeedback.rateable.has(session.occurrenceId);
            // A failing read leaves every row looking unrated; the notice
            // above explains instead.
            if (sessionFeedback.isError) return attendance;
            if (!sessionTakesRating(session)) return attendance;
            if (role === "learner" && !canRate && rating === null) {
              return attendance;
            }
            return (
              <>
                {attendance}
                <SessionRatingRow
                  appointmentId={session.appointmentId ?? appointmentId}
                  bookingAppointmentId={appointmentId}
                  occurrenceId={session.occurrenceId}
                  existingRating={rating}
                  // Only the attendee sets a rating; the expert reads it.
                  readOnly={role !== "learner" || !canRate}
                />
              </>
            );
          }}
          occurrences={vm.occurrences}
          joinWindowMs={joinWindowMs}
          isJoining={action.kind === "join" && !!action.busy}
          onJoinSession={
            action.kind === "join" && action.onClick
              ? action.onClick
              : undefined
          }
          // Schedule words only; the pay verb lives in the needs-you slot.
          heldRowLabel={presentation.sessionRowLabel}
          rowActions={(session): SessionRowAction[] => [
            ...(classControls
              ? [
                  ...moveActions.rowActions(session.occurrenceId),
                  ...classActions.rowActions(session.occurrenceId),
                ]
              : []),
            ...returnActions.rowActions(session.occurrenceId),
            ...dropActions.rowActions(session.occurrenceId),
            ...reportRowAction(session),
          ]}
          sessionsPerWeek={sessionsPerWeek}
          footnote={
            moveActions.problem ??
            returnActions.footnote ??
            dropActions.footnote
          }
          cancelledNote={classCancelledNote}
          sessionNote={(session) => moveActions.rowNote(session.occurrenceId)}
          storedNumbers={storedNumbers}
          renderSessionFiles={
            isGroup && !resourcesWithheld
              ? (session) => (
                  <SessionFiles
                    appointmentId={appointmentId}
                    occurrenceId={session.occurrenceId}
                  />
                )
              : undefined
          }
        />
      ) : keptSession ? (
        <p className="text-sm text-muted-foreground">
          <span className="font-medium text-foreground tabular-nums">
            {format(keptSession.startsAt, "EEE d MMM, h:mm a")}
          </span>
          {" · "}Being moved: this time stands until the new one is accepted.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          {vm.bucket === "cancelled" || vm.bucket === "past"
            ? "This booking has ended, so it has no sessions."
            : "No sessions scheduled yet."}
        </p>
      )}
    </Section>
  );

  const participantsCard = role === "expert" && rosterVisible && (
    <Section
      title={
        participants.length > 0
          ? `Participants · ${participants.length}`
          : "Participants"
      }
      action={
        manageHref ? (
          <Button
            variant="ghost"
            size="sm"
            className="-my-1.5 h-8 min-h-9 sm:min-h-0"
            asChild
          >
            <Link href={manageHref}>
              <Users className="mr-1.5 h-3.5 w-3.5" />
              Manage
            </Link>
          </Button>
        ) : null
      }
    >
      {participants.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No participants on this session yet.
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {previewParticipants.map((u) => {
            const seat = isGroup ? seatPayments.get(u.id) : undefined;
            const seatStatus = seat ? paymentDisplayStatus(seat) : null;
            const seatBadge = seat ? seatPaymentBadge(seat) : null;
            return (
              <span
                key={u.id}
                title={seatBadge?.label}
                className="flex items-center gap-1.5 rounded-full border border-border bg-muted py-0.5 pl-1 pr-2.5 text-xs text-foreground"
              >
                <Avatar className="h-5 w-5">
                  <AvatarImage src={u.image ?? undefined} alt={u.name} />
                  <AvatarFallback className="text-[9px]">
                    {initials(u.name) || "?"}
                  </AvatarFallback>
                </Avatar>
                {u.name}
                {seat && seatBadge && (
                  <>
                    <span
                      aria-hidden
                      className={`ml-0.5 inline-block h-1.5 w-1.5 rounded-full ${paymentStatusDot(seatStatus)}`}
                    />
                    <span className="sr-only">{seatBadge.label}</span>
                  </>
                )}
              </span>
            );
          })}
          {hiddenParticipantCount > 0 && (
            <span className="inline-flex items-center rounded-full border border-border bg-muted px-2.5 py-0.5 text-xs text-muted-foreground">
              +{hiddenParticipantCount} more
            </span>
          )}
        </div>
      )}
    </Section>
  );

  // A paid seat that cost nothing (a free event, a full discount) is why a
  // host can read "1 of 2 seats paid" beside nothing collected; name it.
  // Paid and free seats count live attendee seats only, the same seats "Participants" counts.
  const liveSeatIds = new Set(participants.map((u) => u.id));
  const settledLiveSeats = Array.from(seatPayments.entries())
    .filter(([userId]) => liveSeatIds.has(userId))
    .map(([, row]) => row)
    .filter((row) => {
      const status = paymentDisplayStatus(row);
      return status === "SUCCEEDED" || status === "PARTIALLY_REFUNDED";
    });
  const freeSeats = settledLiveSeats.filter(
    (row) => Number(row.amountPaise) === 0,
  ).length;
  const paidSeats = settledLiveSeats.length - freeSeats;
  const seatRows: Array<[string, number]> = [
    ["Free seats", freeSeats],
    ["Awaiting payment", seatSummary.pending],
    ["Lapsed", seatSummary.lapsed],
    ["Refunded", seatSummary.refunded],
  ];
  const creditNotes = paidRow?.consumerInvoice?.creditNotes ?? [];
  const ownCoPays = payments
    .flatMap((p) => p.childPayments)
    .filter((c) => c.userId === viewerId && !isSponsoredPayment(c));
  const showBreakdown =
    !!paidRow && paidBreakdown.length > 1 && moneyState.state !== "SPONSORED";
  const hasPaymentDetails =
    showBreakdown || creditNotes.length > 0 || ownCoPays.length > 0;
  const paidReceipt = paidRow ? receiptHref(paidRow) : null;

  // A group event's seat money is drawn only for a viewer who is sent it.
  const paymentCard =
    showSeatSummary && !paymentsVisible ? null : (
      <Section title={showSeatSummary ? "Payments" : "Payment"}>
        {showSeatSummary ? (
          payments.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No seat has been paid for yet.
            </p>
          ) : (
            <dl className="space-y-1.5 text-sm">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">Seats paid</dt>
                <dd className="font-medium text-foreground tabular-nums">
                  {paidSeats} of {participants.length} seat
                  {participants.length === 1 ? "" : "s"} paid
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">Collected</dt>
                <dd className="font-medium text-foreground tabular-nums">
                  {seatSummary.collectedPaise === 0 &&
                  freeSeats > 0 &&
                  paidSeats === 0
                    ? "Nothing — every paid seat was free"
                    : `${formatCurrencyAmount(
                        seatSummary.collectedPaise,
                        seatSummary.currency,
                      )} collected`}
                </dd>
              </div>
              {seatRows
                .filter(([, count]) => count > 0)
                .map(([label, count]) => (
                  <div
                    key={label}
                    className="flex items-baseline justify-between gap-3"
                  >
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="text-foreground tabular-nums">{count}</dd>
                  </div>
                ))}
            </dl>
          )
        ) : (
          <div className="space-y-3">
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">
                {moneyState.line}
              </p>
              {moneyState.detail && (
                <p className="text-xs text-muted-foreground tabular-nums">
                  {moneyState.detail}
                </p>
              )}
            </div>
            {role === "learner" && isGroup && (
              <SeatTrailNote appointmentId={appointmentId} />
            )}
            {(paidReceipt || role === "learner") && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
                {paidReceipt && (
                  <a
                    href={paidReceipt}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4"
                  >
                    <Receipt className="h-3.5 w-3.5" />
                    View receipt
                  </a>
                )}
                {role === "learner" && (
                  <button
                    type="button"
                    className="font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
                    onClick={() => openHelp("PAYMENT_STATUS")}
                  >
                    {hasOwnCharge
                      ? "Problem with this charge"
                      : "Problem with this booking"}
                  </button>
                )}
              </div>
            )}
            {hasPaymentDetails && (
              <details className="group border-t border-border pt-3">
                <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                  Payment details
                  <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
                </summary>
                <div className="mt-2 space-y-2">
                  {showBreakdown && paidRow && (
                    <p className="text-xs text-muted-foreground tabular-nums">
                      Paid with{" "}
                      {formatFundingBreakdown(
                        paidBreakdown,
                        SETTLEMENT_CURRENCY,
                      )}
                    </p>
                  )}
                  {/* A refund's credit note sits beside the charge it reverses. */}
                  {paidRow &&
                    creditNotes.map((note) => (
                      <a
                        key={note.id}
                        href={`/api/payments/${paidRow.id}/credit-note/${note.id}/pdf`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="block text-xs font-medium text-foreground underline underline-offset-4"
                      >
                        Credit note {note.creditNoteNumber}
                      </a>
                    ))}
                  {/* A co-pay the viewer paid themselves keeps its own receipt. */}
                  {ownCoPays.map((c) => (
                    <MoneyLine key={c.id} payment={c} />
                  ))}
                </div>
              </details>
            )}
          </div>
        )}
      </Section>
    );

  const detailsCard = hasDetails && (
    <Section title="Details">
      <dl className="space-y-2.5 text-sm">
        {vm.kind === "TRIAL" && (
          <div>
            <dt className="text-xs text-muted-foreground">Booking type</dt>
            <dd className="text-foreground">
              Trial booking — direct chat requires a paid plan
            </dd>
          </div>
        )}
        {sponsoredBy && (
          <div>
            <dt className="text-xs text-muted-foreground">Sponsored by</dt>
            <dd className="font-medium text-foreground">{sponsoredBy}</dd>
          </div>
        )}
        {vm.collaborators.length > 0 && (
          <div>
            <dt className="text-xs text-muted-foreground">Collaborators</dt>
            <dd className="text-foreground">
              {vm.collaborators
                .map(
                  (c) => `${c.name}${c.role ? ` (${formatRole(c.role)})` : ""}`,
                )
                .join(", ")}
            </dd>
          </div>
        )}
      </dl>
    </Section>
  );

  // A seat on a group event is bought, not requested: no path to draw.
  const timelineCard = !isGroup && presentation.timeline.length > 0 && (
    <Section title="Timeline">
      <TimelineStrip events={presentation.timeline} />
    </Section>
  );

  const resourcesCard = (
    <Section title="Resources">
      <ResourceSnapshot
        appointmentId={appointmentId}
        supportsDocuments={supportsDocuments(vm.kind)}
        hrefs={resourceHrefs}
        withheld={resourcesWithheld}
        endedRefunded={
          vm.bucket === "cancelled" && (vm.refunded?.paise ?? 0) > 0
        }
      />
    </Section>
  );

  const helpCard = (
    <Section title="Need help?">
      {/* Renders nothing until a support thread exists for this booking. */}
      <div className="mb-3 empty:hidden [&>*]:mt-0">
        <AppointmentSupportStatusCard
          appointmentId={appointmentId}
          href={supportHref}
        />
      </div>
      <Button
        variant="outline"
        size="sm"
        className="w-full"
        onClick={() => openHelp()}
      >
        <LifeBuoy className="mr-1.5 h-4 w-4" />
        Get help
      </Button>
    </Section>
  );

  const manageCard = manageItems.length > 0 && (
    <section
      aria-label="Manage booking"
      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-dashed border-border px-5 py-4"
    >
      <h2 className="text-sm font-semibold text-foreground">Manage booking</h2>
      <div className="flex flex-wrap items-center gap-2">
        {manageItems.map(renderActionButton)}
      </div>
    </section>
  );

  return (
    <DashboardErrorBoundary>
      <div className={cn("w-full space-y-4", stickyCta && "pb-24 md:pb-0")}>
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2 min-h-9 sm:min-h-0"
          asChild
        >
          <Link href={backHref}>
            <ArrowLeft className="mr-1.5 h-4 w-4" />
            All appointments
          </Link>
        </Button>

        {isRefetchError && (
          <p
            role="alert"
            className="flex flex-wrap items-center gap-2 text-sm text-amber-700"
          >
            Couldn&apos;t refresh this appointment; showing what was last
            loaded.
            <Button
              size="sm"
              variant="outline"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              Retry
            </Button>
          </p>
        )}

        {/* The one banner: shown whenever this viewer must act. */}
        <NeedsYouCallout
          embedded
          payFirst={payFirstKind(vm)}
          presentation={presentation}
          names={names}
          heldCount={heldCount}
          pending={pendingRow}
          onPay={payHref ? openPendingPayment : undefined}
          exitSeries={
            role === "learner" && detail.appointment.class && viewerId
              ? {
                  appointmentId,
                  exit: (quote) =>
                    exitClassSeries({
                      classId: detail.appointment.class!.id,
                      userId: viewerId,
                      appointmentId,
                      quote,
                      queryClient,
                    }).then((outcome) => {
                      if (outcome !== "requoted") refreshDetail();
                      return outcome;
                    }),
                }
              : undefined
          }
          decision={decision}
          awaitingPayment={
            role === "expert" && requestPath
              ? {
                  reminderExpiresAt: detail.reminderExpiresAt,
                  remind: remindMutation.mutateAsync,
                  withdraw: withdrawMutation.mutateAsync,
                  onChanged: refreshDetail,
                }
              : undefined
          }
          moveAnswers={
            moveAnswers.length > 0
              ? { answers: moveAnswers, control: moveControl }
              : undefined
          }
          onHelp={() => openHelp()}
        >
          {/* The Next up panel carries Join; without a next session time
              the callout keeps it. */}
          {nextAction.kind === "JOIN" && canJoinNow && !vm.nextAt ? (
            <RowPrimaryAction action={action} size="default" />
          ) : nextAction.kind === "RATE" && rateableSole ? (
            <SoleSessionRating
              appointmentId={appointmentId}
              session={rateableSole}
              role={role}
              feedback={sessionFeedback}
            />
          ) : null}
        </NeedsYouCallout>
        <header className="rounded-2xl border border-border/80 bg-card p-5 sm:p-7">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {KIND_LABEL[vm.kind]}
            </span>
            <StatusBadge {...headerChip} withDot size="sm" />
          </div>
          {bookingState.why && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              {bookingState.why}
            </p>
          )}
          <h1 className="mt-2 text-xl font-semibold leading-tight tracking-tight text-foreground sm:text-2xl">
            {vm.title}
          </h1>
          {vm.counterpart.audience ? (
            // A host's webinar or class has no one person to be "with".
            headerFacts.length > 0 && (
              <p className="mt-3 text-sm text-muted-foreground">
                {headerFacts.join(" · ")}
              </p>
            )
          ) : (
            <div className="mt-3 flex items-center gap-2.5 text-sm text-muted-foreground">
              <Avatar className="h-7 w-7 shrink-0 border border-border">
                <AvatarImage
                  src={vm.counterpart.image ?? undefined}
                  alt={vm.counterpart.name}
                />
                <AvatarFallback className="text-[11px] font-medium">
                  {initials(vm.counterpart.name) || "?"}
                </AvatarFallback>
              </Avatar>
              {/* The kind is a fact about the booking, so it reads in the
                eyebrow rather than as a second chip beside the status. */}
              <p className="min-w-0">
                with{" "}
                <span className="font-medium text-foreground">
                  {vm.counterpart.name}
                </span>
                {headerFacts.map((fact) => ` · ${fact}`).join("")}
              </p>
            </div>
          )}

          {vm.nextAt && (
            <div className="mt-5 flex flex-wrap items-center gap-4 rounded-xl border border-border/80 bg-muted/40 p-4">
              <div
                aria-hidden
                className="flex w-14 shrink-0 flex-col items-center rounded-lg border border-border bg-background py-1.5 leading-none"
              >
                <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {format(vm.nextAt, "EEE")}
                </span>
                <span className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                  {format(vm.nextAt, "d")}
                </span>
                <span className="mt-1 text-[10px] uppercase text-muted-foreground">
                  {format(vm.nextAt, "MMM")}
                </span>
              </div>
              {/* A base width: on a phone the countdown and Join wrap below, not beside it. */}
              <div className="min-w-0 flex-1 basis-44">
                <p className="text-xs font-medium text-muted-foreground">
                  {heroCaption}
                </p>
                <p className="mt-0.5 text-base font-semibold text-foreground tabular-nums">
                  {nextHours?.from ?? clockTime(vm.nextAt, clockZone)}
                  {nextHours && (
                    <span className="font-normal text-muted-foreground">
                      {" – "}
                      {nextHours.to}
                    </span>
                  )}
                </p>
                <p className="mt-0.5 inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <CalendarClock aria-hidden className="h-3.5 w-3.5" />
                  {format(vm.nextAt, "EEEE, d MMMM yyyy")}
                </p>
                {theirTime && (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {theirTime}
                  </p>
                )}
              </div>
              {vm.bucket !== "past" && vm.bucket !== "cancelled" && (
                <CountdownBadge
                  targetDate={vm.nextAt}
                  sessionEndDate={anchorSession?.endsAt ?? undefined}
                  meetingEnded={
                    anchorSession
                      ? isDeliberateEnd({
                          endedAt: anchorSession.meetingEndedAt,
                          endedReason: anchorSession.meetingEndedReason,
                        })
                      : false
                  }
                />
              )}
              {canJoinNow ? (
                <RowPrimaryAction action={action} size="default" />
              ) : joinNotYet && joinOpensAt ? (
                <div className="flex flex-col items-end gap-1">
                  <Button
                    size="default"
                    disabled
                    aria-describedby="join-opens-at"
                  >
                    <Video className="mr-1.5 h-4 w-4" />
                    Join
                  </Button>
                  <span
                    id="join-opens-at"
                    className="text-[11px] text-muted-foreground"
                  >
                    Opens at {clockTime(joinOpensAt, clockZone)}
                  </span>
                </div>
              ) : null}
            </div>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-2">
            {/* The needs-you callout owns Pay/Join/Approve; this row keeps
                only what it does not (e.g. Set times). */}
            {action.kind !== "view" &&
              action.kind !== "join" &&
              nextAction.kind === "NONE" && (
                <RowPrimaryAction action={action} size="default" />
              )}
            {/* With the Sessions card folded away, the one session's rating
                takes the primary slot, under the session row's gates. */}
            {soleSession &&
              soleSessionOver &&
              !sessionFeedback.isError &&
              nextAction.kind !== "RATE" && (
                <SoleSessionRating
                  appointmentId={appointmentId}
                  session={soleSession}
                  role={role}
                  feedback={sessionFeedback}
                />
              )}
            {chatItems.map((item) => (
              <Button
                key={item.key}
                variant="outline"
                size="sm"
                disabled={item.disabled}
                onClick={clickOf(item)}
              >
                <MessageSquare className="mr-1.5 h-4 w-4" />
                {item.label}
              </Button>
            ))}
            {soleSession && scheduleItems.map(renderActionButton)}
            {/* With the Sessions card folded away, the one session's report sits in the header. */}
            {soleSession &&
              reportRowAction(soleSession).map((report) => (
                <Button key={report.key} variant="outline" size="sm" asChild>
                  <Link href={report.href ?? "#"}>{report.label}</Link>
                </Button>
              ))}
            {renderExtraActions?.(vm, { openChat: setChatTarget })}
          </div>

          {soleSession && soleSessionOver && sessionFeedback.isError && (
            <div className="mt-3">
              <RatingsUnavailable onRetry={() => sessionFeedback.retry()} />
            </div>
          )}
        </header>

        <div
          className={cn(
            "grid w-full grid-cols-1 gap-4",
            compactLayout
              ? "md:grid-cols-2 md:items-start"
              : "lg:grid-cols-[minmax(0,1fr)_minmax(280px,340px)] lg:items-start",
          )}
        >
          <div
            className={cn(
              "flex min-w-0 flex-col gap-4 empty:hidden",
              compactLayout && "md:col-span-2",
            )}
          >
            {renderNotices?.(vm)}
            {classRow?.status === "COMPLETED" && (
              <ClassEndedEarly
                held={heldNumbers}
                sold={classRow.classPlan.totalSessions}
                paid={role === "learner" && !!paidRow}
              />
            )}
            {openProposal && (
              <RescheduleProposalCard
                proposal={openProposal}
                role={role}
                answers={moveAnswers}
                control={moveControl}
                readOnly={adapter.readOnly}
              />
            )}
            {/* The review route decides whether this learner may review this session. */}
            {role === "learner" && (
              <SessionReviewCard
                appointmentId={appointmentId}
                expertName={vm.counterpart.name}
              />
            )}
            {sessionsCard}
            {(detail.appointment.classId ?? detail.appointment.mentorship) && (
              <ExtraSessions
                appointmentId={appointmentId}
                classId={detail.appointment.classId}
                expertProfileId={vm.expertProfileId}
                role={role}
                canManage={managesExtras}
                joinWindowMs={joinWindowMs}
                recordingsHref={(id) =>
                  resourceHrefs.recordings.replace(appointmentId, id)
                }
              />
            )}
            {classRow?.status === "SCHEDULED" &&
              role === "expert" &&
              managesExtras &&
              heldNumbers > 0 &&
              heldNumbers < classRow.classPlan.totalSessions && (
                <EndClassEarly
                  appointmentId={appointmentId}
                  expertProfileId={vm.expertProfileId}
                />
              )}
            {participantsCard}
          </div>

          {compactLayout ? (
            <>
              <div className="flex min-w-0 flex-col gap-4">
                {detailsCard}
                {timelineCard}
              </div>
              <div className="flex min-w-0 flex-col gap-4">
                {resourcesCard}
                {helpCard}
                {paymentCard}
              </div>
            </>
          ) : (
            <aside className="flex min-w-0 flex-col gap-4">
              {detailsCard}
              {resourcesCard}
              {helpCard}
              {paymentCard}
              {timelineCard}
            </aside>
          )}
        </div>

        {manageCard}
      </div>

      {stickyCta && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-background/95 px-4 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] pt-3 backdrop-blur md:hidden [&>*]:w-full">
          {stickyCta}
        </div>
      )}

      {/* Mounted HERE, not by each caller: this component renders the
          actions whose clicks open these dialogs. */}
      {adapter.renderDialogs()}
      {moveControl.dialog}
      {classActions.dialog}
      {moveActions.dialog}
      {returnActions.dialog}
      {dropActions.dialog}
      <LazyAppointmentChatSheet target={chatTarget} onClose={closeChat} />
    </DashboardErrorBoundary>
  );
}

/** The class exit right: a full refund of the remaining sessions, bound to the quote the dialog showed. */
function exitClassSeries(args: {
  classId: string;
  userId: string;
  appointmentId: string;
  quote: ShownCancelQuote | undefined;
  queryClient: QueryClient;
}): Promise<SeatLeaveOutcome> {
  return sendSeatLeave({
    kind: "class",
    eventId: args.classId,
    userId: args.userId,
    appointmentId: args.appointmentId,
    exit: true,
    quote: args.quote,
    queryClient: args.queryClient,
    toast,
    leftTitle: "You left the series",
  });
}
