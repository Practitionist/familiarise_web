/** What the "Starting soon" and "Coming up" lists are given, from one soonest-first list. */
import { expect, it } from "vitest";

import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import { nextRunByPlan, soonestForFilters } from "@/lib/explore/upcoming";

const DAY = 24 * 60 * 60 * 1000;
// A Monday morning in India.
const MONDAY = Date.parse("2027-01-04T05:00:00.000Z");
const run = (day: number, over: Partial<UpcomingProgram> = {}) =>
  ({
    id: `r${day}`,
    type: "webinar",
    href: `/p/${day}`,
    startsAt: new Date(MONDAY + day * DAY).toISOString(),
    seatsLeft: 5,
    ...over,
  }) as UpcomingProgram;

it("keeps a later class that many sooner webinars would push off the list", () => {
  const webinars = Array.from({ length: 30 }, (_, day) => run(day));
  const kept = soonestForFilters([...webinars, run(40, { type: "class" })], 3);
  expect(kept.filter((p) => p.type === "class")).toHaveLength(1);
  // Three weekday and three weekend webinars, still soonest first.
  expect(kept.map((p) => p.id)).toEqual([
    "r0",
    "r1",
    "r2",
    "r5",
    "r6",
    "r12",
    "r40",
  ]);
});

it("names a later run with a seat over a sooner full one", () => {
  const full = run(1, { href: "/p/a", seatsLeft: 0 });
  const open = run(16, { href: "/p/a" });
  expect(nextRunByPlan([full, open]).get("/p/a")).toBe(open);
  expect(nextRunByPlan([full]).get("/p/a")).toBe(full);
  const sooner = run(2, { href: "/p/a" });
  expect(nextRunByPlan([sooner, open]).get("/p/a")).toBe(sooner);
});
