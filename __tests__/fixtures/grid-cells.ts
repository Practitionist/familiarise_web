/** Builders for the server cells and atom context the grid model resolves, shared by the grid suites. */
import type { AtomContext, ServerCell } from "@/lib/scheduling/week-grid-model";

export const ATOM = 30 * 60 * 1000;

/** An open half-hour, with whatever the route would have flagged on it. */
export function serverCell(
  startMs: number,
  extra: Partial<ServerCell> = {},
): ServerCell {
  return {
    startMs,
    endMs: startMs + ATOM,
    bookingStatus: "available",
    tooSoon: false,
    limitReached: false,
    overlappingAppointments: [],
    ...extra,
  };
}

/** The cells keyed by their start, as the calendar hook hands them to the grid. */
export const cellMap = (cells: ServerCell[]): Map<number, ServerCell> =>
  new Map(cells.map((cell) => [cell.startMs, cell]));

/** A context with nothing picked, moved or requested, at `nowMs`. */
export function atomContext(
  cells: ServerCell[],
  nowMs: number,
  extra: Partial<AtomContext> = {},
): AtomContext {
  const none = new Set<number>();
  return {
    serverCells: cellMap(cells),
    eventStarts: none,
    tentativeStarts: none,
    selectedStarts: none,
    justTakenStarts: none,
    requestedStarts: none,
    nowMs,
    ...extra,
  };
}
