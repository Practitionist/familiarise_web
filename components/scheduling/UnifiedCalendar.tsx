"use client";

import { isBeyondBookingHorizon, leadLabel } from "@/lib/booking/lead-time";
import type { GridLead } from "@/lib/scheduling/allocationService";
import { captureClientException } from "@/lib/observability/client-capture";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { TWENTY_FOUR_HOURS_IN_MS } from "@/utils/scheduling-engine/slotTimeUtils";
import { isRecurringEventType } from "@/utils/scheduling-engine/types";
import {
  addDays,
  startOfWeek,
  endOfWeek,
  addWeeks,
  subWeeks,
  addMonths,
  subMonths,
  isSameMonth,
  getDay,
  getDaysInMonth,
  type Day,
} from "date-fns";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import {
  ChevronLeft,
  ChevronRight,
  Calendar,
  Users,
  Zap,
  RotateCcw,
  CalendarCheck,
  AlertTriangle,
  ExternalLink,
} from "lucide-react";
import {
  useState,
  useEffect,
  useId,
  useMemo,
  useCallback,
  useRef,
} from "react";
import {
  CalendarInterval,
  calculateRequiredSlots,
  calculateCallProgress,
  countSundayWeeksInclusive,
  atomsOfConflictedSessions,
  splitIntoSessions,
} from "@/lib/scheduling/calendarUtils";
import { CalendarGridSkeleton } from "@/components/scheduling/CalendarSkeletons";
import { useCalendarData } from "@/hooks/scheduling/useCalendarData";
import {
  lastInstantBefore,
  mentorshipCycleHeading,
  mentorshipEntitlement,
  type MentorshipEntitlement,
} from "@/lib/booking/entitlement";
import {
  earliestSelectedSlot,
  useEventSlotAllocation,
} from "@/hooks/scheduling/useScheduling";
import type { AllocationResponse } from "@/lib/scheduling/allocationService";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";
import {
  outsideSchedulingWindow,
  pastSlotBlocked,
  pastSessionBlocked,
  sessionTooSoon,
  sessionBeingRescheduled,
  otherSessionOfBooking,
  outsidePublishedHours,
  savedPicksDropped,
  savedClassSession,
  selectionDropped,
  slotUnavailable,
  noRoomForSession,
} from "@/lib/scheduling/allocationMessages";
import { useToast } from "@/hooks/use-toast";
import { classProgress, classRunDays } from "@/lib/appointments/class-progress";
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { atomsOfRows, keptByReplan } from "@/lib/booking/kept-by-replan";
import {
  FIT_COUNT_TEXT_CLASS,
  PROPOSED_OUTLINE_CLASS,
  isFreeStatusKey,
  isOccupiedStatusKey,
  paintKeyFor,
  slotAudienceFor,
  SLOT_STATUS_TOKENS,
  type SlotStatusKey,
} from "@/lib/scheduling/interval-status-tokens";
import {
  cellLimitReached,
  quotaDayKey,
  quotaFooterText,
} from "@/lib/scheduling/grid-quota";
import { MINIMUM_BOOKING_LEAD_TIME_MS } from "@/lib/payments/constants";
import {
  FOCUS_LEAD_ROWS,
  focusGridPosition,
  focusScrollRow,
  focusTargetMinute,
  gridTimeZone,
  rowIndexForMinute,
  type TimePickerFocus,
} from "@/lib/scheduling/time-picker-focus";
import { cn } from "@/utils/tailwind";
import {
  buildGridBlocks,
  buildProposedPieces,
} from "@/lib/scheduling/grid-blocks";
import {
  proposedByAtom,
  proposedOutsideHoursNote,
} from "@/lib/scheduling/proposed-times";
import { sessionSlotsOf } from "@/lib/scheduling/session-atoms";
import { ProposedOutsideHours } from "@/components/scheduling/ProposedOutsideHours";
import {
  pickDraftKey,
  readPickDraft,
  recheckPickDraft,
  writePickDraft,
} from "@/lib/scheduling/pick-draft";
import {
  atomIsClosedStart,
  atomIsPlaceable,
  atomIsPlaceableAfterStart,
  buildWeekCells,
  describeAtom,
  stateLabelOf,
  expandToSession,
  ownSessionsNeedingAttention,
  fitLabel,
  sessionsThatFit,
  sessionsThatFitByDay,
  weekDayFits,
  selectionConflicts,
  ownHoldStarts,
  stayingSessionStarts,
  type AtomContext,
  type JustTakenReason,
  type CellView,
} from "@/lib/scheduling/week-grid-model";
import {
  gridTracks,
  hiddenRowStretch,
  type HiddenPosition,
} from "@/lib/scheduling/week-grid-rows";
import {
  formatClockTime,
  formatDateLabel,
  formatDateTimeLabel,
  formatDateRangeLabel,
  formatDayLabel,
  formatMonthLabel,
} from "@/lib/time/display";
import {
  ATOM_MS,
  atomOf,
  calendarDateKey,
  calendarDayOf,
  canSwitchToDeviceZone,
  dayRangeBounds,
  footerZoneLine,
  isOnCalendarDay,
  resolveGridZone,
  weekRowModel,
} from "@/lib/time/grid-zone";
import { ZoneSwitch } from "@/components/scheduling/ZoneSwitch";
import { SlotKeyButton } from "@/components/scheduling/SlotKeyButton";
import {
  SchedulingContextBar,
  type ContextChip,
} from "@/components/scheduling/SchedulingContextBar";
import { PartialOfferDialog } from "./PartialOfferDialog";
import {
  SessionTray,
  type TrayAttention,
  type TrayMeter,
  type TrayPick,
} from "@/components/scheduling/SessionTray";
import { maxSessionsPerDayFor } from "@/utils/scheduling-engine/sessionCaps";
import {
  busyTooltip,
  WeekGrid,
  type CellTooltip,
  type GhostPiece,
  type GridFocus,
} from "@/components/scheduling/WeekGrid";
import { timeRange, timeRangeParts } from "@/lib/time/time-range";
import { type DisplayZone } from "@/lib/time/use-display-zone";

function getSlotsPerCall(sessionDurationInHours?: number): number {
  return Math.ceil((sessionDurationInHours || 1) / 0.5);
}

/** Minutes as a phrase a person would use — never a count of half-hours. */
function formatDurationLabel(minutes: number): string {
  if (minutes % 60 !== 0) return `${minutes} min`;
  const hours = minutes / 60;
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

const WEEKDAY_HEADERS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function sessionsPhrase(count: number): string {
  return `${count} session${count === 1 ? "" : "s"}`;
}

function eventTypeLabel(eventType: UnifiedCalendarProps["eventType"]): string {
  switch (eventType) {
    case "consultation":
      return "Consultation";
    case "mentorship":
      return "Mentorship";
    case "webinar":
      return "Webinar";
    case "class":
      return "Class";
  }
}

/** The calendar days of the visible week that sit inside the booking's dates, read in `zone`. */
function inPeriodDays(
  days: readonly Date[],
  zone: string,
  allowedStart?: Date,
  allowedEnd?: Date,
): boolean[] {
  if (!allowedStart && !allowedEnd) return days.map(() => false);
  const startKey = allowedStart
    ? calendarDateKey(calendarDayOf(allowedStart, zone))
    : null;
  const endKey = allowedEnd
    ? calendarDateKey(calendarDayOf(lastInstantBefore(allowedEnd), zone))
    : null;
  return days.map((day) => {
    const key = calendarDateKey(day);
    return (!startKey || key >= startKey) && (!endKey || key <= endKey);
  });
}

/** Footer text for a mentorship; the legacy progress line when no window. */
function mentorshipFooterText(
  params: Readonly<{
    selectedSlots: CalendarInterval[];
    allowedStart?: Date;
    allowedEnd?: Date;
    sessionsPerWeek?: number;
    sessionDurationInHours?: number;
    totalSessions?: number;
    pastEventSlotCount: number;
    maxSlots: number;
    schedulingTimezone?: string;
    entitlement: MentorshipEntitlement | null;
    zone: string;
  }>,
): string {
  const slotsPerCall = getSlotsPerCall(params.sessionDurationInHours);
  if (params.entitlement) {
    return cycleFooterText(
      params.entitlement,
      Math.floor(params.selectedSlots.length / slotsPerCall),
      params.zone,
    );
  }
  const computed = computeMentorshipFooter({
    selectedSlots: params.selectedSlots,
    allowedStart: params.allowedStart,
    allowedEnd: params.allowedEnd,
    sessionsPerWeek: params.sessionsPerWeek,
    sessionDurationInHours: params.sessionDurationInHours,
    totalSessions: params.totalSessions,
    pastCompletedSessions: Math.floor(params.pastEventSlotCount / slotsPerCall),
  });
  if (computed) return computed;
  return calculateCallProgress(
    params.selectedSlots,
    params.sessionDurationInHours,
    params.maxSlots,
    params.schedulingTimezone,
  );
}

/** Footer text for a class: sessions scheduled against the plan's total. */
function classFooterText(
  params: Readonly<{
    selectedSlots: CalendarInterval[];
    sessionDurationInHours?: number;
    totalSessions?: number;
    /** Sessions a new plan keeps: the given ones, and those starting within 24 hours. */
    doneSessions: number;
    imminentSessions: number;
    /** Sessions the class keeps while the grid adds the missing ones. */
    scheduledSessions: number;
  }>,
): string {
  return computeClassFooter({
    selectedSlots: params.selectedSlots,
    sessionDurationInHours: params.sessionDurationInHours,
    totalSessions: params.totalSessions,
    pastCompletedSessions: params.doneSessions,
    imminentSessions: params.imminentSessions,
    scheduledSessions: params.scheduledSessions,
  });
}

/**
 * A mentorship's week grid starts on the day its cycle starts, so the seven
 * columns are the cycle; everything else starts on Sunday.
 */
export function weekStartFor(subject: {
  eventType: UnifiedCalendarProps["eventType"];
  cycleStart?: Date | null;
  /** The zone the grid is drawn in; the cycle's start day is read there. */
  zone: string;
}): Day {
  return subject.eventType === "mentorship" && subject.cycleStart
    ? (getDay(calendarDayOf(subject.cycleStart, subject.zone)) as Day)
    : 0;
}

/** What the context row calls the booking's dates, per subject. */
function bookingDatesLabel(
  eventType: UnifiedCalendarProps["eventType"],
): string {
  if (eventType === "mentorship") return "Plan week";
  if (eventType === "consultation") return "Requested window";
  return "Scheduling period";
}

/** Formats the allowed [start, end] range in the grid's zone. */
function formatAllowedRange(
  zone: string,
  allowedStart?: Date,
  allowedEnd?: Date,
): string {
  const at = (date?: Date) =>
    date
      ? `${formatDateLabel(date, { zone })} at ${formatClockTime(date, { zone })}`
      : "-";
  // The end is exclusive: a midnight end means "through the day before".
  const until = (date?: Date) => {
    if (!date) return "-";
    const { hour, minute } = ScheduleCalculationService.wallClock(date, zone);
    return hour === 0 && minute === 0
      ? `end of ${formatDateLabel(lastInstantBefore(date), { zone })}`
      : at(date);
  };
  return `${at(allowedStart)} – ${until(allowedEnd)}`;
}

/** "5 of 6 placed", with the picks that are not saved yet named apart. */
function placedValue(placed: number, total: number, picked: number): string {
  const base = `${placed} of ${total} placed`;
  return picked > 0 ? `${base} · ${picked} not saved yet` : base;
}

/**
 * The mentorship footer reads the one entitlement counter: the week's
 * heading while nothing is selected, then the picks against the open week.
 */
function cycleFooterText(
  entitlement: MentorshipEntitlement,
  selectedSessions: number,
  zone: string,
): string {
  if (selectedSessions === 0) {
    return mentorshipCycleHeading(entitlement, { zone });
  }
  const { cycle, rescheduling, held, total } = entitlement;
  // A released session is placed before anything new.
  const asked = Math.max(rescheduling || cycle.nextBatch, selectedSessions);
  return `${selectedSessions} of ${asked} picked for week ${cycle.ordinal + 1}, not saved yet · ${held} of ${total} placed`;
}

function computeMentorshipFooter(
  params: Readonly<{
    selectedSlots: CalendarInterval[];
    allowedStart?: Date;
    allowedEnd?: Date;
    sessionsPerWeek?: number;
    sessionDurationInHours?: number;
    totalSessions?: number;
    pastCompletedSessions?: number;
  }>,
): string | null {
  const {
    selectedSlots,
    allowedStart,
    allowedEnd,
    sessionsPerWeek,
    sessionDurationInHours,
    totalSessions,
    pastCompletedSessions = 0,
  } = params;

  let maxTotalCalls: number;
  if (totalSessions && totalSessions > 0) {
    maxTotalCalls = totalSessions;
  } else {
    if (!allowedStart || !allowedEnd || !sessionsPerWeek) return null;
    const weeks = countSundayWeeksInclusive(
      allowedStart,
      lastInstantBefore(allowedEnd),
    );
    maxTotalCalls = weeks * sessionsPerWeek;
  }
  const slotsPerCall = getSlotsPerCall(sessionDurationInHours);
  const scheduled = Math.floor(selectedSlots.length / slotsPerCall);
  const totalScheduled = scheduled + pastCompletedSessions;
  const remaining = maxTotalCalls - totalScheduled;
  const durationText = formatDurationLabel((sessionDurationInHours || 1) * 60);

  if (pastCompletedSessions > 0 && scheduled === 0) {
    return `${sessionsPhrase(pastCompletedSessions)} done · pick ${remaining} more (${durationText} each)`;
  }
  if (pastCompletedSessions > 0 && remaining > 0) {
    return `${totalScheduled} of ${maxTotalCalls} (${pastCompletedSessions} done + ${scheduled} new) · ${remaining} to go`;
  }
  if (scheduled === 0) {
    return `Choose times for ${sessionsPhrase(maxTotalCalls)} (${durationText} each)`;
  }
  if (remaining > 0) {
    return `${scheduled} of ${maxTotalCalls} sessions picked · ${remaining} to go`;
  }
  return `All ${sessionsPhrase(maxTotalCalls)} picked`;
}

/** Total completed class sessions across the selection; one across midnight counts once. */
function countCompletedSelectedClasses(
  selectedSlots: CalendarInterval[],
  slotsPerSession: number,
): number {
  const sessionMs = Math.max(1, slotsPerSession) * ATOM_MS;
  return splitIntoSessions(selectedSlots, slotsPerSession).filter(
    (session) => session.end.getTime() - session.start.getTime() === sessionMs,
  ).length;
}

function computeClassFooter(params: {
  selectedSlots: CalendarInterval[];
  sessionDurationInHours?: number;
  totalSessions?: number;
  pastCompletedSessions?: number;
  /** Sessions starting too soon to be planned again; they stay like the given ones. */
  imminentSessions?: number;
  scheduledSessions?: number;
}): string {
  const {
    selectedSlots,
    sessionDurationInHours,
    totalSessions,
    pastCompletedSessions = 0,
    imminentSessions = 0,
    scheduledSessions = 0,
  } = params;
  const slotsPerSession = getSlotsPerCall(sessionDurationInHours);
  const scheduled = countCompletedSelectedClasses(
    selectedSlots,
    slotsPerSession,
  );
  const totalScheduled = scheduled + pastCompletedSessions + imminentSessions;
  const durationText = formatDurationLabel((sessionDurationInHours || 1) * 60);
  const soon =
    imminentSessions > 0
      ? `${imminentSessions} starting within 24 hours`
      : null;

  // The grid adds to a partly scheduled class: count against the whole plan.
  if (scheduledSessions > 0 && typeof totalSessions === "number") {
    const placed = scheduledSessions + scheduled;
    const remaining = totalSessions - placed;
    if (scheduled === 0) {
      return `${scheduledSessions} of ${totalSessions} scheduled · pick ${remaining} more (${durationText} each)`;
    }
    return remaining > 0
      ? `${placed} of ${totalSessions} (${scheduledSessions} scheduled + ${scheduled} new) · ${remaining} to go`
      : `All ${sessionsPhrase(totalSessions)} placed (${scheduledSessions} scheduled + ${scheduled} new)`;
  }

  if (typeof totalSessions === "number" && totalSessions > 0) {
    const remaining = totalSessions - totalScheduled;
    if (pastCompletedSessions > 0 && scheduled === 0) {
      const given = [`${sessionsPhrase(pastCompletedSessions)} done`, soon];
      return `${given.filter(Boolean).join(", ")} · pick ${remaining} more (${durationText} each)`;
    }
    if (remaining > 0 && pastCompletedSessions > 0) {
      const parts = [`${pastCompletedSessions} done`, soon, `${scheduled} new`];
      return `${totalScheduled} of ${totalSessions} (${parts.filter(Boolean).join(" + ")}) · ${remaining} to go`;
    }
    if (remaining > 0) {
      return `${scheduled} picked · ${remaining} to go (${durationText} each)`;
    }
    return `All ${sessionsPhrase(totalSessions)} picked`;
  }
  return `Sessions picked: ${totalScheduled}`;
}

/** What happens to the sessions a partial save leaves without a time. */
function restLaterNote(
  eventType: UnifiedCalendarProps["eventType"],
  missing: number,
): string {
  const rest = `The other ${sessionsPhrase(missing)}`;
  if (eventType === "class") {
    return `${rest} can be added later. The class can't be sold until every session has a time.`;
  }
  return `${rest} ${missing === 1 ? "stays" : "stay"} to be placed later. Your learner is told now how many are booked.`;
}

export interface UnifiedCalendarProps {
  expertId: string;
  eventType: "consultation" | "mentorship" | "webinar" | "class";
  eventId?: string;
  durationInMonths?: number;
  /** Consultations and webinars: the one session's length. */
  durationInHours?: number;
  sessionsPerWeek?: number;
  /** Mentorships and classes: each session's length. */
  sessionDurationInHours?: number;
  /** The learner whose other bookings read busy; allocation rejects those. */
  learnerUserId?: string;
  mode: "view" | "select" | "allocate";
  onSlotsSelected?: (slots: CalendarInterval[]) => void;
  onAllocationComplete?: (result: AllocationResponse) => void;
  /** The request was allocated elsewhere or can no longer be allocated: close. */
  onAllocationConflict?: () => void;
  /** The request's tentative state moved under this tab: reload the subject in place. */
  onRequestRefresh?: () => void;
  /** Fresh PENDING allocations only: reject if confirmed sessions already exist. */
  initialAllocation?: boolean;
  /** Tentative count captured when the page opened (stale-tab guard). */
  expectedTentativeSlotCount?: number;
  onClose?: () => void;
  showAllocationButtons?: boolean;
  /** Chips the host knows and the grid does not (a reschedule's notice rule, the plan's name), shown first. */
  contextChips?: readonly ContextChip[];
  /** The host's zone line, shown at the end of the context row when the host owns the zone switch. */
  zoneSwitch?: DisplayZone;
  /** The status legend: behind the "Key" button while picking, above the grid when read-only. */
  legend?: React.ReactNode;
  /** Plan warnings for the session tray. */
  warnings?: string[];
  /** Occurrences a reschedule would release; the plan-limit overlay counts them free. */
  releasingOccurrenceIds?: readonly string[];
  /** The writer this grid is drawn for; its lead time decides "too soon". */
  lead?: GridLead;
  /** The client's requested times, outlined on the allocate grid. */
  requestedSlots?: { startsAt: Date | string; endsAt?: Date | string | null }[];
  className?: string;
  /** The page scrolls, not the grid: the rows run at full height under a pinned header. */
  pageScroll?: boolean;
  /** Selectable window; cells outside paint "Outside this booking's dates". */
  allowedStart?: Date;
  allowedEnd?: Date;
  /** Authoritative session count from the plan. */
  totalSessions?: number;
  /** The event's scheduling zone: the limit day/week buckets. */
  schedulingTimezone?: string;
  /** Where to be looking on open. In select mode the week follows it when the sessions being moved change. */
  focus?: TimePickerFocus;
  /** A host's surface: the full legend, and every state painted apart. Defaults to the allocate mode. */
  showExpertLegend?: boolean;
  /** The viewer's profile zone; the grid is drawn in it unless they switch. */
  viewerZone?: string | null;
  /** False when the host renders the zone switch itself for the whole page. */
  showZoneSwitch?: boolean;
  /** The states painted in the visible week, for a legend that shows only them. */
  onPaintedKeysChange?: (
    keys: ReadonlySet<SlotStatusKey>,
    counts?: ReadonlyMap<SlotStatusKey, number>,
  ) => void;
  /** True while the booking's own sessions failed to load; the host blocks its submit. */
  onBlockingIssueChange?: (blocked: boolean) => void;
  /**
   * Offers "Place outside my hours" to the expert or staff. The server waives
   * only the host's own published hours, never a co-host's.
   */
  outsideHoursAllowed?: boolean;
  /**
   * Whether the allocate grid holds picks that are not saved, so the host
   * guards leaving, and whether those picks are stored for the browser tab.
   */
  onUnsavedPicksChange?: (unsaved: boolean, kept: boolean) => void;
}

/**
 * A mentorship's limit is THIS cycle: completed + nextBatch (or the
 * reschedule batch), so requiredSlots comes out as batch × slotsPerCall. In
 * select mode totalSessions is the exact number of sessions being moved.
 */
function resolveMaxTotalCalls(
  entitlement: MentorshipEntitlement | null,
  eventType: UnifiedCalendarProps["eventType"],
  totalSessions: number | undefined,
  allowedStart: Date | undefined,
  allowedEnd: Date | undefined,
  sessionsPerWeek: number | undefined,
  mode?: UnifiedCalendarProps["mode"],
): number | undefined {
  if (mode === "select" && totalSessions && totalSessions > 0) {
    return totalSessions;
  }
  if (entitlement) {
    const batch =
      entitlement.rescheduling > 0
        ? entitlement.rescheduling
        : entitlement.cycle.nextBatch;
    return entitlement.completed + batch;
  }
  if (!isRecurringEventType(eventType)) return undefined;
  if (totalSessions && totalSessions > 0) return totalSessions;
  if (allowedStart && allowedEnd && sessionsPerWeek) {
    return (
      countSundayWeeksInclusive(allowedStart, lastInstantBefore(allowedEnd)) *
      (sessionsPerWeek || 1)
    );
  }
  return undefined;
}

function resolvePastConfirmedSlotCount(
  entitlement: MentorshipEntitlement | null,
  eventType: UnifiedCalendarProps["eventType"],
  slotsPerCallForCycle: number,
  pastEventSlotCount: number,
  mode?: UnifiedCalendarProps["mode"],
): number | undefined {
  if (mode === "select") return 0;
  if (entitlement) return entitlement.completed * slotsPerCallForCycle;
  if (isRecurringEventType(eventType)) return pastEventSlotCount;
  return undefined;
}

const EMPTY_STARTS: ReadonlySet<number> = new Set();

/** What is known of a pick that is not inside the published hours. */
type OffHoursPick = "closed" | "unverified";
const NO_OFF_HOURS_PICKS: ReadonlyMap<number, OffHoursPick> = new Map();

/** A start later than a 1:1 may be placed today. */
function startsPastBookingHorizon(startMs: number): boolean {
  return isBeyondBookingHorizon(startMs, Date.now());
}

function startsOf(slots: readonly { startTime: Date }[]): Set<number> {
  return new Set(slots.map((slot) => slot.startTime.getTime()));
}

function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

export function UnifiedCalendar({
  expertId,
  eventType,
  durationInHours,
  sessionDurationInHours,
  eventId,
  durationInMonths,
  sessionsPerWeek,
  learnerUserId,
  mode = "view",
  onSlotsSelected,
  onAllocationComplete,
  onAllocationConflict,
  onRequestRefresh,
  initialAllocation,
  expectedTentativeSlotCount,
  onClose,
  showAllocationButtons = false,
  legend,
  warnings,
  contextChips,
  zoneSwitch,
  releasingOccurrenceIds,
  lead,
  requestedSlots,
  className = "",
  pageScroll = false,
  allowedStart,
  allowedEnd,
  totalSessions,
  schedulingTimezone,
  focus,
  showExpertLegend,
  viewerZone,
  showZoneSwitch = true,
  onPaintedKeysChange,
  onBlockingIssueChange,
  outsideHoursAllowed = false,
  onUnsavedPicksChange,
}: UnifiedCalendarProps) {
  const audience = slotAudienceFor(showExpertLegend, mode);
  const { toast } = useToast();
  const outsideHoursId = useId();
  // Asked for per visit, and only where the surface offers it.
  const [outsideHoursOn, setOutsideHoursOn] = useState(false);
  const placingOutside =
    outsideHoursAllowed && mode === "allocate" && outsideHoursOn;
  // The picked half-hours not known to be inside the published hours, as the
  // loaded cells last showed them; a pick in a week not loaded keeps its entry.
  const [offHoursPicks, setOffHoursPicks] =
    useState<ReadonlyMap<number, OffHoursPick>>(NO_OFF_HOURS_PICKS);
  // Restored picks whose week has not been loaded since, so nothing is known yet.
  const unverifiedPicksRef = useRef<Set<number>>(new Set());
  // The override goes out only while such a pick is selected.
  const overrideNeeded = placingOutside && offHoursPicks.size > 0;
  // Client-only (SafeUnifiedCalendar loads it with ssr false), so the device
  // zone can be read once on mount.
  const [deviceZone] = useState(() => gridTimeZone());
  const [usingDeviceZone, setUsingDeviceZone] = useState(false);
  const canSwitchZone =
    showZoneSwitch && canSwitchToDeviceZone(viewerZone, deviceZone);
  const gridZone = resolveGridZone(
    viewerZone,
    deviceZone,
    canSwitchZone && usingDeviceZone,
  );

  const [currentDate, setCurrentDate] = useState(() => {
    if (!focus) return new Date();
    const { year, month, day } = focusGridPosition(focus.at, gridZone);
    return new Date(year, month - 1, day, 12);
  });
  const [view, setView] = useState<"week" | "month">("week");
  // Never while allocating: a refetch must not move the week under someone reading it.
  const focusMs = mode === "select" ? focus?.at.getTime() : undefined;
  const followedFocusRef = useRef(focusMs);
  useEffect(() => {
    if (focusMs === undefined || followedFocusRef.current === focusMs) return;
    followedFocusRef.current = focusMs;
    setCurrentDate(calendarDayOf(new Date(focusMs), gridZone));
  }, [focusMs, gridZone]);
  // The one wall clock for the grid: past, the now-line, Today.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(tick);
  }, []);
  const nowMs = now.getTime();

  const weekStartsOn = weekStartFor({
    eventType,
    cycleStart: allowedStart,
    zone: gridZone,
  });

  const {
    expertDetails,
    serverCells,
    coHostClosedStarts,
    cellsWindow,
    availableSlots,
    eventSlots,
    eventTentativeSlots,
    eventOccurrences,
    proposals,
    mentorshipMeta,
    quota,
    leadMs,
    loading,
    refreshing,
    error,
    refreshFailed,
    eventSlotsFailed,
    eventSlotsLoaded,
    availabilityFreshness: freshness,
    refetch,
    refetchEventSlots,
    refetchAvailability,
  } = useCalendarData({
    expertId,
    eventType,
    eventId,
    currentDate,
    view,
    mode,
    allowedStart,
    allowedEnd,
    learnerUserId,
    gridZone,
    weekStartsOn,
    releasingOccurrenceIds,
    lead,
    // Only the expert's own allocate surface may ask for overlap detail.
    includeAppointmentDetails: mode === "allocate",
    showProposals: audience === "host",
    showCoHostClosed: outsideHoursAllowed,
  });

  const effectiveSchedulingTz =
    schedulingTimezone ?? expertDetails?.timezone ?? null;

  // The matrix's clock moves only when a cell can change: a half-hour starts,
  // or now plus the lead time reaches one. The minute tick moves the now-line.
  const [matrixNowMs, setMatrixNowMs] = useState(() => Date.now());
  useEffect(() => {
    const lead = leadMs ?? 0;
    const nextAtom = (ms: number) =>
      Math.floor(ms / ATOM_MS) * ATOM_MS + ATOM_MS;
    const due = Math.min(
      nextAtom(matrixNowMs),
      nextAtom(matrixNowMs + lead) - lead,
    );
    const timer = window.setTimeout(
      () => setMatrixNowMs(Math.max(Date.now(), due + 1)),
      Math.max(0, due - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [matrixNowMs, leadMs]);

  const onAllocationCompleteRef = useLatest(onAllocationComplete);
  const onAllocationConflictRef = useLatest(onAllocationConflict);
  const onRequestRefreshRef = useLatest(onRequestRefresh);

  const handleAllocationSuccess = useCallback(
    (result: AllocationResponse) => {
      // The page moves on at once; the grid's own reads follow while it is still shown.
      onAllocationCompleteRef.current?.(result);
      const readAgain = async () => {
        // Own sessions first: availability then reads them as this booking's.
        await refetchEventSlots();
        await refetchAvailability();
      };
      void readAgain().catch((refetchError: unknown) => {
        captureClientException(
          refetchError instanceof Error
            ? refetchError
            : new Error(String(refetchError)),
          { tags: { subsystem: "client" } },
        );
      });
    },
    [refetchEventSlots, refetchAvailability, onAllocationCompleteRef],
  );

  const pastEventSlotCount = useMemo(
    () => eventSlots.filter((s) => s.endTime.getTime() <= matrixNowMs).length,
    [eventSlots, matrixNowMs],
  );

  // The one counter: what this cycle still takes and what the plan holds.
  const entitlement = useMemo(
    () =>
      eventType === "mentorship" && mentorshipMeta
        ? mentorshipEntitlement({
            ...mentorshipMeta,
            occurrences: eventOccurrences,
            now: new Date(matrixNowMs),
          })
        : null,
    [eventType, mentorshipMeta, eventOccurrences, matrixNowMs],
  );
  const slotsPerCallForCycle = getSlotsPerCall(sessionDurationInHours);
  const hasReschedule =
    eventTentativeSlots.length > 0 ||
    (entitlement ? entitlement.rescheduling > 0 : false);

  // A refusal proves the cells stale: refetch both, best-effort, never
  // masking the toast that explained the refusal.
  const refreshGridData = useCallback(() => {
    void Promise.all([refetchAvailability(), refetchEventSlots()]).catch(
      (refetchError) => {
        captureClientException(
          refetchError instanceof Error
            ? refetchError
            : new Error(String(refetchError)),
          { tags: { subsystem: "client" } },
        );
      },
    );
  }, [refetchAvailability, refetchEventSlots]);

  // The grid that owns its save keeps the unsaved picks for the browser tab.
  const draftKey =
    mode === "allocate" && eventId ? pickDraftKey(eventType, eventId) : null;
  const discardDraft = useCallback(() => {
    if (draftKey) writePickDraft(draftKey, { starts: [], outsideHours: false });
  }, [draftKey]);

  const handleConflict = useCallback(() => {
    const close = onAllocationConflictRef.current;
    if (close) {
      // The booking can no longer take these picks.
      discardDraft();
      close();
    } else refreshGridData();
  }, [onAllocationConflictRef, refreshGridData, discardDraft]);

  const handleRequestChanged = useCallback(() => {
    refreshGridData();
    onRequestRefreshRef.current?.();
  }, [refreshGridData, onRequestRefreshRef]);

  // A class with some sessions scheduled and some missing: a save adds, so
  // the grid takes only the missing ones and never picks over a scheduled one.
  const classPlan = useMemo(
    () =>
      eventType === "class" && mode === "allocate" && (totalSessions ?? 0) > 0
        ? classProgress(eventOccurrences, totalSessions ?? 0)
        : null,
    [eventType, mode, totalSessions, eventOccurrences],
  );
  const classAdds =
    classPlan !== null && classPlan.scheduled > 0 && classPlan.toPlace > 0
      ? classPlan
      : null;

  const maxTotalCalls = classAdds
    ? classAdds.toPlace
    : resolveMaxTotalCalls(
        entitlement,
        eventType,
        totalSessions,
        allowedStart,
        allowedEnd,
        sessionsPerWeek,
        mode,
      );
  // A class planned again keeps what the server keeps; an add keeps every session.
  const keptSessions = useMemo(
    () =>
      classPlan !== null && !classAdds
        ? keptByReplan(eventOccurrences, new Date(matrixNowMs))
        : [],
    [classPlan, classAdds, eventOccurrences, matrixNowMs],
  );
  const keptDone = keptSessions.filter(
    (session) => new Date(session.endsAt).getTime() <= matrixNowMs,
  ).length;
  const pastConfirmedSlotCount =
    classPlan !== null
      ? atomsOfRows(keptSessions)
      : resolvePastConfirmedSlotCount(
          entitlement,
          eventType,
          slotsPerCallForCycle,
          pastEventSlotCount,
          mode,
        );
  const topUp =
    mode === "allocate" && entitlement
      ? !hasReschedule && entitlement.held > 0
      : undefined;

  // Stable options, so the selection hook's memos and callbacks hold between renders.
  const allocationOptions = useMemo(
    () => ({
      eventType,
      eventId: eventId || "",
      expertId,
      durationInMonths,
      durationInHours,
      sessionsPerWeek,
      sessionDurationInHours,
      startDate: allowedStart,
      endDate: allowedEnd,
      maxTotalCalls,
      planTotalSessions: entitlement?.total,
      pastConfirmedSlotCount,
      topUp,
      allowOverride: overrideNeeded || undefined,
      initialAllocation,
      expectedTentativeSlotCount,
      schedulingTimezone: effectiveSchedulingTz ?? undefined,
      displayZone: gridZone,
      onSuccess: handleAllocationSuccess,
      onConflict: handleConflict,
      onRequestChanged: handleRequestChanged,
      onStaleData: refreshGridData,
    }),
    [
      eventType,
      eventId,
      expertId,
      durationInMonths,
      durationInHours,
      sessionsPerWeek,
      sessionDurationInHours,
      allowedStart,
      allowedEnd,
      maxTotalCalls,
      entitlement?.total,
      pastConfirmedSlotCount,
      topUp,
      overrideNeeded,
      initialAllocation,
      expectedTentativeSlotCount,
      effectiveSchedulingTz,
      gridZone,
      handleAllocationSuccess,
      handleConflict,
      handleRequestChanged,
      refreshGridData,
    ],
  );

  const {
    selectedSlots,
    setSelectedSlots,
    isAllocating,
    isValid,
    validationErrors,
    requiredSlots,
    toggleSlot,
    clearSlots,
    removeSlots,
    manualAllocate,
    autoAllocate,
    partialOffer,
    dismissPartialOffer,
    slotLimits,
    canAddSlot,
  } = useEventSlotAllocation(allocationOptions);

  const eventStarts = useMemo(() => startsOf(eventSlots), [eventSlots]);
  const holdStarts = useMemo(
    () => ownHoldStarts(eventOccurrences),
    [eventOccurrences],
  );
  const tentativeStarts = useMemo(
    () => startsOf(eventTentativeSlots),
    [eventTentativeSlots],
  );
  // On a reschedule only the sessions being moved may be picked over; a class
  // taking its missing sessions keeps every scheduled one, and a class planned
  // again those too close to move.
  const stayingStarts = useMemo(() => {
    if (classAdds) return eventStarts;
    if (keptSessions.length > 0) return stayingSessionStarts(keptSessions, []);
    return mode === "select" && releasingOccurrenceIds
      ? stayingSessionStarts(eventOccurrences, releasingOccurrenceIds)
      : EMPTY_STARTS;
  }, [
    classAdds,
    keptSessions,
    eventStarts,
    mode,
    releasingOccurrenceIds,
    eventOccurrences,
  ]);
  const selectedStarts = useMemo(
    () => startsOf(selectedSlots),
    [selectedSlots],
  );
  const requestedStarts = useMemo(() => {
    if (!requestedSlots?.length) return EMPTY_STARTS;
    const starts = new Set<number>();
    for (const slot of requestedSlots) {
      const startMs = new Date(slot.startsAt).getTime();
      const endMs = slot.endsAt
        ? new Date(slot.endsAt).getTime()
        : startMs + ATOM_MS;
      if (!Number.isFinite(startMs) || !(endMs > startMs)) continue;
      for (
        let atom = Math.floor(startMs / ATOM_MS) * ATOM_MS;
        atom < endMs;
        atom += ATOM_MS
      ) {
        starts.add(atom);
      }
    }
    return starts;
  }, [requestedSlots]);

  const proposedStarts = useMemo(() => proposedByAtom(proposals), [proposals]);

  const allowedStartMs = allowedStart?.getTime();
  const allowedEndMs = allowedEnd?.getTime();
  // Closed time may be taken only where the plan's own limits leave room and every co-host is open.
  const closedHasRoom = useCallback(
    (startMs: number, endMs: number) =>
      !coHostClosedStarts.has(startMs) &&
      !(quota && cellLimitReached(quota, startMs, endMs)),
    [quota, coHostClosedStarts],
  );
  // Only a 1:1 is bound by the booking horizon, and only where it starts.
  const closedBeyondHorizon =
    eventType === "consultation" ? startsPastBookingHorizon : undefined;
  const closedPickable = placingOutside ? closedHasRoom : undefined;
  const baseContext = useMemo<AtomContext>(
    () => ({
      serverCells,
      eventStarts,
      tentativeStarts,
      selectedStarts,
      justTakenStarts: EMPTY_STARTS,
      requestedStarts,
      proposedStarts,
      stayingStarts,
      nowMs: matrixNowMs,
      allowedStartMs,
      allowedEndMs,
      leadMs,
      closedPickable,
      closedBeyondHorizon,
    }),
    [
      serverCells,
      eventStarts,
      tentativeStarts,
      selectedStarts,
      requestedStarts,
      proposedStarts,
      stayingStarts,
      matrixNowMs,
      allowedStartMs,
      allowedEndMs,
      leadMs,
      closedPickable,
      closedBeyondHorizon,
    ],
  );

  // A selection the latest data no longer allows paints "Just taken" for the
  // render that reveals it; the effect below then drops it and says so.
  // Not judged while a save is in flight or this booking's own sessions are
  // unknown: either would read our own times as someone else's.
  const conflicts = useMemo(
    () =>
      mode === "view" || isAllocating || eventSlotsFailed
        ? new Map<number, JustTakenReason>()
        : selectionConflicts(selectedStarts, baseContext, cellsWindow),
    [
      mode,
      isAllocating,
      eventSlotsFailed,
      selectedStarts,
      baseContext,
      cellsWindow,
    ],
  );
  const atomContext = useMemo<AtomContext>(() => {
    if (conflicts.size === 0) return baseContext;
    const justTaken = new Set<number>();
    conflicts.forEach((reason, startMs) => {
      if (reason === "taken") justTaken.add(startMs);
    });
    return { ...baseContext, justTakenStarts: justTaken };
  }, [baseContext, conflicts]);

  useEffect(() => {
    if (conflicts.size === 0) return;
    removeSlots(
      atomsOfConflictedSessions(
        selectedSlots,
        slotLimits.slotsPerSession,
        conflicts,
      ),
    );
    toast(selectionDropped([...conflicts.values()]));
  }, [
    conflicts,
    selectedSlots,
    slotLimits.slotsPerSession,
    removeSlots,
    toast,
  ]);

  // A pick inside the loaded weeks is judged by what is there now: closed when
  // nothing is published or booked under it. Outside them it keeps what was
  // last seen, or stays unverified if it was restored and never seen.
  useEffect(() => {
    const seen = new Map<number, boolean>();
    const starts = selectedSlots.map((slot) => slot.startTime.getTime());
    for (const startMs of starts) {
      if (
        cellsWindow === null ||
        startMs < cellsWindow.startMs ||
        startMs >= cellsWindow.endMs
      ) {
        continue;
      }
      seen.set(startMs, !serverCells.has(startMs) && !eventStarts.has(startMs));
      unverifiedPicksRef.current.delete(startMs);
    }
    const unverified = new Set(unverifiedPicksRef.current);
    setOffHoursPicks((known) => {
      const next = new Map<number, OffHoursPick>();
      for (const startMs of starts) {
        const closedNow = seen.get(startMs);
        if (closedNow === undefined) {
          const state = unverified.has(startMs) ? "unverified" : undefined;
          const before = known.get(startMs) ?? state;
          if (before) next.set(startMs, before);
        } else if (closedNow) next.set(startMs, "closed");
      }
      const unchanged =
        next.size === known.size &&
        [...next].every(([startMs, state]) => known.get(startMs) === state);
      return unchanged ? known : next;
    });
  }, [selectedSlots, cellsWindow, serverCells, eventStarts]);

  // The saved picks come back once, when the grid has this booking's own
  // sessions and a loaded week to check them against. A pick in a week not
  // loaded yet is checked when that week is shown.
  const [draftRestored, setDraftRestored] = useState(false);
  // The read happens once per mount, even when React runs the effect twice.
  const draftReadRef = useRef(false);
  useEffect(() => {
    if (draftReadRef.current || draftKey === null) return;
    if (loading || cellsWindow === null) return;
    if (!eventSlotsLoaded || eventSlotsFailed) return;
    draftReadRef.current = true;
    setDraftRestored(true);
    const draft = readPickDraft(draftKey);
    // Picks made before the draft could be read are the newer ones.
    if (!draft || selectedStarts.size > 0) return;
    const outside = draft.outsideHours && outsideHoursAllowed;
    const context: AtomContext = {
      ...baseContext,
      selectedStarts: EMPTY_STARTS,
      closedPickable: outside ? closedHasRoom : undefined,
    };
    const { kept, droppedSessions } = recheckPickDraft(
      draft.starts,
      slotLimits.slotsPerSession,
      (startMs, afterStart) => {
        if (startMs < cellsWindow.startMs || startMs >= cellsWindow.endMs) {
          return true;
        }
        const atom = describeAtom(startMs, startMs + ATOM_MS, context);
        return afterStart
          ? atomIsPlaceableAfterStart(atom)
          : atomIsPlaceable(atom);
      },
    );
    setOutsideHoursOn(outside);
    // A pick restored with the switch on may sit on closed time until its week is seen.
    if (outside) unverifiedPicksRef.current = new Set(kept);
    setSelectedSlots(
      kept.map((startMs) => ({
        startTime: new Date(startMs),
        endTime: new Date(startMs + ATOM_MS),
        isAvailable: true,
        isBooked: false,
      })),
    );
    if (droppedSessions > 0) {
      toast(
        savedPicksDropped(
          droppedSessions,
          kept.length / Math.max(1, slotLimits.slotsPerSession),
        ),
      );
    }
  }, [
    draftKey,
    loading,
    cellsWindow,
    eventSlotsLoaded,
    eventSlotsFailed,
    selectedStarts,
    outsideHoursAllowed,
    baseContext,
    closedHasRoom,
    slotLimits.slotsPerSession,
    setSelectedSlots,
    toast,
  ]);
  // Every change after that is stored; an empty selection removes the draft.
  // Storage may refuse, and then the picks would not survive leaving.
  const [draftKept, setDraftKept] = useState(false);
  useEffect(() => {
    if (!draftRestored || draftKey === null) return;
    const stored = writePickDraft(draftKey, {
      starts: selectedSlots.map((slot) => slot.startTime.getTime()),
      outsideHours: placingOutside,
    });
    setDraftKept(stored && selectedSlots.length > 0);
  }, [draftRestored, draftKey, selectedSlots, placingOutside]);

  const hasUnsavedPicks =
    mode === "allocate" && selectedSlots.length > 0 && !isAllocating;
  const onUnsavedPicksChangeRef = useLatest(onUnsavedPicksChange);
  useEffect(() => {
    onUnsavedPicksChangeRef.current?.(hasUnsavedPicks, draftKept);
  }, [hasUnsavedPicks, draftKept, onUnsavedPicksChangeRef]);

  // Report the selection when it changes, not when the parent re-renders.
  const onSlotsSelectedRef = useLatest(onSlotsSelected);
  useEffect(() => {
    if (mode === "select") {
      onSlotsSelectedRef.current?.(selectedSlots);
    }
  }, [selectedSlots, mode, onSlotsSelectedRef]);

  const onBlockingIssueChangeRef = useLatest(onBlockingIssueChange);
  useEffect(() => {
    onBlockingIssueChangeRef.current?.(eventSlotsFailed);
  }, [eventSlotsFailed, onBlockingIssueChangeRef]);

  const configWarning = useMemo(() => {
    if (eventType === "consultation" || eventType === "webinar") {
      return !durationInHours || durationInHours <= 0
        ? `${eventTypeLabel(eventType)} length isn't set, so 1 hour is assumed.`
        : null;
    }
    return !sessionDurationInHours || sessionDurationInHours <= 0
      ? `${eventType === "mentorship" ? "Session" : "Class"} length isn't set, so 1 hour is assumed.`
      : null;
  }, [eventType, durationInHours, sessionDurationInHours]);

  // The visible week as local-noon calendar dates; the fetch window uses the same start.
  const weekDates = useMemo(() => {
    const start = startOfWeek(currentDate, { weekStartsOn });
    return Array.from({ length: 7 }, (_, i) => {
      const day = addDays(start, i);
      return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12);
    });
  }, [currentDate, weekStartsOn]);

  const rowModel = useMemo(
    () => weekRowModel(weekDates, gridZone),
    [weekDates, gridZone],
  );
  const weekCells = useMemo(
    () => buildWeekCells(rowModel, atomContext),
    [rowModel, atomContext],
  );
  const blocks = useMemo(
    () =>
      buildGridBlocks(weekCells.matrix, gridZone, (key) =>
        paintKeyFor(key, audience),
      ),
    [weekCells.matrix, gridZone, audience],
  );
  const proposedPieces = useMemo(
    () => buildProposedPieces(proposals, weekCells.positions, blocks, gridZone),
    [proposals, weekCells.positions, blocks, gridZone],
  );
  const dayFits = useMemo(
    () => weekDayFits(weekCells.matrix, slotLimits.slotsPerSession),
    [weekCells.matrix, slotLimits.slotsPerSession],
  );
  // This booking's sessions in the shown week that the published hours do not cover.
  const attention = useMemo(() => {
    // Where each live session of this booking begins, so two back to back stay two.
    const sessionStarts = new Set<number>();
    for (const session of eventOccurrences) {
      if (session.deletedAt || session.completionStatus === "CANCELLED") {
        continue;
      }
      sessionStarts.add(
        Math.floor(new Date(session.startsAt).getTime() / ATOM_MS) * ATOM_MS,
      );
    }
    return ownSessionsNeedingAttention(
      weekCells.byStart.values(),
      sessionStarts,
    );
  }, [weekCells.byStart, eventOccurrences]);

  // The one stretch closed all week is hidden until the viewer reveals it;
  // a week with nothing open shows the whole day.
  const [revealed, setRevealed] = useState<ReadonlySet<HiddenPosition>>(
    () => new Set(),
  );
  const revealRows = useCallback(
    (position: HiddenPosition) =>
      setRevealed((shown) => new Set(shown).add(position)),
    [],
  );
  const tracks = useMemo(
    () =>
      gridTracks(
        rowModel.axis.length,
        hiddenRowStretch(weekCells.live),
        revealed,
      ),
    [rowModel.axis.length, weekCells.live, revealed],
  );
  const allDead = !weekCells.live.includes(true);
  // The empty-week note waits for the visible week's own answer.
  const visibleWeek = dayRangeBounds(weekDates[0], weekDates[6], gridZone);
  const weekTimes = [visibleWeek.start, lastInstantBefore(visibleWeek.end)];
  const weekLoaded =
    !refreshing &&
    cellsWindow !== null &&
    cellsWindow.startMs <= visibleWeek.start.getTime() &&
    cellsWindow.endMs >= visibleWeek.end.getTime();

  const proposedOutside = proposedOutsideHoursNote(proposals, {
    window: {
      startMs: visibleWeek.start.getTime(),
      endMs: visibleWeek.end.getTime(),
    },
    isPublished: (startMs) =>
      serverCells.has(startMs) && serverCells.get(startMs)?.published !== false,
    zone: gridZone,
  });

  // The legend explains what is painted, so it is told looks, not states.
  const paintedCounts = useMemo(() => {
    const counts = new Map<SlotStatusKey, number>();
    weekCells.paintedCounts.forEach((count, key) => {
      const paintKey = paintKeyFor(key, audience);
      counts.set(paintKey, (counts.get(paintKey) ?? 0) + count);
    });
    return counts;
  }, [weekCells.paintedCounts, audience]);
  const onPaintedKeysChangeRef = useLatest(onPaintedKeysChange);
  useEffect(() => {
    onPaintedKeysChangeRef.current?.(
      new Set(paintedCounts.keys()),
      paintedCounts,
    );
  }, [paintedCounts, onPaintedKeysChangeRef]);

  const todayIndex = weekDates.findIndex((date) =>
    isOnCalendarDay(date, now, gridZone),
  );
  const nowAtom = atomOf(now);
  const periodDays = useMemo(
    () => inPeriodDays(weekDates, gridZone, allowedStart, allowedEnd),
    [weekDates, gridZone, allowedStart, allowedEnd],
  );
  const footerZone = footerZoneLine(now, gridZone, effectiveSchedulingTz);

  const [weekGridEl, setWeekGridEl] = useState<HTMLDivElement | null>(null);
  const focusAppliedRef = useRef(false);
  const [gridFocus, setGridFocus] = useState<GridFocus>({
    rowKey: "",
    dayIndex: 0,
  });

  // "Go to selection": switch week if needed, then scroll once it renders.
  const pendingSelectionScrollRef = useRef<string | null>(null);
  const scrollToSelection = useCallback(() => {
    const first = earliestSelectedSlot(selectedSlots);
    if (!first) return;
    pendingSelectionScrollRef.current = first.startTime.toISOString();
    setView("week");
    if (
      !weekDates.some((date) =>
        isOnCalendarDay(date, first.startTime, gridZone),
      )
    ) {
      setCurrentDate(calendarDayOf(first.startTime, gridZone));
    }
  }, [selectedSlots, weekDates, gridZone]);
  useEffect(() => {
    const target = pendingSelectionScrollRef.current;
    if (!target || !weekGridEl) return;
    const cell = weekGridEl.querySelector(`[data-slot-start="${target}"]`);
    const row = cell?.closest("[data-row]");
    if (!(row instanceof HTMLElement)) return;
    pendingSelectionScrollRef.current = null;
    if (pageScroll) {
      row.scrollIntoView({ block: "center" });
      return;
    }
    weekGridEl.scrollTop +=
      row.getBoundingClientRect().top -
      weekGridEl.getBoundingClientRect().top -
      row.getBoundingClientRect().height * FOCUS_LEAD_ROWS;
  }, [weekGridEl, weekDates, tracks, selectedSlots, pageScroll]);

  // A jump from the tray: the session's row goes under the header and its cell
  // takes focus, once the week grid is drawn.
  const [jumpTo, setJumpTo] = useState<string | null>(null);
  useEffect(() => {
    if (jumpTo === null || view !== "week" || !weekGridEl) return;
    setJumpTo(null);
    const cell = weekGridEl.querySelector<HTMLElement>(
      `[data-slot-start="${jumpTo}"]`,
    );
    const row = cell?.closest("[data-row]");
    if (!cell || !(row instanceof HTMLElement)) return;
    if (pageScroll) {
      row.scrollIntoView({ block: "center" });
      cell.focus({ preventScroll: true });
      return;
    }
    const header = weekGridEl.querySelector("[role='row']");
    const headerPx =
      header instanceof HTMLElement ? header.getBoundingClientRect().height : 0;
    const rowBox = row.getBoundingClientRect();
    weekGridEl.scrollTop +=
      rowBox.top -
      weekGridEl.getBoundingClientRect().top -
      headerPx -
      rowBox.height;
    cell.focus({ preventScroll: true });
  }, [jumpTo, view, weekGridEl, pageScroll]);

  // Where to look on open, once; a user who already scrolled keeps their place.
  // A page that scrolls as one opens at its top, on the first step.
  useEffect(() => {
    if (pageScroll || !focus || focusAppliedRef.current || !weekGridEl) return;
    if (!weekGridEl.querySelector("[data-row]")) return;
    if (weekGridEl.scrollTop > 0) {
      focusAppliedRef.current = true;
      return;
    }
    const targetRow = rowIndexForMinute(
      rowModel.axis,
      focusTargetMinute(focus, availableSlots, gridZone),
    );
    // The first drawn row at or after the target, else the last one drawn.
    const wanted = focusScrollRow(targetRow);
    const drawn = tracks.flatMap((track) =>
      track.kind === "row" ? [track.axisIndex] : [],
    );
    const scrollRow =
      drawn.find((axisIndex) => axisIndex >= wanted) ?? drawn[drawn.length - 1];
    const row = weekGridEl.querySelector(`[data-row="${scrollRow}"]`);
    if (!(row instanceof HTMLElement)) return;
    focusAppliedRef.current = true;
    weekGridEl.scrollTop +=
      row.getBoundingClientRect().top - weekGridEl.getBoundingClientRect().top;
  }, [
    pageScroll,
    focus,
    weekGridEl,
    availableSlots,
    tracks,
    gridZone,
    rowModel,
  ]);

  /**
   * A free atom, or one of this booking's own upcoming ones: a session may
   * take either. `afterStart` is an atom the session runs over past its start.
   */
  const isExpandableAtom = useCallback(
    (startMs: number, afterStart: boolean): boolean => {
      // The request's own hold inside the allocate lead is never part of a session.
      if (
        holdStarts.has(startMs) &&
        startMs <= Date.now() + (leadMs ?? MINIMUM_BOOKING_LEAD_TIME_MS)
      ) {
        return false;
      }
      if (selectedStarts.has(startMs)) return false;
      const atom = describeAtom(startMs, startMs + ATOM_MS, atomContext);
      return afterStart
        ? atomIsPlaceableAfterStart(atom)
        : atomIsPlaceable(atom);
    },
    [selectedStarts, atomContext, holdStarts, leadMs],
  );

  /** Consecutive free atoms around a clicked one, to fill one whole session. */
  const buildAutoExpandGroup = useCallback(
    (clickedSlot: CalendarInterval): CalendarInterval[] => {
      const clickedMs = clickedSlot.startTime.getTime();
      return expandToSession(
        clickedMs,
        slotLimits.slotsPerSession,
        (startMs) =>
          startMs === clickedMs ||
          isExpandableAtom(startMs, startMs > clickedMs),
      ).map((startMs) =>
        startMs === clickedMs
          ? clickedSlot
          : {
              startTime: new Date(startMs),
              endTime: new Date(startMs + ATOM_MS),
              isAvailable: true,
              isBooked: false,
            },
      );
    },
    [slotLimits.slotsPerSession, isExpandableAtom],
  );

  /** The picked session holding an atom, as its atoms: a click removes all of them. */
  const sessionAtomsAt = useCallback(
    (startMs: number): CalendarInterval[] => {
      const session = splitIntoSessions(
        selectedSlots,
        slotLimits.slotsPerSession,
      ).find(
        (piece) =>
          piece.start.getTime() <= startMs && startMs < piece.end.getTime(),
      );
      if (!session) return [];
      return selectedSlots.filter(
        (slot) =>
          slot.startTime >= session.start && slot.endTime <= session.end,
      );
    },
    [selectedSlots, slotLimits.slotsPerSession],
  );

  /** A session's half-hour starts as one range on the grid's clock. */
  const sessionRange = useCallback(
    (starts: readonly number[]) =>
      timeRange(
        new Date(starts[0]),
        new Date((starts.at(-1) ?? starts[0]) + ATOM_MS),
        gridZone,
        { clock: "grid" },
      ),
    [gridZone],
  );

  /** Why no session starts at this free time: the next half-hour in its way, and what the key calls it. */
  const noRoomAt = useCallback(
    (startMs: number): string => {
      const size = slotLimits.slotsPerSession;
      let next = startMs + ATOM_MS;
      while (
        next < startMs + (size - 1) * ATOM_MS &&
        isExpandableAtom(next, true)
      ) {
        next += ATOM_MS;
      }
      const { from } = timeRangeParts(
        new Date(next),
        new Date(next + ATOM_MS),
        gridZone,
        { clock: "grid" },
      );
      const state = stateLabelOf(
        describeAtom(next, next + ATOM_MS, atomContext),
      );
      return `No room for a ${formatDurationLabel(size * 30)} session: ${from} is marked “${state}”`;
    },
    [slotLimits.slotsPerSession, isExpandableAtom, atomContext, gridZone],
  );

  // What a click on each free cell does, so its name says the range and not only the half-hour.
  const pickNotes = useMemo(() => {
    const notes = new Map<number, string>();
    const size = Math.max(1, slotLimits.slotsPerSession || 1);
    if (mode === "view" || selectedSlots.length >= requiredSlots) return notes;
    // The plan's limits are per scheduling day, so one answer serves a day.
    const takes = new Map<string, boolean>();
    const dayTakes = (starts: readonly number[]) => {
      const day = ScheduleCalculationService.dayKey(
        new Date(starts[0]),
        effectiveSchedulingTz ?? undefined,
      );
      const known = takes.get(day);
      if (known !== undefined) return known;
      const group = starts.map((startMs) => ({
        startTime: new Date(startMs),
        endTime: new Date(startMs + ATOM_MS),
        isAvailable: true,
        isBooked: false,
      }));
      const answer = canAddSlot(group[0], group);
      takes.set(day, answer);
      return answer;
    };
    for (const [startMs, cell] of weekCells.byStart) {
      if (!isFreeStatusKey(cell.statusKey) && !atomIsClosedStart(cell)) {
        continue;
      }
      const starts = expandToSession(
        startMs,
        size,
        (at) => at === startMs || isExpandableAtom(at, at > startMs),
      );
      if (starts.length < size) notes.set(startMs, noRoomAt(startMs));
      else if (dayTakes(starts)) {
        notes.set(startMs, `Picks ${sessionRange(starts)}`);
      }
    }
    return notes;
  }, [
    mode,
    selectedSlots.length,
    requiredSlots,
    slotLimits.slotsPerSession,
    effectiveSchedulingTz,
    canAddSlot,
    weekCells,
    isExpandableAtom,
    noRoomAt,
    sessionRange,
  ]);

  // The pick just made, read out with the count.
  const [lastPick, setLastPick] = useState<number | null>(null);

  // What a click on the hovered or focused cell would place, drawn as a ghost.
  const [previewStart, setPreviewStart] = useState<number | null>(null);
  const ghost = useMemo<GhostPiece[]>(() => {
    if (mode === "view" || isAllocating || previewStart === null) return [];
    const previewCell = weekCells.byStart.get(previewStart);
    if (
      !previewCell ||
      !(
        isFreeStatusKey(previewCell.statusKey) || atomIsClosedStart(previewCell)
      )
    ) {
      return [];
    }
    const size = Math.max(1, slotLimits.slotsPerSession || 1);
    const previewSlot: CalendarInterval = {
      startTime: new Date(previewStart),
      endTime: new Date(previewStart + ATOM_MS),
      isAvailable: previewCell.isAvailable,
      isBooked: previewCell.isBooked,
    };
    const group = buildAutoExpandGroup(previewSlot);
    const starts = group.map((slot) => slot.startTime.getTime());
    const clicked = weekCells.positions.get(previewStart);
    if (!clicked) return [];
    if (starts.length < size) {
      return [
        {
          key: `blocked:${previewStart}`,
          dayIndex: clicked.day,
          fromRow: clicked.row,
          toRow: Math.min(clicked.row + size, weekCells.matrix.length),
          fits: false,
          startMs: previewStart,
          endMs: previewStart + size * ATOM_MS,
          label: noRoomAt(previewStart),
        },
      ];
    }
    // The click's own rules: a pick toggleSlot would refuse is not previewed.
    if (!canAddSlot(previewSlot, group)) return [];
    // A session crossing midnight draws one piece per day column.
    const pieces: GhostPiece[] = [];
    for (const startMs of starts) {
      const position = weekCells.positions.get(startMs);
      if (!position) continue;
      const last = pieces[pieces.length - 1];
      if (last && last.dayIndex === position.day) {
        last.toRow = position.row + 1;
        last.endMs = startMs + ATOM_MS;
        continue;
      }
      pieces.push({
        key: `fits:${startMs}`,
        dayIndex: position.day,
        fromRow: position.row,
        toRow: position.row + 1,
        fits: true,
        startMs,
        endMs: startMs + ATOM_MS,
        label: "",
      });
    }
    return pieces.map((piece) => ({
      ...piece,
      label: `New session · ${sessionRange(starts)}`,
    }));
  }, [
    mode,
    isAllocating,
    previewStart,
    weekCells,
    slotLimits.slotsPerSession,
    buildAutoExpandGroup,
    canAddSlot,
    noRoomAt,
    sessionRange,
  ]);

  const handleCellActivate = useCallback(
    (startMs: number) => {
      // The live cell, never one a memoised button closed over.
      const cell = weekCells.byStart.get(startMs);
      if (mode === "view" || !cell) return;
      const slot: CalendarInterval = {
        startTime: new Date(cell.startMs),
        endTime: new Date(cell.endMs),
        isAvailable: cell.isAvailable,
        isBooked: cell.isBooked,
      };
      const isSelected = selectedStarts.has(cell.startMs);

      // Already being dropped by the conflict effect.
      if (cell.statusKey === "justTaken") return;

      if (cell.isOutsidePeriod) {
        toast(
          outsideSchedulingWindow(
            formatAllowedRange(gridZone, allowedStart, allowedEnd),
          ),
        );
        return;
      }

      // Past sessions of this booking: deselect allowed, reselect blocked.
      if (cell.isThisEvent && cell.isInPast) {
        if (isSelected) removeSlots(sessionAtomsAt(cell.startMs));
        else toast(pastSessionBlocked());
        return;
      }
      if (cell.isStaying) {
        if (classAdds) toast(savedClassSession());
        else if (keptSessions.length > 0) toast(sessionTooSoon());
        else toast(otherSessionOfBooking());
        return;
      }
      // The request's own hold may be picked up to the allocate lead; a
      // confirmed session of this booking under 24 hours away is not moved here.
      const isOwnHold = holdStarts.has(cell.startMs);
      if (
        cell.isThisEvent &&
        !isOwnHold &&
        cell.startMs < Date.now() + TWENTY_FOUR_HOURS_IN_MS
      ) {
        toast(sessionTooSoon());
        return;
      }
      if (
        isOwnHold &&
        cell.startMs <= Date.now() + (leadMs ?? MINIMUM_BOOKING_LEAD_TIME_MS)
      ) {
        toast({
          title: "Too soon",
          description: `That time starts in less than ${leadLabel(leadMs ?? MINIMUM_BOOKING_LEAD_TIME_MS)} — pick a later one.`,
        });
        return;
      }
      if (cell.isInPast) {
        toast(pastSlotBlocked());
        return;
      }
      if (cell.isTentative) {
        toast(sessionBeingRescheduled());
        return;
      }
      if (!cell.isThisEvent && cell.statusKey === "tooSoon") {
        toast({
          title: "Too soon",
          description: `That time starts in less than ${leadLabel(leadMs ?? MINIMUM_BOOKING_LEAD_TIME_MS)} — pick a later one.`,
        });
        return;
      }
      if (
        !cell.isThisEvent &&
        (cell.statusKey === "beyondHorizon" ||
          (cell.isClosedPickable && cell.isBeyondHorizon))
      ) {
        toast({
          title: SLOT_STATUS_TOKENS.beyondHorizon.label,
          description: `${SLOT_STATUS_TOKENS.beyondHorizon.hint} Pick an earlier time.`,
        });
        return;
      }
      if (!cell.isThisEvent && cell.statusKey === "limitReached") {
        toast({
          title: "Limit reached",
          description: quota
            ? `${quotaFooterText(quota, gridZone)}. Pick a day or week that still has room.`
            : "This plan's sessions for that week or day are already used.",
        });
        return;
      }
      if (!cell.isThisEvent && cell.statusKey === "outsideCoHostHours") {
        toast({
          title: cell.stateLabel,
          description: `${SLOT_STATUS_TOKENS.outsideCoHostHours.hint} Pick another time.`,
        });
        return;
      }
      if (cell.statusKey === "partiallyBooked") {
        toast({
          title: SLOT_STATUS_TOKENS.partiallyBooked.label,
          description: SLOT_STATUS_TOKENS.partiallyBooked.hint,
        });
        return;
      }
      // Closed time: placed on only when the expert asks, and says how to ask.
      if (
        cell.statusKey === "unavailable" &&
        outsideHoursAllowed &&
        !placingOutside
      ) {
        toast(outsidePublishedHours());
        return;
      }
      if (placingOutside && coHostClosedStarts.has(cell.startMs)) {
        toast({
          title: SLOT_STATUS_TOKENS.outsideCoHostHours.label,
          description:
            "A co-host's available hours don't cover this time. Pick another time.",
        });
        return;
      }
      if (
        !cell.isThisEvent &&
        !cell.isClosedPickable &&
        (!cell.isAvailable || cell.isBooked)
      ) {
        toast(slotUnavailable(isOccupiedStatusKey(cell.statusKey)));
        return;
      }

      if (isSelected) {
        setLastPick(null);
        removeSlots(sessionAtomsAt(cell.startMs));
        return;
      }
      const group = buildAutoExpandGroup(slot);
      const needed = slotLimits.slotsPerSession;
      if (needed > 1 && group.length < needed) {
        toast(noRoomForSession(noRoomAt(cell.startMs)));
        return;
      }
      setLastPick(
        canAddSlot(slot, group) ? group[0].startTime.getTime() : null,
      );
      toggleSlot(slot, group);
    },
    [
      mode,
      selectedStarts,
      toast,
      leadMs,
      gridZone,
      allowedStart,
      allowedEnd,
      toggleSlot,
      removeSlots,
      sessionAtomsAt,
      quota,
      buildAutoExpandGroup,
      slotLimits.slotsPerSession,
      weekCells,
      holdStarts,
      outsideHoursAllowed,
      placingOutside,
      coHostClosedStarts,
      classAdds,
      keptSessions,
      canAddSlot,
      noRoomAt,
    ],
  );

  // Turning the switch off takes the picks known to sit on closed time with
  // it: without it they cannot be saved. An unverified pick waits for its week.
  const setPlacingOutside = (on: boolean) => {
    if (!on) {
      const stranded = new Set(
        [...offHoursPicks]
          .filter(([, state]) => state === "closed")
          .map(([startMs]) => startMs),
      );
      if (stranded.size > 0) {
        removeSlots(
          atomsOfConflictedSessions(
            selectedSlots,
            slotLimits.slotsPerSession,
            stranded,
          ),
        );
      }
    }
    setOutsideHoursOn(on);
  };

  // What the open time inside the booking's dates can hold, counted only when
  // the loaded cells cover every one of those dates. Picks do not change it.
  const perDayCap =
    quota?.perDayCap ??
    (eventType === "class" || eventType === "mentorship"
      ? maxSessionsPerDayFor(eventType)
      : undefined);
  const capZone =
    quota?.schedulingTimezone ?? effectiveSchedulingTz ?? gridZone;
  const openHoursFit = useMemo(() => {
    // This booking's own sessions are part of the count, so it waits for them.
    if (
      mode !== "allocate" ||
      eventSlotsFailed ||
      !eventSlotsLoaded ||
      cellsWindow === null ||
      allowedStartMs === undefined ||
      allowedEndMs === undefined ||
      cellsWindow.startMs > allowedStartMs ||
      cellsWindow.endMs < allowedEndMs
    ) {
      return null;
    }
    const unpicked: AtomContext = {
      ...baseContext,
      selectedStarts: EMPTY_STARTS,
      closedPickable: undefined,
    };
    // A top-up adds to the sessions already held, so only free time counts.
    const holds = (startMs: number) => {
      const atom = describeAtom(startMs, startMs + ATOM_MS, unpicked);
      return topUp ? atom.statusKey === "available" : atomIsPlaceable(atom);
    };
    const starts = new Set<number>();
    for (const startMs of [...serverCells.keys(), ...eventStarts]) {
      if (holds(startMs)) starts.add(startMs);
    }
    return sessionsThatFitByDay(
      starts,
      slotLimits.slotsPerSession,
      perDayCap
        ? { cap: perDayCap, dayKeyOf: (ms) => quotaDayKey(ms, capZone) }
        : null,
    );
  }, [
    mode,
    eventSlotsFailed,
    eventSlotsLoaded,
    cellsWindow,
    allowedStartMs,
    allowedEndMs,
    baseContext,
    topUp,
    serverCells,
    eventStarts,
    slotLimits.slotsPerSession,
    perDayCap,
    capZone,
  ]);

  const tooltipOf = useCallback(
    (cell: CellView): CellTooltip | null => {
      if (cell.isThisEvent) {
        const tooSoon =
          keptSessions.length > 0
            ? "Starts within 24 hours, so it stays"
            : "Not being moved";
        const staying = classAdds ? "Stays as scheduled" : tooSoon;
        const action = cell.isStaying ? staying : "Click to change this time";
        return {
          title: SLOT_STATUS_TOKENS.thisEvent.label,
          lines: [
            eventTypeLabel(eventType),
            cell.isInPast ? "Past session" : action,
          ],
        };
      }
      if (
        isOccupiedStatusKey(cell.statusKey) ||
        cell.statusKey === "partiallyBooked"
      ) {
        return busyTooltip(cell);
      }
      return null;
    },
    [eventType, classAdds, keptSessions],
  );

  const pageWeek = useCallback((direction: -1 | 1) => {
    setCurrentDate((previous) =>
      direction < 0 ? subWeeks(previous, 1) : addWeeks(previous, 1),
    );
  }, []);

  // Whole sessions the free time holds, per calendar day of the visible month, in the grid zone.
  const monthFitCounts = useMemo(() => {
    const byDay = new Map<string, number[]>();
    if (view !== "month") return new Map<string, number>();
    serverCells.forEach((cell) => {
      if (
        !isFreeStatusKey(
          describeAtom(cell.startMs, cell.endMs, atomContext).statusKey,
        )
      ) {
        return;
      }
      const key = formatInViewerZone(cell.startMs, gridZone, "yyyy-MM-dd");
      const starts = byDay.get(key) ?? [];
      starts.push(cell.startMs);
      byDay.set(key, starts);
    });
    return new Map(
      [...byDay].map(([key, starts]) => [
        key,
        sessionsThatFit(starts, slotLimits.slotsPerSession),
      ]),
    );
  }, [view, serverCells, atomContext, gridZone, slotLimits.slotsPerSession]);

  const renderMonthView = () => {
    const year = currentDate.getFullYear();
    const month = currentDate.getMonth();
    // Weekday arithmetic on the calendar date itself, never a device-local midnight.
    const leadingBlanks =
      (new Date(Date.UTC(year, month, 1)).getUTCDay() - weekStartsOn + 7) % 7;
    const todayKey = calendarDateKey(calendarDayOf(now, gridZone));
    const weekdayHeaders = Array.from(
      { length: 7 },
      (_, i) => WEEKDAY_HEADERS[(weekStartsOn + i) % 7],
    );
    return (
      <div className="grid min-h-0 flex-1 grid-cols-7 gap-1 overflow-y-auto">
        {weekdayHeaders.map((day) => (
          <div
            key={day}
            className="p-2 text-center text-xs font-medium uppercase tracking-wide text-muted-foreground"
          >
            {day}
          </div>
        ))}
        {Array.from({ length: leadingBlanks }, (_, i) => (
          <div
            key={`empty-start-${i}`}
            className="min-h-[100px] rounded-md border bg-muted/30"
          />
        ))}
        {Array.from({ length: getDaysInMonth(currentDate) }, (_, i) => {
          const date = new Date(year, month, i + 1, 12);
          const key = calendarDateKey(date);
          const isCurrentDay = key === todayKey;
          const isPastDay = key < todayKey;
          const fits = isPastDay ? 0 : (monthFitCounts.get(key) ?? 0);
          return (
            <div
              key={key}
              data-month-day={key}
              className={cn(
                "flex min-h-[100px] flex-col rounded-md border p-1",
                isCurrentDay && "ring-2 ring-primary",
                isPastDay ? "bg-muted/50 text-muted-foreground" : "bg-card",
              )}
            >
              <div
                className={cn(
                  "mb-1 text-xs font-bold",
                  isCurrentDay && "text-primary",
                )}
              >
                {i + 1}
              </div>
              <div className="flex flex-grow items-center justify-center">
                {!isPastDay && (
                  <span
                    className={cn(
                      "text-xs",
                      fits > 0
                        ? cn("font-medium", FIT_COUNT_TEXT_CLASS)
                        : "text-muted-foreground",
                    )}
                  >
                    {fitLabel(fits)}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  if (loading) {
    return <CalendarGridSkeleton className={className} />;
  }

  if (error) {
    return (
      <div
        role="alert"
        className={cn("rounded-md bg-red-50 p-4 text-red-800", className)}
      >
        <p>{error}</p>
        <Button variant="outline" size="sm" onClick={refetch} className="mt-2">
          <RotateCcw className="mr-2 h-4 w-4" />
          Try again
        </Button>
      </div>
    );
  }

  if (!expertDetails) {
    return (
      <div className={cn("p-8 text-center text-muted-foreground", className)}>
        <Calendar className="mx-auto mb-4 h-12 w-12 opacity-50" />
        <p>This calendar isn&apos;t available right now.</p>
      </div>
    );
  }

  const slotsPerSession = Math.max(1, slotLimits.slotsPerSession || 1);
  const pickedSessions = Math.floor(selectedSlots.length / slotsPerSession);
  // This plan week and the next are full: nothing can be placed until a week opens.
  const weeksFull =
    mode === "allocate" &&
    entitlement !== null &&
    entitlement.rescheduling === 0 &&
    entitlement.cycle.nextBatch === 0;
  // Every session of the plan is given or too close to move.
  const classFixed =
    classPlan !== null &&
    !classAdds &&
    keptSessions.length > 0 &&
    keptSessions.length >= classPlan.total;
  const nothingToPlace = (() => {
    if (weeksFull) {
      return "Every session that can be scheduled now already has a time.";
    }
    return classFixed
      ? "Every session of this class has been given or starts within 24 hours, so none can be planned again."
      : null;
  })();
  const owedSessions = nothingToPlace
    ? 0
    : Math.round(requiredSlots / slotsPerSession);
  const neededSessions = nothingToPlace ? 0 : Math.max(1, owedSessions);
  const missingSessions = neededSessions - pickedSessions;
  // The server places part of a mentorship's week, or of a class that still needs
  // times, and keeps the rest for later. Sessions being moved and a class planned
  // again are saved whole.
  const placesInParts =
    eventType === "mentorship"
      ? !hasReschedule
      : classPlan !== null && classPlan.toPlace > 0;
  const savesPart =
    mode === "allocate" &&
    placesInParts &&
    missingSessions > 0 &&
    pickedSessions > 0 &&
    selectedSlots.length === pickedSessions * slotsPerSession;
  const saveLabel = savesPart
    ? `Save ${pickedSessions} now`
    : "Save picked times";
  const nothingFits = openHoursFit === 0 && owedSessions > 0;
  const shortage =
    openHoursFit !== null && owedSessions > 0 && openHoursFit < owedSessions
      ? `${openHoursFit} of ${owedSessions} fit in your open hours`
      : null;
  const autoScheduleHint = (() => {
    if (isAllocating)
      return "Saving times — wait for the current attempt to finish.";
    if (nothingToPlace) return nothingToPlace;
    if (nothingFits) return "None of these sessions fit in your open hours.";
    return classAdds
      ? "Automatically place the sessions still missing on free times."
      : "Automatically place every session on free times.";
  })();
  const manualBlockedReason = (() => {
    if (isAllocating)
      return "Saving times — wait for the current attempt to finish.";
    if (eventSlotsFailed)
      return "This booking's own sessions didn't load. Try again before saving.";
    if (nothingToPlace) return nothingToPlace;
    if (selectedSlots.length === 0) return "Pick the times first.";
    if (!isValid)
      return `This selection can't be saved: ${validationErrors.join(", ")}`;
    if (selectedSlots.length !== requiredSlots && !savesPart) {
      const missing = missingSessions;
      return missing > 0
        ? `Pick ${sessionsPhrase(missing)} more.`
        : `Remove ${sessionsPhrase(-missing)} — ${sessionsPhrase(neededSessions)} needed.`;
    }
    return null;
  })();

  // Taken back by any door, the pick is no longer read out.
  const lastPickText =
    lastPick === null ||
    !selectedSlots.some((slot) => slot.startTime.getTime() === lastPick)
      ? ""
      : `Picked ${formatDayLabel(new Date(lastPick), { zone: gridZone })}, ${sessionRange([lastPick, lastPick + (slotsPerSession - 1) * ATOM_MS])}. `;

  const showTray = mode !== "view";
  const sessionHours =
    eventType === "consultation" || eventType === "webinar"
      ? durationInHours
      : sessionDurationInHours;
  const sessionLength = formatDurationLabel((sessionHours || 1) * 60);
  // Picks for a whole new plan replace the sessions that are not kept.
  const classRun = (() => {
    if (classPlan === null) return null;
    const replaces = !classAdds && pickedSessions > 0;
    const staying = replaces
      ? keptSessions
      : eventOccurrences.filter(
          (row) => !row.isTentative && !isDeadOccurrence(row),
        );
    return classRunDays(
      [
        ...staying.map((row) => row.startsAt),
        ...splitIntoSessions(selectedSlots, slotsPerSession).map(
          (session) => session.start,
        ),
      ],
      effectiveSchedulingTz ?? gridZone,
    );
  })();
  const contextBarChips: ContextChip[] = [
    ...(contextChips ?? []),
    isRecurringEventType(eventType) && sessionsPerWeek
      ? {
          key: "cadence",
          label: "Plan",
          value: `${sessionsPerWeek} a week · ${sessionLength} each`,
        }
      : { key: "cadence", label: "Session", value: sessionLength },
    // The booking's own dates are the one emphasised chip; a plan names its week there.
    ...(allowedStart && allowedEnd
      ? [
          {
            key: "window",
            label: quota
              ? `${bookingDatesLabel(eventType)} ${quota.weekNumber} of ${quota.weekCount}`
              : bookingDatesLabel(eventType),
            value: formatAllowedRange(gridZone, allowedStart, allowedEnd),
            emphasis: true,
          },
        ]
      : []),
    ...(classRun
      ? [
          {
            key: "run",
            label: "First and last session",
            value:
              classRun.first === classRun.last
                ? classRun.first
                : `${classRun.first} – ${classRun.last}`,
            title: "The picks that are not saved yet are counted.",
          },
        ]
      : []),
    ...(quota
      ? [
          ...(allowedStart && allowedEnd
            ? []
            : [
                {
                  key: "week",
                  label: "Plan week",
                  value: `${quota.weekNumber} of ${quota.weekCount}`,
                },
              ]),
          {
            key: "plan-end",
            label: "Plan ends",
            value: formatDateLabel(
              lastInstantBefore(new Date(quota.planEndsAt)),
              { zone: gridZone },
            ),
          },
        ]
      : []),
    ...(leadMs
      ? [
          {
            key: "earliest",
            label: "Earliest start",
            value: formatDateTimeLabel(new Date(nowMs + leadMs), {
              zone: gridZone,
            }),
            title: `Times need ${leadLabel(leadMs)} notice, so nothing before this can be picked.`,
          },
        ]
      : []),
  ];
  /** "Thu 13 Nov · 6:30 pm – 7:30 pm" in the grid's zone. */
  const sessionLabel = (start: Date, end: Date) =>
    `${formatDayLabel(start, { zone: gridZone })} · ${timeRange(start, end, gridZone, { clock: "grid" })}`;
  const trayAttention: TrayAttention[] = attention.map((session) => ({
    key: String(session.startMs),
    label: sessionLabel(new Date(session.startMs), new Date(session.endMs)),
    onJump: () => {
      setView("week");
      setJumpTo(new Date(session.startMs).toISOString());
    },
  }));
  const trayPicks: TrayPick[] = splitIntoSessions(
    selectedSlots,
    slotsPerSession,
  ).map((session) => {
    const label = sessionLabel(session.start, session.end);
    return {
      key: `${session.start.toISOString()}/${session.end.toISOString()}`,
      label,
      onRemove: isAllocating
        ? undefined
        : () => removeSlots(sessionAtomsAt(session.start.getTime())),
    };
  });
  const trayMeters: TrayMeter[] = [
    ...(quota
      ? [
          {
            // The week taking picks: the next one once this one is full.
            label: "Open week",
            value: quotaFooterText(quota, gridZone),
            fraction: quota.capacity > 0 ? quota.filled / quota.capacity : 0,
          },
        ]
      : []),
    ...(entitlement
      ? [
          {
            label: "Plan total",
            value: placedValue(
              entitlement.held,
              entitlement.total,
              pickedSessions,
            ),
          },
        ]
      : []),
    ...(classAdds
      ? [
          {
            label: "Plan total",
            value: placedValue(
              classAdds.scheduled,
              classAdds.total,
              pickedSessions,
            ),
          },
        ]
      : []),
    ...(perDayCap
      ? [
          {
            label: "Per day",
            value: `At most ${sessionsPhrase(perDayCap)}`,
          },
        ]
      : []),
  ];
  const statusNotes =
    footerZone.limits || freshness.label ? (
      <>
        {footerZone.limits && (
          <span title={footerZone.limits.title}>{footerZone.limits.label}</span>
        )}
        {freshness.label && (
          <span
            className={cn(
              "font-medium",
              freshness.failed || freshness.freshness === "stale"
                ? "text-red-700 dark:text-red-400"
                : "text-amber-800 dark:text-amber-400",
            )}
            title={
              freshness.failed
                ? "The background refresh is failing. The times shown are the last ones that loaded — reload or try again in a moment."
                : "This calendar refreshes about once a minute. Times are re-checked when you save them, so an old view can cost a click but cannot double-book."
            }
          >
            {freshness.label}
          </span>
        )}
      </>
    ) : null;

  // The stored dates of a class start at its first scheduled session.
  const trayWarnings =
    classAdds && allowedStart
      ? [
          ...(warnings ?? []),
          `This class's dates start at its first scheduled session, ${formatDateTimeLabel(allowedStart, { zone: gridZone })}. A new session can't be placed before it.`,
        ]
      : warnings;

  const footerText = (() => {
    try {
      if (eventType === "mentorship") {
        return mentorshipFooterText({
          selectedSlots,
          allowedStart,
          allowedEnd,
          sessionsPerWeek,
          sessionDurationInHours,
          totalSessions,
          pastEventSlotCount,
          maxSlots: slotLimits.totalSessions,
          schedulingTimezone: effectiveSchedulingTz ?? undefined,
          entitlement,
          zone: gridZone,
        });
      }
      if (eventType === "class") {
        return classFooterText({
          selectedSlots,
          sessionDurationInHours,
          totalSessions: classAdds ? classAdds.total : slotLimits.totalSessions,
          doneSessions:
            classPlan === null
              ? Math.floor(pastEventSlotCount / slotsPerSession)
              : keptDone,
          imminentSessions: keptSessions.length - keptDone,
          scheduledSessions: classAdds ? classAdds.scheduled : 0,
        });
      }
      const duration =
        eventType === "consultation" || eventType === "webinar"
          ? durationInHours
          : sessionDurationInHours;
      const totalMinutes =
        calculateRequiredSlots(
          eventType,
          durationInMonths,
          sessionsPerWeek,
          duration,
        ) * 30;
      const chosenMinutes = selectedSlots.length * 30;
      if (chosenMinutes === 0)
        return `Pick a ${formatDurationLabel(totalMinutes)} time`;
      if (chosenMinutes >= totalMinutes)
        return `${formatDurationLabel(totalMinutes)} picked`;
      return `${formatDurationLabel(chosenMinutes)} of ${formatDurationLabel(totalMinutes)} picked · pick ${formatDurationLabel(totalMinutes - chosenMinutes)} more`;
    } catch (footerError) {
      captureClientException(
        footerError instanceof Error
          ? footerError
          : new Error(String(footerError)),
        { tags: { subsystem: "client" } },
      );
      return `${pickedSessions} of ${neededSessions} times picked`;
    }
  })();

  return (
    <div className={cn("flex min-h-0 flex-col gap-4", className)}>
      {configWarning && (
        <div className="shrink-0 rounded-md border border-yellow-200 bg-yellow-50 px-4 py-3">
          <p className="text-sm text-yellow-800">{configWarning}</p>
        </div>
      )}

      <SchedulingContextBar
        className="shrink-0"
        chips={contextBarChips}
        trailing={
          showZoneSwitch ? (
            <ZoneSwitch
              className="shrink-0"
              zone={gridZone}
              usingDeviceZone={canSwitchZone && usingDeviceZone}
              canSwitch={canSwitchZone}
              onToggle={() => setUsingDeviceZone((value) => !value)}
              times={weekTimes}
            />
          ) : (
            zoneSwitch && (
              <ZoneSwitch
                className="shrink-0"
                zone={zoneSwitch.zone}
                usingDeviceZone={zoneSwitch.usingDeviceZone}
                canSwitch={zoneSwitch.canSwitch}
                onToggle={zoneSwitch.toggle}
                times={weekTimes}
              />
            )
          )
        }
      />

      {refreshFailed && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
          <span className="flex-1">
            We couldn&apos;t refresh this calendar. The times below are the last
            ones that loaded.
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refetchAvailability()}
          >
            Try again
          </Button>
        </div>
      )}

      {eventSlotsFailed && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
          <span className="flex-1">
            This booking&apos;s own sessions didn&apos;t load, so they may show
            as booked and limits can&apos;t be checked yet.
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refetchEventSlots()}
          >
            Try again
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-4 xl:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
          {!showTray && legend}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 sm:gap-4">
            <div className="flex gap-2">
              <Button
                variant={view === "week" ? "default" : "outline"}
                size="sm"
                onClick={() => setView("week")}
                aria-pressed={view === "week"}
              >
                Week
              </Button>
              <Button
                variant={view === "month" ? "default" : "outline"}
                size="sm"
                onClick={() => setView("month")}
                aria-pressed={view === "month"}
              >
                Month
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                aria-label={
                  view === "week" ? "Previous week" : "Previous month"
                }
                onClick={() =>
                  setCurrentDate(
                    view === "week"
                      ? subWeeks(currentDate, 1)
                      : subMonths(currentDate, 1),
                  )
                }
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <div className="min-w-0 text-center text-sm font-bold sm:min-w-[150px] sm:text-lg">
                {view === "week"
                  ? formatDateRangeLabel(
                      startOfWeek(currentDate, { weekStartsOn }),
                      endOfWeek(currentDate, { weekStartsOn }),
                    )
                  : formatMonthLabel(currentDate)}
              </div>
              <Button
                variant="outline"
                size="sm"
                aria-label={view === "week" ? "Next week" : "Next month"}
                onClick={() =>
                  setCurrentDate(
                    view === "week"
                      ? addWeeks(currentDate, 1)
                      : addMonths(currentDate, 1),
                  )
                }
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCurrentDate(calendarDayOf(now, gridZone))}
                disabled={
                  view === "week"
                    ? todayIndex >= 0
                    : isSameMonth(currentDate, calendarDayOf(now, gridZone))
                }
                title="Jump to today"
              >
                <CalendarCheck className="h-4 w-4 sm:mr-1" />
                <span className="hidden sm:inline">Today</span>
              </Button>
            </div>

            <div className="flex items-center gap-2">
              {showTray && legend && view === "week" && (
                <SlotKeyButton>
                  {legend}
                  {allowedStart && allowedEnd && (
                    <p className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span
                        aria-hidden
                        className="w-3.5 shrink-0 border-t-2 border-foreground"
                      />
                      Heavy line: where this booking&apos;s dates start and end
                    </p>
                  )}
                  {proposedPieces.length > 0 && (
                    <p className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span
                        aria-hidden
                        className={cn(
                          "h-3.5 w-3.5 shrink-0 rounded-sm",
                          PROPOSED_OUTLINE_CLASS,
                        )}
                      />{" "}
                      Dotted outline: a time already proposed to a learner. It
                      isn&apos;t held
                    </p>
                  )}
                </SlotKeyButton>
              )}
              {mode === "allocate" && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={clearSlots}
                  disabled={isAllocating || selectedSlots.length === 0}
                >
                  <RotateCcw className="mr-2 h-4 w-4" />
                  Clear selection
                </Button>
              )}
            </div>
          </div>

          {view === "week" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <ProposedOutsideHours
                note={proposedOutside}
                className="mb-1 shrink-0"
              />
              {allDead && weekLoaded && (
                <p
                  role="status"
                  className="mb-1 shrink-0 rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground"
                >
                  {weekCells.outsidePeriod.some(Boolean)
                    ? "Nothing this week falls inside this booking's dates. Every hour is shown so you can see where the days are."
                    : "Nothing is published this week. Every hour is shown so you can see where the days are."}
                </p>
              )}
              <WeekGrid
                days={weekDates}
                axis={rowModel.axis}
                matrix={weekCells.matrix}
                tracks={tracks}
                onReveal={revealRows}
                blocks={blocks}
                dayFits={mode === "view" ? undefined : dayFits}
                ghost={ghost}
                onPreview={setPreviewStart}
                todayIndex={todayIndex}
                inPeriodDays={periodDays}
                nowAtomStartMs={nowAtom.start.getTime()}
                nowFraction={nowAtom.fraction}
                focus={gridFocus}
                zone={gridZone}
                readOnly={mode === "view"}
                audience={audience}
                refreshing={refreshing}
                tooltipOf={tooltipOf}
                pickNotes={pickNotes}
                proposed={proposedPieces}
                onActivate={handleCellActivate}
                onFocusChange={setGridFocus}
                onPageWeek={pageWeek}
                gridRef={setWeekGridEl}
                pageScroll={pageScroll}
                label="Available half-hour times"
              />
            </div>
          ) : (
            renderMonthView()
          )}

          {!showTray && statusNotes && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
              {statusNotes}
            </div>
          )}
        </div>

        {showTray && (
          <SessionTray
            pageScroll={pageScroll}
            heading={
              selectedSlots.length === 0 ? (
                footerText
              ) : (
                <button
                  type="button"
                  onClick={scrollToSelection}
                  className="text-left underline decoration-dotted underline-offset-4 hover:decoration-solid"
                  title="Go to selection"
                >
                  {footerText}
                </button>
              )
            }
            picked={pickedSessions}
            needed={neededSessions}
            picks={trayPicks}
            meters={trayMeters}
            warnings={trayWarnings}
            attention={trayAttention}
            shortage={shortage}
            waysForward={
              mode === "allocate" ? (
                <>
                  {outsideHoursAllowed && (
                    <div className="flex items-start gap-2">
                      <Checkbox
                        id={outsideHoursId}
                        className="mt-0.5"
                        checked={placingOutside}
                        disabled={isAllocating}
                        aria-describedby={`${outsideHoursId}-hint`}
                        onCheckedChange={(checked) =>
                          setPlacingOutside(checked === true)
                        }
                      />
                      <div className="space-y-0.5">
                        <Label
                          htmlFor={outsideHoursId}
                          className="text-xs font-semibold leading-tight"
                        >
                          Place outside my hours
                        </Label>
                        <p
                          id={`${outsideHoursId}-hint`}
                          className="text-muted-foreground"
                        >
                          For this booking only. Your published hours do not
                          change.
                        </p>
                      </div>
                    </div>
                  )}
                  <a
                    href={`/dashboard/expert/${encodeURIComponent(expertId)}/availability`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Edit my hours
                    <ExternalLink aria-hidden className="h-3 w-3" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </>
              ) : undefined
            }
            actionsNote={
              savesPart
                ? restLaterNote(eventType, missingSessions)
                : nothingToPlace
            }
            status={statusNotes}
            liveText={
              nothingToPlace ??
              `${lastPickText}${pickedSessions} of ${neededSessions} ${neededSessions === 1 ? "time" : "times"} picked`
            }
            actions={
              showAllocationButtons && mode === "allocate" ? (
                <>
                  {onClose && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        // Cancelling gives the picks up, the saved ones included.
                        discardDraft();
                        clearSlots();
                        onClose();
                      }}
                      disabled={isAllocating}
                    >
                      Cancel
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => autoAllocate(availableSlots)}
                    disabled={
                      isAllocating || nothingFits || nothingToPlace !== null
                    }
                    title={autoScheduleHint}
                  >
                    <Zap className="mr-2 h-4 w-4" />
                    {eventType === "mentorship"
                      ? "Auto-schedule this week"
                      : "Auto-schedule"}
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() =>
                      void manualAllocate(
                        savesPart ? { allowPartial: true } : undefined,
                      )
                    }
                    disabled={manualBlockedReason !== null}
                    title={manualBlockedReason ?? "Save the picked times."}
                  >
                    <Users className="mr-2 h-4 w-4" />
                    {isAllocating ? "Saving…" : saveLabel}
                  </Button>
                </>
              ) : undefined
            }
          />
        )}
      </div>

      <PartialOfferDialog
        offer={partialOffer}
        eventType={eventType}
        zone={gridZone}
        busy={isAllocating}
        onDismiss={dismissPartialOffer}
        onConfirm={(offer, otherTimes) => {
          if (offer.mode === "manual") {
            void manualAllocate({ allowPartial: true });
          } else if (offer.shortPlan && otherTimes.length > 0) {
            // The times the dialog showed, not a second search's.
            void manualAllocate({
              allowPartial: true,
              slots: sessionSlotsOf(
                [...offer.shortPlan.placedStarts, ...otherTimes],
                slotsPerSession,
              ),
            });
          } else {
            void autoAllocate(availableSlots, { allowPartial: true });
          }
        }}
      />
    </div>
  );
}
