// A past session stays in its own week, is named as past, and only weeks that
// are over fold away.

import { expect, it } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { SessionSchedule } from "@/components/appointments/detail/SessionSchedule";
import type { OccurrenceVM } from "@/lib/appointments/view-model";

const DAY = 86_400_000;
const session = (id: string, startsAt: Date): OccurrenceVM => ({
  occurrenceId: id,
  appointmentId: "apt-1",
  startsAt,
  endsAt: new Date(startsAt.getTime() + 3_600_000),
  completionStatus: "SCHEDULED",
  isTentative: false,
  meetingEndedAt: null,
  meetingEndedReason: null,
  parked: false,
});

/** Three a week: `past` sessions already over, the rest ahead. */
function renderPlan(startedDaysAgo: number, offsets: number[]) {
  const start = new Date(Date.now() - startedDaysAgo * DAY);
  render(
    <SessionSchedule
      occurrences={offsets.map((d, i) =>
        session(`occ-${i + 1}`, new Date(start.getTime() + d * DAY + 60_000)),
      )}
      sessionsPerWeek={3}
      planStartsAt={start}
      planZone="UTC"
    />,
  );
}

it("lists a past session inside the week it belongs to, marked as past", () => {
  renderPlan(2, [0, 3, 4, 8]);
  const week1 = screen.getByRole("region", { name: "Week 1" });
  expect(within(week1).getByText("Session 1 · Past")).toBeInTheDocument();
  expect(within(week1).getByText("Session 2")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /past session/ })).toBeNull();
});

it("folds only a week that is over, and shows it as its week", () => {
  renderPlan(9, [0, 1, 7, 12]);
  expect(screen.queryByRole("region", { name: "Week 1" })).toBeNull();
  const week2 = screen.getByRole("region", { name: "Week 2" });
  expect(within(week2).getByText("Session 3 · Past")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "2 past sessions" }));
  const week1 = screen.getByRole("region", { name: "Week 1" });
  expect(within(week1).getByText("Session 1 · Past")).toBeInTheDocument();
});
