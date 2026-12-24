/**
 * The heat map is a valid ARIA grid with one roving tab stop the keyboard
 * moves, drawn on a canvas that follows the theme, one glyph per run.
 */
import { describe, expect, it, vi } from "vitest";
import React, { useState } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

import {
  WeekGrid,
  type GhostPiece,
  type GridFocus,
  type WeekGridProps,
} from "@/components/scheduling/WeekGrid";
import { FIT_COUNT_TEXT_CLASS } from "@/lib/scheduling/interval-status-tokens";
import {
  buildWeekCells,
  type ServerCell,
} from "@/lib/scheduling/week-grid-model";
import type { GridTrack } from "@/lib/scheduling/week-grid-rows";
import { weekRowModel } from "@/lib/time/grid-zone";

const ZONE = "Asia/Kolkata";
const days = Array.from({ length: 7 }, (_, i) => new Date(2026, 2, 8 + i, 12));
const rows = weekRowModel(days, ZONE);
const empty = new Set<number>();
const cellsWith = (serverCells: Map<number, ServerCell> = new Map()) =>
  buildWeekCells(rows, {
    serverCells,
    eventStarts: empty,
    tentativeStarts: empty,
    selectedStarts: empty,
    justTakenStarts: empty,
    requestedStarts: empty,
    nowMs: 0,
  });
const cells = cellsWith();
/** The axis rows `from` up to `to` as drawn tracks. */
const rowTracks = (from: number, to: number): GridTrack[] =>
  Array.from({ length: to - from }, (_, i) => ({
    kind: "row",
    axisIndex: from + i,
  }));
// Three visible rows (9:00, 9:30, 10:00) to keep the test readable.
const VISIBLE_ROWS = rowTracks(18, 21);

function Harness({
  onPageWeek = () => {},
  ...overrides
}: Readonly<Partial<WeekGridProps>>) {
  const [focus, setFocus] = useState<GridFocus>({ rowKey: "", dayIndex: 0 });
  return (
    <WeekGrid
      days={days}
      axis={rows.axis}
      matrix={cells.matrix}
      tracks={VISIBLE_ROWS}
      onReveal={() => {}}
      blocks={[]}
      ghost={[]}
      onPreview={() => {}}
      todayIndex={-1}
      inPeriodDays={days.map(() => false)}
      nowAtomStartMs={0}
      nowFraction={0}
      focus={focus}
      zone={ZONE}
      readOnly={false}
      refreshing={false}
      tooltipOf={() => null}
      onActivate={() => {}}
      onFocusChange={setFocus}
      onPageWeek={onPageWeek}
      gridRef={() => {}}
      label="Available half-hour times"
      {...overrides}
    />
  );
}

function focusable(grid: HTMLElement) {
  return within(grid)
    .getAllByRole("button")
    .filter((button) => button.tabIndex === 0);
}

function cellAt(grid: HTMLElement, rowIndex: number, dayIndex: number) {
  const row = within(grid).getAllByRole("row")[rowIndex + 1];
  return within(row).getAllByRole("button")[dayIndex];
}

describe("WeekGrid ARIA structure", () => {
  it("is grid > row > columnheader / rowheader / gridcell, header row inside the grid", () => {
    render(<Harness onPageWeek={() => {}} />);
    const grid = screen.getByRole("grid", {
      name: "Available half-hour times",
    });
    const allRows = within(grid).getAllByRole("row");
    expect(allRows).toHaveLength(4);
    expect(within(allRows[0]).getAllByRole("columnheader")).toHaveLength(8);
    for (const row of allRows.slice(1)) {
      expect(within(row).getAllByRole("rowheader")).toHaveLength(1);
      expect(within(row).getAllByRole("gridcell")).toHaveLength(7);
    }
    // Every direct child of the grid is a row.
    for (const child of Array.from(grid.children)) {
      expect(child.getAttribute("role")).toBe("row");
    }
    expect(grid).toHaveAttribute("aria-describedby");
  });

  it("has exactly one tab stop", () => {
    render(<Harness onPageWeek={() => {}} />);
    const grid = screen.getByRole("grid");
    expect(focusable(grid)).toHaveLength(1);
  });
});

describe("WeekGrid hidden rows", () => {
  const TRACKS: GridTrack[] = [
    { kind: "hidden", stretch: { from: 0, to: 18, position: "top" } },
    ...rowTracks(18, 20),
    { kind: "hidden", stretch: { from: 20, to: 30, position: "middle" } },
    ...rowTracks(30, 32),
  ];

  it("puts each control in a grid row of its own, spanning every column", () => {
    render(<Harness tracks={TRACKS} />);
    const grid = screen.getByRole("grid");
    const allRows = within(grid).getAllByRole("row");
    // Header, Earlier, two rows, the break, two rows.
    expect(allRows).toHaveLength(7);
    for (const row of [allRows[1], allRows[4]]) {
      const cellsOfRow = within(row).getAllByRole("gridcell");
      expect(cellsOfRow).toHaveLength(1);
      expect(cellsOfRow[0]).toHaveAttribute("aria-colspan", "8");
      expect(within(row).getByRole("button").tabIndex).toBe(0);
    }
    for (const child of Array.from(grid.children)) {
      expect(child.getAttribute("role")).toBe("row");
    }
  });

  it("reports which run to reveal when its control is clicked", () => {
    const onReveal = vi.fn();
    render(<Harness tracks={TRACKS} onReveal={onReveal} />);
    const grid = screen.getByRole("grid");
    fireEvent.click(
      within(grid).getByRole("button", {
        name: /^Earlier, 12:00 am to 9:00 am/,
      }),
    );
    fireEvent.click(
      within(grid).getByRole("button", {
        name: "10:00 am to 3:00 pm, nothing open this week. Show these hours.",
      }),
    );
    expect(onReveal.mock.calls).toEqual([["top"], ["middle"]]);
  });

  it("steps the arrow keys over a hidden run to the next drawn row", () => {
    render(<Harness tracks={TRACKS} />);
    const grid = screen.getByRole("grid");
    const lastBeforeBreak = within(
      within(grid).getAllByRole("row")[3],
    ).getAllByRole("button")[2];
    act(() => lastBeforeBreak.focus());
    fireEvent.keyDown(lastBeforeBreak, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(
      /3:00 pm$/,
    );
  });

  describe("when the row that held focus stops being drawn", () => {
    // Rows 18 to 21 (9:00 to 10:30), then a week whose break takes 10:00 on.
    const BEFORE = rowTracks(18, 22);
    const AFTER: GridTrack[] = [
      ...rowTracks(18, 20),
      { kind: "hidden", stretch: { from: 20, to: 30, position: "middle" } },
      ...rowTracks(30, 32),
    ];
    const focused = () => ({
      time: document.activeElement?.getAttribute("aria-label") ?? "",
      day: document.activeElement?.getAttribute("data-day-index"),
    });

    it("moves focus to the nearest drawn row in the same day", () => {
      const view = render(<Harness tracks={BEFORE} />);
      const cell = cellAt(screen.getByRole("grid"), 3, 2);
      act(() => cell.focus());

      view.rerender(<Harness tracks={AFTER} />);
      // 10:30 is gone; 9:30 is the drawn row nearest it.
      expect(focused().time).toMatch(/9:30 am$/);
      expect(focused().day).toBe("2");
    });

    it("does the same when Page Down changes the week under a pending move", () => {
      const view = render(<Harness tracks={BEFORE} />);
      const cell = cellAt(screen.getByRole("grid"), 3, 2);
      act(() => cell.focus());
      fireEvent.keyDown(cell, { key: "PageDown" });

      view.rerender(<Harness tracks={AFTER} matrix={cellsWith().matrix} />);
      expect(focused().time).toMatch(/9:30 am$/);
      expect(focused().day).toBe("2");
    });

    it("leaves focus alone when the grid did not hold it", () => {
      const view = render(<Harness tracks={BEFORE} />);
      view.rerender(<Harness tracks={AFTER} />);
      expect(document.activeElement).toBe(document.body);
    });
  });

  it("never joins a run across a hidden stretch", () => {
    // Too-soon cells either side of the break, in one column.
    const starts = [19, 30].map((row) => {
      const cell = rows.cells[1].get(rows.axis[row].key);
      if (!cell) throw new Error("No such cell");
      return cell.start.getTime();
    });
    const serverCells = new Map(
      starts.map((startMs): [number, ServerCell] => [
        startMs,
        {
          startMs,
          endMs: startMs + 30 * 60 * 1000,
          bookingStatus: "available",
          tooSoon: true,
          limitReached: false,
          overlappingAppointments: [],
        },
      ]),
    );
    render(<Harness tracks={TRACKS} matrix={cellsWith(serverCells).matrix} />);
    expect(
      screen.getByRole("grid").querySelectorAll("[data-slot-icon='clock']"),
    ).toHaveLength(2);
  });
});

describe("WeekGrid keyboard", () => {
  it("moves with arrows, Home/End and Ctrl+Home/End, carrying the tab stop", () => {
    render(<Harness onPageWeek={() => {}} />);
    const grid = screen.getByRole("grid");
    const start = cellAt(grid, 0, 0);
    act(() => start.focus());

    fireEvent.keyDown(start, { key: "ArrowRight" });
    expect(document.activeElement).toBe(cellAt(grid, 0, 1));
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(document.activeElement).toBe(cellAt(grid, 1, 1));
    fireEvent.keyDown(document.activeElement as Element, { key: "End" });
    expect(document.activeElement).toBe(cellAt(grid, 1, 6));
    fireEvent.keyDown(document.activeElement as Element, { key: "Home" });
    expect(document.activeElement).toBe(cellAt(grid, 1, 0));
    fireEvent.keyDown(document.activeElement as Element, {
      key: "End",
      ctrlKey: true,
    });
    expect(document.activeElement).toBe(cellAt(grid, 2, 6));
    fireEvent.keyDown(document.activeElement as Element, {
      key: "Home",
      ctrlKey: true,
    });
    expect(document.activeElement).toBe(cellAt(grid, 0, 0));
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowUp" });
    expect(document.activeElement).toBe(cellAt(grid, 0, 0));

    expect(focusable(grid)).toEqual([cellAt(grid, 0, 0)]);
  });

  it("pages weeks with PageUp/PageDown", () => {
    const onPageWeek = vi.fn();
    render(<Harness onPageWeek={onPageWeek} />);
    const grid = screen.getByRole("grid");
    const cell = cellAt(grid, 1, 3);
    act(() => cell.focus());
    fireEvent.keyDown(cell, { key: "PageDown" });
    fireEvent.keyDown(cell, { key: "PageUp" });
    expect(onPageWeek.mock.calls).toEqual([[1], [-1]]);
  });

  it("names every cell in plain words, with its state and time", () => {
    render(<Harness onPageWeek={() => {}} />);
    const grid = screen.getByRole("grid");
    const label = cellAt(grid, 0, 0).getAttribute("aria-label") ?? "";
    expect(label).toMatch(/^Closed · Sun,? 8 Mar, 9:00/);
    expect(label).not.toMatch(/slot/i);
    expect(cellAt(grid, 0, 0)).toHaveAttribute("aria-disabled", "true");
  });
});

describe("WeekGrid canvas", () => {
  it("draws cells edge to edge on rows of the frame's height, with closed time hatched on the canvas", () => {
    render(<Harness onPageWeek={() => {}} />);
    const grid = screen.getByRole("grid");
    const cell = cellAt(grid, 0, 0);
    expect(cell.className).toContain("h-[var(--grid-row)]");
    expect(cell.className).not.toContain("h-6");
    expect(cell.className).not.toMatch(/\brounded-sm\b|\bh-7\b/);
    // Closed time paints on the gridcell, so its token stays paint-free.
    expect(cell.closest("[role='gridcell']")?.className).toContain(
      "repeating-linear-gradient(135deg",
    );
    expect(within(grid).getAllByRole("row")[1].className).not.toMatch(/gap-/);
  });
});

describe("WeekGrid canvas colours", () => {
  const ghostPiece = (key: string, fits: boolean): GhostPiece => ({
    key,
    dayIndex: fits ? 1 : 2,
    fromRow: 18,
    toRow: 20,
    fits,
    startMs: 0,
    endMs: 1,
    label: key,
  });
  const classesOf = (element: Element | null | undefined) =>
    (element?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

  // 9:00 and 9:30: one half-hour rule and one hour rule.
  function renderCanvas() {
    render(
      <Harness
        tracks={rowTracks(18, 20)}
        dayFits={[2, 0, 0, 0, 0, 0, 0]}
        ghost={[ghostPiece("fits", true), ghostPiece("blocked", false)]}
        todayIndex={5}
        inPeriodDays={days.map((_, index) => index === 3)}
      />,
    );
    return screen.getByRole("grid");
  }

  it("rules the canvas with the app's border, and a stronger line on the hour", () => {
    const grid = renderCanvas();
    const [halfHourRow, hourRow] = within(grid).getAllByRole("row").slice(1);
    const halfHourCell = within(halfHourRow).getAllByRole("gridcell")[0];
    const hourCell = within(hourRow).getAllByRole("gridcell")[0];

    expect(classesOf(halfHourCell)).toEqual(
      expect.arrayContaining([
        "border-l",
        "border-border",
        "after:border-dashed",
        "after:border-border",
      ]),
    );
    expect(classesOf(hourCell)).toEqual(
      expect.arrayContaining(["border-border", "after:border-foreground/20"]),
    );
    expect(classesOf(hourCell)).not.toContain("after:border-dashed");
  });

  it("hatches closed time with the palette's hatch line", () => {
    const closed = within(renderCanvas()).getAllByRole("gridcell")[0];
    expect(closed.className).toContain(
      "repeating-linear-gradient(135deg,rgb(var(--slot-closed-hatch))",
    );
  });

  it("keeps the sticky header on the page's own surface, under a stronger line", () => {
    const header = within(renderCanvas()).getAllByRole("row")[0];
    expect(classesOf(header)).toEqual(
      expect.arrayContaining([
        "sticky",
        "bg-background",
        "border-b-2",
        "border-foreground/20",
      ]),
    );
    const columns = within(header).getAllByRole("columnheader").slice(1);
    expect(classesOf(columns[0])).toContain("border-border");
    // A day inside the booking's dates is tinted with the neutral surface, today with 10% primary.
    expect(classesOf(columns[3])).toContain("bg-muted");
    expect(classesOf(columns[0])).not.toContain("bg-muted");
    expect(classesOf(columns[5])).toContain("bg-primary/10");
  });

  it("prints a day's fit count in the one colour measured against every header tint", () => {
    const [fits, none] = Array.from(
      renderCanvas().querySelectorAll("[data-day-fit]"),
    );
    expect(classesOf(fits)).toContain(FIT_COUNT_TEXT_CLASS);
    expect(classesOf(none)).toContain("text-muted-foreground");
  });

  it("draws the hover ghost in the open family when it fits and the alert family when it does not", () => {
    renderCanvas();
    const layer = screen.getByTestId("grid-blocks");
    expect(classesOf(layer.querySelector("[data-ghost='fits']"))).toEqual(
      expect.arrayContaining([
        "border-slot-open-border",
        "bg-slot-open-fill/80",
        "text-slot-open-text",
      ]),
    );
    expect(classesOf(layer.querySelector("[data-ghost='blocked']"))).toEqual(
      expect.arrayContaining([
        "border-slot-alert-border",
        "bg-slot-alert-fill/80",
        "text-slot-alert-text",
      ]),
    );
  });
});

describe("WeekGrid run glyphs", () => {
  const ATOM = 30 * 60 * 1000;

  function startOf(rowIndex: number, dayIndex: number): number {
    const row = rows.cells[dayIndex].get(rows.axis[rowIndex].key);
    if (!row) throw new Error("No such cell");
    return row.start.getTime();
  }

  /** Too-soon cells at `starts`, `drawn` of them inside rows 18 to 23 (9:00 to 11:30). */
  function clockStarts(starts: number[], drawn = starts.length): string[] {
    const serverCells = new Map(
      starts.map((startMs): [number, ServerCell] => [
        startMs,
        {
          startMs,
          endMs: startMs + ATOM,
          bookingStatus: "available",
          tooSoon: true,
          limitReached: false,
          overlappingAppointments: [],
        },
      ]),
    );
    render(
      <Harness
        matrix={cellsWith(serverCells).matrix}
        tracks={rowTracks(18, 24)}
      />,
    );
    const grid = screen.getByRole("grid");
    expect(grid.querySelectorAll("[data-slot-state='tooSoon']")).toHaveLength(
      drawn,
    );
    return Array.from(grid.querySelectorAll("[data-slot-icon='clock']")).map(
      (icon) => icon.closest("button")?.getAttribute("data-slot-start") ?? "",
    );
  }

  const iso = (starts: number[]) =>
    starts.map((at) => new Date(at).toISOString()).sort();

  it("draws one glyph for a three-cell run, on its first cell", () => {
    const run = [18, 19, 20].map((row) => startOf(row, 1));
    expect(clockStarts(run)).toEqual(iso([run[0]]));
  });

  it("starts a new glyph after a gap and in each column", () => {
    const starts = [
      startOf(18, 1),
      startOf(19, 1),
      // A closed half-hour splits the column's run.
      startOf(21, 1),
      startOf(18, 2),
    ];
    expect(clockStarts(starts).sort()).toEqual(
      iso([starts[0], starts[2], starts[3]]),
    );
  });

  it("draws the glyph on the first drawn row when the run starts above the window", () => {
    const run = [17, 18, 19].map((row) => startOf(row, 1));
    expect(clockStarts(run, 2)).toEqual(iso([run[1]]));
  });
});
