/**
 * The week grid's session blocks: contiguous same-day runs of a busy or
 * picked state, drawn as one labelled overlay ("Booked · 10:00–11:30")
 * instead of a pill per half-hour. Pure, so the overlay, its tests and any
 * reader agree on where a run starts and ends.
 */
import {
  isOccupiedStatusKey,
  type SlotStatusKey,
} from "@/lib/scheduling/interval-status-tokens";
import {
  proposedLabel,
  type ProposedTime,
} from "@/lib/scheduling/proposed-times";
import {
  draftEventLabel,
  type CellPosition,
  type CellView,
} from "@/lib/scheduling/week-grid-model";
import { ATOM_MS } from "@/lib/time/grid-zone";
import { ScheduleCalculationService } from "@/utils/scheduling-engine/ScheduleCalculationService";
import { timeRange } from "@/lib/time/time-range";

/** The states drawn as blocks; every other state stays a per-cell fill. */
export const BLOCK_STATES: ReadonlySet<SlotStatusKey> = new Set<SlotStatusKey>([
  "fullyBooked",
  "needsAttention",
  "onHold",
  "partiallyBooked",
  "thisEvent",
  "selected",
  "rescheduling",
  "justTaken",
]);

/** The cell fields a block reads. */
export type BlockCell = Pick<
  CellView,
  | "startMs"
  | "endMs"
  | "statusKey"
  | "stateLabel"
  | "isRequested"
  | "overlapping"
>;

export interface GridBlock {
  /** Stable across renders: the day column and the run's first instant. */
  key: string;
  dayIndex: number;
  /** Axis index of the first row the block covers. */
  fromRow: number;
  /** Axis index one past the last row it covers (skipped rows inside count). */
  toRow: number;
  startMs: number;
  endMs: number;
  statusKey: SlotStatusKey;
  /** Every atom of the run is one the client asked for. */
  isRequested: boolean;
  /** "Draft class" for the host's own draft, else the overlapping booking's title when the route sent one, else the state's label. */
  label: string;
  /** "10:00 am–11:30 am" in the grid's zone. */
  timeLabel: string;
}

/** The booking an atom belongs to, so back-to-back bookings stay two blocks. */
function ownerOf(cell: BlockCell): string {
  return cell.overlapping[0]?.id ?? "";
}

function blockLabel(cell: BlockCell): string {
  if (!isOccupiedStatusKey(cell.statusKey)) {
    return (
      (cell.statusKey === "partiallyBooked" && cell.overlapping[0]?.title) ||
      cell.stateLabel
    );
  }
  return (
    draftEventLabel(cell.overlapping) ||
    cell.overlapping[0]?.title ||
    cell.stateLabel
  );
}

/**
 * Merges `matrix[axisIndex][dayIndex]` into blocks. An atom joins the open
 * run only when it paints the same block state, has the same requested flag
 * and booking, starts exactly when the run ends, and falls on the same
 * calendar day in `zone`, so a drawn run never crosses local midnight even
 * when the session it belongs to does. A null cell (a time the clocks skip
 * that day) neither breaks nor extends a run.
 */
export function buildGridBlocks(
  matrix: readonly (readonly (BlockCell | null)[])[],
  zone: string,
  /** The look a state paints as; a look outside `BLOCK_STATES` draws no block. */
  paintKeyOf: (key: SlotStatusKey) => SlotStatusKey = (key) => key,
): GridBlock[] {
  const blocks: GridBlock[] = [];
  const days = matrix.reduce((most, line) => Math.max(most, line.length), 0);
  for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
    let open: {
      first: BlockCell;
      last: BlockCell;
      fromRow: number;
      toRow: number;
      dayKey: string;
      paintKey: SlotStatusKey;
    } | null = null;
    const close = () => {
      if (!open) return;
      blocks.push({
        key: `${dayIndex}:${open.first.startMs}`,
        dayIndex,
        fromRow: open.fromRow,
        toRow: open.toRow,
        startMs: open.first.startMs,
        endMs: open.last.endMs,
        statusKey: open.paintKey,
        isRequested: open.first.isRequested,
        label: blockLabel(open.first),
        timeLabel: timeRange(
          new Date(open.first.startMs),
          new Date(open.last.endMs),
          zone,
          { clock: "grid" },
        ),
      });
      open = null;
    };
    matrix.forEach((line, row) => {
      const cell = line[dayIndex];
      if (!cell) return;
      const paintKey = paintKeyOf(cell.statusKey);
      if (!BLOCK_STATES.has(paintKey)) {
        close();
        return;
      }
      const dayKey = ScheduleCalculationService.dayKey(
        new Date(cell.startMs),
        zone,
      );
      if (
        open &&
        open.paintKey === paintKey &&
        open.last.isRequested === cell.isRequested &&
        ownerOf(open.last) === ownerOf(cell) &&
        open.last.endMs === cell.startMs &&
        open.dayKey === dayKey
      ) {
        open.last = cell;
        open.toRow = row + 1;
        return;
      }
      close();
      open = {
        first: cell,
        last: cell,
        fromRow: row,
        toRow: row + 1,
        dayKey,
        paintKey,
      };
    });
    close();
  }
  return blocks;
}

/** One day column's share of a proposed time, drawn as an outline over the cells. */
export interface ProposedPiece {
  key: string;
  dayIndex: number;
  fromRow: number;
  toRow: number;
  /** "Proposed to Charlotte · 10:00 am – 11:00 am"; null where a block already writes over these rows. */
  label: string | null;
}

/** The shown week's proposed times as outlines, one per day column each touches. */
export function buildProposedPieces(
  times: readonly ProposedTime[],
  positions: ReadonlyMap<number, CellPosition>,
  blocks: readonly Pick<GridBlock, "dayIndex" | "fromRow" | "toRow">[],
  zone: string,
): ProposedPiece[] {
  return times.flatMap((time, index) => {
    const pieces: ProposedPiece[] = [];
    for (let at = time.startMs; at < time.endMs; at += ATOM_MS) {
      const position = positions.get(at);
      if (!position) continue;
      const last = pieces.at(-1);
      if (last?.dayIndex === position.day) {
        last.toRow = position.row + 1;
        continue;
      }
      pieces.push({
        key: `${index}:${at}`,
        dayIndex: position.day,
        fromRow: position.row,
        toRow: position.row + 1,
        label: `${proposedLabel(time)} · ${timeRange(new Date(time.startMs), new Date(time.endMs), zone, { clock: "grid" })}`,
      });
    }
    return pieces.map((piece) => ({
      ...piece,
      label: blocks.some(
        (block) =>
          block.dayIndex === piece.dayIndex &&
          block.fromRow < piece.toRow &&
          block.toRow > piece.fromRow,
      )
        ? null
        : piece.label,
    }));
  });
}
