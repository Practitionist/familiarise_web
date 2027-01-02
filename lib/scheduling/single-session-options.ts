/**
 * The times the single-time picker offers for one session, each with a state.
 *
 * A host places an event: every half-hour start is classified, and starts
 * outside published hours stay pickable because an event may run outside
 * usual hours. A start a co-host has not published is never pickable: the
 * writers refuse it whatever the host waives. A buyer books inside the expert's published hours only: the
 * free windows are exactly the ones `windowsForDay` and `isBookableWindow`
 * offer, a window the door said someone else holds is contended, and a
 * window over a booking is taken; both are listed behind a disclosure, each
 * with "Notify me". The lead and the lattice are
 * the writers' own rules (`leadMsFor`, `eventLeadMs`), never restated here.
 */

import {
  eventLeadMs,
  type EventTimePurpose,
} from "@/lib/booking/event-time-rules";
import { leadMsFor, type LeadPurpose } from "@/lib/booking/lead-time";
import {
  isBookableWindow,
  windowsForDay,
  type GridAtomInput,
} from "@/lib/scheduling/booking-windows";
import { outsideCoHostHoursLabel } from "@/lib/scheduling/interval-status-tokens";
import type { AvailabilityWindowData } from "@/lib/scheduling/use-availability-window";
import { calendarDateKey, dayRangeBounds } from "@/lib/time/grid-zone";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";

const ATOM_MS = 30 * 60_000;

export type SingleSessionState =
  | "free"
  | "taken"
  | "contended"
  | "outside-hours"
  | "outside-cohost-hours"
  | "too-soon";

/** The published availability row a buyer's window was cut from; checkout and the request door name it. */
export interface AvailabilityWindowRef {
  id: string;
  type: "WEEKLY" | "CUSTOM";
}

export interface SingleSessionOption {
  startMs: number;
  endMs: number;
  state: SingleSessionState;
  /** Taken by the signed-in buyer's own session, so waiting for it is pointless. */
  viewerBusy?: boolean;
  /** "Proposed to Charlotte": the host offered it for a move; it stays selectable. */
  proposed?: string;
  /** Whether the option can be chosen at all. */
  selectable: boolean;
  /** Set when the host has not published it either, on a start a co-host closed. */
  outsideHostHours?: boolean;
  /** Set on a buyer's free option. */
  window?: AvailabilityWindowRef;
}

/** How a host reads each state. */
export const SINGLE_SESSION_STATE_LABEL: Record<SingleSessionState, string> = {
  free: "Open",
  taken: "Booked",
  contended: "Taken",
  "outside-hours": "Outside your hours",
  "outside-cohost-hours": outsideCoHostHoursLabel([]),
  "too-soon": "Too soon",
};

/** Which writer a pick goes to: an event time, or a booking at its own lead. */
export type SingleTimePurpose = EventTimePurpose | LeadPurpose;

const EVENT_PURPOSES: ReadonlySet<SingleTimePurpose> = new Set([
  "create",
  "makeup",
  "retime",
]);

function isEventPurpose(
  purpose: SingleTimePurpose,
): purpose is EventTimePurpose {
  return EVENT_PURPOSES.has(purpose);
}

/** The lead the writer for `purpose` enforces; `settled` matters only to a request or an allocation. */
export function singleTimeLeadMs(
  purpose: SingleTimePurpose,
  settled = true,
): number {
  return isEventPurpose(purpose)
    ? eventLeadMs(purpose)
    : leadMsFor(purpose, { settled });
}

/** What the grid answer says of one half-hour. */
interface HostAtom {
  published: boolean;
  booked: boolean;
  coHostClosed: boolean;
  /** Taken by the signed-in viewer's own session. */
  viewerBusy: boolean;
  proposed?: string;
}

/** Each half-hour the grid answer names, keyed by its start. */
export function atomIndex(
  data:
    | AvailabilityWindowData
    | Readonly<Record<string, readonly GridAtomInput[]>>
    | undefined,
): Map<number, HostAtom> {
  const atoms = new Map<number, HostAtom>();
  if (!data) return atoms;
  for (const day of Object.values(data)) {
    for (const cell of day) {
      const start = Date.parse(cell.startsAt);
      const end = cell.endsAt ? Date.parse(cell.endsAt) : start + ATOM_MS;
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const booked = (cell.bookingStatus ?? "available") !== "available";
      for (let t = start; t < end; t += ATOM_MS) {
        const seen = atoms.get(t);
        // A flag on any cell covering the atom wins.
        atoms.set(t, {
          published: seen?.published === true || cell.hostClosed !== true,
          booked: seen?.booked === true || booked,
          coHostClosed:
            seen?.coHostClosed === true || cell.outsideCoHostHours === true,
          viewerBusy: seen?.viewerBusy === true || cell.viewerBusy === true,
          proposed: seen?.proposed ?? cell.proposed,
        });
      }
    }
  }
  return atoms;
}

function coverOf(
  atoms: ReadonlyMap<number, HostAtom>,
  startMs: number,
  endMs: number,
): HostAtom {
  const cover: HostAtom = {
    published: true,
    booked: false,
    coHostClosed: false,
    viewerBusy: false,
  };
  for (let t = startMs; t < endMs; t += ATOM_MS) {
    const atom = atoms.get(t);
    if (!atom?.published) cover.published = false;
    if (atom?.booked) cover.booked = true;
    if (atom?.coHostClosed) cover.coHostClosed = true;
    if (atom?.viewerBusy) cover.viewerBusy = true;
    cover.proposed ??= atom?.proposed;
  }
  return cover;
}

const withinAllowed = (
  startMs: number,
  endMs: number,
  allowedStartMs: number | undefined,
  allowedEndMs: number | undefined,
) =>
  (allowedStartMs === undefined || startMs >= allowedStartMs) &&
  (allowedEndMs === undefined || endMs <= allowedEndMs);

/**
 * Every half-hour start in `[dayStartMs, dayEndMs)` inside the allowed window,
 * classified for a host. A session may run past the day's end: an evening
 * session that ends after midnight is one session on the day it starts.
 */
export function singleSessionOptions(input: {
  atoms: ReadonlyMap<number, HostAtom>;
  dayStartMs: number;
  dayEndMs: number;
  sessionMinutes: number;
  notBeforeMs: number;
  allowedStartMs?: number;
  allowedEndMs?: number;
}): SingleSessionOption[] {
  const sessionMs = Math.max(ATOM_MS, input.sessionMinutes * 60_000);
  const first = Math.ceil(input.dayStartMs / ATOM_MS) * ATOM_MS;
  const options: SingleSessionOption[] = [];
  for (let startMs = first; startMs < input.dayEndMs; startMs += ATOM_MS) {
    const endMs = startMs + sessionMs;
    if (
      !withinAllowed(startMs, endMs, input.allowedStartMs, input.allowedEndMs)
    ) {
      continue;
    }
    let state: SingleSessionState;
    let outsideHostHours = false;
    let proposed: string | undefined;
    if (startMs < input.notBeforeMs) {
      state = "too-soon";
    } else {
      const cover = coverOf(input.atoms, startMs, endMs);
      outsideHostHours = cover.coHostClosed && !cover.published;
      proposed = cover.proposed;
      if (cover.booked) state = "taken";
      else if (cover.coHostClosed) state = "outside-cohost-hours";
      else state = cover.published ? "free" : "outside-hours";
    }
    options.push({
      startMs,
      endMs,
      state,
      selectable: state === "free" || state === "outside-hours",
      ...(outsideHostHours ? { outsideHostHours } : {}),
      ...(proposed ? { proposed } : {}),
    });
  }
  return options;
}

/**
 * A buyer's options for one day: the bookable windows, the windows the door
 * reported held by someone else (`heldStarts`), and the windows inside
 * published hours that overlap a booking. Past and too-soon starts are
 * neither offered nor listed.
 */
export function buyerTimeOptions(input: {
  /** The day's grid atoms followed by the next day's, so a session may cross midnight. */
  atoms: readonly GridAtomInput[];
  dayStartMs: number;
  dayEndMs: number;
  sessionMinutes: number;
  zone: string;
  nowMs: number;
  leadMs: number;
  heldStarts?: ReadonlySet<number>;
  allowedStartMs?: number;
  allowedEndMs?: number;
}): SingleSessionOption[] {
  // A stored length under half an hour (an old 15-minute trial) keeps its own end.
  const sessionMs = input.sessionMinutes * 60_000;
  const free = new Map<number, AvailabilityWindowRef>(
    windowsForDay(
      input.atoms,
      input.sessionMinutes / 60,
      input.zone,
      input.nowMs,
      input.leadMs,
    )
      .filter(isBookableWindow)
      .map((window) => [
        Date.parse(window.startsAt),
        { id: window.availabilityWindowId, type: window.type },
      ]),
  );
  const index = atomIndex({ day: input.atoms });
  const first = Math.ceil(input.dayStartMs / ATOM_MS) * ATOM_MS;
  const options: SingleSessionOption[] = [];
  for (let startMs = first; startMs < input.dayEndMs; startMs += ATOM_MS) {
    const endMs = startMs + sessionMs;
    // The writers refuse a start at or before now plus the lead.
    if (startMs <= input.nowMs + input.leadMs) continue;
    if (
      !withinAllowed(startMs, endMs, input.allowedStartMs, input.allowedEndMs)
    ) {
      continue;
    }
    let state: SingleSessionState | null = null;
    const cover = coverOf(index, startMs, endMs);
    if (input.heldStarts?.has(startMs)) state = "contended";
    else if (free.has(startMs)) state = "free";
    else if (cover.published && cover.booked) state = "taken";
    if (state === "free") {
      options.push({
        startMs,
        endMs,
        state,
        selectable: true,
        window: free.get(startMs),
        ...(cover.proposed ? { proposed: cover.proposed } : {}),
      });
    } else if (state !== null) {
      options.push({
        startMs,
        endMs,
        state,
        selectable: false,
        ...(cover.viewerBusy ? { viewerBusy: true } : {}),
      });
    }
  }
  return options;
}

export type PickerAudience = "buyer" | "host";

export interface DayOptionsInput {
  audience: PickerAudience;
  /** The grid answer, days keyed `yyyy-MM-dd` in `zone`. */
  data: AvailabilityWindowData | undefined;
  zone: string;
  sessionMinutes: number;
  nowMs: number;
  leadMs: number;
  heldStarts?: ReadonlySet<number>;
  allowedStartMs?: number;
  allowedEndMs?: number;
  /** The last instant a pick may start; unlike `allowedEndMs` it leaves the session free to end later. */
  latestStartMs?: number;
  /** Days (`yyyy-MM-dd` in `zone`) on which the event takes no more sessions; no start on them is offered. */
  fullDays?: FullDays;
  /** The writer has no override: times the host has not published are not offered at all. */
  ownHoursOnly?: boolean;
  /** Times the event's other sessions keep, which its own grid read shows as free while it moves. */
  staying?: readonly { startMs: number; endMs: number }[];
}

/** The days an event's own daily cap has filled, keyed in the event's scheduling zone. */
export interface FullDays {
  zone: string;
  days: ReadonlySet<string>;
}

const nextCalendarDay = (day: Date) =>
  new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 12);

/** The options of one calendar date (local noon, read in `zone`) for either audience, less the starts past the latest start or on a full day. */
export function optionsForDay(
  day: Date,
  input: DayOptionsInput,
  hostAtoms?: ReadonlyMap<number, HostAtom>,
): SingleSessionOption[] {
  const { fullDays, latestStartMs } = input;
  const options = everyOptionOfDay(day, input, hostAtoms).filter(
    (option) => latestStartMs === undefined || option.startMs <= latestStartMs,
  );
  if (!fullDays) return options;
  return options.filter(
    (option) =>
      !fullDays.days.has(
        ScheduleCalculationService.dayKey(
          new Date(option.startMs),
          fullDays.zone,
        ),
      ),
  );
}

function everyOptionOfDay(
  day: Date,
  input: DayOptionsInput,
  hostAtoms?: ReadonlyMap<number, HostAtom>,
): SingleSessionOption[] {
  const { start, end } = dayRangeBounds(day, day, input.zone);
  if (input.audience === "host") {
    return singleSessionOptions({
      atoms: hostAtoms ?? atomIndex(input.data),
      dayStartMs: start.getTime(),
      dayEndMs: end.getTime(),
      sessionMinutes: input.sessionMinutes,
      notBeforeMs: input.nowMs + input.leadMs,
      allowedStartMs: input.allowedStartMs,
      allowedEndMs: input.allowedEndMs,
    })
      .filter(
        (option) =>
          option.state !== "too-soon" &&
          !(
            input.ownHoursOnly &&
            (option.state === "outside-hours" || option.outsideHostHours)
          ),
      )
      .map((option) =>
        input.staying?.some(
          (s) => s.startMs < option.endMs && s.endMs > option.startMs,
        )
          ? { ...option, state: "taken", selectable: false }
          : option,
      );
  }
  return buyerTimeOptions({
    atoms: [
      ...(input.data?.[calendarDateKey(day)] ?? []),
      ...(input.data?.[calendarDateKey(nextCalendarDay(day))] ?? []),
    ],
    dayStartMs: start.getTime(),
    dayEndMs: end.getTime(),
    sessionMinutes: input.sessionMinutes,
    zone: input.zone,
    nowMs: input.nowMs,
    leadMs: input.leadMs,
    heldStarts: input.heldStarts,
    allowedStartMs: input.allowedStartMs,
    allowedEndMs: input.allowedEndMs,
  });
}

/** Whether each day (keyed `yyyy-MM-dd`) has at least one free time. */
export function monthSummary(
  days: readonly Date[],
  input: DayOptionsInput,
): Map<string, boolean> {
  const hostAtoms =
    input.audience === "host" ? atomIndex(input.data) : undefined;
  const summary = new Map<string, boolean>();
  for (const day of days) {
    summary.set(
      calendarDateKey(day),
      optionsForDay(day, input, hostAtoms).some(
        (option) => option.state === "free",
      ),
    );
  }
  return summary;
}

/** A day's times inside published hours that are booked or held, in time order; past and too-soon times never appear. */
export function takenTimes(
  options: readonly SingleSessionOption[],
): SingleSessionOption[] {
  return options.filter(
    (option) => option.state === "taken" || option.state === "contended",
  );
}

/** The buyer's disclosure button: "Show N taken times", or "Hide taken times" while open. */
export function takenTimesToggleLabel(count: number, open: boolean): string {
  if (open) return "Hide taken times";
  return count === 1 ? "Show 1 taken time" : `Show ${count} taken times`;
}

export type DayPeriod = "Morning" | "Afternoon" | "Evening";

/** Before noon, before 5 pm, or later, on the wall clock of `zone`. */
export function dayPeriodOf(startMs: number, zone: string): DayPeriod {
  const { hour } = ScheduleCalculationService.wallClock(
    new Date(startMs),
    zone,
  );
  if (hour < 12) return "Morning";
  if (hour < 17) return "Afternoon";
  return "Evening";
}
