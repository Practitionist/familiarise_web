/**
 * Moving sessions scrolls the page and nothing inside it: the session list
 * folds into a summary once chosen, the grid runs at its full height, and the
 * count and the submit stay pinned to the bottom.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

const grid = vi.hoisted(() => ({ props: {} as Record<string, unknown> }));
vi.mock("@/components/scheduling/SafeUnifiedCalendar", () => ({
  SafeUnifiedCalendar: (props: Record<string, unknown>) => {
    grid.props = props;
    return <div data-testid="week-grid" />;
  },
}));
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));

import { TimePicker } from "@/components/scheduling/TimePicker";
import {
  allocatePolicy,
  rescheduleConsultantPolicy,
} from "@/components/scheduling/time-picker-policy";

const DAY = 86_400_000;
const first = Date.UTC(2031, 2, 3, 10);
const subject = {
  expertProfileId: "cp-1",
  eventType: "subscription" as const,
  eventId: "sub-1",
  sessionDurationInHours: 1,
  slots: Array.from({ length: 20 }, (_, i) => ({
    id: `occ-${i}`,
    startsAt: new Date(first + i * DAY),
    endsAt: new Date(first + i * DAY + 3_600_000),
    isTentative: false,
    completionStatus: "SCHEDULED",
  })),
};

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

function show() {
  return render(
    <TimePicker
      policy={rescheduleConsultantPolicy(
        { onSubmit: vi.fn() },
        { settled: true },
      )}
      subject={subject as never}
      onCancel={vi.fn()}
    />,
  );
}
const rows = () => screen.queryAllByRole("button", { name: /Mar/ });

it("leaves the page as the only scroll area, with the submit pinned under it", async () => {
  const { container } = show();
  await screen.findByTestId("week-grid");
  fireEvent.click(screen.getByRole("radio", { name: /Several sessions/ }));
  expect(rows()).toHaveLength(20);
  expect(container.querySelector('[class*="overflow-y-auto"]')).toBeNull();
  expect(grid.props.pageScroll).toBe(true);
  const footer = screen
    .getByRole("button", { name: "Cancel" })
    .closest(".sticky");
  expect(footer).toHaveClass("bottom-0");
  expect(
    within(footer as HTMLElement).getByText("0 of 1 time picked"),
  ).toBeInTheDocument();
});

it("folds the chosen sessions into a summary that can be changed, keeping the choice", async () => {
  show();
  await screen.findByTestId("week-grid");
  fireEvent.click(screen.getByRole("radio", { name: /One session/ }));
  fireEvent.click(rows()[2]);
  fireEvent.click(screen.getByRole("button", { name: "Pick new times" }));
  expect(rows()).toHaveLength(0);
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.getByText("Moving 1 of 20 sessions")).toBeInTheDocument();
  const change = screen.getByRole("button", { name: "Change sessions" });
  expect(change).toHaveFocus();
  fireEvent.click(change);
  expect(rows()[2]).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("radio", { name: /One session/ })).toHaveFocus();
});

it("aims the grid at the session chosen to move", async () => {
  show();
  await screen.findByTestId("week-grid");
  fireEvent.click(screen.getByRole("radio", { name: /One session/ }));
  fireEvent.click(rows()[12]);
  expect(grid.props.focus).toEqual({
    at: new Date(first + 12 * DAY),
    precision: "session",
  });
});

it("does not fold before a session is chosen", async () => {
  show();
  await screen.findByTestId("week-grid");
  fireEvent.click(screen.getByRole("radio", { name: /Several sessions/ }));
  for (const row of screen.queryAllByRole("button", { pressed: true })) {
    fireEvent.click(row);
  }
  expect(screen.getByRole("button", { name: "Pick new times" })).toBeDisabled();
});

it("keeps the allocate grid's own frame", async () => {
  render(
    <TimePicker
      policy={allocatePolicy({ onSubmit: vi.fn() }, { settled: true })}
      subject={{ ...subject, slots: [] } as never}
    />,
  );
  await screen.findByTestId("week-grid");
  expect(grid.props.pageScroll).toBe(false);
});
