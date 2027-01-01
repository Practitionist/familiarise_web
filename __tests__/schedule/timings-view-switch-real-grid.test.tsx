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

const page = () => (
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
  </QueryClientProvider>
);

it("keeps the picked session, its week and the pattern's rows", async () => {
  render(page());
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

it("opens on the first usable hour even when the calendar loads behind the pattern", async () => {
  // jsdom has no layout: a row sits 32 px under the last one, and a box not displayed measures zero.
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const row = this.closest("[hidden]") ? null : this.closest("[data-row]");
      const top = Number(row?.getAttribute("data-row") ?? 0) * 32;
      return { top, bottom: top + 32, height: 32 } as DOMRect;
    });
  // The first usable time of day is 10:00.
  const loaded = {
    ...calendar.data,
    availableSlots: [{ startTime: new Date(FREE) }],
  };
  calendar.data = { ...loaded, loading: true };
  const { rerender } = render(page());
  press("Use the calendar view instead");
  press("Schedule from a weekly pattern instead");
  calendar.data = loaded;
  rerender(page());
  press("Use the calendar view instead");
  await screen.findByRole("grid");
  const frame = document
    .querySelector("[data-row]")
    ?.closest(".overflow-y-auto");
  expect(frame?.scrollTop).toBeGreaterThan(0);
  rect.mockRestore();
});
