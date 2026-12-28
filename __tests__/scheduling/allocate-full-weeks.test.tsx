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

/** Picked half-hours: this many one-hour sessions, a day apart. */
const picks = (sessions: number) =>
  Array.from({ length: sessions * 2 }, (_, i) => {
    const start = Date.now() + 2 * DAY + Math.floor(i / 2) * DAY;
    const startTime = new Date(start + (i % 2) * (DAY / 48));
    return {
      id: `pick-${i}`,
      startTime,
      endTime: new Date(startTime.getTime() + DAY / 48),
    };
  });

/** A 2-a-week, 12-session plan that started yesterday, with these days held. */
function show(daysHeld: number[], picked = 0, onSaved?: () => void) {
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
      selectedSlots: picks(picked),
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
      onAllocationComplete={onSaved}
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

it.each([
  [1, [], "1 of 2 picked for week 1, not saved yet · 0 of 12 placed"],
  [2, [], "2 of 2 picked for week 1, not saved yet · 0 of 12 placed"],
  [1, [2, 3], "1 of 2 picked for week 2, not saved yet · 2 of 12 placed"],
])(
  "with %i picked and %j held, the footer names the week and says nothing is saved",
  (picked, held, footer) => {
    show(held, picked);
    expect(screen.getByText(footer)).toBeVisible();
  },
);

it("tells the page at once that the times are saved, never waiting for the grid's own reads", () => {
  const onSaved = vi.fn();
  show([], 0, onSaved);
  const refetch = vi.fn(() => new Promise<void>(() => {}));
  calendarData.refetchEventSlots = refetch;
  const [{ onSuccess }] = allocation.mock.lastCall as [
    { onSuccess: (result: object) => void },
  ];
  onSuccess({ allocated: 2 });
  expect(onSaved).toHaveBeenCalledTimes(1);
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
