/** Where a proposed time is drawn and when it is called outside the open hours, off the half-hour grid included. */
import { expect, it } from "vitest";

import { buildProposedPieces } from "@/lib/scheduling/grid-blocks";
import { proposedOutsideHoursNote } from "@/lib/scheduling/proposed-times";

const HALF_HOUR = 30 * 60_000;
const at = (iso: string) => Date.parse(iso);
const time = (start: string, end: string) => ({
  startMs: at(start),
  endMs: at(end),
  title: "Career chat",
  to: "Charlotte Reed",
});

it("outlines a time that starts off the half-hour over every half-hour it touches", () => {
  const ten = at("2027-01-11T10:00:00Z");
  const positions = new Map(
    [0, 1, 2].map((row) => [ten + row * HALF_HOUR, { day: 0, row }]),
  );
  const pieces = buildProposedPieces(
    [time("2027-01-11T10:15:00Z", "2027-01-11T10:45:00Z")],
    positions,
    [],
    "UTC",
  );
  expect(pieces).toMatchObject([{ dayIndex: 0, fromRow: 0, toRow: 2 }]);
});

it("does not call a half-hour the window only touches outside the open hours", () => {
  // A day in Kathmandu starts at 18:15 UTC, so its first loaded half-hour is 18:30.
  const note = (start: string, end: string) =>
    proposedOutsideHoursNote([time(start, end)], {
      window: {
        startMs: at("2027-01-10T18:15:00Z"),
        endMs: at("2027-01-11T18:15:00Z"),
      },
      isPublished: (startMs) =>
        startMs >= at("2027-01-10T18:30:00Z") &&
        startMs < at("2027-01-11T18:00:00Z"),
      zone: "Asia/Kathmandu",
    });
  expect(note("2027-01-10T18:00:00Z", "2027-01-10T18:30:00Z")).toBeNull();
  expect(note("2027-01-11T18:00:00Z", "2027-01-11T18:30:00Z")).toBeNull();
});

it("still names one whose half-hours inside the window are closed", () => {
  expect(
    proposedOutsideHoursNote(
      [time("2027-01-11T06:00:00Z", "2027-01-11T07:00:00Z")],
      {
        window: {
          startMs: at("2027-01-11T00:00:00Z"),
          endMs: at("2027-01-12T00:00:00Z"),
        },
        isPublished: () => false,
        zone: "UTC",
      },
    ),
  ).toContain("Proposed outside your open hours");
});
