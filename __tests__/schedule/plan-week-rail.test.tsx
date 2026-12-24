/** The plan-week rail on the allocate page: every week of the plan, with its state in words. */
import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { PlanWeekRail } from "@/components/scheduling/PlanWeekRail";
import type { PlanWeek } from "@/lib/booking/plan-weeks";

const week = (
  number: number,
  state: PlanWeek["state"],
  note: string,
): PlanWeek => ({
  number,
  state,
  note,
  startsAt: new Date(Date.UTC(2031, 2, 3 + (number - 1) * 7)),
  lastInstant: new Date(Date.UTC(2031, 2, 9 + (number - 1) * 7)),
});

it("names each week, its dates and its state, and marks the open one", () => {
  render(
    <PlanWeekRail
      zone="UTC"
      weeks={[
        week(1, "attention", "1 not placed"),
        week(2, "filled", "2 placed"),
        week(3, "open", "0 of 2 placed"),
        week(4, "later", "Opens later"),
      ]}
    />,
  );
  const items = within(
    screen.getByRole("list", { name: "Plan weeks" }),
  ).getAllByRole("listitem");
  expect(items.map((item) => item.textContent)).toEqual([
    "Week 13 Mar – 9 Mar 2031Needs attention: 1 not placed",
    "Week 210 Mar – 16 Mar 2031Filled: 2 placed",
    "Week 317 Mar – 23 Mar 2031Open now: 0 of 2 placed",
    "Week 424 Mar – 30 Mar 2031Opens later",
  ]);
  expect(items[2]).toHaveAttribute("aria-current", "step");
  expect(items[1]).not.toHaveAttribute("aria-current");
});

it("says nothing for a plan of one week", () => {
  const { container } = render(
    <PlanWeekRail zone="UTC" weeks={[week(1, "open", "0 of 1 placed")]} />,
  );
  expect(container).toBeEmptyDOMElement();
});
