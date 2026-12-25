"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Panel } from "@/components/dashboard/Panel";
import {
  WEEK_DAY_KEYS,
  bookedSegments,
  clockLabel,
  dayName,
  nextDayKey,
  weekSegments,
  type AddRangeResult,
  type BookedTime,
  type WeekSegment,
} from "@/utils/schedule/week-calendar";
import { getSlotStatistics } from "@/utils/scheduling-engine/interval-validation";
import type { SlotsType } from "@/utils/schedule/types";
import { cn } from "@/utils/tailwind";

/** One half hour on screen, so an hour is a 40px target. */
const CELL = 20;
const CELLS = 48;
const px = (minutes: number) => (minutes / 30) * CELL;

const SHOWN_KEY = "fw.availability.calendar";
const SHOWN_EVENT = "fw:availability-calendar";
// Keeps the toggle working where localStorage throws.
let shownInMemory: boolean | null = null;

function subscribeShown(notify: () => void): () => void {
  const onStorage = () => {
    shownInMemory = null;
    notify();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(SHOWN_EVENT, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(SHOWN_EVENT, notify);
  };
}

function readShown(): boolean {
  try {
    const stored = window.localStorage.getItem(SHOWN_KEY);
    if (stored !== null) return stored === "1";
  } catch {
    // Private mode: fall through to the memory copy.
  }
  return (
    shownInMemory ?? window.matchMedia?.("(min-width: 768px)").matches ?? false
  );
}

/** Whether the calendar is shown, remembered on this device; open on wide screens until chosen. */
export function useCalendarShown(): [boolean, (next: boolean) => void] {
  const shown = useSyncExternalStore(subscribeShown, readShown, () => false);
  const setShown = useCallback((next: boolean) => {
    shownInMemory = next;
    try {
      window.localStorage.setItem(SHOWN_KEY, next ? "1" : "0");
    } catch {
      // The memory copy still applies.
    }
    window.dispatchEvent(new Event(SHOWN_EVENT));
  }, []);
  return [shown, setShown];
}

/** "6 h" for the hours that start on a day, or "Closed". */
const dayHours = (slots: SlotsType, day: string) => {
  if (!slots[day]?.length) return "Closed";
  const { totalDurationHours } = getSlotStatistics({ [day]: slots[day] });
  return `${totalDurationHours} h`;
};

const segmentName = (
  segment: WeekSegment,
  rowStart: number,
  rowEnd: number,
) => {
  const where = dayName(segment.column);
  const overlap = segment.overlaps ? ", overlaps other hours" : "";
  if (segment.carried) {
    return `${where}, until ${clockLabel(segment.to)}, continued from ${dayName(segment.day)}${overlap}`;
  }
  const overnight =
    rowEnd > 24 * 60 ? ` ${dayName(nextDayKey(segment.day))}` : "";
  return `${where}, ${clockLabel(rowStart)} to ${clockLabel(rowEnd)}${overnight}${overlap}`;
};

interface Drag {
  day: string;
  from: number;
  to: number;
}

const cellAt = (event: ReactPointerEvent<HTMLElement>) => {
  const top = event.currentTarget.getBoundingClientRect().top;
  const cell = Math.floor((event.clientY - top) / CELL);
  return Math.max(0, Math.min(CELLS - 1, cell));
};

export interface WeekCalendarProps {
  id?: string;
  weeklySlots: SlotsType;
  /** The schedule's zone, which the booked times are placed in. */
  timezone: string;
  /** Null when they could not be read. */
  bookings: readonly BookedTime[] | null;
  selected: { day: string; index: number } | null;
  /** A block was chosen. */
  onSelect: (day: string, index: number) => void;
  /** A drag made or widened this row. */
  onAdded: (day: string, index: number) => void;
  onAddRange: (day: string, from: number, to: number) => AddRangeResult;
}

/**
 * The week over all 24 hours, drawn from the same rows as the day list below
 * it. A mouse drag on a day adds hours; touch only scrolls and opens rows, and
 * everything here can also be done in the rows.
 */
export function WeekCalendar({
  id,
  weeklySlots,
  timezone,
  bookings,
  selected,
  onSelect,
  onAdded,
  onAddRange,
}: Readonly<WeekCalendarProps>) {
  const hintId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const settled = useRef(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [problem, setProblem] = useState("");

  const segments = useMemo(() => weekSegments(weeklySlots), [weeklySlots]);
  const booked = useMemo(
    () => bookedSegments(bookings ?? [], timezone),
    [bookings, timezone],
  );
  const starts = segments.filter((s) => !s.carried).map((s) => s.from);
  const firstStart = starts.length > 0 ? Math.min(...starts) : null;

  // Opens an hour above the first working hour, or at 7 am for an empty week.
  useEffect(() => {
    if (settled.current || !scroller.current) return;
    scroller.current.scrollTop = Math.max(0, px((firstStart ?? 480) - 60));
    if (firstStart !== null) settled.current = true;
  }, [firstStart]);

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrag(null);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [dragging]);

  const rowSpanOf = (segment: WeekSegment) => {
    const own = segments.filter(
      (s) => s.day === segment.day && s.index === segment.index,
    );
    const head = own.find((s) => !s.carried) ?? segment;
    const tail = own.find((s) => s.carried);
    return [head.from, tail ? 24 * 60 + tail.to : head.to] as const;
  };

  const start = (event: ReactPointerEvent<HTMLDivElement>, day: string) => {
    settled.current = true;
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("button")) {
      return;
    }
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
    const cell = cellAt(event);
    setProblem("");
    setDrag({ day, from: cell, to: cell });
  };

  const finish = (event: ReactPointerEvent<HTMLDivElement>, day: string) => {
    if (drag?.day !== day) return;
    const to = cellAt(event);
    setDrag(null);
    const result = onAddRange(
      day,
      Math.min(drag.from, to) * 30,
      (Math.max(drag.from, to) + 1) * 30,
    );
    if ("problem" in result) setProblem(result.problem);
    else onAdded(day, result.index);
  };

  return (
    <Panel>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border px-4 py-3 text-sm sm:px-5">
        <p id={hintId} className="text-muted-foreground">
          <span className="hidden md:inline">
            Drag on a day to add hours. For overnight hours, set the times
            below.
          </span>
          <span className="md:hidden">
            Tap a block to edit it. Add hours in the days below.
          </span>
        </p>
        <ul className="flex gap-4 text-[13px]">
          <li className="flex items-center gap-1.5">
            <span className="h-3 w-3 rounded-[3px] bg-foreground" aria-hidden />
            <span>Open</span>
          </li>
          {bookings && (
            <li className="flex items-center gap-1.5">
              <span
                className="h-3 w-3 rounded-[3px] border border-amber-500 bg-amber-100"
                aria-hidden
              />
              <span>Booked in the next 7 days</span>
            </li>
          )}
        </ul>
        {!bookings && (
          <p className="basis-full text-muted-foreground">
            Booked times could not be loaded.
          </p>
        )}
        <p
          role="status"
          className={cn("basis-full text-destructive", !problem && "sr-only")}
        >
          {problem}
        </p>
      </div>
      <div
        ref={scroller}
        id={id}
        role="group"
        aria-label="Week calendar of your open hours"
        aria-describedby={hintId}
        // A scroll region needs to take focus to be scrolled by keyboard.
        tabIndex={0}
        className="max-h-[440px] overflow-auto rounded-b-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="grid min-w-[640px] grid-cols-[60px_repeat(7,minmax(0,1fr))]">
          <span className="sticky left-0 top-0 z-30 border-b border-border bg-card" />
          {WEEK_DAY_KEYS.map((day) => (
            <p
              key={day}
              className="sticky top-0 z-20 border-b border-l border-border bg-card py-2 text-center text-sm font-medium"
            >
              <span aria-hidden>{dayName(day).slice(0, 3)}</span>
              <span className="sr-only">{dayName(day)}</span>
              <span className="block text-xs font-normal tabular-nums text-muted-foreground">
                {dayHours(weeklySlots, day)}
              </span>
            </p>
          ))}
          <div
            aria-hidden
            className="sticky left-0 z-10 bg-card text-right text-xs tabular-nums text-muted-foreground"
          >
            {Array.from({ length: CELLS / 2 }, (_, hour) => (
              <div
                key={hour}
                className="border-b border-border pr-2"
                style={{ height: CELL * 2 }}
              >
                {clockLabel(hour * 60).replace(":00", "")}
              </div>
            ))}
          </div>
          {WEEK_DAY_KEYS.map((day) => (
            <div
              key={day}
              data-testid={`calendar-${day}`}
              className="relative select-none border-l border-border md:cursor-crosshair"
              style={{
                height: CELL * CELLS,
                backgroundImage: `repeating-linear-gradient(to bottom, transparent 0 ${CELL * 2 - 1}px, hsl(var(--border)) ${CELL * 2 - 1}px ${CELL * 2}px)`,
              }}
              onPointerDown={(event) => start(event, day)}
              onPointerMove={(event) => {
                if (drag?.day === day) {
                  setDrag({ ...drag, to: cellAt(event) });
                }
              }}
              onPointerUp={(event) => finish(event, day)}
              onPointerCancel={() => setDrag(null)}
            >
              {segments
                .filter((segment) => segment.column === day)
                .map((segment) => {
                  const [from, to] = rowSpanOf(segment);
                  const marked =
                    selected?.day === segment.day &&
                    selected.index === segment.index;
                  return (
                    <button
                      key={`${segment.day}-${segment.index}-${segment.carried}`}
                      type="button"
                      aria-label={segmentName(segment, from, to)}
                      aria-pressed={marked}
                      onClick={() => onSelect(segment.day, segment.index)}
                      className={cn(
                        "absolute inset-x-1 flex flex-col overflow-hidden rounded-md px-1.5 text-left text-xs leading-4 text-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                        segment.carried
                          ? "justify-end rounded-t-none bg-foreground/70"
                          : "justify-start bg-foreground",
                        to > 24 * 60 && !segment.carried && "rounded-b-none",
                        segment.overlaps &&
                          "bg-destructive text-destructive-foreground",
                        marked && "ring-2 ring-ring ring-offset-2",
                      )}
                      style={{
                        top: px(segment.from) + 1,
                        height: px(segment.to - segment.from) - 2,
                      }}
                    >
                      {segment.carried ? (
                        <span>until {clockLabel(segment.to)}</span>
                      ) : (
                        <>
                          <span>{clockLabel(from)}</span>{" "}
                          <span>to {clockLabel(to)}</span>
                        </>
                      )}
                    </button>
                  );
                })}
              {booked
                .filter((time) => time.column === day)
                .map((time) => (
                  <div
                    key={`${time.id}-${time.from}`}
                    title={`${time.title}, ${clockLabel(time.from)} to ${clockLabel(time.to)}`}
                    className="pointer-events-none absolute left-3 right-1 overflow-hidden rounded border border-amber-500 bg-amber-100 px-1 text-xs leading-4 text-amber-950"
                    style={{
                      top: px(time.from) + 1,
                      height: Math.max(px(time.to - time.from) - 2, 18),
                    }}
                  >
                    <span className="block truncate">{time.title}</span>
                    <span className="sr-only">
                      , booked {dayName(day)}, {clockLabel(time.from)} to{" "}
                      {clockLabel(time.to)}
                    </span>
                  </div>
                ))}
              {drag?.day === day && (
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-x-1 rounded-md bg-foreground/30"
                  style={{
                    top: Math.min(drag.from, drag.to) * CELL,
                    height: (Math.abs(drag.from - drag.to) + 1) * CELL,
                  }}
                />
              )}
            </div>
          ))}
        </div>
      </div>
    </Panel>
  );
}
