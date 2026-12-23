"use client";

import { useEffect, useMemo, useState } from "react";
import { useZonedFormat } from "@/lib/time/zoned-format";
import { Video, Loader2, ChevronDown, CreditCard } from "lucide-react";
import { cn } from "@/utils/tailwind";
import {
  CONSULTEE_JOIN_WINDOW_MS,
  DEFAULT_MEETING_DURATION_MS,
  getOccurrenceVMJoinState,
  isDeadOccurrence,
  isOccurrenceOver,
  meetingClosedAt,
} from "@/lib/appointments/occurrences";
import { useNowTick } from "@/hooks/use-now-tick";
import type { OccurrenceVM } from "@/lib/appointments/view-model";
import { bookingStatus } from "@/lib/appointments/booking-status";
import { voidedSessionLabel } from "@/lib/labels/session-labels";
import { CountdownBadge } from "./CountdownBadge";
import { HeldSlotBadge } from "./HeldSlotBadge";
import { timeRange } from "@/lib/time/time-range";
import { useZoneClock } from "@/lib/time/use-zone-clock";

/**
 * Per-session timeline for multi-session (and one-off) appointments.
 * Generalized from the consultee card timeline to consume OccurrenceVM[].
 *
 * One OccurrenceVM is one row. It used to re-group by owning appointment,
 * because the mappers emitted a VM per 30-minute slot row — but that rule was
 * wrong in the other direction: two separate sittings booked under a single
 * appointment fused into one row spanning both. The mappers now group into
 * contiguous runs (#1061, `occurrencesOfAppointment`), which is the same rule the
 * room key and the join gate use, so re-grouping here would only undo it.
 */

type SessionStatus =
  | "completed"
  | "cutShort"
  | "noShow"
  | "outage"
  | "hostAbsent"
  | "missed"
  | "inconclusive"
  | "waitingDecision"
  | "noRecord"
  | "upcoming"
  | "joinable";

const VOIDED_ROWS: ReadonlySet<SessionStatus> = new Set([
  "outage",
  "hostAbsent",
  "missed",
]);

/** Statuses that mean the session did not take place. */
const DEAD_SESSION = new Set(["CANCELLED", "RESCHEDULED"]);

interface SessionTimelineProps {
  occurrences: OccurrenceVM[];
  isJoining?: boolean;
  /** Absent ⇒ read-only timeline (no JOIN buttons). */
  onJoinSession?: (session: OccurrenceVM) => void;
  joinWindowMs?: number;
  /** Rows rendered when collapsed (default 1 focus row). */
  className?: string;
  /**
   * When false, collapse to a single focus row with an expander.
   * Defaults to true so multi-session plans show the full list.
   */
  defaultExpanded?: boolean;
  /**
   * Rendered at the end of a past session's row. #705 uses it for the per-call
   * rating, so the question sits on the session being rated instead of in a
   * separate card that could only describe the whole booking.
   */
  renderSessionExtra?: (session: OccurrenceVM) => React.ReactNode;
  /**
   * #1428 — opt-in: render tentative (held-pending-payment) sessions instead
   * of silently dropping them. Off by default so AppointmentSheet and
   * RequestSchedulingTab, which never learned a hold deadline, keep
   * their existing tentative-is-invisible behaviour.
   */
  showHeld?: boolean;
  /** Payment.expiresAt for the hold backing the tentative session(s). */
  holdDeadline?: Date | null;
  /** Absent ⇒ held rows show "awaiting payment" with no action (consultant view). */
  onCompletePayment?: () => void;
  /**
   * #1675 — schedule words for a held row ("Held · 4d", "Held · link sent").
   * When given, the row carries this label and nothing else: the money verb
   * lives in the page's needs-you slot, never on a session row.
   */
  heldRowLabel?: (session: OccurrenceVM) => string;
}

interface SessionGroup {
  key: string;
  slots: OccurrenceVM[];
  startTime: Date;
  endTime: Date;
}

/**
 * #1270 — the joinable branch used to be a bare clock comparison against
 * `startsAt`/`endsAt`, which never consulted `meetingEndedAt`. A call the host
 * had already closed therefore kept offering JOIN for the rest of the booked
 * hour, dropping whoever clicked it into a fresh empty room. Routing through
 * the shared predicate makes an ended run non-joinable here too.
 */
/** A session parked for ops takes no rating until ops decide; every other session follows the reviews rule (`heldOccurrence`). */
export function sessionTakesRating(
  slot: Pick<OccurrenceVM, "parked">,
): boolean {
  return !slot.parked;
}

export function slotStatus(
  slot: OccurrenceVM,
  joinWindowMs: number = CONSULTEE_JOIN_WINDOW_MS,
  now?: Date,
): SessionStatus {
  const state = getOccurrenceVMJoinState(slot, { joinWindowMs, now });
  if (state === "joinable") return "joinable";
  if (state === "countdown") return "upcoming";

  // Parked for ops, read from the database predicate the reader stamped.
  if (slot.parked) return "waitingDecision";
  // A voided session says what voided it; it is never the viewer's no-show.
  if (slot.completionStatus === "VOIDED") {
    if (slot.outcome === "PLATFORM_OUTAGE") return "outage";
    if (slot.outcome === "HOST_ABSENT") return "hostAbsent";
    return slot.outcome === "CUT_SHORT" ? "cutShort" : "missed";
  }
  if (slot.outcome === "DELIVERED") return "completed";
  if (slot.outcome === "CUT_SHORT") return "cutShort";
  if (
    slot.outcome === "CONSULTANT_NO_SHOW" ||
    slot.outcome === "CONSULTEE_NO_SHOW" ||
    slot.outcome === "BOTH_NO_SHOW"
  ) {
    return "noShow";
  }
  if (slot.outcome === "INCONCLUSIVE") return "inconclusive";

  if (slot.completionStatus === "COMPLETED") return "completed";
  if (slot.completionStatus === "UNVERIFIED") return "inconclusive";

  // The host closing the call early is what separates a session we have a
  // record of from one that simply ran past its slot with nobody in it. A
  // timeout or a pre-start end is neither (#1607).
  if (meetingClosedAt(slot)) return "completed";
  // `disabled` on a session whose time has not arrived is a dead row
  // (cancelled, or released for reschedule) — "no record" would be a lie
  // about the future, so it keeps reading as upcoming.
  return isOccurrenceOver(slot, now) ? "noRecord" : "upcoming";
}

function sessionStatusOf(
  group: SessionGroup,
  joinWindowMs: number,
  now?: Date,
): SessionStatus {
  const statuses = group.slots.map((s) => slotStatus(s, joinWindowMs, now));
  if (statuses.includes("joinable")) return "joinable";
  if (statuses.includes("upcoming")) return "upcoming";
  if (statuses.every((s) => s === "completed")) return "completed";
  return statuses.at(-1) ?? "noRecord";
}

function toSessionGroups(sessions: OccurrenceVM[]): SessionGroup[] {
  return [...sessions]
    .map((session) => ({
      // The occurrence id — the same id the video room is keyed to, so a row
      // and its meeting name each other (#1554).
      key: session.occurrenceId,
      slots: [session],
      startTime: session.startsAt,
      endTime:
        session.endsAt ??
        new Date(session.startsAt.getTime() + DEFAULT_MEETING_DURATION_MS),
    }))
    .sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
}

const statusIcon: Record<SessionStatus, string> = {
  completed: "✅",
  cutShort: "⚠️",
  noShow: "⚠️",
  outage: "⚠️",
  hostAbsent: "⚠️",
  missed: "⚠️",
  inconclusive: "⏳",
  waitingDecision: "⏳",
  noRecord: "⚠️",
  joinable: "◉",
  upcoming: "○",
};

/**
 * The `joinable` entry is reachable ONLY when the row is inside its window and
 * the caller supplied no join handler — a joinable row that can be joined
 * renders the button instead. It used to read "JOIN" in unmuted text, so a row
 * the adapter had deliberately refused looked like a live button and did
 * nothing when clicked (#1270). It now names a state, not an action.
 */
const statusLabel: Record<SessionStatus, string> = {
  completed: "COMPLETED",
  cutShort: "CUT SHORT",
  noShow: "NO-SHOW",
  outage: voidedSessionLabel("PLATFORM_OUTAGE"),
  hostAbsent: voidedSessionLabel("HOST_ABSENT"),
  missed: voidedSessionLabel(null),
  inconclusive: "VERIFYING",
  waitingDecision: "WAITING ON A DECISION",
  noRecord: "NO RECORD",
  joinable: "IN PROGRESS",
  upcoming: "upcoming",
};

/**
 * Why a row that looks actionable is not. Only the states that can confuse
 * someone carry a reason; everything else is self-evident from its label.
 */
const INERT_STATUS_TITLES: Partial<Record<SessionStatus, string>> = {
  cutShort: "This session ended earlier than the scheduled duration.",
  noShow: "One or more participants did not attend this session.",
  outage: "Lost to a platform problem on our side.",
  hostAbsent: "The expert did not join this session.",
  missed: "This session does not count.",
  inconclusive: "Session attendance is being verified.",
  waitingDecision: "Our team is checking what happened in this session.",
  noRecord:
    "No meeting record found for this session. It may have been missed or held outside the platform.",
  joinable:
    "This session's time has arrived, but it cannot be joined from here.",
};

export function SessionTimeline({
  occurrences,
  isJoining = false,
  onJoinSession,
  joinWindowMs = CONSULTEE_JOIN_WINDOW_MS,
  className,
  defaultExpanded = true,
  renderSessionExtra,
  showHeld = false,
  holdDeadline = null,
  onCompletePayment,
  heldRowLabel,
}: SessionTimelineProps) {
  const format = useZonedFormat();
  const { zone } = useZoneClock();
  const now = useNowTick();
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [defaultExpanded]);

  const nonTentative = useMemo(
    () => occurrences.filter((s) => !s.isTentative && !isDeadOccurrence(s)),
    [occurrences],
  );
  // #1428 — tentative sessions used to be dropped outright here, so a
  // consultee holding reserved slots with a live payment deadline saw
  // nothing at all. Kept as its own list (never mixed into `groups`) so the
  // held row's countdown/CTA styling doesn't leak into the confirmed rules.
  const tentative = useMemo(
    () =>
      showHeld
        ? occurrences.filter((s) => s.isTentative && !isDeadOccurrence(s))
        : [],
    [occurrences, showHeld],
  );
  const groups = useMemo(() => toSessionGroups(nonTentative), [nonTentative]);
  const heldGroups = useMemo(() => toSessionGroups(tentative), [tentative]);
  const showExpand = groups.length > 1;

  const groupStatuses = useMemo(
    () =>
      new Map(
        groups.map(
          (g) => [g.key, sessionStatusOf(g, joinWindowMs, now)] as const,
        ),
      ),
    [groups, joinWindowMs, now],
  );

  // First strictly-upcoming session gets the relative countdown badge;
  // joinable rows already carry the JOIN button.
  const nextUpcomingKey = useMemo(() => {
    for (const g of groups) {
      if (groupStatuses.get(g.key) === "upcoming") return g.key;
    }
    return null;
  }, [groups, groupStatuses]);

  // Collapsed = ONE focus row: live/joinable, else next upcoming, else the
  // most recent past session — full timeline behind the expander.
  const focusGroup = useMemo(() => {
    let upcoming: SessionGroup | undefined;
    for (const g of groups) {
      const status = groupStatuses.get(g.key);
      if (status === "joinable") return g;
      if (status === "upcoming" && !upcoming) upcoming = g;
    }
    return upcoming ?? groups.at(-1);
  }, [groups, groupStatuses]);

  if (groups.length === 0 && heldGroups.length === 0) return null;

  const visibleGroups =
    showExpand && !expanded && focusGroup ? [focusGroup] : groups;

  const focusStatus = focusGroup
    ? groupStatuses.get(focusGroup.key)
    : undefined;
  const collapsedCaption =
    focusStatus === "joinable"
      ? "Live now"
      : focusStatus === "upcoming"
        ? "Next session"
        : "Last session";

  return (
    <div className={cn("space-y-1", className)}>
      {heldGroups.map((group) => (
        <div
          key={group.key}
          className={cn(
            "flex items-center gap-2 px-2 py-1.5 rounded-md text-xs transition-colors",
            "bg-amber-50 border border-amber-200 dark:bg-amber-900/20 dark:border-amber-900/40",
          )}
          // The row is not itself a control: the "Complete payment" button
          // below is the single activation target, so screen readers get one
          // affordance instead of a role="button" wrapper around a <button>.
        >
          <span className="text-sm shrink-0 w-5 text-center" aria-label="held">
            ⏳
          </span>

          <div className="flex-1 min-w-0">
            <span className="font-medium text-foreground">
              {format(group.startTime, "MMM d")}
            </span>
            <span className="text-muted-foreground ml-2">
              {timeRange(group.startTime, group.endTime, zone)}
            </span>
          </div>

          <div className="flex shrink-0 flex-col items-end gap-0.5">
            {heldRowLabel ? (
              <span className="text-[10px] font-medium uppercase text-amber-700 dark:text-amber-400">
                {heldRowLabel(group.slots[0])}
              </span>
            ) : (
              <HeldSlotBadge deadline={holdDeadline} />
            )}
            {heldRowLabel ? null : onCompletePayment ? (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onCompletePayment();
                }}
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-amber-700 text-white text-[10px] font-semibold hover:bg-amber-800 dark:bg-amber-700 dark:hover:bg-amber-600"
              >
                <CreditCard className="h-3 w-3" />
                Complete payment
              </button>
            ) : (
              <span className="text-[10px] font-medium uppercase text-muted-foreground">
                {
                  bookingStatus(
                    { kind: "TRIAL", status: "AWAITING_PAYMENT" },
                    "LEARNER",
                  ).label
                }
              </span>
            )}
          </div>
        </div>
      ))}

      {showExpand && !expanded && (
        <p className="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          {collapsedCaption}
        </p>
      )}

      {visibleGroups.map((group) => {
        const status = groupStatuses.get(group.key)!;
        const joinable =
          status === "joinable" && onJoinSession
            ? group.slots.find(
                (s) => slotStatus(s, joinWindowMs, now) === "joinable",
              )
            : undefined;
        const isRejoinAfterStart =
          joinable !== undefined &&
          now.getTime() > new Date(joinable.startsAt).getTime();

        return (
          <div
            key={group.key}
            className={cn(
              "flex items-center gap-2 px-2 py-1.5 rounded-md text-xs transition-colors",
              joinable
                ? "bg-green-50 border border-green-200 cursor-pointer hover:bg-green-100 dark:bg-green-900/20 dark:border-green-900/40 dark:hover:bg-green-900/30"
                : "bg-muted",
              status === "completed" && "opacity-70",
              (status === "noRecord" ||
                status === "cutShort" ||
                status === "noShow" ||
                VOIDED_ROWS.has(status) ||
                status === "inconclusive" ||
                status === "waitingDecision") &&
                "opacity-80",
            )}
            onClick={joinable ? () => onJoinSession?.(joinable) : undefined}
            role={joinable ? "button" : undefined}
            tabIndex={joinable ? 0 : undefined}
            onKeyDown={
              joinable
                ? (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onJoinSession?.(joinable);
                    }
                  }
                : undefined
            }
          >
            <span
              className="text-sm shrink-0 w-5 text-center"
              aria-label={status}
            >
              {statusIcon[status]}
            </span>

            <div className="flex-1 min-w-0">
              <span className="font-medium text-foreground">
                {format(group.startTime, "MMM d")}
              </span>
              <span className="text-muted-foreground ml-2">
                {timeRange(group.startTime, group.endTime, zone)}
              </span>
            </div>

            {/* Nothing to rate on a call that never happened, or on one still
                running. Gate on the STATUS, not on `joinable` — that is only
                set when `onJoinSession` was also supplied, so a read-only
                timeline (AppointmentDetailClient whenever its action is not
                "join") left it undefined while the call was live and offered
                stars mid-session. The route accepts such a rating, because
                attendance is recorded the moment the user joins. */}
            {renderSessionExtra &&
            status !== "upcoming" &&
            status !== "joinable" &&
            !DEAD_SESSION.has(group.slots.at(-1)?.completionStatus ?? "")
              ? renderSessionExtra(group.slots.at(-1)!)
              : null}

            {joinable ? (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onJoinSession?.(joinable);
                }}
                disabled={isJoining}
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-green-700 text-white text-[10px] font-semibold hover:bg-green-800 disabled:opacity-50 dark:bg-green-700 dark:hover:bg-green-600"
              >
                {isJoining ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Video className="h-3 w-3" />
                )}
                {isRejoinAfterStart ? "Rejoin" : "JOIN"}
              </button>
            ) : group.key === nextUpcomingKey && status === "upcoming" ? (
              <CountdownBadge
                targetDate={group.startTime}
                sessionEndDate={group.endTime}
              />
            ) : (
              <span
                className={cn(
                  "text-[10px] font-medium uppercase text-muted-foreground",
                  (status === "noRecord" ||
                    status === "cutShort" ||
                    status === "noShow" ||
                    VOIDED_ROWS.has(status)) &&
                    "text-amber-700 dark:text-amber-400",
                  status === "inconclusive" && "text-sky-600 dark:text-sky-400",
                  status === "waitingDecision" &&
                    "text-amber-600 dark:text-amber-400",
                )}
                title={INERT_STATUS_TITLES[status]}
              >
                {statusLabel[status]}
              </span>
            )}
          </div>
        );
      })}

      {showExpand && (
        <button
          onClick={() => setExpanded(!expanded)}
          className="flex items-center gap-1 w-full justify-center py-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ChevronDown
            className={cn(
              "h-3 w-3 transition-transform",
              expanded && "rotate-180",
            )}
          />
          {expanded
            ? "Show less"
            : `Show all ${groups.length} ${groups.length === 1 ? "session" : "sessions"}`}
        </button>
      )}
    </div>
  );
}
