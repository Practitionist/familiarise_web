/** Manage timings with the shipped pattern form, week grid and selection hook: a switch keeps the pick, the week and the rows. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { freezeDateAt } from "../fixtures/frozen-date";
import { ATOM, cellMap, serverCell } from "../fixtures/grid-cells";
import { calendarAtRest } from "../fixtures/unified-calendar-world";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("@/components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock("@/lib/scheduling/use-availability-window", async (original) => ({
  ...(await original<object>()),
  useAvailabilityWindow: () => ({ data: undefined, refetch: vi.fn() }),
}));

// Tue 1 Dec 2026, 10:00 in Asia/Kolkata: the second week from today.
const FREE = Date.UTC(2026, 11, 1, 4, 30);
const calendar = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));
vi.mock("@/hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => calendar.data,
}));

import { ManageTimingsClient } from "@/app/dashboard/expert/[expertId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient";

beforeEach(() => {
  freezeDateAt("2026-11-18T04:30:00.000Z");
  calendar.data = calendarAtRest({
    expertDetails: { id: "cp-1", name: "Hannah", timezone: "Asia/Kolkata" },
    serverCells: cellMap([0, 1, 2, 3].map((i) => serverCell(FREE + i * ATOM))),
    cellsWindow: {
      startMs: Date.UTC(2026, 10, 14, 18, 30),
      endMs: Date.UTC(2026, 11, 12, 18, 30),
    },
  });
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => vi.useRealTimers());

const cellAt = (startMs: number) =>
  document.querySelector<HTMLElement>(
    `[data-slot-start="${new Date(startMs).toISOString()}"]`,
  );
const press = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));

it("keeps the picked session, its week and the pattern's rows", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ManageTimingsClient
        backHref="/list"
        title="Spanish B1"
        subject={{
          eventType: "class",
          eventId: "0193b2c4-fe9e-747c-8bf2-c90a177ef274",
          expertProfileId: "cp-1",
          sessionDurationInHours: 1,
          sessionsPerWeek: 2,
          totalSessions: 4,
          schedulingTimezone: "Asia/Kolkata",
        }}
      />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Day 1"), { target: { value: "3" } });
  press("Use the calendar view instead");
  await screen.findByRole("grid");
  for (let week = 0; week < 3 && !cellAt(FREE); week += 1) press(/next week/i);
  fireEvent.click(cellAt(FREE) as HTMLElement);
  const tray = () => screen.getByTestId("session-tray").textContent ?? "";
  expect(cellAt(FREE)).toHaveAttribute("data-slot-state", "selected");
  const picked = tray();

  press("Schedule from a weekly pattern instead");
  expect(screen.getByLabelText("Day 1")).toHaveValue("3");
  press("Use the calendar view instead");
  expect(cellAt(FREE)).toHaveAttribute("data-slot-state", "selected");
  expect(tray()).toBe(picked);
});
