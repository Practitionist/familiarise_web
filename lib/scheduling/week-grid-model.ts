/**
 * The dashboard heat map as data: one resolved cell per (row, day), built
 * once per data change so rendering is a lookup and every reader (paint,
 * hidden rows, legend, click guard, keyboard) agrees on what a cell is.
 */
import {
  isFreeStatusKey,
  outsideCoHostHoursLabel,
  resolveSlotStatusKey,
  SLOT_STATUS_TOKENS,
  type SlotStatusKey,
} from "@/lib/scheduling/interval-status-tokens";
import { ATOM_MS, type WeekRowModel } from "@/lib/time/grid-zone";

export interface OverlapDetail {
  id: string;
  type: string;
  title: string;
  with?: string;
  /** The host's own webinar or class that is not published yet. */
  draft?: boolean;
}

/** A server cell, indexed by its start instant. */
export interface ServerCell {
  startMs: number;
  endMs: number;
  bookingStatus: "available" | "partially-booked" | "fully-booked";
  tooSoon: boolean;
  limitReached: boolean;
  overlappingAppointments: OverlapDetail[];
  /** Free for the host, but an accepted co-host has not published it. */
  outsideCoHostHours?: boolean;
  /** Those co-hosts' first names, when the viewer may see names. */
  outsideCoHostHoursOf?: readonly string[];
  /** Starts later than a 1:1 booking may be placed. */
  beyondHorizon?: boolean;
  /** A booked session of the host's own that no published window covers; sent only to a viewer who sees booking details. */
  outsidePublishedHours?: boolean;
  /** False for a cell that stands for a booking or a closed time the host never published. */
  published?: boolean;
  /** Wholly held for a host booking that is not confirmed yet; sent only to a viewer who sees booking details. */
  onHold?: boolean;
}

export interface AtomContext {
  serverCells: ReadonlyMap<number, ServerCell>;
  /** This booking's confirmed sessions (and a fresh request's own holds), by atom start. */
  eventStarts: ReadonlySet<number>;
  /** This booking's sessions released for a reschedule, by atom start. */
  tentativeStarts: ReadonlySet<number>;
  selectedStarts: ReadonlySet<number>;
  /** Selected atoms the latest poll says someone else now holds. */
  justTakenStarts: ReadonlySet<number>;
  /** The client's requested times (allocate grid), by atom start. */
  requestedStarts: ReadonlySet<number>;
  /** What each half-hour the expert has proposed for a move says ("Proposed to Charlotte"); never held. */
  proposedStarts?: ReadonlyMap<number, string>;
  /** This booking's sessions a reschedule in progress leaves in place, by atom start. */
  stayingStarts?: ReadonlySet<number>;
  nowMs: number;
  allowedStartMs?: number;
  allowedEndMs?: number;
  /** The server's lead time for this grid's purpose, re-applied between polls. */
  leadMs?: number | null;
  /**
   * Set while the expert places outside their published hours: whether the
   * plan's own limits leave a closed atom free to take.
   */
  closedPickable?: (startMs: number, endMs: number) => boolean;
  /** Whether closed time starts later than a 1:1 may be placed; published time carries the server's flag. */
  closedBeyondHorizon?: (startMs: number) => boolean;
}

/** Too soon for this grid's writer: the server said so, or the clock has since moved. */
function isTooSoonAt(
  startMs: number,
  endMs: number,
  server: ServerCell | undefined,
  ctx: Pick<AtomContext, "nowMs" | "leadMs">,
): boolean {
  if (server?.tooSoon === true) return true;
  if (ctx.leadMs === undefined || ctx.leadMs === null) return false;
  return endMs > ctx.nowMs && startMs <= ctx.nowMs + ctx.leadMs;
}

/** What one 30-minute atom is, before any markup. */
export interface AtomState {
  startMs: number;
  endMs: number;
  statusKey: SlotStatusKey;
  /** Published (any status), this booking's, or booked: the row is not dead. */
  isLive: boolean;
  isAvailable: boolean;
  isBooked: boolean;
  isInPast: boolean;
  isTooSoon: boolean;
  /** Later than a 1:1 booking may be placed; the server decides. */
  isBeyondHorizon: boolean;
  isLimitReached: boolean;
  /** An accepted co-host's available hours do not cover it; the server decides. */
  isOutsideCoHostHours: boolean;
  isOutsidePeriod: boolean;
  isThisEvent: boolean;
  /** This booking's session that the reschedule in progress is not moving: never a pick. */
  isStaying: boolean;
  isTentative: boolean;
  isRequested: boolean;
  /** Who this time has been proposed to, in words; null when it has not. */
  proposed: string | null;
  /** Closed time a session of this booking may run over; whether one may start there is `atomIsClosedStart`. */
  isClosedPickable: boolean;
  /** Booked time the published hours do not cover, that has not ended; the server says so only to the host. */
  isOutsidePublishedHours: boolean;
  overlapping: OverlapDetail[];
  /** First names of the co-hosts who have not published this atom, when known. */
  outsideCoHostHoursOf: readonly string[];
}

const NONE: OverlapDetail[] = [];
const NO_NAMES: readonly string[] = [];

export function isOutsideAllowedRange(
  startMs: number,
  endMs: number,
  allowedStartMs?: number,
  allowedEndMs?: number,
): boolean {
  if (allowedStartMs !== undefined && startMs < allowedStartMs) return true;
  if (allowedEndMs !== undefined && endMs > allowedEndMs) return true;
  return false;
}

/** One resolver for an atom, shared by the cell matrix and the click guard. */
export function describeAtom(
  startMs: number,
  endMs: number,
  ctx: AtomContext,
): AtomState {
  const server = ctx.serverCells.get(startMs);
  const isAvailable = server?.bookingStatus === "available";
  const isFullyBooked = server?.bookingStatus === "fully-booked";
  const isPartiallyBooked = server?.bookingStatus === "partially-booked";
  const isThisEvent = ctx.eventStarts.has(startMs);
  const isTentative = ctx.tentativeStarts.has(startMs);
  const isInPast = endMs < ctx.nowMs;
  const isOutsidePeriod = isOutsideAllowedRange(
    startMs,
    endMs,
    ctx.allowedStartMs,
    ctx.allowedEndMs,
  );
  const isTooSoon = isTooSoonAt(startMs, endMs, server, ctx);
  const isLimitReached = server?.limitReached === true;
  const isBeyondHorizon =
    server?.beyondHorizon === true ||
    (!server && ctx.closedBeyondHorizon?.(startMs) === true);
  const isOutsideCoHostHours = server?.outsideCoHostHours === true;
  // Time that has ended leaves nothing to act on or wait for, so it stays booked.
  const isOutsidePublishedHours =
    server?.outsidePublishedHours === true && !isInPast;
  const statusKey = resolveSlotStatusKey({
    isSelected: ctx.selectedStarts.has(startMs),
    isJustTaken: ctx.justTakenStarts.has(startMs),
    isThisEventSlot: isThisEvent,
    isRescheduling: isTentative,
    isBookedForDisplay: isFullyBooked,
    isNeedsAttention: isOutsidePublishedHours,
    isOnHold: server?.onHold === true && !isInPast,
    isPartiallyBooked,
    isAvailable,
    isOutsidePeriod,
    isTooSoon,
    isBeyondHorizon,
    isLimitReached,
    isOutsideCoHostHours,
    isInPast,
  });
  return {
    startMs,
    endMs,
    statusKey,
    isLive: Boolean(server) || isThisEvent || isTentative,
    isAvailable,
    isBooked: isFullyBooked || isPartiallyBooked,
    isInPast,
    isTooSoon,
    isBeyondHorizon,
    isLimitReached,
    isOutsideCoHostHours,
    isOutsidePeriod,
    isThisEvent,
    isStaying: isThisEvent && ctx.stayingStarts?.has(startMs) === true,
    isTentative,
    isRequested: ctx.requestedStarts.has(startMs),
    proposed: ctx.proposedStarts?.get(startMs) ?? null,
    isClosedPickable:
      !server &&
      !isThisEvent &&
      !isTentative &&
      !isInPast &&
      !isOutsidePeriod &&
      !isTooSoon &&
      ctx.closedPickable?.(startMs, endMs) === true,
    isOutsidePublishedHours,
    overlapping: server?.overlappingAppointments ?? NONE,
    outsideCoHostHoursOf: server?.outsideCoHostHoursOf ?? NO_NAMES,
  };
}

/**
 * This booking's sessions that sit outside the published hours, in time order:
 * each session with at least one uncovered atom, whole. A session is an
 * unbroken run of the booking's atoms, cut where `sessionStarts` says the next
 * one begins, so back-to-back sessions are judged apart. The grid paints them
 * "This booking", so the tray is where they are named.
 */
export function ownSessionsNeedingAttention(
  cells: Iterable<
    Pick<
      AtomState,
      "startMs" | "endMs" | "isThisEvent" | "isOutsidePublishedHours"
    >
  >,
  sessionStarts: ReadonlySet<number> = new Set(),
): { startMs: number; endMs: number }[] {
  const own = [...cells]
    .filter((cell) => cell.isThisEvent)
    .sort((a, b) => a.startMs - b.startMs);
  const runs: { startMs: number; endMs: number; uncovered: boolean }[] = [];
  for (const cell of own) {
    const last = runs[runs.length - 1];
    if (
      last &&
      last.endMs === cell.startMs &&
      !sessionStarts.has(cell.startMs)
    ) {
      last.endMs = cell.endMs;
      last.uncovered ||= cell.isOutsidePublishedHours;
    } else {
      runs.push({
        startMs: cell.startMs,
        endMs: cell.endMs,
        uncovered: cell.isOutsidePublishedHours,
      });
    }
  }
  return runs
    .filter((run) => run.uncovered)
    .map(({ startMs, endMs }) => ({ startMs, endMs }));
}

/** A free atom a new session may take. */
export function atomIsFree(atom: AtomState): boolean {
  return (
    atom.isAvailable &&
    !atom.isInPast &&
    !atom.isOutsidePeriod &&
    !atom.isTooSoon &&
    !atom.isBeyondHorizon &&
    !atom.isLimitReached &&
    // The server refuses a webinar or class time a co-host has not published.
    !atom.isOutsideCoHostHours
  );
}

/** Closed time a session may start on: the booking horizon binds the start, as on published time. */
export function atomIsClosedStart(
  atom: Pick<AtomState, "isClosedPickable" | "isBeyondHorizon">,
): boolean {
  return atom.isClosedPickable && !atom.isBeyondHorizon;
}

/**
 * A free atom, closed time the expert asked to place on, or an upcoming atom of
 * this booking's own that is being moved: a session may take any of them.
 */
export function atomIsPlaceable(atom: AtomState): boolean {
  return (
    atomIsFree(atom) ||
    atomIsClosedStart(atom) ||
    (atom.isThisEvent &&
      !atom.isStaying &&
      !atom.isInPast &&
      !atom.isOutsidePeriod &&
      !atom.isBeyondHorizon &&
      !atom.isTentative)
  );
}

/**
 * An atom a session may run over after its start. The booking horizon binds
 * the session's start alone, as the booking doors judge it.
 */
export function atomIsPlaceableAfterStart(atom: AtomState): boolean {
  return atomIsPlaceable({ ...atom, isBeyondHorizon: false });
}

/** A cell ready to render: the atom plus its state's name. Busy runs are labelled by their block, not the cell. */
export interface CellView extends AtomState {
  /** The state's full name, for the accessible label, tooltip and block label. */
  stateLabel: string;
}

export interface WeekCells {
  /** `[axisIndex][dayIndex]`; null where a clock change skips that time. */
  matrix: (CellView | null)[][];
  /** Rows with an in-period live, requested or picked cell; a row without one is closed all week. */
  live: boolean[];
  /** Rows with an outside-period cell, so an empty window can say why. */
  outsidePeriod: boolean[];
  /** How many cells resolved to each state this week. */
  paintedCounts: ReadonlyMap<SlotStatusKey, number>;
  /** Atom start → cell, for the visible week. */
  byStart: ReadonlyMap<number, CellView>;
  /** Atom start → where its cell sits in `matrix`. */
  positions: ReadonlyMap<number, CellPosition>;
}

export interface CellPosition {
  row: number;
  day: number;
}

/** A pick keeps its row drawn even where nothing is published under it. */
function isPickKey(key: SlotStatusKey): boolean {
  return key === "selected" || key === "justTaken";
}

/** "Draft class" or "Draft webinar" when the booking over an atom is the host's own unpublished event. */
export function draftEventLabel(
  overlapping: readonly OverlapDetail[],
): string | null {
  const [first] = overlapping;
  if (!first?.draft) return null;
  return first.type === "WEBINAR" ? "Draft webinar" : "Draft class";
}

/** The name a cell is read out and labelled by. */
export function stateLabelOf(
  atom: Pick<
    AtomState,
    "statusKey" | "isInPast" | "overlapping" | "outsideCoHostHoursOf"
  >,
): string {
  if (atom.statusKey === "thisEvent" && atom.isInPast) return "Past session";
  if (atom.statusKey === "fullyBooked") {
    const draft = draftEventLabel(atom.overlapping);
    if (draft) return draft;
  }
  if (atom.statusKey === "outsideCoHostHours") {
    return outsideCoHostHoursLabel(atom.outsideCoHostHoursOf);
  }
  return SLOT_STATUS_TOKENS[atom.statusKey].label;
}

/** One pass over the week: cells, the fold vectors and the legend's state counts. */
export function buildWeekCells(
  rows: WeekRowModel,
  ctx: AtomContext,
): WeekCells {
  const counts = new Map<SlotStatusKey, number>();
  const byStart = new Map<number, CellView>();
  const positions = new Map<number, CellPosition>();
  const live: boolean[] = [];
  const outsidePeriod: boolean[] = [];

  const matrix = rows.axis.map((axisRow, rowIndex) => {
    let rowLive = false;
    let rowOutside = false;
    const line = rows.cells.map((dayCells, dayIndex) => {
      const row = dayCells.get(axisRow.key);
      if (!row) return null;
      const atom = describeAtom(row.start.getTime(), row.end.getTime(), ctx);
      const cell: CellView = { ...atom, stateLabel: stateLabelOf(atom) };
      counts.set(cell.statusKey, (counts.get(cell.statusKey) ?? 0) + 1);
      if (cell.statusKey === "outsidePeriod") rowOutside = true;
      else if (cell.isLive || cell.isRequested || isPickKey(cell.statusKey)) {
        rowLive = true;
      }
      byStart.set(cell.startMs, cell);
      positions.set(cell.startMs, { row: rowIndex, day: dayIndex });
      return cell;
    });
    live.push(rowLive);
    outsidePeriod.push(rowOutside);
    return line;
  });

  return {
    matrix,
    live,
    outsidePeriod,
    paintedCounts: counts,
    byStart,
    positions,
  };
}

/**
 * Where each whole session of `size` atoms starts in `starts`: an unbroken run
 * holds `floor(run / size)`, cut from its start. Session-length aware, so two
 * free half-hours on either side of a booking hold no 1-hour session.
 */
function wholeSessionStarts(starts: Iterable<number>, size: number): number[] {
  const sorted = [...starts].sort((a, b) => a - b);
  const per = Math.max(1, size);
  const sessions: number[] = [];
  let run = 0;
  sorted.forEach((startMs, index) => {
    run = index > 0 && sorted[index - 1] + ATOM_MS === startMs ? run + 1 : 1;
    if (run % per === 0) sessions.push(startMs - (per - 1) * ATOM_MS);
  });
  return sessions;
}

/** How many whole sessions of `size` atoms the free atoms in `starts` hold. */
export function sessionsThatFit(
  starts: Iterable<number>,
  size: number,
): number {
  return wholeSessionStarts(starts, size).length;
}

/**
 * The whole sessions `starts` hold when no day may start more than `perDay.cap`
 * of them: what a booking can place in that time. Sessions are taken earliest
 * first; a start on a day already at its cap is passed over without spending
 * its time, so the next day may start there. A session that runs past midnight
 * counts on the day it starts.
 */
export function sessionsThatFitByDay(
  starts: Iterable<number>,
  size: number,
  perDay: { cap: number; dayKeyOf: (startMs: number) => string } | null,
): number {
  if (!perDay) return wholeSessionStarts(starts, size).length;
  const sorted = [...new Set(starts)].sort((a, b) => a - b);
  const per = Math.max(1, size);
  const startedOn = new Map<string, number>();
  let fits = 0;
  let index = 0;
  while (index + per <= sorted.length) {
    const startMs = sorted[index];
    const unbroken = sorted[index + per - 1] === startMs + (per - 1) * ATOM_MS;
    const day = perDay.dayKeyOf(startMs);
    const started = startedOn.get(day) ?? 0;
    if (unbroken && started < perDay.cap) {
      startedOn.set(day, started + 1);
      fits += 1;
      index += per;
    } else {
      index += 1;
    }
  }
  return fits;
}

/** "3 fit": the whole sessions a day's free time holds, as the week header and month view print it. */
export function fitLabel(count: number): string {
  if (count === 0) return "None fit";
  return `${count} ${count === 1 ? "fits" : "fit"}`;
}

/**
 * Per day column of `matrix`, the whole sessions its free cells hold: the week
 * header's "N fit". A session that runs past midnight counts on the day it starts.
 */
export function weekDayFits(
  matrix: readonly (readonly (Pick<
    CellView,
    "startMs" | "statusKey"
  > | null)[])[],
  size: number,
): number[] {
  const days = matrix.reduce((most, line) => Math.max(most, line.length), 0);
  const dayOf = new Map<number, number>();
  matrix.forEach((line) =>
    line.forEach((cell, day) => {
      if (cell && isFreeStatusKey(cell.statusKey)) {
        dayOf.set(cell.startMs, day);
      }
    }),
  );
  const fits = Array.from({ length: days }, () => 0);
  for (const startMs of wholeSessionStarts(dayOf.keys(), size)) {
    const day = dayOf.get(startMs);
    if (day !== undefined) fits[day] += 1;
  }
  return fits;
}

/**
 * The atom starts one click on `clickedMs` places for a session of `size`
 * atoms: forward from the click, else backward, else both ways around it.
 * Just the click when no whole session fits. The click and the hover preview
 * both call this, so the preview is exactly what a click does.
 */
export function expandToSession(
  clickedMs: number,
  size: number,
  isFree: (startMs: number) => boolean,
): number[] {
  if (size <= 1) return [clickedMs];
  const free = (steps: number) => isFree(clickedMs + steps * ATOM_MS);
  let ahead = 0;
  while (ahead + 1 < size && free(ahead + 1)) ahead += 1;
  const at = (steps: number) => clickedMs + steps * ATOM_MS;
  const span = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => at(from + i));
  if (ahead + 1 === size) return span(0, ahead);
  let behind = 0;
  while (behind + 1 < size && free(-(behind + 1))) behind += 1;
  if (behind + 1 === size) return span(-behind, 0);
  if (ahead + behind + 1 >= size && (ahead > 0 || behind > 0)) {
    return span(-(size - 1 - ahead), ahead);
  }
  return [clickedMs];
}

/** A contiguous run of axis rows, `from` inclusive to `to` exclusive. */
export interface RowWindow {
  from: number;
  to: number;
}

export type JustTakenReason = "taken" | "expired" | "ownSession";

/**
 * Selected atoms the latest data no longer allows, inside the window the data
 * covers. "taken" when someone else now holds it or it is no longer
 * published, by the host or by a co-host; "expired" when it slid into the past, the notice period or a
 * used-up limit; "ownSession" when it sits on a session of this booking that
 * is not being moved. The sessions being moved are never conflicts, and a pick
 * the expert placed outside their published hours is never "taken".
 */
export function selectionConflicts(
  selectedStarts: Iterable<number>,
  ctx: AtomContext,
  window: { startMs: number; endMs: number } | null,
): Map<number, JustTakenReason> {
  const conflicts = new Map<number, JustTakenReason>();
  if (!window) return conflicts;
  for (const startMs of selectedStarts) {
    if (startMs < window.startMs || startMs >= window.endMs) continue;
    if (ctx.eventStarts.has(startMs)) {
      if (ctx.stayingStarts?.has(startMs)) conflicts.set(startMs, "ownSession");
      continue;
    }
    const server = ctx.serverCells.get(startMs);
    if (!server && ctx.closedPickable) {
      // A pick outside the published hours has no cell to be taken: only the
      // clock, the booking's dates and the plan's limits end it.
      const endMs = startMs + ATOM_MS;
      if (
        endMs < ctx.nowMs ||
        isOutsideAllowedRange(
          startMs,
          endMs,
          ctx.allowedStartMs,
          ctx.allowedEndMs,
        ) ||
        isTooSoonAt(startMs, endMs, undefined, ctx) ||
        !ctx.closedPickable(startMs, endMs)
      ) {
        conflicts.set(startMs, "expired");
      }
      continue;
    }
    if (
      server?.bookingStatus !== "available" ||
      server.outsideCoHostHours === true
    ) {
      conflicts.set(startMs, "taken");
    } else if (
      server.endMs < ctx.nowMs ||
      isTooSoonAt(server.startMs, server.endMs, server, ctx) ||
      server.limitReached
    ) {
      conflicts.set(startMs, "expired");
    }
  }
  return conflicts;
}

interface OwnOccurrence {
  startsAt: Date | string;
  endsAt: Date | string;
  isTentative: boolean;
  completionStatus: string | null;
  deletedAt?: Date | string | null;
}

/** Adds every atom a session touches to `starts`. */
function addAtomsOf(row: OwnOccurrence, starts: Set<number>): void {
  const endMs = new Date(row.endsAt).getTime();
  for (
    let atom = Math.floor(new Date(row.startsAt).getTime() / ATOM_MS) * ATOM_MS;
    atom < endMs;
    atom += ATOM_MS
  ) {
    starts.add(atom);
  }
}

/**
 * The atoms this booking holds as an unconfirmed request (tentative, not
 * released): the approver may pick them up to the allocate lead, not 24 hours.
 */
export function ownHoldStarts(
  occurrences: ReadonlyArray<OwnOccurrence>,
): ReadonlySet<number> {
  const starts = new Set<number>();
  for (const row of occurrences) {
    if (!row.isTentative || row.deletedAt) continue;
    if (row.completionStatus !== "SCHEDULED") continue;
    addAtomsOf(row, starts);
  }
  return starts;
}

/**
 * The atoms of this booking's live sessions that a reschedule releasing
 * `releasingIds` leaves in place. The server keeps those sessions, so a new
 * time may not overlap them.
 */
export function stayingSessionStarts(
  occurrences: ReadonlyArray<OwnOccurrence & { id?: string }>,
  releasingIds: readonly string[],
): ReadonlySet<number> {
  const releasing = new Set(releasingIds);
  const starts = new Set<number>();
  for (const row of occurrences) {
    if (!row.id || releasing.has(row.id) || row.deletedAt) continue;
    if (
      row.completionStatus === "CANCELLED" ||
      row.completionStatus === "RESCHEDULED"
    ) {
      continue;
    }
    addAtomsOf(row, starts);
  }
  return starts;
}
