/**
 * The allocate grid of a mentorship whose open plan week and the next are both
 * full: nothing can be placed, so the panel asks for no pick and Auto-schedule
 * is off with its reason. With room, both are on.
 */
import { expect, it, vi } from "vitest";
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
let calendarData: Record<string, unknown>;
vi.mock("../../hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => calendarData,
}));
const allocation = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: () => null,
  useEventSlotAllocation: allocation,
}));

import React from "react";
import { render, screen } from "@testing-library/react";
import { UnifiedCalendar } from "@/components/scheduling/UnifiedCalendar";
import {
  allocationAtRest,
  calendarAtRest,
} from "../fixtures/unified-calendar-world";

const DAY = 24 * 60 * 60 * 1000;
const REASON = "Every session that can be scheduled now already has a time.";

/** A 2-a-week, 12-session plan that started yesterday, with these days held. */
function show(daysHeld: number[]) {
  const start = new Date(Date.now() - DAY);
  calendarData = calendarAtRest({
    mentorshipMeta: {
      sessionsTotal: 12,
      sessionsRefunded: 0,
      sessionsPerWeek: 2,
      durationInMonths: 3,
      schedulingPeriodStartsAt: start,
      schedulingTimezone: "UTC",
    },
    eventOccurrences: daysHeld.map((day, i) => ({
      id: `occ-${i}`,
      startsAt: new Date(start.getTime() + day * DAY),
      endsAt: new Date(start.getTime() + day * DAY + DAY / 24),
      completionStatus: "SCHEDULED",
      isTentative: false,
      deletedAt: null,
    })),
  });
  allocation.mockReturnValue(
    allocationAtRest({
      requiredSlots: 4,
      slotLimits: { slotsPerSession: 2, maxSlots: 4, totalSessions: 2 },
    }),
  );
  render(
    <UnifiedCalendar
      expertId="expert-1"
      eventType="mentorship"
      eventId="event-1"
      mode="allocate"
      sessionDurationInHours={1}
      sessionsPerWeek={2}
      viewerZone="UTC"
      showAllocationButtons
    />,
  );
  return screen.getByText("Auto-schedule this week");
}

it("asks for no pick and switches Auto-schedule off with its reason when both weeks are full", () => {
  const auto = show([2, 3, 8, 9]);
  expect(auto).toBeDisabled();
  expect(auto).toHaveAttribute("title", REASON);
  const tray = screen.getByTestId("session-tray");
  expect(tray).toHaveTextContent(/Week 2 of \d+ is set · next opens/);
  expect(tray).not.toHaveTextContent("choose a free time on the grid");
  expect(tray).toHaveTextContent(REASON);
});

it("keeps both while the open week has room, and hands the save the sessions sold", () => {
  expect(show([2, 3])).toBeEnabled();
  expect(screen.getByTestId("session-tray")).toHaveTextContent(
    "choose a free time on the grid",
  );
  expect(allocation).toHaveBeenLastCalledWith(
    expect.objectContaining({ planTotalSessions: 12 }),
  );
});
