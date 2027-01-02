/**
 * @vitest-environment node
 */

/** The dates a class's automatic search could not fill, and the other times each is offered. */
import { describe, expect, it } from "vitest";

import { missingClassDates } from "@/lib/booking/allocation/search/missing-dates";

const HALF_HOUR = 30 * 60_000;
const ms = (iso: string) => Date.parse(iso);

/** A weekly class of four Mondays at 18:00, whose 25 January is in the way. */
function search(
  over: Partial<Parameters<typeof missingClassDates>[0]> = {},
  open: [string, string][] = [
    ["2027-01-25T17:00:00Z", "2027-01-25T19:00:00Z"],
    ["2027-01-26T17:00:00Z", "2027-01-26T20:00:00Z"],
    ["2027-01-27T17:00:00Z", "2027-01-27T20:00:00Z"],
    ["2027-01-28T16:00:00Z", "2027-01-28T18:00:00Z"],
    ["2027-01-30T17:00:00Z", "2027-01-30T20:00:00Z"],
  ],
  booked: string[] = [
    "2027-01-25T17:00:00Z",
    "2027-01-25T17:30:00Z",
    "2027-01-25T18:00:00Z",
    "2027-01-25T18:30:00Z",
  ],
) {
  const taken = new Set(booked.map(ms));
  const spans = open.map(([start, end]) => ({
    start: new Date(start),
    endMs: ms(end),
  }));
  return missingClassDates({
    placed: [
      "2027-01-04T18:00:00Z",
      "2027-01-11T18:00:00Z",
      "2027-01-18T18:00:00Z",
    ].map((iso) => new Date(iso)),
    missing: 1,
    sessionsPerWeek: 1,
    maxPerDay: 2,
    slotsPerCall: 2,
    timeZone: "UTC",
    from: new Date("2027-01-04T00:00:00Z"),
    until: new Date("2027-02-01T00:00:00Z"),
    spans,
    isOpen: (at) =>
      spans.some(
        (span) => at >= span.start.getTime() && at + HALF_HOUR <= span.endMs,
      ),
    isCohostClosed: () => false,
    isBooked: (at) => taken.has(at),
    ...over,
  });
}

describe("the dates a class search could not fill", () => {
  it("names the usual date and the nearest free time of three other days", () => {
    expect(search()).toEqual([
      {
        startsAt: "2027-01-25T18:00:00.000Z",
        reason: "taken",
        free: [
          "2027-01-26T18:00:00.000Z",
          "2027-01-27T18:00:00.000Z",
          "2027-01-28T17:00:00.000Z",
        ],
      },
    ]);
  });

  it("says when the date is outside the open hours, or closed to a co-host", () => {
    expect(
      search({}, [["2027-01-26T17:00:00Z", "2027-01-26T20:00:00Z"]], []),
    ).toMatchObject([{ reason: "closed" }]);
    const monday = ms("2027-01-25T18:00:00Z");
    expect(
      search({ isCohostClosed: (at) => at === monday }, undefined, []),
    ).toMatchObject([
      { startsAt: "2027-01-25T18:00:00.000Z", reason: "cohost" },
    ]);
  });

  it("never offers one time to two dates, or a day more sessions than it may hold", () => {
    const open: [string, string][] = [
      // One hour a day on two days, and a long Saturday.
      ["2027-01-26T18:00:00Z", "2027-01-26T19:00:00Z"],
      ["2027-02-02T18:00:00Z", "2027-02-02T19:00:00Z"],
      ["2027-01-30T09:00:00Z", "2027-01-30T20:00:00Z"],
    ];
    const dates = search(
      { missing: 3, until: new Date("2027-02-16T00:00:00Z") },
      open,
      [],
    );
    expect(dates.map((date) => date.startsAt)).toEqual([
      "2027-01-25T18:00:00.000Z",
      "2027-02-01T18:00:00.000Z",
      "2027-02-08T18:00:00.000Z",
    ]);
    const all = dates.flatMap((date) => date.free);
    expect(new Set(all).size).toBe(all.length);
    const onSaturday = all.filter((iso) => iso.startsWith("2027-01-30"));
    expect(onSaturday.length).toBeLessThanOrEqual(2);
    for (const a of onSaturday) {
      for (const b of onSaturday) {
        if (a !== b) {
          expect(Math.abs(ms(a) - ms(b))).toBeGreaterThanOrEqual(2 * HALF_HOUR);
        }
      }
    }
  });

  it("counts the sessions already on a day", () => {
    const [monday] = search(
      {
        placed: [
          "2027-01-11T18:00:00Z",
          "2027-01-18T18:00:00Z",
          "2027-01-26T18:00:00Z",
          "2027-01-26T19:00:00Z",
        ].map((iso) => new Date(iso)),
        sessionsPerWeek: 3,
      },
      [
        ["2027-01-26T10:00:00Z", "2027-01-26T20:00:00Z"],
        ["2027-01-27T10:00:00Z", "2027-01-27T20:00:00Z"],
      ],
      [],
    );
    expect(monday.free.every((iso) => !iso.startsWith("2027-01-26"))).toBe(
      true,
    );
  });

  it("a class that meets twice on its day is missing only the session that day lacks", () => {
    const dates = search(
      {
        placed: [
          "2027-01-04T10:00:00Z",
          "2027-01-04T18:00:00Z",
          "2027-01-11T10:00:00Z",
        ].map((iso) => new Date(iso)),
        sessionsPerWeek: 2,
        until: new Date("2027-01-18T00:00:00Z"),
      },
      [["2027-01-12T17:00:00Z", "2027-01-12T20:00:00Z"]],
      [],
    );
    expect(dates).toEqual([
      {
        startsAt: "2027-01-11T18:00:00.000Z",
        reason: "closed",
        free: ["2027-01-12T18:00:00.000Z"],
      },
    ]);
  });

  it("a usual day whose one session was placed at another hour is not missing", () => {
    expect(
      search(
        {
          placed: [
            "2027-01-04T18:00:00Z",
            "2027-01-11T18:00:00Z",
            "2027-01-18T16:00:00Z",
          ].map((iso) => new Date(iso)),
        },
        undefined,
        undefined,
      ).map((date) => date.startsAt),
    ).toEqual(["2027-01-25T18:00:00.000Z"]);
  });

  it("has nothing to say about a class with no usual time yet", () => {
    expect(search({ placed: [] })).toEqual([]);
  });
});
