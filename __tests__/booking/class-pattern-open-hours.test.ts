/** The weekly pattern's first rows come from the host's open hours. */
import { expect, it } from "vitest";
import {
  openWeeklyTimes,
  rowsFromOpenTimes,
} from "@/lib/booking/class-pattern-open-hours";

const DAY = 86_400_000;
const at = (iso: string) => Date.parse(iso);
/** `weeks` weekly repeats of one instant. */
const weekly = (iso: string, weeks: number) =>
  Array.from({ length: weeks }, (_, i) => at(iso) + i * 7 * DAY);
const FALLBACK = [
  { weekday: 1, startMinutes: 1080 },
  { weekday: 4, startMinutes: 1080 },
];

it("takes the time open in the most weeks, then the one nearest the evening", () => {
  const free = [
    ...weekly("2031-03-03T09:00:00Z", 4), // Monday
    ...weekly("2031-03-03T16:00:00Z", 4),
    ...weekly("2031-03-03T17:00:00Z", 2),
  ];
  expect(openWeeklyTimes(free, "UTC")).toEqual([
    { weekday: 1, startMinutes: 960 },
  ]);
});

it("reads weekday and time in the host's zone", () => {
  // Sunday 20:15 UTC is Monday 02:00 in Kathmandu.
  expect(
    openWeeklyTimes([at("2031-03-02T20:15:00Z")], "Asia/Kathmandu"),
  ).toEqual([{ weekday: 1, startMinutes: 120 }]);
});

it("keeps the usual days where they are open and moves the closed ones", () => {
  const open = openWeeklyTimes(
    [
      ...weekly("2031-03-03T10:00:00Z", 4), // Monday
      ...weekly("2031-03-04T10:00:00Z", 4), // Tuesday
      ...weekly("2031-03-06T11:00:00Z", 4), // Thursday
    ],
    "UTC",
  );
  expect(rowsFromOpenTimes(open, FALLBACK)).toEqual([
    { weekday: 1, startMinutes: 600 },
    { weekday: 4, startMinutes: 660 },
  ]);
  const noThursday = open.filter((row) => row.weekday !== 4);
  expect(rowsFromOpenTimes(noThursday, FALLBACK)).toEqual([
    { weekday: 1, startMinutes: 600 },
    { weekday: 2, startMinutes: 600 },
  ]);
});

it("fills the days the host has no hours for from the usual spread, never one day twice", () => {
  const onlyThursday = openWeeklyTimes(
    weekly("2031-03-06T11:00:00Z", 4),
    "UTC",
  );
  expect(rowsFromOpenTimes(onlyThursday, FALLBACK)).toEqual([
    { weekday: 1, startMinutes: 1080 },
    { weekday: 4, startMinutes: 660 },
  ]);
  expect(rowsFromOpenTimes([], FALLBACK)).toEqual(FALLBACK);
});

it("counts a local time once a date when the clocks go back over it", () => {
  // 1:30 am happens twice on Sunday 1 November 2026 in New York.
  const free = [
    at("2026-11-01T05:30:00Z"),
    at("2026-11-01T06:30:00Z"),
    ...weekly("2026-11-08T06:30:00Z", 3),
    ...weekly("2026-11-01T23:00:00Z", 4),
  ];
  expect(openWeeklyTimes(free, "America/New_York")).toEqual([
    { weekday: 0, startMinutes: 1080 },
  ]);
});
