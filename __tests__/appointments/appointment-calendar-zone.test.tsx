/**
 * @vitest-environment jsdom
 */
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AppointmentCalendar } from "@/components/appointments/AppointmentCalendar";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

// 1 December 00:30 in India, still 30 November in London and in UTC.
const NOW = new Date("2026-11-30T19:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const session = {
  id: "a1",
  title: "Career plan",
  kind: "CONSULTATION",
  bucket: "upcoming",
  occurrences: [
    {
      id: "o1",
      startsAt: new Date("2026-12-04T20:00:00.000Z"),
      endsAt: new Date("2026-12-04T21:00:00.000Z"),
      isTentative: false,
      completionStatus: "SCHEDULED",
    },
  ],
};

it("shows the profile zone's month, day and time, whatever the device's clock says", () => {
  render(
    <DisplayZoneProvider zone="Asia/Kolkata">
      <AppointmentCalendar vms={[session] as never} onSelect={() => {}} />
    </DisplayZoneProvider>,
  );
  expect(screen.getByText("December 2026")).toBeTruthy();
  const pill = screen.getByTitle(/1:30 am · Career plan/i);
  // 20:00 UTC on the 4th is the 5th in India.
  expect(pill.closest("[data-day]")?.getAttribute("data-day")).toBe(
    "2026-12-05",
  );
});
