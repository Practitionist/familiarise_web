/**
 * Timings on a class with some sessions scheduled: it says how many are left
 * and opens where they can be added, with the saved ones on the grid. The
 * weekly pattern stays one press away and says it plans the class again.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("@/components/scheduling/TimePicker", () => ({
  TimePicker: () => <p>calendar view</p>,
}));
vi.mock("@/components/scheduling/ClassPatternScheduler", () => ({
  ClassPatternScheduler: () => <p>weekly pattern</p>,
}));

import { ManageTimingsClient } from "@/app/dashboard/consultant/[consultantId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient";

const slots = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `s-${i}`,
    startsAt: new Date(Date.UTC(2031, 3, 20 + i, 10)),
    endsAt: new Date(Date.UTC(2031, 3, 20 + i, 11)),
    isTentative: false,
    completionStatus: "SCHEDULED",
  }));
let wide = true;
beforeEach(() => {
  wide = true;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: wide }),
  });
});
const show = (scheduled: number) =>
  render(
    <ManageTimingsClient
      title="System design"
      backHref="/back"
      subject={
        {
          expertProfileId: "cp-1",
          eventType: "class",
          eventId: "class-1",
          totalSessions: 36,
          sessionsPerWeek: 3,
          slots: slots(scheduled),
        } as never
      }
    />,
  );

it("opens a partly scheduled class on the calendar, with the count and what is left", () => {
  show(25);
  expect(screen.getByText("25 of 36 scheduled · 11 left")).toBeInTheDocument();
  expect(screen.getByText("calendar view")).toBeInTheDocument();
  fireEvent.click(
    screen.getByRole("button", { name: "Plan the whole class again" }),
  );
  expect(screen.getByText("weekly pattern")).toBeInTheDocument();
  expect(screen.getByText(/replaces the 25 sessions/)).toBeInTheDocument();
  expect(screen.getByText("25 of 36 scheduled · 11 left")).toBeInTheDocument();
});

it("on a phone keeps the pattern, which works there, and still says what is left", () => {
  wide = false;
  show(25);
  expect(screen.getByText("weekly pattern")).toBeInTheDocument();
  expect(screen.getByText("25 of 36 scheduled · 11 left")).toBeInTheDocument();
});

it.each([0, 36])("opens on the weekly pattern with %i of 36 scheduled", (n) => {
  show(n);
  expect(screen.getByText("weekly pattern")).toBeInTheDocument();
  expect(screen.queryByText(/ left$/)).toBeNull();
});
