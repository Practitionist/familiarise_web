/**
 * What the open time can hold, and closed time the expert may place a session
 * on while they ask to place outside their published hours.
 */
import {
  atomIsFree,
  atomIsPlaceable,
  describeAtom,
  selectionConflicts,
  sessionsThatFit,
  sessionsThatFitByDay,
} from "@/lib/scheduling/week-grid-model";
import { ATOM, atomContext, serverCell } from "../fixtures/grid-cells";

const T0 = Date.UTC(2030, 5, 12, 10, 0);
const at = (halfHours: number) => T0 + halfHours * ATOM;
/** The UTC calendar day of an instant. */
const utcDay = (startMs: number) =>
  new Date(startMs).toISOString().slice(0, 10);

describe("sessionsThatFitByDay", () => {
  it("counts whole sessions per unbroken run, as the header's N fit does", () => {
    const starts = [0, 1, 2, 3, 4, 8, 9].map(at);
    expect(sessionsThatFitByDay(starts, 2, null)).toBe(3);
    expect(sessionsThatFitByDay(starts, 2, null)).toBe(
      sessionsThatFit(starts, 2),
    );
  });

  it("holds at most the day's cap on any one day", () => {
    // Two free hours on the 12th and one on the 13th, one session a day.
    const starts = [0, 1, 4, 5, 48, 49].map(at);
    expect(sessionsThatFitByDay(starts, 2, { cap: 1, dayKeyOf: utcDay })).toBe(
      2,
    );
    expect(sessionsThatFitByDay(starts, 2, { cap: 2, dayKeyOf: utcDay })).toBe(
      3,
    );
  });

  it("counts a session that runs past midnight on the day it starts", () => {
    // 10:00 to 11:00 and 23:30 to 00:30 UTC both start on the 12th.
    const starts = [0, 1, 27, 28].map(at);
    expect(sessionsThatFitByDay(starts, 2, { cap: 1, dayKeyOf: utcDay })).toBe(
      1,
    );
  });
});

describe("closed time while placing outside the published hours", () => {
  const NOW = at(-96);
  const always = () => true;
  const closedAt = (
    startMs: number,
    extra: Parameters<typeof atomContext>[2] = {},
  ) => describeAtom(startMs, startMs + ATOM, atomContext([], NOW, extra));

  it("is not pickable unless the expert asks for it", () => {
    const atom = closedAt(at(0));
    expect(atom.statusKey).toBe("unavailable");
    expect(atom.isClosedPickable).toBe(false);
    expect(atomIsPlaceable(atom)).toBe(false);
  });

  it("becomes placeable, and stays closed in name and in the fit counts", () => {
    const atom = closedAt(at(0), { closedPickable: always });
    expect(atom.isClosedPickable).toBe(true);
    expect(atomIsPlaceable(atom)).toBe(true);
    expect(atom.statusKey).toBe("unavailable");
    expect(atomIsFree(atom)).toBe(false);
  });

  it.each([
    ["in the past", { nowMs: at(2) }],
    ["inside the lead time", { nowMs: at(-2), leadMs: 2 * 60 * 60 * 1000 }],
    ["before the booking's dates", { allowedStartMs: at(1) }],
    ["after the booking's dates", { allowedEndMs: at(0) }],
    ["refused by the plan's limits", { closedPickable: () => false }],
  ])("never when it is %s", (_reason, extra) => {
    const atom = closedAt(at(0), { closedPickable: always, ...extra });
    expect(atom.isClosedPickable).toBe(false);
    expect(atomIsPlaceable(atom)).toBe(false);
  });

  it("never turns booked time into a pick", () => {
    const booked = describeAtom(
      at(0),
      at(1),
      atomContext([serverCell(at(0), { bookingStatus: "fully-booked" })], NOW, {
        closedPickable: always,
      }),
    );
    expect(booked.isClosedPickable).toBe(false);
    expect(atomIsPlaceable(booked)).toBe(false);
  });

  describe("selectionConflicts", () => {
    const window = { startMs: at(-10), endMs: at(10) };
    const picked = new Set([at(0)]);

    it("drops a pick on closed time when the expert is not placing outside their hours", () => {
      expect(
        selectionConflicts(picked, atomContext([], NOW), window).get(at(0)),
      ).toBe("taken");
    });

    it("keeps it while they are", () => {
      expect(
        selectionConflicts(
          picked,
          atomContext([], NOW, { closedPickable: always }),
          window,
        ).size,
      ).toBe(0);
    });

    it("ends it by the clock or the plan's limits, never as taken", () => {
      const soon = atomContext([], at(-1), {
        closedPickable: always,
        leadMs: 2 * 60 * 60 * 1000,
      });
      expect(selectionConflicts(picked, soon, window).get(at(0))).toBe(
        "expired",
      );
      const full = atomContext([], NOW, { closedPickable: () => false });
      expect(selectionConflicts(picked, full, window).get(at(0))).toBe(
        "expired",
      );
    });
  });
});
