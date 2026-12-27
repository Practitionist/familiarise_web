/**
 * This booking's sessions outside the published hours, as the tray lists them:
 * whole sessions, this booking's only, and only time that has not ended.
 */
import { describe, expect, it } from "vitest";
import {
  describeAtom,
  ownSessionsNeedingAttention,
} from "@/lib/scheduling/week-grid-model";
import { ATOM, atomContext, serverCell } from "../fixtures/grid-cells";

const T0 = Date.UTC(2030, 5, 12, 10, 0);
const at = (halfHours: number) => T0 + halfHours * ATOM;
const NOW = at(-96);

/** A booked half-hour the published hours do not cover. */
const uncovered = (startMs: number) =>
  serverCell(startMs, {
    bookingStatus: "fully-booked",
    outsidePublishedHours: true,
  });
const booked = (startMs: number) =>
  serverCell(startMs, { bookingStatus: "fully-booked" });

function sessions(
  cells: ReturnType<typeof serverCell>[],
  own: number[],
  nowMs = NOW,
  sessionStarts: number[] = [],
) {
  const context = atomContext(cells, nowMs, { eventStarts: new Set(own) });
  return ownSessionsNeedingAttention(
    cells.map((cell) => describeAtom(cell.startMs, cell.endMs, context)),
    new Set(sessionStarts),
  );
}

describe("ownSessionsNeedingAttention", () => {
  it("lists this booking's session that sits outside the published hours, start to end", () => {
    expect(
      sessions([uncovered(at(0)), uncovered(at(1))], [at(0), at(1)]),
    ).toEqual([{ startMs: at(0), endMs: at(2) }]);
  });

  it("lists the whole session when only part of it is outside the hours", () => {
    // 10:00 is uncovered; 10:30 is inside a published window.
    expect(sessions([uncovered(at(0)), booked(at(1))], [at(0), at(1)])).toEqual(
      [{ startMs: at(0), endMs: at(2) }],
    );
  });

  it("keeps this booking's sessions inside the hours out of the list", () => {
    expect(
      sessions(
        [booked(at(0)), booked(at(1)), uncovered(at(6)), uncovered(at(7))],
        [at(0), at(1), at(6), at(7)],
      ),
    ).toEqual([{ startMs: at(6), endMs: at(8) }]);
  });

  it("lists only the uncovered one of two back-to-back sessions", () => {
    // 10:00 to 11:00 is inside the hours; 11:00 to 12:00 is not.
    const own = [at(0), at(1), at(2), at(3)];
    expect(
      sessions(
        [booked(at(0)), booked(at(1)), uncovered(at(2)), uncovered(at(3))],
        own,
        NOW,
        [at(0), at(2)],
      ),
    ).toEqual([{ startMs: at(2), endMs: at(4) }]);
  });

  it("never lists another booking's session, which the grid paints instead", () => {
    const cells = [uncovered(at(0)), uncovered(at(1))];
    expect(sessions(cells, [])).toEqual([]);
    expect(describeAtom(at(0), at(1), atomContext(cells, NOW)).statusKey).toBe(
      "needsAttention",
    );
  });

  it("never lists time that has ended", () => {
    expect(
      sessions([uncovered(at(0)), uncovered(at(1))], [at(0), at(1)], at(10)),
    ).toEqual([]);
  });

  it("reads the cells in time order, whatever order they come in", () => {
    expect(
      sessions([uncovered(at(1)), uncovered(at(0))], [at(0), at(1)]),
    ).toEqual([{ startMs: at(0), endMs: at(2) }]);
  });
});
