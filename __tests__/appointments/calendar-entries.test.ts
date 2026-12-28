/** @vitest-environment node */

// One calendar entry per session: a move updates it, a cancel or an ended seat withdraws it.

import { describe, expect, it } from "vitest";
import {
  buildIcs,
  calendarEntries,
  type CalendarRow,
} from "../../lib/appointments/ics";

const NOW = new Date("2026-12-28T10:00:00Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);

const row = (id: string, over: Partial<CalendarRow> = {}): CalendarRow => ({
  id,
  ordinal: 1,
  startsAt: at(24),
  endsAt: at(25),
  updatedAt: at(-24),
  isTentative: false,
  completionStatus: "SCHEDULED",
  deletedAt: null,
  ...over,
});
const live = { seatEndedAt: null, now: NOW };

describe("calendarEntries", () => {
  it("keeps a moved session's identity when the move wrote a new row, and raises its sequence", () => {
    const [before] = calendarEntries([row("a")], live);
    const moved = calendarEntries(
      [
        row("a", { completionStatus: "CANCELLED", deletedAt: at(-1) }),
        row("b", { startsAt: at(48), endsAt: at(49), updatedAt: at(-1) }),
      ],
      live,
    );

    expect(before).toMatchObject({ id: "a", cancelled: false });
    expect(moved).toEqual([
      expect.objectContaining({ id: "a", startsAt: at(48), cancelled: false }),
    ]);
    expect(moved[0].sequence).toBeGreaterThan(before.sequence ?? 0);
  });

  it("withdraws a cancelled session and keeps the others", () => {
    const entries = calendarEntries(
      [
        row("a", { completionStatus: "CANCELLED" }),
        row("b", { ordinal: 2, startsAt: at(72) }),
      ],
      live,
    );
    expect(entries.map((e) => [e.id, e.cancelled])).toEqual([
      ["a", true],
      ["b", false],
    ]);
  });

  it("withdraws every session ahead once the seat ended, though the event goes on", () => {
    const [entry] = calendarEntries([row("a")], {
      seatEndedAt: at(-1),
      now: NOW,
    });
    expect(entry).toMatchObject({ id: "a", cancelled: true });
    expect(entry.sequence).toBe(at(-1).getTime() / 1000);
  });

  it.each([
    ["a session that is over", { startsAt: at(-2), endsAt: at(-1) }],
    ["a time nobody confirmed", { isTentative: true }],
    ["a session waiting for its new time", { completionStatus: "RESCHEDULED" }],
    [
      "a cancelled session whose time has passed",
      { startsAt: at(-2), completionStatus: "CANCELLED" },
    ],
  ])("leaves out %s", (_label, over) => {
    expect(calendarEntries([row("a", over)], live)).toEqual([]);
  });

  it("does not withdraw a session that was moved earlier and has been held", () => {
    const rows = [
      row("a", { completionStatus: "CANCELLED", deletedAt: at(-30) }),
      row("b", { startsAt: at(-5), completionStatus: "COMPLETED" }),
    ];
    expect(calendarEntries(rows, live)).toEqual([]);
  });
});

describe("the file", () => {
  const file = (rows: CalendarRow[]) =>
    buildIcs({
      title: "Deep work",
      sessions: calendarEntries(rows, live),
      zone: "UTC",
      now: NOW,
    });

  it("publishes a session with its sequence", () => {
    const ics = file([row("a")]);
    expect(ics).toContain("METHOD:PUBLISH");
    expect(ics).toContain("UID:a@familiarise");
    expect(ics).toContain(`SEQUENCE:${at(-24).getTime() / 1000}`);
    expect(ics).toContain("STATUS:CONFIRMED");
  });

  it("is a cancellation when nothing on it is left", () => {
    const ics = file([row("a", { completionStatus: "CANCELLED" })]);
    expect(ics).toContain("METHOD:CANCEL");
    expect(ics).toContain("STATUS:CANCELLED");
  });
});
