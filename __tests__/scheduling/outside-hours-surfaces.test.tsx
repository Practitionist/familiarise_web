/**
 * "Place outside my hours" is offered where an expert sets times for their own
 * booking or event, never where someone moves or rebooks a session.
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
  rescheduleExpertPolicy,
  rescheduleLearnerPolicy,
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
        expertProfileId: "expert-1",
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
  it.each(["consultation", "mentorship"] as const)(
    "the allocate page offers it for a %s",
    async (eventType) => {
      expect(
        await offered(allocatePolicy(handlers, { settled: true }), eventType),
      ).toBe("true");
    },
  );

  it.each(["webinar", "class"] as const)(
    "Manage timings offers it for a %s",
    async (eventType) => {
      expect(await offered(manageTimingsPolicy(handlers), eventType)).toBe(
        "true",
      );
    },
  );

  it("no move or rebook offers it", () => {
    expect(
      [
        rescheduleLearnerPolicy(handlers, { settled: true }),
        rescheduleExpertPolicy(handlers, { settled: true }),
        rebookIncidentPolicy(handlers),
      ].map((policy) => policy.placesOutsideHours),
    ).toEqual([false, false, false]);
  });
});
