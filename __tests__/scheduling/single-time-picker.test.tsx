/**
 * The single-time picker: the month is a keyboard grid; a host sees booked
 * times labelled and reveals outside-hours times with a switch; a buyer sees
 * free times, and booked or held ones behind "Show N taken times", each with
 * "Notify me"; a pick a later read shows gone is cleared, the pane says so and
 * the taken list opens.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

let mockMonth: Record<string, unknown[]> = {};
let mockReadAt = 0;
let mockMonthLead: unknown = vi.hoisted(() => undefined);
const mockMonthProposals = vi.hoisted((): unknown[] => []);
vi.mock("@/lib/scheduling/use-availability-window", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/scheduling/use-availability-window")
  >("@/lib/scheduling/use-availability-window")),
  useAvailabilityMonth: ({
    timezone,
    lead,
    proposals,
  }: {
    timezone: string | null;
    lead?: unknown;
    proposals?: unknown;
  }) => {
    mockMonthLead = lead;
    mockMonthProposals.push(proposals);
    return monthAnswer(timezone);
  },
}));
function monthAnswer(timezone: string | null) {
  return {
    data: timezone ? mockMonth : undefined,
    dataUpdatedAt: mockReadAt,
    isPending: !timezone,
    isError: false,
    refetch: vi.fn(),
  };
}
vi.mock("@/components/booking/NotifyWhenFreeButton", () => ({
  NotifyWhenFreeButton: () => <span>Notify me</span>,
}));

import {
  SingleTimePicker,
  TIME_JUST_TAKEN_MESSAGE,
  type SingleTimePickerProps,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";

const HOUR = 3_600_000;
const DAY = Date.parse("2026-11-04T00:00:00.000Z");

function atoms(fromH: number, toH: number, booked: number[] = []) {
  const out = [];
  for (let h = fromH; h < toH; h += 0.5) {
    out.push({
      startsAt: new Date(DAY + h * HOUR).toISOString(),
      endsAt: new Date(DAY + (h + 0.5) * HOUR).toISOString(),
      bookingStatus: booked.includes(h) ? "fully-booked" : "available",
    });
  }
  return out;
}

function Harness(
  props: Partial<SingleTimePickerProps> & {
    onPick?: (value: SingleTimeValue | null) => void;
  },
) {
  const [value, setValue] = React.useState<SingleTimeValue | null>(null);
  return (
    <SingleTimePicker
      expertId="cp-1"
      sessionMinutes={60}
      zone="UTC"
      theme="light"
      audience="buyer"
      purpose="book"
      value={value}
      onChange={(next) => {
        props.onPick?.(next);
        setValue(next);
      }}
      {...props}
    />
  );
}

beforeEach(() => {
  mockReadAt = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-02T09:00:00.000Z"));
  mockMonth = { "2026-11-04": atoms(9, 13, [11]) };
});
afterEach(() => vi.useRealTimers());

const time = (name: RegExp) => screen.getByRole("button", { name });

it("moves through the month with the keyboard", () => {
  render(<Harness />);
  const day4 = screen.getByRole("button", { name: /\b4 November/ });
  expect(day4).toHaveAttribute("tabindex", "0");
  act(() => day4.focus());
  fireEvent.keyDown(day4, { key: "ArrowDown" });
  expect(screen.getByRole("button", { name: /11 November/ })).toHaveFocus();
  fireEvent.keyDown(document.activeElement as Element, { key: "End" });
  expect(screen.getByRole("button", { name: /15 November/ })).toHaveFocus();
  fireEvent.keyDown(document.activeElement as Element, { key: "PageDown" });
  expect(screen.getByRole("heading", { name: "December 2026" })).toBeVisible();
  expect(screen.getByRole("button", { name: /15 December/ })).toHaveFocus();
});

it("shows a buyer free times and lists booked and held ones behind a disclosure", () => {
  render(
    <Harness
      heldStarts={new Map([[DAY + 9 * HOUR, Date.now()]])}
      notifyPlan={{ planKind: "CONSULTATION", planId: "plan-1" }}
    />,
  );
  expect(screen.getByText("Times in UTC")).toBeVisible();
  expect(time(/^9:30 am to 10:30 am, free/)).toBeEnabled();
  expect(screen.queryByRole("button", { name: /^9:00 am/ })).toBeNull();
  const toggle = screen.getByRole("button", { name: "Show 3 taken times" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Notify me")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(toggle).toHaveTextContent("Hide taken times");
  const rows = screen.getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringMatching(/^9:00 am to 10:00 am, taken, someone else/),
    expect.stringMatching(/^10:30 am to 11:30 am, taken/),
    expect.stringMatching(/^11:00 am to 12:00 pm, taken/),
  ]);
  expect(screen.getAllByText("Notify me")).toHaveLength(3);
  expect(screen.getByText("You can wait on up to 3 times.")).toBeVisible();
});

it("lets a host reveal times outside their hours", () => {
  render(<Harness audience="host" purpose="create" />);
  expect(time(/^10:30 am to 11:30 am, booked/)).toHaveTextContent("Booked");
  expect(screen.queryByRole("button", { name: /^1:00 pm/ })).toBeNull();
  fireEvent.click(
    screen.getByRole("switch", { name: /Show times outside my hours/ }),
  );
  fireEvent.click(time(/^1:00 pm to 2:00 pm, outside your hours/));
  expect(time(/^1:00 pm to 2:00 pm/)).toHaveAttribute("aria-pressed", "true");
  const warning =
    "This time is outside your published hours. You can still use it.";
  expect(screen.getByText(warning)).toBeVisible();
  fireEvent.click(time(/^9:00 am to 10:00 am, free/));
  expect(screen.queryByText(warning)).toBeNull();
});

it("clears a pick a later read shows taken, and says so", () => {
  const picks: (SingleTimeValue | null)[] = [];
  const { rerender } = render(<Harness onPick={(v) => picks.push(v)} />);
  fireEvent.click(time(/^9:00 am to 10:00 am, free/));
  mockMonth = { "2026-11-04": atoms(9, 13, [9, 11]) };
  act(() => {
    rerender(<Harness onPick={(v) => picks.push(v)} />);
  });
  expect(picks.at(-1)).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent(TIME_JUST_TAKEN_MESSAGE);
  expect(
    screen.getByRole("button", { name: "Hide taken times" }),
  ).toHaveAttribute("aria-expanded", "true");
});

it("drops the pick when another day is chosen", () => {
  const picks: (SingleTimeValue | null)[] = [];
  render(<Harness onPick={(v) => picks.push(v)} />);
  fireEvent.click(time(/^9:30 am to 10:30 am, free/));
  expect(picks.at(-1)).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /\b5 November/ }));
  expect(picks.at(-1)).toBeNull();
});

it("keeps the pick's availability row current when a save re-ids it", () => {
  const withRow = (id: string) =>
    atoms(9, 13).map((cell) => ({
      ...cell,
      availabilityWindowId: id,
      type: "WEEKLY",
    }));
  mockMonth = { "2026-11-04": withRow("row-a") };
  const picks: (SingleTimeValue | null)[] = [];
  const { rerender } = render(<Harness onPick={(v) => picks.push(v)} />);
  fireEvent.click(time(/^9:30 am to 10:30 am, free/));
  expect(picks.at(-1)?.window?.id).toBe("row-a");
  mockMonth = { "2026-11-04": withRow("row-b") };
  act(() => {
    rerender(<Harness onPick={(v) => picks.push(v)} />);
  });
  expect(picks.at(-1)?.window).toEqual({ id: "row-b", type: "WEEKLY" });
});

it("lets a grid read newer than a refusal answer for that time again", () => {
  const held = new Map([[DAY + 9 * HOUR, Date.now()]]);
  mockReadAt = Date.now() + 1;
  render(<Harness heldStarts={held} />);
  expect(time(/^9:00 am to 10:00 am, free/)).toBeEnabled();
});

it("lays out by its own width: panes side by side from 700 px, times up to six columns", () => {
  const resize = new Map<Element, ResizeObserverCallback>();
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(el: Element) {
      resize.set(el, this.callback);
    }
    unobserve() {}
    disconnect() {}
  };
  try {
    const { container } = render(<Harness />);
    const root = container.firstElementChild as HTMLElement;
    const times = screen.getByRole("group", { name: "Morning" })
      .parentElement as HTMLElement;
    const grid = screen.getByRole("group", {
      name: "Morning",
    }).lastElementChild;
    const widen = (el: Element, width: number) =>
      act(() =>
        resize.get(el)?.(
          [{ contentRect: { width } } as ResizeObserverEntry],
          {} as ResizeObserver,
        ),
      );
    // A day is (pane - 2 border - 2 x padding - 6 gaps) / 7; p(x)-N and gap-N are N x 4 px.
    const dayWidth = (paneWidth: number) => {
      const pane = screen.getByRole("grid").parentElement?.parentElement;
      const px = Number(/\bpx?-(\d+)\b/.exec(pane?.className ?? "")?.[1]);
      const row = screen.getAllByRole("row")[0].className;
      const gap = Number(/\bgap-(\d+)\b/.exec(row)?.[1]);
      return (paneWidth - 2 - 2 * px * 4 - 6 * gap * 4) / 7;
    };
    expect(root).toHaveAttribute("data-layout", "stacked");
    expect(dayWidth(332)).toBeGreaterThanOrEqual(40);
    widen(times, 800);
    expect(grid).toHaveClass("grid-cols-4");
    widen(root, 2240);
    expect(root).toHaveAttribute("data-layout", "side-by-side");
    expect(dayWidth(352)).toBeGreaterThanOrEqual(40);
    expect(grid).toHaveClass("grid-cols-6");
    widen(times, 400);
    expect(grid).toHaveClass("grid-cols-3");
  } finally {
    globalThis.ResizeObserver = original;
  }
});

it("tells the grid when the pick is a move, and only then", () => {
  const { unmount } = render(<Harness purpose="reschedule" />);
  expect(mockMonthLead).toEqual({ purpose: "reschedule" });
  unmount();
  render(<Harness purpose="book" />);
  expect(mockMonthLead).toBeUndefined();
});

it("tells a buyer no time of the session's length is free in the months it searched", () => {
  mockMonth = { "2026-11-04": atoms(9, 10) };
  render(<Harness sessionMinutes={120} />);
  expect(screen.getByText("No free times on this day")).toBeVisible();
  expect(
    screen.getByText(
      "No 2-hour time is free in November or December. A shorter session may fit, or check back later.",
    ),
  ).toBeVisible();
});

it("says nothing about the search when a later day is free", () => {
  mockMonth = { "2026-11-04": atoms(9, 10), "2026-11-20": atoms(9, 11) };
  render(<Harness sessionMinutes={60} />);
  fireEvent.click(screen.getByRole("button", { name: /\b4 November/ }));
  expect(screen.queryByText(/time is free in November/)).toBeNull();
});

it("does not say the next month is empty when it has a free day, even with no day selected", () => {
  vi.setSystemTime(new Date("2026-11-30T23:00:00.000Z"));
  const december3 = Date.parse("2026-12-03T00:00:00.000Z");
  mockMonth = {
    "2026-12-03": atoms(9, 11).map((atom) => ({
      ...atom,
      startsAt: new Date(
        Date.parse(atom.startsAt) - DAY + december3,
      ).toISOString(),
      endsAt: new Date(Date.parse(atom.endsAt) - DAY + december3).toISOString(),
    })),
  };
  render(<Harness sessionMinutes={60} />);
  // November stays on screen with nothing picked while the clock passes midnight.
  fireEvent.click(screen.getByRole("button", { name: "Next month" }));
  fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
  act(() => {
    vi.advanceTimersByTime(2 * HOUR);
  });

  expect(screen.queryByText(/time is free in November/)).toBeNull();
});

it("says bookings open up to 90 days ahead on a day past the horizon", () => {
  mockMonth = {
    "2026-11-04": atoms(9, 11).map((atom) => ({
      ...atom,
      beyondHorizon: true,
    })),
  };
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: /\b4 November/ }));
  expect(screen.getByText("Bookings open up to 90 days ahead.")).toBeVisible();
  expect(screen.queryByText("No free times on this day")).toBeNull();
});

it("shows a host a co-host's closed time as its own state that cannot be picked", () => {
  const closed = (fromH: number, toH: number) =>
    atoms(fromH, toH).map((atom) => ({ ...atom, outsideCoHostHours: true }));
  mockMonth = {
    "2026-11-04": [
      ...closed(9, 10),
      ...atoms(10, 13),
      ...closed(15, 17).map((atom) => ({ ...atom, hostClosed: true })),
    ],
  };
  const onPick = vi.fn();
  render(<Harness audience="host" purpose="retime" onPick={onPick} />);
  const row = time(/^9:00 am to 10:00 am, outside a co-host's hours/);
  expect(row).toHaveTextContent("Outside a co-host's hours");
  expect(row).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(row);
  expect(onPick).not.toHaveBeenCalled();
  // Closed for both is listed with the host's own closed time, still not pickable.
  expect(screen.queryByRole("button", { name: /^3:00 pm/ })).toBeNull();
  fireEvent.click(screen.getByRole("switch"));
  fireEvent.click(time(/^3:00 pm to 4:00 pm, outside a co-host's hours/));
  expect(onPick).not.toHaveBeenCalled();
});

it("tells a host which free time is already proposed to a learner, and still takes it", () => {
  const onPick = vi.fn();
  mockMonth = {
    "2026-11-04": atoms(9, 12).map((cell, i) =>
      i < 2 ? { ...cell, proposed: "Proposed to Charlotte Reed" } : cell,
    ),
  };
  render(<Harness audience="host" purpose="makeup" onPick={onPick} />);
  const nine = time(/^9:00 am to 10:00 am, free\. Proposed to Charlotte Reed$/);
  expect(
    screen.getAllByText("Proposed to Charlotte Reed, not held"),
  ).toHaveLength(2);
  fireEvent.click(nine);
  expect(onPick).toHaveBeenCalledWith(
    expect.objectContaining({ startsAt: "2026-11-04T09:00:00.000Z" }),
  );
});

it("tells an expert moving a trial, who picks inside their open hours, which times they have proposed", () => {
  mockMonth = {
    "2026-11-04": atoms(9, 12).map((cell, i) =>
      i < 2 ? { ...cell, proposed: "Proposed to Charlotte Reed" } : cell,
    ),
  };
  mockMonthProposals.length = 0;
  render(
    <Harness
      audience="buyer"
      purpose="reschedule"
      proposals
      onPick={vi.fn()}
    />,
  );
  expect(mockMonthProposals).toContain(true);
  expect(
    time(/^9:00 am to 10:00 am, free\. Proposed to Charlotte Reed$/),
  ).toBeEnabled();
});
