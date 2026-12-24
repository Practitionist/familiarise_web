/**
 * Which rows the week grid draws and how tall they are: the one hidden
 * stretch, its tracks, the fitted row height and the booking's boundary.
 */
import { describe, expect, it } from "vitest";
import {
  fittedRowPx,
  gridTracks,
  hiddenRowStretch,
  HIDDEN_CONTROL_PX,
  MAX_ROW_PX,
  MIN_HIDDEN_ROWS,
  MIN_ROW_PX,
  OPEN_HOURS_PAD_ROWS,
  periodEdgesAt,
  stretchLabels,
  type HiddenRows,
} from "@/lib/scheduling/week-grid-rows";
import { buildWeekCells } from "@/lib/scheduling/week-grid-model";
import { weekRowModel } from "@/lib/time/grid-zone";
import { atomContext } from "../fixtures/grid-cells";
import { openHoursCells, weekOf } from "../fixtures/open-hours-week";

/** A day of 48 rows, live from `from` up to `to`, repeated for each pair. */
function liveRows(...spans: [number, number][]): boolean[] {
  return Array.from({ length: 48 }, (_, row) =>
    spans.some(([from, to]) => row >= from && row < to),
  );
}

describe("hiddenRowStretch", () => {
  it("hides the closed ends of the day, keeping an hour either side of open time", () => {
    // Open 9:00 to 17:00 with lunch closed: the night wraps midnight.
    expect(hiddenRowStretch(liveRows([18, 24], [26, 34]))).toEqual([
      { from: 0, to: 18 - OPEN_HOURS_PAD_ROWS, position: "top" },
      { from: 34 + OPEN_HOURS_PAD_ROWS, to: 48, position: "bottom" },
    ]);
  });

  it("hides one mid-day stretch when open time wraps the viewer's midnight", () => {
    // Open 7:30 pm to 4:30 am: both ends of the day are live.
    expect(hiddenRowStretch(liveRows([0, 9], [39, 48]))).toEqual([
      { from: 11, to: 37, position: "middle" },
    ]);
  });

  it("hides only the single longest stretch, never a second gap", () => {
    // Open 6:00 to 9:00 and 17:00 to 20:00: the night (10 h) beats the day gap (8 h).
    const hidden = hiddenRowStretch(liveRows([12, 18], [34, 40]));
    expect(hidden).toEqual([
      { from: 0, to: 10, position: "top" },
      { from: 42, to: 48, position: "bottom" },
    ]);
  });

  it("hides nothing when the longest stretch leaves under four hours to hide", () => {
    // A lunch gap, and a night of 5.5 h that pads down to 3.5 h.
    const live = liveRows([0, 20], [22, 37]);
    expect(48 - 37 - 2 * OPEN_HOURS_PAD_ROWS).toBeLessThan(MIN_HIDDEN_ROWS);
    expect(hiddenRowStretch(live)).toEqual([]);
  });

  it("hides exactly four hours when that is what the padding leaves", () => {
    // Closed 12:00 to 18:00: six hours, four after an hour either side.
    expect(hiddenRowStretch(liveRows([0, 24], [36, 48]))).toEqual([
      { from: 26, to: 34, position: "middle" },
    ]);
  });

  it("shows the whole day for a week with nothing open", () => {
    expect(hiddenRowStretch(liveRows())).toEqual([]);
  });

  it("names the stretch by where it sits once the padding is taken off", () => {
    // Open from midnight to 9:00: the padded stretch runs to the day's end.
    expect(hiddenRowStretch(liveRows([0, 18]))).toEqual([
      { from: 20, to: 46, position: "middle" },
    ]);
    // Open 12:00 to the last half-hour: the stretch starts an hour past midnight.
    expect(hiddenRowStretch(liveRows([24, 48]))).toEqual([
      { from: 2, to: 22, position: "middle" },
    ]);
    // Open 12:00 to 22:00 only: an hour after 22:00 stays, then the night.
    expect(hiddenRowStretch(liveRows([24, 44]))).toEqual([
      { from: 0, to: 22, position: "top" },
      { from: 46, to: 48, position: "bottom" },
    ]);
  });
});

describe("gridTracks", () => {
  const hidden: HiddenRows[] = [
    { from: 0, to: 2, position: "top" },
    { from: 5, to: 6, position: "bottom" },
  ];

  it("lays one control where each hidden stretch sits and a row for the rest", () => {
    expect(gridTracks(6, hidden, new Set())).toEqual([
      { kind: "hidden", stretch: hidden[0] },
      { kind: "row", axisIndex: 2 },
      { kind: "row", axisIndex: 3 },
      { kind: "row", axisIndex: 4 },
      { kind: "hidden", stretch: hidden[1] },
    ]);
  });

  it("draws a revealed stretch's rows in place and keeps the other control", () => {
    expect(gridTracks(6, hidden, new Set(["top"]))).toEqual([
      { kind: "row", axisIndex: 0 },
      { kind: "row", axisIndex: 1 },
      { kind: "row", axisIndex: 2 },
      { kind: "row", axisIndex: 3 },
      { kind: "row", axisIndex: 4 },
      { kind: "hidden", stretch: hidden[1] },
    ]);
  });
});

describe("fittedRowPx", () => {
  it("shares the frame between the rows", () => {
    // 20 rows and two controls in 720 px: (720 - 2 controls) / 20.
    expect(fittedRowPx(720, 20, 2)).toBe(
      Math.floor((720 - 2 * HIDDEN_CONTROL_PX) / 20),
    );
  });

  it("never draws a row under the minimum, so a long day scrolls", () => {
    expect(fittedRowPx(600, 48, 0)).toBe(MIN_ROW_PX);
    expect(fittedRowPx(0, 20, 2)).toBe(MIN_ROW_PX);
  });

  it("never stretches a row past the maximum", () => {
    expect(fittedRowPx(2000, 10, 0)).toBe(MAX_ROW_PX);
  });
});

describe("the hidden stretch on real clocks", () => {
  /** The stretch's labels for an expert open 9:00 to 18:00 on weekdays in Kolkata. */
  function kolkataHoursSeenFrom(viewerZone: string, firstDay: Date) {
    const days = weekOf(firstDay);
    const rows = weekRowModel(days, viewerZone);
    const cells = openHoursCells({
      days,
      expertZone: "Asia/Kolkata",
      fromHour: 9,
      toHour: 18,
    });
    const week = buildWeekCells(rows, atomContext(cells, 0));
    const hidden = hiddenRowStretch(week.live);
    return {
      rows,
      week,
      hidden,
      labels: hidden.map((stretch) => ({
        position: stretch.position,
        ...stretchLabels(rows.axis, stretch),
      })),
    };
  }

  it("keeps both ends of a Kolkata working day on a Los Angeles clock, with one break", () => {
    // Sun 13 Jan 2030: Pacific Standard Time all week.
    const { labels } = kolkataHoursSeenFrom(
      "America/Los_Angeles",
      new Date(2030, 0, 13, 12),
    );
    expect(labels).toEqual([
      { position: "middle", from: "5:30 am", to: "6:30 pm" },
    ]);
  });

  it("stays on the viewer's own quarter-hour rows in Kathmandu", () => {
    const { labels } = kolkataHoursSeenFrom(
      "Asia/Kathmandu",
      new Date(2030, 0, 13, 12),
    );
    // 9:00 to 18:00 in Kolkata is 9:15 to 18:15 in Kathmandu.
    expect(labels).toEqual([
      { position: "top", from: "12:15 am", to: "8:15 am" },
      { position: "bottom", from: "7:15 pm", to: "12:15 am" },
    ]);
  });

  it("never hides a row that is open on either side of a clock change", () => {
    // A week from Thu 7 Mar 2030: Los Angeles springs forward on the Sunday,
    // so the same Kolkata hours sit an hour later from then on.
    const { week, hidden, labels } = kolkataHoursSeenFrom(
      "America/Los_Angeles",
      new Date(2030, 2, 7, 12),
    );
    expect(labels).toEqual([
      { position: "middle", from: "6:30 am", to: "6:30 pm" },
    ]);
    for (const stretch of hidden) {
      expect(week.live.slice(stretch.from, stretch.to)).not.toContain(true);
    }
  });

  it("counts a fall-back week's repeated hour as rows of its own", () => {
    // Sun 3 Nov 2030: New York repeats 1:00 to 2:00 am, so the axis has 50 rows.
    const days = weekOf(new Date(2030, 10, 3, 12));
    const rows = weekRowModel(days, "America/New_York");
    expect(rows.axis).toHaveLength(50);
    const cells = openHoursCells({
      days,
      expertZone: "America/New_York",
      fromHour: 9,
      toHour: 17,
    });
    const week = buildWeekCells(rows, atomContext(cells, 0));
    const hidden = hiddenRowStretch(week.live);
    expect(
      hidden.map((stretch) => ({
        position: stretch.position,
        ...stretchLabels(rows.axis, stretch),
      })),
    ).toEqual([
      { position: "top", from: "12:00 am", to: "8:00 am" },
      { position: "bottom", from: "6:00 pm", to: "12:00 am" },
    ]);
  });
});

describe("rows a booking, a pick or this booking's session sit on", () => {
  const days = weekOf(new Date(2030, 0, 13, 12));
  const ZONE = "America/New_York";
  const rows = weekRowModel(days, ZONE);
  const open = openHoursCells({
    days,
    expertZone: ZONE,
    fromHour: 9,
    toHour: 17,
  });
  /** 3:00 am on the Wednesday, deep in the closed night. */
  const nightMs = rows.cells[3].get(rows.axis[6].key)?.start.getTime() ?? 0;

  it("stay visible: a pick placed outside the open hours", () => {
    const week = buildWeekCells(
      rows,
      atomContext(open, 0, { selectedStarts: new Set([nightMs]) }),
    );
    expect(week.live[6]).toBe(true);
    const hidden = hiddenRowStretch(week.live);
    expect(hidden.some((s) => s.from <= 6 && 6 < s.to)).toBe(false);
  });

  it("stay visible: this booking's own session outside the open hours", () => {
    const week = buildWeekCells(
      rows,
      atomContext(open, 0, { eventStarts: new Set([nightMs]) }),
    );
    expect(week.live[6]).toBe(true);
  });

  it("stay visible: a booked session no published hours cover", () => {
    const week = buildWeekCells(
      rows,
      atomContext(
        [
          ...open,
          {
            startMs: nightMs,
            endMs: nightMs + 30 * 60 * 1000,
            bookingStatus: "fully-booked",
            tooSoon: false,
            limitReached: false,
            overlappingAppointments: [],
            outsidePublishedHours: true,
          },
        ],
        0,
      ),
    );
    expect(week.matrix[6][3]?.statusKey).toBe("needsAttention");
    expect(week.live[6]).toBe(true);
  });
});

describe("periodEdgesAt", () => {
  const cell = (isOutsidePeriod: boolean) => ({ isOutsidePeriod });
  const OUT = cell(true);
  const IN = cell(false);
  // The booking's dates start part-way down the second column and end
  // part-way down the third.
  const matrix = [
    [OUT, OUT, IN],
    [OUT, IN, IN],
    [OUT, IN, OUT],
  ];

  it("marks the top where the dates start and the left where they step across a column", () => {
    expect(periodEdgesAt(matrix, 1, 1)).toEqual({
      top: true,
      left: true,
      bottom: false,
      right: false,
    });
    expect(periodEdgesAt(matrix, 0, 2)).toEqual({
      top: false,
      left: true,
      bottom: false,
      right: false,
    });
  });

  it("marks the bottom and right where the dates end", () => {
    expect(periodEdgesAt(matrix, 1, 2)).toEqual({
      top: false,
      left: false,
      bottom: true,
      right: false,
    });
    expect(periodEdgesAt(matrix, 2, 1)).toEqual({
      top: false,
      left: true,
      bottom: false,
      right: true,
    });
  });

  it("draws nothing on a cell outside the dates or where a clock change leaves no neighbour", () => {
    expect(periodEdgesAt(matrix, 0, 0)).toBeNull();
    expect(
      periodEdgesAt(
        [
          [null, IN],
          [IN, IN],
        ],
        1,
        0,
      ),
    ).toBeNull();
  });
});
