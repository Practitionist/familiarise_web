/** The weekly pattern opens on the host's own hours and counts each kind of session apart. */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

interface Cell {
  startsAt: string;
  endsAt: string;
}
interface Read {
  startUtc: Date;
  endUtc: Date;
  keepPrevious?: boolean;
}
const answer = vi.hoisted(() => ({
  data: undefined as undefined | { all: unknown[] },
  /** Stands for a read still on its way, when it names the range asked for. */
  loading: (_read: unknown): boolean => false,
}));
vi.mock("@/lib/scheduling/use-availability-window", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/scheduling/use-availability-window")
  >("@/lib/scheduling/use-availability-window")),
  // As the route and the query do: cells inside the range asked for only, and
  // the last answer while a new range loads when the caller keeps it.
  useAvailabilityWindow: (read: Read) => {
    const loading = answer.loading(read);
    const all = (answer.data?.all ?? []) as Cell[];
    const from = loading ? 0 : read.startUtc.getTime();
    const to = loading ? Infinity : read.endUtc.getTime();
    const data = answer.data && {
      all: all.filter(
        (c) => Date.parse(c.endsAt) > from && Date.parse(c.startsAt) < to,
      ),
    };
    return {
      data: loading && !read.keepPrevious ? undefined : data,
      isPlaceholderData: loading && read.keepPrevious === true,
      refetch: vi.fn(),
    };
  },
}));
vi.mock("@/hooks/use-now-tick", () => ({
  useNowTick: () => new Date("2031-03-01T12:00:00.000Z"),
}));

import { ClassPatternScheduler } from "@/components/scheduling/ClassPatternScheduler";

const HOUR = 3_600_000;
const cell = (startMs: number, hours: number, bookingStatus = "available") => ({
  startsAt: new Date(startMs).toISOString(),
  endsAt: new Date(startMs + hours * HOUR).toISOString(),
  bookingStatus,
});
/** Tuesdays 9:00 to 12:00 UTC for four weeks; the second one is booked at 11:00. */
const TUESDAY = Date.UTC(2031, 2, 4, 9);
const weeks = [0, 1, 2, 3].map((w) => TUESDAY + w * 7 * 24 * HOUR);

const view = (totalSessions = 6) => (
  <ClassPatternScheduler
    classId="class-1"
    expertId="cp-1"
    zone="UTC"
    sessionMinutes={60}
    totalSessions={totalSessions}
    sessionsPerWeek={1}
    hasSessions={false}
    onSaved={vi.fn()}
  />
);

beforeEach(() => {
  answer.loading = () => false;
  window.matchMedia = (() => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  answer.data = {
    all: weeks.flatMap((start, week) => [
      cell(start, 2),
      cell(start + 2 * HOUR, 1, week === 1 ? "fully-booked" : "available"),
    ]),
  };
});

it("starts from the host's open hours, and says so", () => {
  render(view());
  expect(screen.getByLabelText("Day 1")).toHaveValue("2");
  // 10:00 is open every week; 11:00, nearer the evening, only in three.
  expect(screen.getByLabelText("Time 1")).toHaveValue("600");
  expect(screen.getByText(/Suggested from your open hours/)).toBeVisible();
});

it("leaves a pattern the host has already touched alone", () => {
  const { data } = answer;
  answer.data = undefined;
  const { rerender } = render(view());
  expect(screen.getByLabelText("Day 1")).toHaveValue("1");
  fireEvent.change(screen.getByLabelText("Day 1"), { target: { value: "5" } });
  answer.data = data;
  rerender(view());
  expect(screen.getByLabelText("Day 1")).toHaveValue("5");
  expect(screen.getByLabelText("Time 1")).toHaveValue("1080");
  expect(screen.queryByText(/Suggested from/)).toBeNull();
});

it("counts what fits, is outside the hours, clashes and is not checked apart", () => {
  render(view());
  // Four Tuesdays are loaded; the last two are past the 28 days read.
  expect(
    screen.getByText("4 fit · 0 outside your hours · 0 clash · 2 not checked"),
  ).toBeVisible();
  fireEvent.change(screen.getByLabelText("Time 1"), {
    target: { value: "660" },
  });
  expect(
    screen.getByText("3 fit · 0 outside your hours · 1 clash · 2 not checked"),
  ).toBeVisible();
  fireEvent.change(screen.getByLabelText("Time 1"), {
    target: { value: "1080" },
  });
  expect(
    screen.getByText("0 fit · 4 outside your hours · 0 clash · 2 not checked"),
  ).toBeVisible();
});

it("does not call a calendar it has not read outside the hours", () => {
  answer.data = undefined;
  render(view());
  expect(
    screen.getByText("0 fit · 0 outside your hours · 0 clash · 6 not checked"),
  ).toBeVisible();
  expect(screen.queryByText(/You can still schedule them/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Schedule 6 sessions" }));
  expect(screen.getByText(/calendar has not loaded/)).toBeVisible();
});

it("reads from the first possible day, before the day the usual pattern starts on", () => {
  // Today is Saturday; the only open time is tomorrow, and the usual row is Monday.
  answer.data = { all: [cell(Date.UTC(2031, 2, 2, 10), 1)] };
  render(view(1));
  expect(screen.getByLabelText("Day 1")).toHaveValue("0");
  expect(screen.getByLabelText("Time 1")).toHaveValue("600");
});

it("does not judge new dates by the range read before them", () => {
  render(view());
  expect(screen.getByText(/^4 fit/)).toBeVisible();
  answer.loading = () => true;
  fireEvent.change(screen.getByLabelText("First possible day"), {
    target: { value: "2031-06-03" },
  });
  expect(
    screen.getByText("0 fit · 0 outside your hours · 0 clash · 6 not checked"),
  ).toBeVisible();
});
