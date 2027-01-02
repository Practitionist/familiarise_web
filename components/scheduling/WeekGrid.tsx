"use client";

import { ChevronDown, ChevronUp } from "lucide-react";
import React, {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { SlotStatusIcon } from "@/components/scheduling/SlotStatusIcon";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  FIT_COUNT_TEXT_CLASS,
  isFreeStatusKey,
  paintKeyFor,
  PROPOSED_OUTLINE_CLASS,
  REQUESTED_OUTLINE,
  SLOT_STATUS_TOKENS,
  slotCellClassName,
  type SlotAudience,
  type SlotStatusKey,
} from "@/lib/scheduling/interval-status-tokens";
import type { GridBlock, ProposedPiece } from "@/lib/scheduling/grid-blocks";
import { PROPOSED_HINT } from "@/lib/scheduling/proposed-times";
import { GRID_COLS } from "@/lib/scheduling/week-grid-geometry";
import {
  atomIsClosedStart,
  draftEventLabel,
  fitLabel,
  type CellView,
  type OverlapDetail,
} from "@/lib/scheduling/week-grid-model";
import {
  fittedRowPx,
  HIDDEN_CONTROL_PX,
  periodEdgesAt,
  stretchLabels,
  type GridTrack,
  type HiddenPosition,
  type HiddenRows,
  type PeriodEdges,
} from "@/lib/scheduling/week-grid-rows";
import {
  formatDateTimeLabel,
  formatDayOfMonth,
  formatWeekdayShort,
} from "@/lib/time/display";
import type { AxisRow } from "@/lib/time/grid-zone";
import { cn } from "@/utils/tailwind";

/**
 * The week heat map's markup: a valid ARIA grid (header row of column
 * headers, one row per time with a row header, one gridcell per day) with a
 * single roving tab stop. Cells are memoised and receive only primitives
 * plus objects that change with the data, so a focus move or a clock tick
 * re-renders a handful of cells rather than all of them.
 */

/** The sticky header's height, and the matching offset that puts the block layer under it. */
const HEADER_HEIGHT = "h-16";
const HEADER_OFFSET = "top-16";
const HEADER_PX = 64;

/** One half-hour row's height: the frame's share, set on the scroll frame as `--grid-row`. */
const ROW_HEIGHT = "h-[var(--grid-row)]";

/** A cell fills its slot on the ruled canvas: no radius, no gap, 11px text. */
const CELL_GEOMETRY = cn(ROW_HEIGHT, "rounded-none text-[11px]");

/**
 * The rule under a row: solid and stronger where the next hour starts, dashed
 * at the half-hour. Semantic colours, so the canvas follows the theme.
 */
const HOUR_RULE =
  "after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-foreground/20";
const HALF_HOUR_RULE =
  "after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-dashed after:border-border";

/** Closed time (nothing published) is a faint 135° hatch on the canvas, the opposite lean to the partly-taken hatch. */
const CLOSED_CANVAS =
  "bg-[repeating-linear-gradient(135deg,rgb(var(--slot-closed-hatch))_0_1.5px,transparent_1.5px_6px)]";

/** The booking's boundary: a heavy line over the cell's fill and any block, on the sides where its dates start or end. */
const PERIOD_EDGE =
  "before:pointer-events-none before:absolute before:inset-0 before:z-20 before:border-foreground";
const EDGE_SIDES = ["t", "r", "b", "l"] as const;
type EdgeSide = (typeof EDGE_SIDES)[number];
const EDGE_FIELD: Record<EdgeSide, keyof PeriodEdges> = {
  t: "top",
  r: "right",
  b: "bottom",
  l: "left",
};
const EDGE_CLASS: Record<EdgeSide, string> = {
  t: "before:border-t-2",
  r: "before:border-r-2",
  b: "before:border-b-2",
  l: "before:border-l-2",
};

/** The boundary's sides as letters ("tl"), so a memoised cell compares one string. */
function edgeSidesOf(edges: PeriodEdges | null): string {
  if (!edges) return "";
  return EDGE_SIDES.filter((side) => edges[EDGE_FIELD[side]]).join("");
}

/** The canvas classes of one gridcell: the day-column line, the row rule, the booking's boundary and, when closed, the hatch. */
function canvasCellClass(
  endsHour: boolean,
  closed: boolean,
  edgeSides = "",
): string {
  return cn(
    "relative min-w-0 border-l border-border",
    ROW_HEIGHT,
    endsHour ? HOUR_RULE : HALF_HOUR_RULE,
    closed && CLOSED_CANVAS,
    edgeSides !== "" && PERIOD_EDGE,
    EDGE_SIDES.filter((side) => edgeSides.includes(side)).map(
      (side) => EDGE_CLASS[side],
    ),
  );
}

/** The roving-focus key of an axis row. */
export function rowKeyOf(axisRow: AxisRow): string {
  return `row:${axisRow.key}`;
}

export interface GridFocus {
  rowKey: string;
  dayIndex: number;
}

/** One day column's share of the hover preview: the atoms a click would place. */
export interface GhostPiece {
  key: string;
  dayIndex: number;
  fromRow: number;
  toRow: number;
  /** False when no whole session fits at the hovered time. */
  fits: boolean;
  startMs: number;
  endMs: number;
  label: string;
}

export interface CellTooltip {
  title: string;
  lines: string[];
}

interface SlotCellProps {
  cell: CellView;
  /** The state the cell paints as; the cell's own state still names it and decides a click. */
  paintKey: SlotStatusKey;
  dayIndex: number;
  rowKey: string;
  zone: string;
  /** The row ends on the hour, so its rule is solid. */
  endsHour: boolean;
  /** The sides where the booking's dates start or end ("tl"), empty away from the boundary. */
  edgeSides: string;
  /** The cell above / below paints the same look: drop the shared border, and the repeated glyph, so the run reads as one. */
  joinTop: boolean;
  joinBottom: boolean;
  isFocusTarget: boolean;
  /** Fraction down the cell where the now-line sits, or null. */
  nowFraction: number | null;
  /** What a click here picks, or why it picks nothing. */
  pickNote?: string;
  readOnly: boolean;
  tooltip: CellTooltip | null;
  /** Called with the atom start; the host resolves its live cell. */
  onActivate: (startMs: number) => void;
  onKeyDown: (
    event: React.KeyboardEvent<HTMLElement>,
    rowKey: string,
    dayIndex: number,
  ) => void;
  onFocusCell: (rowKey: string, dayIndex: number) => void;
  /** The pointer or focus is on this atom: preview what a click would place. */
  onPreview: (startMs: number) => void;
}

function NowLine({ fraction }: Readonly<{ fraction: number }>) {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 z-20 border-t-2 border-primary"
      style={{ top: `${fraction * 100}%` }}
    >
      <span className="absolute -left-1 -top-[5px] h-2 w-2 rounded-full bg-primary" />
    </div>
  );
}

function sameTooltip(a: CellTooltip | null, b: CellTooltip | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.title === b.title && a.lines.join("\n") === b.lines.join("\n");
}

/** Cells are rebuilt on every data or selection change; compare what they paint. */
function sameCellProps(
  a: Readonly<SlotCellProps>,
  b: Readonly<SlotCellProps>,
): boolean {
  return (
    a.cell.startMs === b.cell.startMs &&
    a.cell.statusKey === b.cell.statusKey &&
    a.paintKey === b.paintKey &&
    a.cell.stateLabel === b.cell.stateLabel &&
    a.cell.isStaying === b.cell.isStaying &&
    atomIsClosedStart(a.cell) === atomIsClosedStart(b.cell) &&
    a.cell.isRequested === b.cell.isRequested &&
    a.cell.proposed === b.cell.proposed &&
    a.pickNote === b.pickNote &&
    a.dayIndex === b.dayIndex &&
    a.rowKey === b.rowKey &&
    a.zone === b.zone &&
    a.endsHour === b.endsHour &&
    a.edgeSides === b.edgeSides &&
    a.joinTop === b.joinTop &&
    a.joinBottom === b.joinBottom &&
    a.isFocusTarget === b.isFocusTarget &&
    a.nowFraction === b.nowFraction &&
    a.readOnly === b.readOnly &&
    sameTooltip(a.tooltip, b.tooltip) &&
    a.onActivate === b.onActivate &&
    a.onKeyDown === b.onKeyDown &&
    a.onFocusCell === b.onFocusCell &&
    a.onPreview === b.onPreview
  );
}

const SlotCell = memo(function SlotCell({
  cell,
  paintKey,
  dayIndex,
  rowKey,
  zone,
  endsHour,
  edgeSides,
  joinTop,
  joinBottom,
  isFocusTarget,
  nowFraction,
  pickNote,
  readOnly,
  tooltip,
  onActivate,
  onKeyDown,
  onFocusCell,
  onPreview,
}: Readonly<SlotCellProps>) {
  const token = SLOT_STATUS_TOKENS[cell.statusKey];
  const paint = SLOT_STATUS_TOKENS[paintKey];
  // Closed time is a pick only while the expert places outside their hours.
  const closedStart = atomIsClosedStart(cell);
  const interactive =
    !readOnly && (token.interactive || closedStart) && !cell.isStaying;
  const label = [
    cell.stateLabel,
    cell.isRequested ? REQUESTED_OUTLINE.label : null,
    cell.proposed,
    formatDateTimeLabel(new Date(cell.startMs), { zone }),
  ]
    .filter(Boolean)
    .join(" · ");
  const hint = [
    pickNote ? `${pickNote}.` : token.hint,
    closedStart && "For this booking only.",
    cell.proposed && isFreeStatusKey(cell.statusKey) && PROPOSED_HINT,
  ]
    .filter(Boolean)
    .join(" ");
  const button = (
    <button
      type="button"
      tabIndex={isFocusTarget ? 0 : -1}
      aria-label={pickNote ? `${label}. ${pickNote}` : label}
      aria-disabled={interactive ? undefined : true}
      title={tooltip ? undefined : `${label}. ${hint}`}
      data-day-index={dayIndex}
      data-row-key={rowKey}
      data-slot-start={new Date(cell.startMs).toISOString()}
      data-slot-state={cell.statusKey}
      data-slot-paint={paintKey}
      className={slotCellClassName(paintKey, {
        className: cn(
          "flex items-center gap-0.5 overflow-hidden",
          CELL_GEOMETRY,
          joinTop && "border-t-0",
          joinBottom && "border-b-0",
          readOnly && "cursor-default",
          cell.isStaying && "cursor-not-allowed",
          closedStart &&
            "cursor-pointer outline-dotted outline-1 -outline-offset-[3px] outline-foreground/50",
          cell.isRequested && REQUESTED_OUTLINE.className,
        ),
      })}
      onClick={() => onActivate(cell.startMs)}
      onKeyDown={(event) => onKeyDown(event, rowKey, dayIndex)}
      onFocus={() => {
        onFocusCell(rowKey, dayIndex);
        onPreview(cell.startMs);
      }}
      onMouseEnter={() => onPreview(cell.startMs)}
    >
      {/* One glyph per run: a cell joined to the one above repeats nothing. */}
      <SlotStatusIcon name={joinTop ? undefined : paint.icon} />
    </button>
  );
  return (
    <div
      role="gridcell"
      aria-selected={interactive ? cell.statusKey === "selected" : undefined}
      data-period-edge={edgeSides === "" ? undefined : edgeSides}
      className={canvasCellClass(
        endsHour,
        cell.statusKey === "unavailable",
        edgeSides,
      )}
    >
      {tooltip ? (
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent
            className="max-w-xs text-xs"
            side="top"
            align="center"
          >
            <p className="font-semibold">{tooltip.title}</p>
            {tooltip.lines.map((line) => (
              <p key={line} className="text-muted-foreground">
                {line}
              </p>
            ))}
          </TooltipContent>
        </Tooltip>
      ) : (
        button
      )}
      {nowFraction !== null && <NowLine fraction={nowFraction} />}
    </div>
  );
}, sameCellProps);

const SkippedCell = memo(function SkippedCell({
  dayIndex,
  rowKey,
  endsHour,
  isRepeat,
  isFocusTarget,
  onKeyDown,
  onFocusCell,
}: Readonly<{
  dayIndex: number;
  rowKey: string;
  endsHour: boolean;
  /** The row is another day's repeated fall-back hour, not a time this day skips. */
  isRepeat: boolean;
  isFocusTarget: boolean;
  onKeyDown: SlotCellProps["onKeyDown"];
  onFocusCell: SlotCellProps["onFocusCell"];
}>) {
  return (
    <div role="gridcell" className={canvasCellClass(endsHour, true)}>
      <button
        type="button"
        tabIndex={isFocusTarget ? 0 : -1}
        aria-disabled
        aria-label={
          isRepeat
            ? "This time happens only once on this day"
            : "This time is skipped on this day because the clocks change"
        }
        data-day-index={dayIndex}
        data-row-key={rowKey}
        className={cn(ROW_HEIGHT, "w-full cursor-not-allowed")}
        onKeyDown={(event) => onKeyDown(event, rowKey, dayIndex)}
        onFocus={() => onFocusCell(rowKey, dayIndex)}
      />
    </div>
  );
});

/** The axis rows `[fromRow, toRow)` as drawn tracks: the first drawn row and the unbroken run after it. */
function trackSpan(
  trackOf: ReadonlyMap<number, number>,
  fromRow: number,
  toRow: number,
): { first: number; span: number } | null {
  let row = fromRow;
  while (row < toRow && !trackOf.has(row)) row += 1;
  const first = trackOf.get(row);
  if (first === undefined) return null;
  let span = 1;
  while (row + span < toRow && trackOf.get(row + span) === first + span) {
    span += 1;
  }
  return { first, span };
}

/**
 * The overlay of session blocks, laid on the same columns and tracks as the
 * cells beneath. Decorative: the cells keep focus, clicks and names.
 */
function BlockLayer({
  blocks,
  proposed,
  ghost,
  tracks,
}: Readonly<{
  blocks: readonly GridBlock[];
  proposed: readonly ProposedPiece[];
  ghost: readonly GhostPiece[];
  tracks: readonly GridTrack[];
}>) {
  const trackOf = new Map<number, number>();
  tracks.forEach((track, index) => {
    if (track.kind === "row") trackOf.set(track.axisIndex, index);
  });
  const place = (dayIndex: number, fromRow: number, toRow: number) => {
    const run = trackSpan(trackOf, fromRow, toRow);
    return run
      ? {
          gridColumn: dayIndex + 2,
          gridRow: `${run.first + 1} / span ${run.span}`,
        }
      : null;
  };
  return (
    <div
      aria-hidden
      data-testid="grid-blocks"
      className={cn(
        GRID_COLS,
        "pointer-events-none absolute inset-x-0 z-10",
        HEADER_OFFSET,
      )}
      style={{
        gridTemplateRows: tracks
          .map((track) =>
            track.kind === "row" ? "var(--grid-row)" : `${HIDDEN_CONTROL_PX}px`,
          )
          .join(" "),
      }}
    >
      {blocks.map((block) => {
        const style = place(block.dayIndex, block.fromRow, block.toRow);
        if (!style) return null;
        const token = SLOT_STATUS_TOKENS[block.statusKey];
        return (
          <div
            key={block.key}
            data-block-state={block.statusKey}
            style={style}
            className={cn(
              "m-px flex min-w-0 items-start gap-1 overflow-hidden rounded-md border px-1.5 py-0.5 text-xs leading-tight shadow-sm",
              token.fill,
              token.border,
              token.text,
              token.pattern,
              block.isRequested && REQUESTED_OUTLINE.className,
            )}
          >
            <SlotStatusIcon name={token.icon} className="mt-0.5" />
            <span className="min-w-0 break-words">
              <span className="font-medium">{block.label}</span>
              {` · ${block.timeLabel}`}
            </span>
          </div>
        );
      })}
      {proposed.map((piece) => {
        const style = place(piece.dayIndex, piece.fromRow, piece.toRow);
        if (!style) return null;
        const underGhost = ghost.some(
          (over) =>
            over.dayIndex === piece.dayIndex &&
            over.fromRow < piece.toRow &&
            over.toRow > piece.fromRow,
        );
        return (
          <div
            key={`proposed:${piece.key}`}
            data-proposed
            style={style}
            className={cn(
              "m-px min-w-0 overflow-hidden rounded-md px-1.5 py-0.5 text-xs font-medium leading-tight text-foreground",
              PROPOSED_OUTLINE_CLASS,
            )}
          >
            {underGhost ? null : piece.label}
          </div>
        );
      })}
      {ghost.map((piece) => {
        const style = place(piece.dayIndex, piece.fromRow, piece.toRow);
        if (!style) return null;
        return (
          <div
            key={piece.key}
            data-ghost={piece.fits ? "fits" : "blocked"}
            data-ghost-start={new Date(piece.startMs).toISOString()}
            data-ghost-end={new Date(piece.endMs).toISOString()}
            style={style}
            className={cn(
              "m-px overflow-hidden rounded-md border-2 border-dashed px-1.5 py-0.5 text-xs font-medium leading-tight",
              piece.fits
                ? "border-slot-open-border bg-slot-open-fill/80 text-slot-open-text"
                : "border-slot-alert-border bg-slot-alert-fill/80 text-slot-alert-text",
            )}
          >
            {piece.label}
          </div>
        );
      })}
    </div>
  );
}

/** The scroll frame's height in px; 0 until measured, and where ResizeObserver is absent. */
function useFrameHeight(frame: HTMLElement | null): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!frame || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) =>
      setHeight(Math.floor(entry.contentRect.height)),
    );
    observer.observe(frame);
    return () => observer.disconnect();
  }, [frame]);
  return height;
}

/** What the hidden hours are called at either end of the day; a stretch in the middle has no name. */
const HIDDEN_EDGE: Record<HiddenRows["position"], string | null> = {
  top: "Earlier",
  middle: null,
  bottom: "Later",
};

/**
 * The control standing in for a hidden run: "Earlier" and "Later" on the
 * grid's own edges, one labelled break when the run falls mid-day. A grid row
 * of its own, so it is read in place and reached with Tab.
 */
function HiddenRowsControl({
  stretch,
  range,
  onReveal,
}: Readonly<{
  stretch: HiddenRows;
  range: { from: string; to: string };
  onReveal: (stretch: HiddenRows) => void;
}>) {
  const hours = `${range.from} to ${range.to}`;
  const edge = HIDDEN_EDGE[stretch.position];
  const closed = edge
    ? `${edge}, ${hours}. Nothing open`
    : `${hours}, nothing open`;
  return (
    <div role="row" className={GRID_COLS}>
      <div role="gridcell" aria-colspan={8} className="col-span-full">
        <button
          type="button"
          data-hidden-rows={stretch.position}
          aria-label={`${closed} this week. Show these hours.`}
          onClick={() => onReveal(stretch)}
          style={{ height: HIDDEN_CONTROL_PX }}
          className="flex w-full items-center justify-center gap-1.5 border-y border-dashed border-foreground/30 bg-muted px-2 text-xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {edge ? (
            <>
              {stretch.position === "top" ? (
                <ChevronUp aria-hidden className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown aria-hidden className="h-3.5 w-3.5" />
              )}
              <span className="font-semibold">{edge}</span>
              <span>·</span>
              <span>{hours}</span>
            </>
          ) : (
            <>
              <span>{hours}, nothing open this week</span>
              <span>·</span>
              <span className="font-semibold underline underline-offset-2">
                Show
              </span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}

export interface WeekGridProps {
  days: Date[];
  axis: AxisRow[];
  matrix: (CellView | null)[][];
  /** What is drawn top to bottom: a row of cells, or the control standing in for a hidden run. */
  tracks: readonly GridTrack[];
  /** Draws a hidden run's rows in place. */
  onReveal: (position: HiddenPosition) => void;
  /** Busy and picked runs, drawn as one labelled overlay each. */
  blocks: readonly GridBlock[];
  /** Times proposed for a move and not answered yet, drawn as outlines. */
  proposed?: readonly ProposedPiece[];
  /** Per day, the whole sessions its free time holds ("N fit"). Absent on a read-only grid. */
  dayFits?: readonly number[];
  /** The hover preview; empty when there is nothing to place. */
  ghost: readonly GhostPiece[];
  /** The atom under the pointer or focus, or null once both leave the grid. */
  onPreview: (startMs: number | null) => void;
  /** Index of today's column, or -1. */
  todayIndex: number;
  inPeriodDays: boolean[];
  /** The atom holding now and how far into it, for the now-line. */
  nowAtomStartMs: number;
  nowFraction: number;
  focus: GridFocus;
  zone: string;
  readOnly: boolean;
  /** Who the grid is drawn for; a learner's grid paints every not-pickable reason as one look. Defaults to a host's. */
  audience?: SlotAudience;
  refreshing: boolean;
  tooltipOf: (cell: CellView) => CellTooltip | null;
  /** What a click on a free cell picks, or why it picks nothing, by the cell's start. */
  pickNotes?: ReadonlyMap<number, string>;
  onActivate: (startMs: number) => void;
  onFocusChange: (focus: GridFocus) => void;
  onPageWeek: (direction: -1 | 1) => void;
  gridRef: (element: HTMLDivElement | null) => void;
  label: string;
  /** The page scrolls instead of this grid; its header then pins to the page. */
  pageScroll?: boolean;
}

/** Overlap detail as tooltip lines, without party identity beyond what the route allowed. */
function overlapTooltip(overlapping: OverlapDetail[]): CellTooltip | null {
  if (overlapping.length === 0) return null;
  return {
    title: overlapping[0].title,
    lines: overlapping.flatMap((appointment, index) =>
      [
        index > 0 ? appointment.title : null,
        appointment.type,
        appointment.with ? `with ${appointment.with}` : null,
      ].filter((line): line is string => Boolean(line)),
    ),
  };
}

/** What a host-only state adds ahead of the booking's detail. */
const BUSY_NOTES: Partial<Record<SlotStatusKey, string>> = {
  needsAttention: "This session is outside the published hours.",
  onHold: "On hold: this booking is not confirmed yet.",
};

/** Why the host's own draft is on the grid, and the two ways to free its time. */
function draftNote(overlapping: OverlapDetail[]): string | null {
  const label = draftEventLabel(overlapping);
  return label
    ? `${label}: not published yet, and its sessions hold your time. Change them with Set times, or delete the draft under Group programs.`
    : null;
}

/**
 * A busy cell's tooltip: the booking's detail, led by the state's own note
 * (outside the published hours, not confirmed yet) and the note of the host's own draft.
 */
export function busyTooltip(
  cell: Pick<CellView, "statusKey" | "overlapping">,
): CellTooltip | null {
  const detail = overlapTooltip(cell.overlapping);
  const notes = [
    BUSY_NOTES[cell.statusKey],
    draftNote(cell.overlapping),
  ].filter((note): note is string => Boolean(note));
  if (notes.length === 0) return detail;
  return {
    title: detail?.title ?? SLOT_STATUS_TOKENS[cell.statusKey].label,
    lines: [...notes, ...(detail?.lines ?? [])],
  };
}

export function WeekGrid({
  days,
  axis,
  matrix,
  tracks,
  onReveal,
  blocks,
  proposed = [],
  dayFits,
  ghost,
  onPreview,
  todayIndex,
  inPeriodDays,
  nowAtomStartMs,
  nowFraction,
  focus,
  zone,
  readOnly,
  audience = "host",
  refreshing,
  tooltipOf,
  pickNotes,
  onActivate,
  onFocusChange,
  onPageWeek,
  gridRef,
  label,
  pageScroll = false,
}: Readonly<WeekGridProps>) {
  const helpId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<GridFocus | null>(null);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  // At full height the frame follows the rows, so it cannot size them.
  const frameHeight = useFrameHeight(pageScroll ? null : frame);
  const [revealedNote, setRevealedNote] = useState("");

  // One keyboard stop per drawn row, top to bottom.
  const navRows = useMemo(
    () =>
      tracks.flatMap((track) =>
        track.kind === "row"
          ? [
              {
                key: rowKeyOf(axis[track.axisIndex]),
                axisIndex: track.axisIndex,
              },
            ]
          : [],
      ),
    [axis, tracks],
  );
  const rowPx = fittedRowPx(
    frameHeight - HEADER_PX,
    navRows.length,
    tracks.length - navRows.length,
  );
  const navIndexOf = useMemo(() => {
    const map = new Map<string, number>();
    navRows.forEach((row, index) => map.set(row.key, index));
    return map;
  }, [navRows]);

  // A row that is not drawn stands in as the drawn row nearest it on the clock.
  const drawnRowKey = useCallback(
    (rowKey: string): string => {
      if (navIndexOf.has(rowKey)) return rowKey;
      const wanted = axis.findIndex((axisRow) => rowKeyOf(axisRow) === rowKey);
      let nearest = navRows[0];
      for (const row of navRows) {
        if (
          wanted >= 0 &&
          Math.abs(row.axisIndex - wanted) <
            Math.abs(nearest.axisIndex - wanted)
        ) {
          nearest = row;
        }
      }
      return nearest?.key ?? "";
    },
    [axis, navIndexOf, navRows],
  );

  // The roving stop must always land on a row that is drawn.
  const activeFocus = useMemo<GridFocus>(() => {
    if (navIndexOf.has(focus.rowKey)) return focus;
    return { rowKey: drawnRowKey(focus.rowKey), dayIndex: focus.dayIndex };
  }, [focus, navIndexOf, drawnRowKey]);
  // True from the moment a cell takes focus until focus leaves the grid.
  const holdsFocusRef = useRef(false);

  const focusElement = useCallback((target: GridFocus) => {
    const container = containerRef.current;
    if (!container) return false;
    const element = container
      .querySelector<HTMLElement>(`[data-nav-key="${target.rowKey}"]`)
      ?.querySelector<HTMLElement>(`[data-day-index="${target.dayIndex}"]`);
    if (!element) return false;
    element.focus();
    return true;
  }, []);

  // After a week or view change the target renders later; finish the move
  // then, on the nearest drawn row when the new week hides the one asked for.
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    const target = { ...pending, rowKey: drawnRowKey(pending.rowKey) };
    if (focusElement(target)) pendingFocusRef.current = null;
  }, [navRows, matrix, focusElement, drawnRowKey]);

  // A new week or hidden stretch can take away the row that held focus: focus
  // then goes to the roving stop, the nearest drawn row in the same day.
  useEffect(() => {
    const container = containerRef.current;
    if (!holdsFocusRef.current || pendingFocusRef.current || !container) return;
    if (!container.contains(document.activeElement)) focusElement(activeFocus);
  }, [navRows, activeFocus, focusElement]);

  // Handlers read the latest props through a ref so the memoised cells keep
  // stable callbacks across renders.
  const latest = useRef({
    navRows,
    navIndexOf,
    onActivate,
    onFocusChange,
    onPageWeek,
    onPreview,
    activeFocus,
  });
  useEffect(() => {
    latest.current = {
      navRows,
      navIndexOf,
      onActivate,
      onFocusChange,
      onPageWeek,
      onPreview,
      activeFocus,
    };
  });

  const moveTo = useCallback(
    (target: GridFocus) => {
      latest.current.onFocusChange(target);
      if (!focusElement(target)) pendingFocusRef.current = target;
    },
    [focusElement],
  );

  const handleKeyDown = useCallback(
    (
      event: React.KeyboardEvent<HTMLElement>,
      rowKey: string,
      dayIndex: number,
    ) => {
      const { navRows: stops, navIndexOf: indexOf } = latest.current;
      const index = indexOf.get(rowKey) ?? 0;
      const lastDay = 6;
      const go = (nextIndex: number, nextDay: number) => {
        const clampedIndex = Math.max(0, Math.min(stops.length - 1, nextIndex));
        const row = stops[clampedIndex];
        if (!row) return;
        moveTo({
          rowKey: row.key,
          dayIndex: Math.max(0, Math.min(lastDay, nextDay)),
        });
      };
      switch (event.key) {
        case "ArrowRight":
          event.preventDefault();
          go(index, dayIndex + 1);
          break;
        case "ArrowLeft":
          event.preventDefault();
          go(index, dayIndex - 1);
          break;
        case "ArrowDown":
          event.preventDefault();
          go(index + 1, dayIndex);
          break;
        case "ArrowUp":
          event.preventDefault();
          go(index - 1, dayIndex);
          break;
        case "Home":
          event.preventDefault();
          if (event.ctrlKey || event.metaKey) go(0, 0);
          else go(index, 0);
          break;
        case "End":
          event.preventDefault();
          if (event.ctrlKey || event.metaKey) go(stops.length - 1, lastDay);
          else go(index, lastDay);
          break;
        case "PageUp":
        case "PageDown": {
          event.preventDefault();
          pendingFocusRef.current = { rowKey, dayIndex };
          latest.current.onPageWeek(event.key === "PageUp" ? -1 : 1);
          break;
        }
        case "Enter":
        case " ":
          // Buttons activate themselves on Enter/Space via click.
          break;
      }
    },
    [moveTo],
  );

  const handleFocusCell = useCallback((rowKey: string, dayIndex: number) => {
    const current = latest.current.activeFocus;
    if (current.rowKey !== rowKey || current.dayIndex !== dayIndex) {
      latest.current.onFocusChange({ rowKey, dayIndex });
    }
  }, []);

  const handleActivate = useCallback((startMs: number) => {
    latest.current.onActivate(startMs);
  }, []);

  const handlePreview = useCallback((startMs: number) => {
    latest.current.onPreview(startMs);
  }, []);

  const setContainer = useCallback(
    (element: HTMLDivElement | null) => {
      containerRef.current = element;
      setFrame(element);
      gridRef(element);
    },
    [gridRef],
  );

  // The revealed rows take the focus the control held: the row beside the
  // rows already drawn, in the day the grid was last on.
  const reveal = (stretch: HiddenRows) => {
    const range = stretchLabels(axis, stretch);
    const landing =
      axis[stretch.position === "top" ? stretch.to - 1 : stretch.from];
    const target = {
      rowKey: rowKeyOf(landing),
      dayIndex: activeFocus.dayIndex,
    };
    pendingFocusRef.current = target;
    onFocusChange(target);
    setRevealedNote(`Showing ${range.from} to ${range.to}.`);
    onReveal(stretch.position);
  };
  const frameStyle: React.CSSProperties & Record<"--grid-row", string> = {
    "--grid-row": `${rowPx}px`,
  };

  return (
    <TooltipProvider delayDuration={200}>
      {refreshing && (
        <div
          aria-hidden
          className="h-0.5 shrink-0 animate-pulse bg-primary/60"
        />
      )}
      <p id={helpId} className="sr-only">
        Use the arrow keys to move between times, Home and End to jump to the
        first or last day, Enter to choose a time, and Page Up or Page Down to
        change week.
      </p>
      <output className="sr-only">{revealedNote}</output>
      <div
        ref={setContainer}
        className={cn(
          "relative",
          pageScroll
            ? // Arrow keys keep the focused cell clear of the pinned header and footer.
              "[&_[data-day-index]]:scroll-my-24"
            : "min-h-0 flex-1 overflow-y-auto scrollbar-thin",
        )}
        style={frameStyle}
        onMouseLeave={() => onPreview(null)}
        onFocus={() => {
          holdsFocusRef.current = true;
        }}
        onBlur={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            holdsFocusRef.current = false;
            onPreview(null);
          }
        }}
      >
        <div
          role="grid"
          aria-label={label}
          aria-describedby={helpId}
          aria-busy={refreshing || undefined}
          aria-multiselectable={readOnly ? undefined : true}
          aria-colcount={8}
        >
          <div
            role="row"
            className={cn(
              GRID_COLS,
              "sticky top-0 z-30 border-b-2 border-foreground/20 bg-background",
            )}
          >
            <div role="columnheader" className="min-w-0">
              <span className="sr-only">Time</span>
            </div>
            {days.map((date, index) => (
              <div
                key={date.toISOString()}
                role="columnheader"
                aria-current={index === todayIndex ? "date" : undefined}
                className={cn(
                  "flex min-w-0 flex-col items-center justify-center border-l border-border px-1 text-center",
                  HEADER_HEIGHT,
                  inPeriodDays[index] && "bg-muted",
                  index === todayIndex && "bg-primary/10",
                )}
              >
                <div
                  className={cn(
                    "text-[11px] font-medium uppercase tracking-wide text-muted-foreground",
                    index === todayIndex && "text-primary",
                  )}
                >
                  {formatWeekdayShort(date)}
                </div>
                <div
                  className={cn(
                    "text-sm font-semibold leading-6 md:text-base",
                    index === todayIndex &&
                      "min-w-7 rounded-full bg-primary px-1.5 text-primary-foreground",
                  )}
                >
                  {formatDayOfMonth(date)}
                </div>
                {dayFits && (
                  <div
                    data-day-fit
                    className={cn(
                      "text-[11px] leading-4",
                      dayFits[index] > 0
                        ? cn("font-medium", FIT_COUNT_TEXT_CLASS)
                        : "text-muted-foreground",
                    )}
                  >
                    {fitLabel(dayFits[index] ?? 0)}
                  </div>
                )}
              </div>
            ))}
          </div>
          {tracks.map((track, trackIndex) => {
            if (track.kind === "hidden") {
              return (
                <HiddenRowsControl
                  key={`hidden:${track.stretch.position}`}
                  stretch={track.stretch}
                  range={stretchLabels(axis, track.stretch)}
                  onReveal={reveal}
                />
              );
            }
            const navRow = {
              key: rowKeyOf(axis[track.axisIndex]),
              axisIndex: track.axisIndex,
            };
            const axisRow = axis[navRow.axisIndex];
            const line = matrix[navRow.axisIndex] ?? [];
            // A neighbour that is not drawn never joins: its border closes the run.
            const drawnBeside = (offset: -1 | 1) => {
              const beside = tracks[trackIndex + offset];
              return beside?.kind === "row" &&
                beside.axisIndex === navRow.axisIndex + offset
                ? matrix[beside.axisIndex]
                : undefined;
            };
            const above = drawnBeside(-1);
            const below = drawnBeside(1);
            const minuteOfHour = axisRow.minuteOfDay % 60;
            const endsHour = minuteOfHour >= 30;
            return (
              <div
                key={navRow.key}
                role="row"
                data-row={navRow.axisIndex}
                data-nav-key={navRow.key}
                className={GRID_COLS}
              >
                <div
                  role="rowheader"
                  className={cn(
                    ROW_HEIGHT,
                    "flex min-w-0 items-start justify-end whitespace-nowrap pr-1 text-[11px] leading-none tabular-nums text-muted-foreground md:pr-2",
                  )}
                >
                  {/* The first row of each local hour prints the hour; every row keeps its full name for screen readers. */}
                  {minuteOfHour === 0 ? (
                    <span>{axisRow.label}</span>
                  ) : (
                    <>
                      {minuteOfHour < 30 && (
                        <span aria-hidden="true">
                          {axisRow.label.replace(/:\d{2}/, "")}
                        </span>
                      )}
                      <span className="sr-only">{axisRow.label}</span>
                    </>
                  )}
                </div>
                {days.map((date, dayIndex) => {
                  const cell = line[dayIndex];
                  const isFocusTarget =
                    activeFocus.rowKey === navRow.key &&
                    activeFocus.dayIndex === dayIndex;
                  if (!cell) {
                    return (
                      <SkippedCell
                        key={date.toISOString()}
                        dayIndex={dayIndex}
                        rowKey={navRow.key}
                        endsHour={endsHour}
                        isRepeat={axisRow.occurrence === 1}
                        isFocusTarget={isFocusTarget}
                        onKeyDown={handleKeyDown}
                        onFocusCell={handleFocusCell}
                      />
                    );
                  }
                  const paintKey = paintKeyFor(cell.statusKey, audience);
                  const paintOf = (neighbour: CellView | null | undefined) =>
                    neighbour
                      ? paintKeyFor(neighbour.statusKey, audience)
                      : null;
                  return (
                    <SlotCell
                      key={date.toISOString()}
                      cell={cell}
                      paintKey={paintKey}
                      dayIndex={dayIndex}
                      rowKey={navRow.key}
                      zone={zone}
                      endsHour={endsHour}
                      edgeSides={edgeSidesOf(
                        periodEdgesAt(matrix, navRow.axisIndex, dayIndex),
                      )}
                      joinTop={paintOf(above?.[dayIndex]) === paintKey}
                      joinBottom={paintOf(below?.[dayIndex]) === paintKey}
                      isFocusTarget={isFocusTarget}
                      nowFraction={
                        dayIndex === todayIndex &&
                        cell.startMs === nowAtomStartMs
                          ? nowFraction
                          : null
                      }
                      readOnly={readOnly}
                      tooltip={tooltipOf(cell)}
                      pickNote={pickNotes?.get(cell.startMs)}
                      onActivate={handleActivate}
                      onKeyDown={handleKeyDown}
                      onFocusCell={handleFocusCell}
                      onPreview={handlePreview}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
        <BlockLayer
          blocks={blocks}
          proposed={proposed}
          ghost={ghost}
          tracks={tracks}
        />
      </div>
    </TooltipProvider>
  );
}

export type { SlotStatusKey };
