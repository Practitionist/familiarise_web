/**
 * A state's glyph is drawn once, at the start of each same-state run in a
 * column, not in every half-hour cell.
 */
import React from "react";
import { render, screen } from "@testing-library/react";

import { WeekGrid } from "@/components/scheduling/WeekGrid";
import {
  buildWeekCells,
  type ServerCell,
} from "@/lib/scheduling/week-grid-model";
import { weekRowModel } from "@/lib/time/grid-zone";

const ZONE = "Asia/Kolkata";
const ATOM = 30 * 60 * 1000;
const days = Array.from({ length: 7 }, (_, i) => new Date(2026, 2, 8 + i, 12));
const rows = weekRowModel(days, ZONE);
const empty = new Set<number>();
// Rows 18 to 23: 9:00 to 11:30.
const VISIBLE_ROWS = { from: 18, to: 24 };

function startOf(rowIndex: number, dayIndex: number): number {
  const row = rows.cells[dayIndex].get(rows.axis[rowIndex].key);
  if (!row) throw new Error("No such cell");
  return row.start.getTime();
}

function tooSoon(startMs: number): ServerCell {
  return {
    startMs,
    endMs: startMs + ATOM,
    bookingStatus: "available",
    tooSoon: true,
    limitReached: false,
    overlappingAppointments: [],
  };
}

function renderGrid(serverCells: Map<number, ServerCell>) {
  const cells = buildWeekCells(rows, {
    serverCells,
    eventStarts: empty,
    tentativeStarts: empty,
    selectedStarts: empty,
    justTakenStarts: empty,
    requestedStarts: empty,
    nowMs: 0,
  });
  render(
    <WeekGrid
      days={days}
      axis={rows.axis}
      matrix={cells.matrix}
      rows={VISIBLE_ROWS}
      blocks={[]}
      ghost={[]}
      onPreview={() => {}}
      todayIndex={-1}
      inPeriodDays={days.map(() => false)}
      nowAtomStartMs={0}
      nowFraction={0}
      focus={{ rowKey: "", dayIndex: 0 }}
      zone={ZONE}
      readOnly={false}
      refreshing={false}
      tooltipOf={() => null}
      onActivate={() => {}}
      onFocusChange={() => {}}
      onPageWeek={() => {}}
      gridRef={() => {}}
      label="Available half-hour times"
    />,
  );
  return screen.getByRole("grid");
}

function iconStarts(grid: HTMLElement): string[] {
  return Array.from(grid.querySelectorAll("[data-slot-icon='clock']")).map(
    (icon) => icon.closest("button")?.getAttribute("data-slot-start") ?? "",
  );
}

describe("WeekGrid run glyphs", () => {
  it("draws one glyph for a three-cell run, on its first cell", () => {
    const run = [18, 19, 20].map((row) => startOf(row, 1));
    const grid = renderGrid(new Map(run.map((at) => [at, tooSoon(at)])));

    expect(grid.querySelectorAll("[data-slot-state='tooSoon']")).toHaveLength(
      3,
    );
    expect(iconStarts(grid)).toEqual([new Date(run[0]).toISOString()]);
  });

  it("starts a new glyph after a gap and in each column", () => {
    const starts = [
      startOf(18, 1),
      startOf(19, 1),
      // A closed half-hour splits the column's run.
      startOf(21, 1),
      startOf(18, 2),
    ];
    const grid = renderGrid(new Map(starts.map((at) => [at, tooSoon(at)])));

    expect(iconStarts(grid).sort()).toEqual(
      [starts[0], starts[2], starts[3]]
        .map((at) => new Date(at).toISOString())
        .sort(),
    );
  });

  it("draws the glyph on the first drawn row when the run starts above the window", () => {
    const run = [17, 18, 19].map((row) => startOf(row, 1));
    const grid = renderGrid(new Map(run.map((at) => [at, tooSoon(at)])));

    expect(iconStarts(grid)).toEqual([new Date(run[1]).toISOString()]);
  });
});
