/**
 * The grid's "Only N of M sessions fit" dialog: a mentorship and a class may
 * both place the N that fit now; a class is told the rest is added later and
 * that it cannot be sold until then.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("../../hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => calendarData,
}));

vi.mock("../../hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: () => null,
  useEventSlotAllocation: () => allocation,
}));

import React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";

import {
  UnifiedCalendar,
  type UnifiedCalendarProps,
} from "@/components/scheduling/UnifiedCalendar";
import {
  allocationAtRest,
  calendarAtRest,
} from "../fixtures/unified-calendar-world.vt";

const ZONE = "America/New_York";
const FOCUS_AT = new Date(Date.UTC(2030, 5, 12, 14, 0));

let calendarData: Record<string, unknown>;
let allocation: Record<string, unknown>;
const manualAllocate = vi.fn();
const autoAllocate = vi.fn();

beforeEach(() => {
  manualAllocate.mockClear();
  autoAllocate.mockClear();
  calendarData = calendarAtRest();
  allocation = allocationAtRest({
    requiredSlots: 72,
    manualAllocate,
    autoAllocate,
    slotLimits: { slotsPerSession: 2, maxSlots: 72, totalSessions: 36 },
  });
});

function renderGrid(
  eventType: UnifiedCalendarProps["eventType"],
  offer: {
    placeableSessions: number;
    requiredSessions: number;
    mode: string;
    reason?: string;
  },
) {
  allocation.partialOffer = offer;
  render(
    <UnifiedCalendar
      consultantId="consultant-1"
      eventType={eventType}
      eventId="event-1"
      mode="allocate"
      sessionDurationInHours={1}
      sessionsPerWeek={3}
      totalSessions={36}
      viewerZone={ZONE}
      focus={{ at: FOCUS_AT, precision: "session" }}
    />,
  );
  return screen.getByRole("alertdialog");
}

describe("a mentorship", () => {
  it("is offered the sessions that fit, placed with the partial save", () => {
    const dialog = renderGrid("subscription", {
      placeableSessions: 2,
      requiredSessions: 3,
      mode: "auto",
    });
    expect(dialog).toHaveTextContent("Only 2 of 3 sessions fit");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Schedule 2 now" }),
    );
    expect(autoAllocate).toHaveBeenCalledWith(expect.anything(), {
      allowPartial: true,
    });
  });
});

describe("a class", () => {
  it("says whose hours were the limit in the search's own words", () => {
    const reason =
      "Only 3 of 4 sessions fit in the time the host and every co-host have open and free.";
    const dialog = renderGrid("class", {
      placeableSessions: 3,
      requiredSessions: 4,
      mode: "auto",
      reason,
    });
    expect(dialog).toHaveTextContent(`${reason} Schedule 3 now`);
    expect(dialog).not.toHaveTextContent("Your published availability");
  });

  it("is offered the sessions the open hours hold, placed with the partial save", () => {
    const dialog = renderGrid("class", {
      placeableSessions: 25,
      requiredSessions: 36,
      mode: "auto",
    });
    expect(dialog).toHaveTextContent("Only 25 of 36 sessions fit");
    expect(dialog).toHaveTextContent(
      "add the other 11 later from Timings. The class cannot be sold until every session is scheduled.",
    );
    expect(dialog).not.toHaveTextContent("nothing was saved");
    expect(within(dialog).queryByRole("link")).toBeNull();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Schedule 25 now" }),
    );
    expect(autoAllocate).toHaveBeenCalledWith(expect.anything(), {
      allowPartial: true,
    });
    expect(manualAllocate).not.toHaveBeenCalled();
  });

  it("is offered the sessions picked by hand, saved with the partial save", () => {
    const dialog = renderGrid("class", {
      placeableSessions: 1,
      requiredSessions: 11,
      mode: "manual",
    });
    expect(dialog).toHaveTextContent(
      "You picked times for 1 of the 11 sessions still to schedule.",
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Schedule 1 now" }),
    );
    expect(manualAllocate).toHaveBeenCalledWith({ allowPartial: true });
    expect(autoAllocate).not.toHaveBeenCalled();
  });
});
