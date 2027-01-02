"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type MutableRefObject,
} from "react";
import { Check, ChevronDown } from "lucide-react";

import { NotifyWhenFreeButton } from "@/components/booking/NotifyWhenFreeButton";
import { Switch } from "@/components/ui/switch";
import { useWidthStep } from "@/hooks/use-width-step";
import { useNowTick } from "@/hooks/use-now-tick";
import { BACKUP_INTEREST_CAP } from "@/lib/booking/interest/backup-interest-list";
import {
  dayPeriodOf,
  monthSummary,
  optionsForDay,
  singleTimeLeadMs,
  takenTimes,
  takenTimesToggleLabel,
  type AvailabilityWindowRef,
  type DayOptionsInput,
  type DayPeriod,
  type FullDays,
  type PickerAudience,
  type SingleSessionOption,
  type SingleTimePurpose,
  SINGLE_SESSION_STATE_LABEL,
} from "@/lib/scheduling/single-session-options";
import {
  AVAILABILITY_READ_FAILED_MESSAGE,
  useAvailabilityMonth,
  type AvailabilityEvent,
} from "@/lib/scheduling/use-availability-window";
import { useJustTaken } from "@/lib/scheduling/use-just-taken";
import { SLOT_STATUS_TOKENS } from "@/lib/scheduling/interval-status-tokens";
import type { GridLead } from "@/lib/scheduling/allocationService";
import { DISPLAY_LOCALE, formatClockTime } from "@/lib/time/display";
import { calendarDateKey, calendarDayOf } from "@/lib/time/grid-zone";
import { canonicalZone } from "@/lib/time/viewer-zone";
import { cn } from "@/utils/tailwind";
import { noLengthFreeInMonths } from "@/lib/scheduling/no-free-time";
import { MonthGrid } from "./MonthGrid";
import { PICKER_TOKENS, type PickerTheme } from "./single-time-theme";
import { timeRangeParts } from "@/lib/time/time-range";

export interface SingleTimeValue {
  startsAt: string;
  endsAt: string;
  /** A buyer's pick carries the availability row it was cut from. */
  window?: AvailabilityWindowRef;
}

export interface SingleTimePickerProps {
  /** The host whose published hours and bookings decide the times. */
  expertId: string;
  sessionMinutes: number;
  /** The viewer's zone: every day and label is drawn in it. */
  zone: string;
  theme: PickerTheme;
  /** A buyer books inside published hours; a host may place an event outside them. */
  audience: PickerAudience;
  /** The writer the pick goes to, which sets the lead. */
  purpose: SingleTimePurpose;
  /** For a request or an allocation: whether nothing is left to pay. */
  settled?: boolean;
  allowedStart?: Date;
  allowedEnd?: Date;
  /** The last instant the pick may start (a make-up's deadline); the session may end after it. */
  latestStart?: Date;
  /** Days on which the event being placed takes no more sessions; their times are not offered. */
  fullDays?: FullDays;
  /** The writer refuses a time outside the host's published hours, so none is offered. */
  ownHoursOnly?: boolean;
  /** The viewer is the expert, so each time they have proposed to a learner says so. */
  proposals?: boolean;
  /** Times the moving event's other sessions keep. */
  staying?: readonly { startMs: number; endMs: number }[];
  /** The viewer as a learner, so their own busy times read taken. */
  learnerUserId?: string;
  /** Offer times the buyer holds only a class or webinar seat at: the door asks them before it books. */
  overOwnSeats?: boolean;
  /** The event being placed or moved: a move frees its own sessions. */
  event?: AvailabilityEvent;
  /**
   * Starts the booking door reported as held by someone else, each with when it
   * said so; a grid read newer than that answers for the start again. A new one opens the taken list.
   */
  heldStarts?: ReadonlyMap<number, number>;
  /** The plan a "Notify me" on a taken time registers for; `onSignIn` is set for a signed-out visitor. */
  notifyPlan?: {
    planKind: "CONSULTATION" | "MENTORSHIP";
    planId: string;
    onSignIn?: (window: SingleTimeValue) => void;
  };
  /** A taken time to bring into view with the taken list open (back from sign-in). */
  revealTakenAt?: string | null;
  /** Set to true to send the next read past the browser cache once. */
  bypassRef?: MutableRefObject<boolean>;
  value: SingleTimeValue | null;
  onChange: (value: SingleTimeValue | null) => void;
  className?: string;
  /** Extra classes per pane, so a stepped dialog can show one pane at a time on a phone. */
  paneClassNames?: { month?: string; times?: string };
}

export const TIME_JUST_TAKEN_MESSAGE =
  "That time was just taken — pick another.";

const TIME_VIEWER_BUSY_MESSAGE =
  "You are already busy at that time — pick another.";

const TIME_COHOST_CLOSED_MESSAGE =
  "That time is now outside a co-host's hours — pick another.";

const PERIODS: readonly DayPeriod[] = ["Morning", "Afternoon", "Evening"];

/** The picker's own width that fits the 22rem month, the gap and a two-column times pane in one row. */
const MOVE_LEAD: GridLead = { purpose: "reschedule" };
const SIDE_BY_SIDE_STEPS = [700] as const;
/** The times list width that fits 2..6 columns of 7.5rem buttons with 0.5rem gaps. */
const TIME_COLUMN_STEPS = [248, 376, 504, 632, 760] as const;
const TIME_COLUMNS = [
  "grid-cols-1",
  "grid-cols-2",
  "grid-cols-3",
  "grid-cols-4",
  "grid-cols-5",
  "grid-cols-6",
] as const;
/** Stacked, the times share the month's width, so they stop at four columns. */
const MAX_TIME_COLUMNS = { stacked: 4, sideBySide: 6 } as const;

const DAY_HEADING = new Intl.DateTimeFormat(DISPLAY_LOCALE, {
  weekday: "long",
  day: "numeric",
  month: "long",
});
const MONTH_NAME = new Intl.DateTimeFormat(DISPLAY_LOCALE, { month: "long" });
const SHORT_DAY = new Intl.DateTimeFormat(DISPLAY_LOCALE, {
  weekday: "short",
  day: "numeric",
  month: "short",
});

/** "9:30 am to 10:30 am", for a label that is read out. */
function timeInWords(
  { startMs, endMs }: Readonly<{ startMs: number; endMs: number }>,
  zone: string,
): string {
  const { from, to } = timeRangeParts(
    new Date(startMs),
    new Date(endMs),
    zone,
    {
      clock: "grid",
    },
  );
  return `${from} to ${to}`;
}

const keyToDay = (key: string) => {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day, 12);
};
const monthStartOf = (day: Date) =>
  new Date(day.getFullYear(), day.getMonth(), 1, 12);
const daysOfMonth = (month: Date) =>
  Array.from(
    {
      length: new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate(),
    },
    (_, i) => new Date(month.getFullYear(), month.getMonth(), i + 1, 12),
  );
const sameMonth = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();

const STATE_WORDS: Record<
  PickerAudience,
  Record<SingleSessionOption["state"], string>
> = {
  buyer: {
    free: "free",
    taken: "taken",
    contended: "taken, someone else is booking it",
    "outside-hours": "outside the expert's hours",
    "outside-cohost-hours": "outside a co-host's hours",
    "too-soon": "too soon",
  },
  host: {
    free: "free",
    taken: "booked",
    contended: "taken",
    "outside-hours": "outside your hours",
    "outside-cohost-hours": "outside a co-host's hours",
    "too-soon": "too soon",
  },
};

const VISIBLE_TAG: Partial<
  Record<PickerAudience, Partial<Record<SingleSessionOption["state"], string>>>
> = {
  host: {
    taken: SINGLE_SESSION_STATE_LABEL.taken,
    "outside-hours": SINGLE_SESSION_STATE_LABEL["outside-hours"],
    "outside-cohost-hours": SINGLE_SESSION_STATE_LABEL["outside-cohost-hours"],
  },
};

/**
 * Pick one time for one session: a month on the left, the chosen day's times
 * on the right, stacked when the picker itself is under 700 px wide; side by
 * side the month stops at 30rem and the times take the rest. Controlled;
 * the caller owns the button that acts on the pick. A pick the latest read
 * shows gone is cleared and the pane says so.
 */
export function SingleTimePicker({
  expertId,
  sessionMinutes,
  zone,
  theme,
  audience,
  purpose,
  settled = true,
  allowedStart,
  allowedEnd,
  latestStart,
  fullDays,
  ownHoursOnly,
  proposals = audience === "host",
  staying,
  learnerUserId,
  overOwnSeats,
  event,
  heldStarts,
  notifyPlan,
  revealTakenAt = null,
  bypassRef,
  value,
  onChange,
  className,
  paneClassNames,
}: Readonly<SingleTimePickerProps>) {
  const tokens = PICKER_TOKENS[theme];
  const [measureRef, rootStep] =
    useWidthStep<HTMLDivElement>(SIDE_BY_SIDE_STEPS);
  const sideBySide = rootStep > 0;
  const [timesRef, timesStep] = useWidthStep<HTMLDivElement>(TIME_COLUMN_STEPS);
  const columnCount = Math.min(
    timesStep + 1,
    MAX_TIME_COLUMNS[sideBySide ? "sideBySide" : "stacked"],
  );
  const timeColumns = TIME_COLUMNS[columnCount - 1];
  const rootClass = cn(
    "grid w-full min-w-0",
    sideBySide
      ? "grid-cols-[minmax(22rem,min(30rem,40%))_minmax(0,1fr)] gap-8"
      : "grid-cols-1 gap-5",
    className,
  );
  const paneClass = cn(tokens.pane, sideBySide ? "p-6" : "p-4");
  // Days stay 40 px wide: (332 - 2 - 24 - 24) / 7 stacked, (352 - 2 - 40 - 24) / 7 at the 22rem minimum.
  const monthPaneClass = cn(
    tokens.pane,
    sideBySide ? "px-5 py-6" : "px-3 py-4",
  );
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const now = useNowTick(60_000);
  const nowMs = now.getTime();
  const leadMs = singleTimeLeadMs(purpose, settled);
  const allowedStartMs = allowedStart?.getTime();
  const allowedEndMs = allowedEnd?.getTime();
  const latestStartMs = latestStart?.getTime();
  const openFromMs = Math.max(nowMs + leadMs, allowedStartMs ?? 0);
  const today = calendarDayOf(now, zone);
  const firstOpenKey = calendarDateKey(
    calendarDayOf(new Date(openFromMs), zone),
  );
  // The last day with a start to offer: the earlier of the allowed end and the latest start.
  const lastOpenMs = Math.min(
    allowedEndMs === undefined ? Infinity : allowedEndMs - 1,
    latestStartMs ?? Infinity,
  );
  const lastOpenKey = Number.isFinite(lastOpenMs)
    ? calendarDateKey(calendarDayOf(new Date(lastOpenMs), zone))
    : null;

  const valueDayKey = value
    ? calendarDateKey(calendarDayOf(new Date(value.startsAt), zone))
    : null;
  const [pickedKey, setPickedKey] = useState<string | null>(valueDayKey);
  const [shownMonth, setShownMonth] = useState<Date | null>(
    valueDayKey ? monthStartOf(keyToDay(valueDayKey)) : null,
  );
  // A pick set from outside (a restored intent) brings its day into view.
  const [syncedValueKey, setSyncedValueKey] = useState(valueDayKey);
  if (valueDayKey !== syncedValueKey) {
    setSyncedValueKey(valueDayKey);
    if (valueDayKey) {
      setPickedKey(valueDayKey);
      setShownMonth(monthStartOf(keyToDay(valueDayKey)));
    }
  }
  const month = shownMonth ?? monthStartOf(keyToDay(firstOpenKey));
  const [showOutside, setShowOutside] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [takenOpen, setTakenOpen] = useState(false);
  const takenListId = useId();
  // A start the door newly refused: say so and show the taken times.
  const [seenHeld, setSeenHeld] = useState(heldStarts);
  if (heldStarts !== seenHeld) {
    setSeenHeld(heldStarts);
    if (
      [...(heldStarts?.keys() ?? [])].some((start) => !seenHeld?.has(start))
    ) {
      setNotice(TIME_JUST_TAKEN_MESSAGE);
      setTakenOpen(true);
    }
  }
  const [syncedReveal, setSyncedReveal] = useState<string | null>(null);
  if (revealTakenAt !== syncedReveal) {
    setSyncedReveal(revealTakenAt);
    if (revealTakenAt) {
      const key = calendarDateKey(calendarDayOf(new Date(revealTakenAt), zone));
      setPickedKey(key);
      setShownMonth(monthStartOf(keyToDay(key)));
      setTakenOpen(true);
    }
  }

  // A move is not bound by the booking horizon; every other pick reads the route's default.
  const lead = purpose === "reschedule" ? MOVE_LEAD : undefined;
  const query = useAvailabilityMonth({
    expertId,
    monthStart: month,
    timezone: mounted ? zone : null,
    learnerUserId,
    overOwnSeats,
    event,
    lead,
    proposals,
    bypassRef,
  });
  // A refusal overrides only a grid answer read before it.
  const readAt = query.dataUpdatedAt;
  const liveHeldStarts = useMemo(() => {
    const live = [...(heldStarts ?? [])]
      .filter(([, refusedAt]) => refusedAt >= readAt)
      .map(([start]) => start);
    return live.length > 0 ? new Set(live) : undefined;
  }, [heldStarts, readAt]);
  const input: DayOptionsInput = useMemo(
    () => ({
      audience,
      data: query.data,
      zone,
      sessionMinutes,
      nowMs,
      leadMs,
      heldStarts: liveHeldStarts,
      allowedStartMs,
      allowedEndMs,
      latestStartMs,
      fullDays,
      ownHoursOnly,
      staying,
    }),
    [
      audience,
      query.data,
      zone,
      sessionMinutes,
      nowMs,
      leadMs,
      liveHeldStarts,
      allowedStartMs,
      allowedEndMs,
      latestStartMs,
      fullDays,
      ownHoursOnly,
      staying,
    ],
  );
  const monthDays = useMemo(() => daysOfMonth(month), [month]);
  const summary = useMemo(
    () => (query.data ? monthSummary(monthDays, input) : null),
    [query.data, monthDays, input],
  );

  const isDisabled = useCallback(
    (day: Date) => {
      const key = calendarDateKey(day);
      return key < firstOpenKey || (lastOpenKey !== null && key > lastOpenKey);
    },
    [firstOpenKey, lastOpenKey],
  );
  const firstFreeKey = monthDays
    .map(calendarDateKey)
    .find((key) => key >= firstOpenKey && summary?.get(key) === true);
  const firstEnabledKey = monthDays
    .filter((day) => !isDisabled(day))
    .map(calendarDateKey)[0];
  const selectedKey = pickedKey ?? firstFreeKey ?? firstEnabledKey ?? null;
  const selectedDay = selectedKey ? keyToDay(selectedKey) : null;

  const options = useMemo(
    () =>
      selectedKey && query.data
        ? optionsForDay(keyToDay(selectedKey), input)
        : [],
    [selectedKey, query.data, input],
  );

  // The pick is re-read against the latest answer; a buyer's pick that is no
  // longer free, or a host's pick seen free that no longer is, is gone.
  const valueStartMs = value ? Date.parse(value.startsAt) : null;
  const valueReadable =
    valueDayKey !== null &&
    query.data !== undefined &&
    sameMonth(keyToDay(valueDayKey), month);
  const valueOption =
    valueReadable && valueStartMs !== null
      ? optionsForDay(keyToDay(valueDayKey), input).find(
          (option) => option.startMs === valueStartMs,
        )
      : undefined;
  const valueLive = valueOption?.selectable === true;
  // An availability save can re-id the row under a still-free time; the pick follows it.
  const liveWindowId = valueLive ? valueOption?.window?.id : undefined;
  const liveWindowType = valueLive ? valueOption?.window?.type : undefined;
  useEffect(() => {
    if (!value || !liveWindowId || !liveWindowType) return;
    if (
      value.window?.id === liveWindowId &&
      value.window.type === liveWindowType
    ) {
      return;
    }
    onChange({ ...value, window: { id: liveWindowId, type: liveWindowType } });
  }, [value, liveWindowId, liveWindowType, onChange]);
  const [seenLiveStart, setSeenLiveStart] = useState<number | null>(null);
  if (valueLive && valueStartMs !== seenLiveStart) {
    setSeenLiveStart(valueStartMs);
  }
  const stale =
    valueReadable &&
    !valueLive &&
    (audience === "buyer" || valueStartMs === seenLiveStart);
  const closedByCoHost = valueOption?.state === "outside-cohost-hours";
  const viewerBusyThen = valueOption?.viewerBusy === true;
  const dropTaken = useCallback(() => {
    onChange(null);
    if (viewerBusyThen) setNotice(TIME_VIEWER_BUSY_MESSAGE);
    else if (closedByCoHost) setNotice(TIME_COHOST_CLOSED_MESSAGE);
    else setNotice(TIME_JUST_TAKEN_MESSAGE);
    setTakenOpen(true);
  }, [onChange, closedByCoHost, viewerBusyThen]);
  const justTaken = useJustTaken(
    stale && value ? [value.startsAt] : [],
    dropTaken,
  );

  const needNextMonth =
    summary !== null &&
    !monthDays.some((day) => {
      const key = calendarDateKey(day);
      return key > (selectedKey ?? "") && summary.get(key) === true;
    });
  const nextMonthKey = calendarDateKey(
    new Date(month.getFullYear(), month.getMonth() + 1, 1, 12),
  );
  const nextMonthStart = useMemo(() => keyToDay(nextMonthKey), [nextMonthKey]);
  const canGoForward = lastOpenKey === null || nextMonthKey <= lastOpenKey;
  const nextQuery = useAvailabilityMonth({
    expertId,
    monthStart: nextMonthStart,
    timezone: mounted && needNextMonth && canGoForward ? zone : null,
    learnerUserId,
    overOwnSeats,
    event,
    lead,
  });
  /** The following month's first free day once it is read, whatever day is selected. */
  const followingFreeKey = useMemo(() => {
    if (!nextQuery.data) return null;
    const following = monthSummary(daysOfMonth(nextMonthStart), {
      ...input,
      data: nextQuery.data,
    });
    for (const [key, free] of following) {
      if (free && (lastOpenKey === null || key <= lastOpenKey)) return key;
    }
    return null;
  }, [nextQuery.data, input, lastOpenKey, nextMonthStart]);
  const nextFreeKey = useMemo(() => {
    if (!summary || !selectedKey) return null;
    for (const [key, free] of summary) {
      if (key > selectedKey && free) return key;
    }
    return followingFreeKey;
  }, [summary, selectedKey, followingFreeKey]);

  const shown = options.filter((option) => {
    if (audience === "buyer") return option.state === "free";
    if (option.state === "outside-hours") return showOutside;
    if (option.state === "outside-cohost-hours") {
      return showOutside || option.outsideHostHours !== true;
    }
    return option.state === "free" || option.state === "taken";
  });
  const justTakenRow =
    value && justTaken.has(value.startsAt) && valueDayKey === selectedKey
      ? {
          startMs: Date.parse(value.startsAt),
          endMs: Date.parse(value.endsAt),
        }
      : null;
  const freeCount = options.filter((option) => option.state === "free").length;
  const beyondHorizon =
    selectedKey !== null &&
    (query.data?.[selectedKey] ?? []).some(
      (atom) => atom.beyondHorizon === true,
    );
  const taken = audience === "buyer" ? takenTimes(options) : [];
  const outsideCount = options.filter(
    (option) => option.state === "outside-hours",
  ).length;
  // A buyer whose whole search found no time of this length is told so, once both months are read.
  const searchedNothing =
    audience === "buyer" &&
    summary !== null &&
    ![...summary.values()].some(Boolean) &&
    (!canGoForward ||
      (nextQuery.data !== undefined && followingFreeKey === null));
  const searchedMonths = canGoForward
    ? `${MONTH_NAME.format(month)} or ${MONTH_NAME.format(nextMonthStart)}`
    : MONTH_NAME.format(month);

  const pick = (option: SingleSessionOption) => {
    if (!option.selectable) return;
    setNotice(null);
    onChange({
      startsAt: new Date(option.startMs).toISOString(),
      endsAt: new Date(option.endMs).toISOString(),
      ...(option.window ? { window: option.window } : {}),
    });
  };
  // A pick belongs to the day on screen; moving to another day or month drops it.
  const changeMonth = (target: Date) => {
    setShownMonth(monthStartOf(target));
    setPickedKey(null);
    if (value) onChange(null);
  };
  const selectDay = (day: Date) => {
    const key = calendarDateKey(day);
    setPickedKey(key);
    if (!sameMonth(day, month)) setShownMonth(monthStartOf(day));
    if (value && key !== valueDayKey) onChange(null);
  };

  if (!mounted) {
    return (
      <div ref={measureRef} aria-busy="true" className={rootClass}>
        <div className={cn("h-80 animate-pulse rounded-xl", tokens.skeleton)} />
        <div className={cn("h-80 animate-pulse rounded-xl", tokens.skeleton)} />
      </div>
    );
  }

  const zoneName = canonicalZone(zone);
  const dayHeading = selectedDay ? DAY_HEADING.format(selectedDay) : "";
  const loading = query.isPending;
  const failed = query.isError && !query.data;
  const firstMonthKey = calendarDateKey(monthStartOf(keyToDay(firstOpenKey)));
  const canGoBack = calendarDateKey(month) > firstMonthKey;
  const timeClass = (option: SingleSessionOption, selected: boolean) =>
    cn(
      "flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm font-medium transition-colors",
      tokens.focus,
      selected && tokens.timeSelected,
      !selected && option.selectable && option.state === "free" && tokens.time,
      !selected && option.state === "outside-hours" && tokens.timeOutside,
      !option.selectable && tokens.timeUnavailable,
    );

  return (
    <div
      ref={measureRef}
      data-layout={sideBySide ? "side-by-side" : "stacked"}
      className={rootClass}
    >
      {/* Side by side the month hugs its grid; the times pane stretches to at least its height. */}
      <div
        className={cn(
          monthPaneClass,
          "min-w-0",
          sideBySide && "self-start",
          paneClassNames?.month,
        )}
      >
        <MonthGrid
          month={month}
          onMonthChange={changeMonth}
          selectedKey={selectedKey}
          onSelect={selectDay}
          today={today}
          isDisabled={isDisabled}
          freeDays={summary}
          marksLoading={loading}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          theme={theme}
        />
      </div>
      <section
        className={cn(paneClass, "min-w-0", paneClassNames?.times)}
        aria-busy={loading}
        aria-label="Times"
      >
        <h3 className={cn("text-base font-semibold", tokens.heading)}>
          {dayHeading}
        </h3>
        <p className={cn("mb-4 mt-0.5 text-xs", tokens.muted)} title={zoneName}>
          Times in {zoneName}
        </p>
        <p className="sr-only" aria-live="polite">
          {loading || failed
            ? ""
            : `${freeCount} free ${freeCount === 1 ? "time" : "times"} on ${dayHeading}`}
        </p>
        {audience === "host" && !ownHoursOnly && (
          <label
            className={cn(
              "mb-4 flex min-h-10 items-center justify-between gap-4 text-sm",
              tokens.heading,
            )}
          >
            <span>Show times outside my hours</span>
            <Switch checked={showOutside} onCheckedChange={setShowOutside} />
          </label>
        )}
        {audience === "host" && valueOption?.state === "outside-hours" && (
          <p
            className={cn(
              "mb-4 rounded-lg border px-3 py-2 text-sm",
              tokens.notice,
            )}
          >
            This time is outside your published hours. You can still use it.
          </p>
        )}
        {notice && (
          <p
            role="status"
            className={cn(
              "mb-4 rounded-lg border px-3 py-2 text-sm",
              tokens.notice,
            )}
          >
            {notice}
          </p>
        )}
        {loading && (
          <div className="space-y-2" data-testid="times-skeleton">
            {[0, 1, 2, 3].map((row) => (
              <div
                key={row}
                className={cn("h-11 animate-pulse rounded-lg", tokens.skeleton)}
              />
            ))}
          </div>
        )}
        {failed && (
          <div role="alert" className="space-y-3 py-6 text-center">
            <p className={cn("text-sm", tokens.heading)}>
              {AVAILABILITY_READ_FAILED_MESSAGE}
            </p>
            <button
              type="button"
              onClick={() => void query.refetch()}
              className={cn(
                "inline-flex min-h-10 items-center rounded-lg border px-4 text-sm font-medium",
                tokens.time,
                tokens.focus,
              )}
            >
              Retry
            </button>
          </div>
        )}
        {!loading && !failed && (
          <div
            ref={timesRef}
            className="max-h-[24rem] space-y-5 overflow-y-auto pr-1"
          >
            {freeCount === 0 && (
              <div className="space-y-3 py-4">
                <p className={cn("text-sm", tokens.heading)}>
                  {beyondHorizon
                    ? SLOT_STATUS_TOKENS.beyondHorizon.hint
                    : "No free times on this day"}
                </p>
                {searchedNothing && !beyondHorizon && (
                  <p className={cn("text-sm", tokens.muted)}>
                    {noLengthFreeInMonths(sessionMinutes, searchedMonths)}
                  </p>
                )}
                {nextFreeKey && (
                  <button
                    type="button"
                    onClick={() => selectDay(keyToDay(nextFreeKey))}
                    className={cn(
                      "inline-flex min-h-10 items-center rounded-lg border px-4 text-sm font-medium",
                      tokens.time,
                      tokens.focus,
                    )}
                  >
                    Next free: {SHORT_DAY.format(keyToDay(nextFreeKey))}
                  </button>
                )}
              </div>
            )}
            {PERIODS.map((period) => {
              const rows = shown.filter(
                (option) => dayPeriodOf(option.startMs, zone) === period,
              );
              const ghost =
                justTakenRow &&
                dayPeriodOf(justTakenRow.startMs, zone) === period
                  ? justTakenRow
                  : null;
              if (rows.length === 0 && !ghost) return null;
              return (
                <div key={period} role="group" aria-label={period}>
                  <p
                    className={cn(
                      "mb-2 text-xs font-medium uppercase tracking-wide",
                      tokens.muted,
                    )}
                  >
                    {period}
                  </p>
                  <div className={cn("grid gap-2", timeColumns)}>
                    {ghost && (
                      <div
                        data-just-taken="true"
                        aria-label={`${timeInWords(ghost, zone)}, just taken`}
                        className={cn(
                          "flex min-h-11 items-center justify-between rounded-lg border px-3 py-2 text-sm line-through",
                          tokens.timeUnavailable,
                        )}
                      >
                        <span>
                          {formatClockTime(new Date(ghost.startMs), { zone })}
                        </span>
                        <span className="text-xs no-underline">Just taken</span>
                      </div>
                    )}
                    {rows.map((option) => {
                      const selected =
                        value !== null && valueStartMs === option.startMs;
                      const start = formatClockTime(new Date(option.startMs), {
                        zone,
                      });
                      const tag = VISIBLE_TAG[audience]?.[option.state];
                      return (
                        <div key={option.startMs} className="space-y-1">
                          <button
                            type="button"
                            aria-pressed={selected}
                            aria-disabled={!option.selectable || undefined}
                            aria-label={[
                              `${timeInWords(option, zone)}, ${STATE_WORDS[audience][option.state]}`,
                              option.proposed,
                            ]
                              .filter(Boolean)
                              .join(". ")}
                            data-state={option.state}
                            onClick={() => pick(option)}
                            className={timeClass(option, selected)}
                          >
                            <span>{start}</span>
                            {selected ? (
                              <Check aria-hidden="true" className="h-4 w-4" />
                            ) : (
                              tag && <span className="text-xs">{tag}</span>
                            )}
                          </button>
                          {option.proposed && (
                            <p className={cn("text-xs", tokens.muted)}>
                              {option.proposed}, not held
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {taken.length > 0 && (
              <div className="space-y-2">
                <button
                  type="button"
                  aria-expanded={takenOpen}
                  aria-controls={takenListId}
                  onClick={() => setTakenOpen((open) => !open)}
                  className={cn(
                    "inline-flex min-h-10 items-center gap-1 rounded-sm text-sm font-medium underline-offset-4 hover:underline",
                    tokens.heading,
                    tokens.focus,
                  )}
                >
                  {takenTimesToggleLabel(taken.length, takenOpen)}
                  <ChevronDown
                    aria-hidden="true"
                    className={cn(
                      "h-4 w-4 transition-transform",
                      takenOpen && "rotate-180",
                    )}
                  />
                </button>
                {takenOpen && (
                  <div id={takenListId} className="space-y-2">
                    {notifyPlan && (
                      <p className={cn("text-xs", tokens.muted)}>
                        You can wait on up to {BACKUP_INTEREST_CAP} times.
                      </p>
                    )}
                    <ul className="space-y-2">
                      {taken.map((option) => {
                        const start = formatClockTime(
                          new Date(option.startMs),
                          { zone },
                        );
                        const takenSlot: SingleTimeValue = {
                          startsAt: new Date(option.startMs).toISOString(),
                          endsAt: new Date(option.endMs).toISOString(),
                        };
                        const onSignIn = notifyPlan?.onSignIn;
                        return (
                          <li
                            key={option.startMs}
                            data-state={option.state}
                            className={cn(
                              "flex min-h-10 flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm",
                              tokens.takenRow,
                            )}
                          >
                            <span>
                              {timeInWords(option, zone)}
                              <span className="sr-only">
                                , {STATE_WORDS.buyer[option.state]}
                              </span>
                            </span>
                            {option.viewerBusy && (
                              <span className={cn("text-xs", tokens.muted)}>
                                You are already busy then
                              </span>
                            )}
                            {notifyPlan && !option.viewerBusy && (
                              <NotifyWhenFreeButton
                                window={{
                                  expertProfileId: expertId,
                                  windowStart: takenSlot.startsAt,
                                  windowEnd: takenSlot.endsAt,
                                  planKind: notifyPlan.planKind,
                                  planId: notifyPlan.planId,
                                }}
                                timeLabel={start}
                                onSignIn={
                                  onSignIn
                                    ? () => onSignIn(takenSlot)
                                    : undefined
                                }
                                errorClassName={tokens.error}
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </div>
            )}
            {audience === "host" && !showOutside && outsideCount > 0 && (
              <p className={cn("text-xs", tokens.muted)}>
                {outsideCount} more{" "}
                {outsideCount === 1 ? "time is" : "times are"} outside your
                hours.
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
