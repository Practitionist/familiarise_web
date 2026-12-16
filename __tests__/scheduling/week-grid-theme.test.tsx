/**
 * The grid's canvas follows the theme: its lines, rules, header, closed hatch,
 * hover ghost and fit count read the app's semantic colours or the slot
 * palette's variables, never a fixed grey or hue.
 */
import React from "react";
import { render, screen, within } from "@testing-library/react";

import { CalendarGridSkeleton } from "@/components/scheduling/CalendarSkeletons";
import { WeekGrid, type GhostPiece } from "@/components/scheduling/WeekGrid";
import { FIT_COUNT_TEXT_CLASS } from "@/lib/scheduling/interval-status-tokens";
import { buildWeekCells } from "@/lib/scheduling/week-grid-model";
import { weekRowModel } from "@/lib/time/grid-zone";

const ZONE = "Asia/Kolkata";
const days = Array.from({ length: 7 }, (_, i) => new Date(2026, 2, 8 + i, 12));
const rows = weekRowModel(days, ZONE);
const empty = new Set<number>();
const cells = buildWeekCells(rows, {
  serverCells: new Map(),
  eventStarts: empty,
  tentativeStarts: empty,
  selectedStarts: empty,
  justTakenStarts: empty,
  requestedStarts: empty,
  nowMs: 0,
});
// 9:00 and 9:30: one half-hour rule and one hour rule.
const VISIBLE_ROWS = { from: 18, to: 20 };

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

function renderGrid() {
  render(
    <WeekGrid
      days={days}
      axis={rows.axis}
      matrix={cells.matrix}
      rows={VISIBLE_ROWS}
      blocks={[]}
      dayFits={[2, 0, 0, 0, 0, 0, 0]}
      ghost={[ghostPiece("fits", true), ghostPiece("blocked", false)]}
      onPreview={() => {}}
      todayIndex={5}
      inPeriodDays={days.map((_, index) => index === 3)}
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

const classesOf = (element: Element | null | undefined) =>
  (element?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

describe("WeekGrid canvas colours", () => {
  it("rules the canvas with the app's border, and a stronger line on the hour", () => {
    const grid = renderGrid();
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
    const grid = renderGrid();
    const closed = within(grid).getAllByRole("gridcell")[0];
    expect(closed.className).toContain(
      "repeating-linear-gradient(135deg,rgb(var(--slot-closed-hatch))",
    );
  });

  it("keeps the sticky header on the page's own surface, under a stronger line", () => {
    const grid = renderGrid();
    const header = within(grid).getAllByRole("row")[0];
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
    const grid = renderGrid();
    const [fits, none] = Array.from(grid.querySelectorAll("[data-day-fit]"));
    expect(classesOf(fits)).toContain(FIT_COUNT_TEXT_CLASS);
    expect(classesOf(none)).toContain("text-muted-foreground");
  });

  it("draws the hover ghost in the open family when it fits and the alert family when it does not", () => {
    renderGrid();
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

describe("CalendarGridSkeleton colours", () => {
  it("rules its rows the way the grid does", () => {
    const { container } = render(<CalendarGridSkeleton />);
    const cellsOf = (name: string) =>
      Array.from(container.querySelectorAll("div")).filter((element) =>
        classesOf(element).includes(name),
      );
    expect(cellsOf("border-b-border").length).toBeGreaterThan(0);
    expect(cellsOf("border-b-foreground/20").length).toBeGreaterThan(0);
    expect(
      Array.from(container.querySelectorAll("div")).filter((element) =>
        /slate-/.test(element.className),
      ),
    ).toEqual([]);
  });
});
