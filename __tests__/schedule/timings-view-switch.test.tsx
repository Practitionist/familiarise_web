/** Manage timings: the weekly pattern and the calendar each keep their work across a switch. */
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("@/components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
const opened = vi.hoisted(() => ({ calendar: 0 }));
/** A view with work of its own: a counter lost if the view is thrown away. */
function Work({ name }: Readonly<{ name: string }>) {
  const [n, setN] = useState(0);
  return (
    <button type="button" onClick={() => setN(n + 1)}>
      {name} {n}
    </button>
  );
}
vi.mock("@/components/scheduling/ClassPatternScheduler", () => ({
  ClassPatternScheduler: ({ onUseCalendar }: { onUseCalendar: () => void }) => (
    <>
      <Work name="pattern" />
      <button type="button" onClick={onUseCalendar}>
        to calendar
      </button>
    </>
  ),
}));
vi.mock("@/components/scheduling/TimePicker", () => ({
  TimePicker: () => {
    opened.calendar += 1;
    return <Work name="calendar" />;
  },
}));
vi.mock("@/components/scheduling/MobileSetTimes", () => ({
  MobileSetTimes: () => <Work name="phone" />,
}));

import { ManageTimingsClient } from "@/app/dashboard/expert/[expertId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient";

it.each([
  ["calendar", true],
  ["phone", false],
])("keeps the pattern and the %s picks", (picker, wide) => {
  opened.calendar = 0;
  window.matchMedia = (() => ({
    matches: wide,
  })) as unknown as typeof window.matchMedia;
  render(
    <ManageTimingsClient
      subject={{
        eventType: "class",
        eventId: "cls-1",
        expertProfileId: "ep-1",
      }}
      backHref="/list"
      title="Spanish B1"
    />,
  );
  // The calendar is not read until it is asked for.
  expect(opened.calendar).toBe(0);
  fireEvent.click(screen.getByText("pattern 0"));
  fireEvent.click(screen.getByText("to calendar"));
  expect(screen.getByText("pattern 1")).not.toBeVisible();
  fireEvent.click(screen.getByText(`${picker} 0`));

  fireEvent.click(
    screen.getByRole("button", {
      name: "Schedule from a weekly pattern instead",
    }),
  );
  expect(screen.getByText("pattern 1")).toBeVisible();
  expect(screen.getByText(`${picker} 1`)).not.toBeVisible();
  fireEvent.click(screen.getByText("to calendar"));
  expect(screen.getByText(`${picker} 1`)).toBeVisible();
});
