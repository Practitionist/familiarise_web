/**
 * @vitest-environment node
 */

// Invariant: Home's "today" and "this month" start at the first instant of the
// consultant's calendar day, whatever the host zone (run with TZ set to check).

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { homeBoundaries } from "@/lib/data/consultant-dashboard";

const iso = ({
  startOfToday,
  startOfMonth,
}: ReturnType<typeof homeBoundaries>) => ({
  startOfToday: startOfToday.toISOString(),
  startOfMonth: startOfMonth.toISOString(),
});

it("starts a day whose midnight is skipped at the transition", () => {
  // Santiago skips 00:00 on Sun 6 Sep 2026: the day starts at 01:00 -03.
  expect(
    iso(homeBoundaries(new Date("2026-09-06T12:00:00Z"), "America/Santiago")),
  ).toEqual({
    startOfToday: "2026-09-06T04:00:00.000Z",
    startOfMonth: "2026-09-01T04:00:00.000Z",
  });
});

it("starts a day and a month whose midnight repeats at the first midnight", () => {
  // Havana repeats 00:00–01:00 on Sun 1 Nov 2026; the first midnight is CDT.
  expect(
    iso(homeBoundaries(new Date("2026-11-01T12:00:00Z"), "America/Havana")),
  ).toEqual({
    startOfToday: "2026-11-01T04:00:00.000Z",
    startOfMonth: "2026-11-01T04:00:00.000Z",
  });
});
