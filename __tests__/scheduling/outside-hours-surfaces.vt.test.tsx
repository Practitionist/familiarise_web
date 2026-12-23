/**
 * "Place outside my hours" is offered only where the booking has no co-host:
 * the allocate page (a 1:1 or a mentorship), never Manage timings or a move.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import React from "react";
import { render, screen } from "@testing-library/react";

vi.mock("@/components/scheduling/SafeUnifiedCalendar", () => ({
  SafeUnifiedCalendar: (props: { outsideHoursAllowed?: boolean }) => (
    <div
      data-testid="week-grid"
      data-outside-hours={String(props.outsideHoursAllowed === true)}
    />
  ),
}));
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));

import { TimePicker } from "@/components/scheduling/TimePicker";
import {
  allocatePolicy,
  manageTimingsPolicy,
  rebookIncidentPolicy,
  rescheduleConsultantPolicy,
  rescheduleConsulteePolicy,
  type TimePickerPolicy,
  type TimePickerSubject,
} from "@/components/scheduling/time-picker-policy";

const handlers = { onSubmit: () => {} };

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

async function offered(
  policy: TimePickerPolicy,
  eventType: TimePickerSubject["eventType"],
): Promise<string | null> {
  render(
    <TimePicker
      policy={policy}
      subject={{
        expertProfileId: "consultant-1",
        eventType,
        eventId: `${eventType}-1`,
        sessionDurationInHours: 1,
        durationInHours: 1,
      }}
      viewerZone="Asia/Kolkata"
    />,
  );
  return (await screen.findByTestId("week-grid")).getAttribute(
    "data-outside-hours",
  );
}

describe("where placing outside the published hours is offered", () => {
  it.each(["consultation", "subscription"] as const)(
    "the allocate page offers it for a %s",
    async (eventType) => {
      expect(
        await offered(allocatePolicy(handlers, { settled: true }), eventType),
      ).toBe("true");
    },
  );

  it.each(["webinar", "class"] as const)(
    "Manage timings never offers it for a %s, whose co-hosts' hours it would waive",
    async (eventType) => {
      expect(await offered(manageTimingsPolicy(handlers), eventType)).toBe(
        "false",
      );
    },
  );

  it("no move or rebook offers it", () => {
    expect(
      [
        rescheduleConsulteePolicy(handlers, { settled: true }),
        rescheduleConsultantPolicy(handlers, { settled: true }),
        rebookIncidentPolicy(handlers),
        manageTimingsPolicy(handlers),
      ].map((policy) => policy.placesOutsideHours),
    ).toEqual([false, false, false, false]);
  });
});
