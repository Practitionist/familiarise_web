/**
 * Which rows of the week grid are drawn and how tall they are. The single
 * longest stretch of the day that is closed on all seven days is hidden behind
 * a control, wherever it falls on the viewer's clock; the rows that remain
 * share the frame's height.
 */
import type { RowWindow } from "@/lib/scheduling/week-grid-model";
import type { AxisRow } from "@/lib/time/grid-zone";

/** Closed rows kept visible either side of open time: one hour. */
export const OPEN_HOURS_PAD_ROWS = 2;
/** The shortest stretch worth hiding: four hours. */
export const MIN_HIDDEN_ROWS = 8;

/** Where a hidden run sits: an edge of the day, or between two visible runs. */
export type HiddenPosition = "top" | "middle" | "bottom";

/** A run of hidden axis rows, `from` inclusive to `to` exclusive. */
export interface HiddenRows extends RowWindow {
  position: HiddenPosition;
}

/**
 * The rows to hide, in axis order: none, one run, or the top and bottom of the
 * day when the stretch wraps midnight. `live[row]` is false for a row closed on
 * every day; the axis is read as a ring, so the last row is next to the first.
 */
export function hiddenRowStretch(
  live: readonly boolean[],
  padRows: number = OPEN_HOURS_PAD_ROWS,
  minRows: number = MIN_HIDDEN_ROWS,
): HiddenRows[] {
  const count = live.length;
  if (!live.includes(true)) return [];
  let longest = { start: 0, length: 0 };
  for (let start = 0; start < count; start += 1) {
    if (live[start] || !live[(start + count - 1) % count]) continue;
    let length = 0;
    while (!live[(start + length) % count]) length += 1;
    if (length > longest.length) longest = { start, length };
  }
  const length = longest.length - 2 * padRows;
  if (length < minRows) return [];
  const from = (longest.start + padRows) % count;
  const to = from + length;
  if (to > count) {
    return [
      { from: 0, to: to - count, position: "top" },
      { from, to: count, position: "bottom" },
    ];
  }
  if (from === 0) return [{ from, to, position: "top" }];
  return [{ from, to, position: to === count ? "bottom" : "middle" }];
}

/** One track of the drawn grid: a row of cells, or the control standing in for a hidden run. */
export type GridTrack =
  { kind: "row"; axisIndex: number } | { kind: "hidden"; stretch: HiddenRows };

/** The grid's tracks top to bottom; a revealed run is drawn as its rows, in place. */
export function gridTracks(
  rowCount: number,
  hidden: readonly HiddenRows[],
  revealed: ReadonlySet<HiddenPosition>,
): GridTrack[] {
  const tracks: GridTrack[] = [];
  let row = 0;
  while (row < rowCount) {
    const stretch = hidden.find(
      (run) => run.from === row && !revealed.has(run.position),
    );
    if (stretch) {
      tracks.push({ kind: "hidden", stretch });
      row = stretch.to;
    } else {
      tracks.push({ kind: "row", axisIndex: row });
      row += 1;
    }
  }
  return tracks;
}

/** The clock labels a hidden run starts and ends at; a run to the day's end ends at the first row's label. */
export function stretchLabels(
  axis: readonly Pick<AxisRow, "label">[],
  stretch: RowWindow,
): { from: string; to: string } {
  return {
    from: axis[stretch.from]?.label ?? "",
    to: axis[stretch.to % axis.length]?.label ?? "",
  };
}

/** A half-hour row is never shorter than this, so an hour is at least 48px. */
export const MIN_ROW_PX = 24;
/** Nor taller than this, however much room the frame has. */
export const MAX_ROW_PX = 40;
/** The height of the control that stands in for a hidden run. */
export const HIDDEN_CONTROL_PX = 28;

/**
 * The row height at which `rowCount` rows and `controlCount` controls fill a
 * frame `framePx` tall, kept between the minimum (the grid then scrolls) and
 * the maximum.
 */
export function fittedRowPx(
  framePx: number,
  rowCount: number,
  controlCount: number,
): number {
  if (rowCount <= 0) return MIN_ROW_PX;
  const share = Math.floor(
    (framePx - controlCount * HIDDEN_CONTROL_PX) / rowCount,
  );
  return Math.min(MAX_ROW_PX, Math.max(MIN_ROW_PX, share));
}

/** The sides of a cell where the booking's dates start or end. */
export interface PeriodEdges {
  top: boolean;
  right: boolean;
  bottom: boolean;
  left: boolean;
}

type PeriodCell = { isOutsidePeriod: boolean } | null | undefined;

/**
 * The boundary of the booking's dates around the cell at `[row][day]`: its top
 * and left where the dates start, its bottom and right where they end. Null
 * for a cell outside the dates or with no boundary beside it.
 */
export function periodEdgesAt(
  matrix: readonly (readonly PeriodCell[])[],
  row: number,
  day: number,
): PeriodEdges | null {
  const cell = matrix[row]?.[day];
  if (!cell || cell.isOutsidePeriod) return null;
  const outside = (neighbour: PeriodCell) =>
    neighbour?.isOutsidePeriod === true;
  const edges: PeriodEdges = {
    top: outside(matrix[row - 1]?.[day]),
    right: outside(matrix[row]?.[day + 1]),
    bottom: outside(matrix[row + 1]?.[day]),
    left: outside(matrix[row]?.[day - 1]),
  };
  return edges.top || edges.right || edges.bottom || edges.left ? edges : null;
}
