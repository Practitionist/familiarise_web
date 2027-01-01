/**
 * One date of a class series that does not work: the host moves it, or skips it
 * and the series gains a date at the end. The others stay, and the save sends the
 * same list of dates as ever.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/hooks/use-now-tick", () => ({
  useNowTick: () => new Date("2026-12-20T12:00:00.000Z"),
}));
const picker = vi.hoisted(() => ({
  next: "",
  props: null as Record<string, unknown> | null,
}));
vi.mock("@/components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: (props: {
    onChange: (v: { startsAt: string; endsAt: string }) => void;
  }) => {
    picker.props = props;
    return (
      <button
        type="button"
        onClick={() =>
          props.onChange({ startsAt: picker.next, endsAt: picker.next })
        }
      >
        pick
      </button>
    );
  },
}));

import {
  ClassPatternScheduler,
  type ClassPatternSchedulerProps,
} from "@/components/scheduling/ClassPatternScheduler";
import { allocationRequestSchema } from "@/schemas/slotAllocation/validationSchemas";

const fetchMock = vi.fn();
const mondays = (count: number, from = "2027-01-04T18:00:00.000Z") =>
  Array.from({ length: count }, (_, i) =>
    new Date(Date.parse(from) + i * 7 * 24 * 3_600_000).toISOString(),
  );

function renderSeries(
  extra: Partial<ClassPatternSchedulerProps> = {},
  setsPattern = true,
) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ClassPatternScheduler
        classId="class-1"
        expertId="cp-1"
        zone="UTC"
        sessionMinutes={60}
        totalSessions={12}
        sessionsPerWeek={1}
        hasSessions={false}
        onSaved={vi.fn()}
        {...extra}
      />
    </QueryClientProvider>,
  );
  if (!setsPattern) return;
  fireEvent.change(screen.getByLabelText("First possible day"), {
    target: { value: "2027-01-04" },
  });
  fireEvent.change(screen.getByLabelText("Day 1"), { target: { value: "1" } });
  fireEvent.change(screen.getByLabelText("Time 1"), {
    target: { value: "1080" },
  });
}

const press = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));
const run = (first: string, last: string) =>
  screen.getByText(`First session ${first} · last session ${last}`);
/** The whole-hour starts the save sent, read by the route's own schema. */
async function savedStarts(): Promise<string[]> {
  const call = () =>
    fetchMock.mock.calls.find(([url]) => String(url).endsWith("/allocate"));
  await waitFor(() => expect(call()).toBeDefined());
  const body = allocationRequestSchema.parse(
    JSON.parse(String(call()?.[1]?.body)),
  );
  return (body.slots ?? []).filter((_, i) => i % 2 === 0);
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    json: async () => ({ data: {} }),
  }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  });
});

describe("one date of a class series", () => {
  it("skipped: the series keeps its twelve sessions and gains a Monday at the end", async () => {
    renderSeries();
    expect(run("Mon, 4 Jan", "Mon, 22 Mar")).toBeVisible();

    press("Skip Mon, 25 Jan, 6:00 pm");

    expect(run("Mon, 4 Jan", "Mon, 29 Mar")).toBeVisible();
    expect(screen.getByText("12 of 12 sessions")).toBeVisible();
    expect(screen.getByText(/^Skipped/)).toBeVisible();
    press("Schedule 12 sessions");
    press("Schedule 12 sessions");
    const all = mondays(13);
    expect(await savedStarts()).toEqual(
      all.filter((start) => !start.startsWith("2027-01-25")),
    );
  });

  it("moved: only that date changes, and the last day stays", async () => {
    renderSeries();
    press("Move Mon, 25 Jan, 6:00 pm");
    const dialog = screen.getByRole("dialog", { name: "Move this date" });
    // Its own time is free to it; the other eleven are not.
    expect(picker.props?.staying).toHaveLength(11);
    picker.next = "2027-01-27T18:00:00.000Z";
    fireEvent.click(within(dialog).getByRole("button", { name: "pick" }));
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Move this date" }),
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Moved from Mon, 25 Jan, 6:00 pm")).toBeVisible();
    expect(run("Mon, 4 Jan", "Mon, 22 Mar")).toBeVisible();
    press("Schedule 12 sessions");
    press("Schedule 12 sessions");
    const all = mondays(12);
    all[3] = "2027-01-27T18:00:00.000Z";
    expect(await savedStarts()).toEqual(all);
  });

  it("moved before the first possible day: nothing was read there, so the save checks it", async () => {
    renderSeries();
    await waitFor(() =>
      expect(screen.getAllByText("Outside your hours")).not.toHaveLength(0),
    );
    press("Move Mon, 4 Jan, 6:00 pm");
    picker.next = "2026-12-30T18:00:00.000Z";
    press("pick");
    press("Move this date");
    const row = screen
      .getByText("Moved from Mon, 4 Jan, 6:00 pm")
      .closest("li");
    expect(row).toHaveTextContent("Checked when you save");
  });

  it("skipped before the host's open hours are read: the rows stay as shown, and so does the skip", async () => {
    let answer: (() => void) | null = null;
    const open = Array.from({ length: 4 }, (_, i) => {
      const startMs = Date.parse("2026-12-23T09:00:00.000Z") + i * 30 * 60_000;
      return {
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(startMs + 30 * 60_000).toISOString(),
        bookingStatus: "available",
      };
    });
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({
              status: 200,
              ok: true,
              headers: { get: () => null },
              json: async () => ({ data: { "2026-12-23": open } }),
            });
        }),
    );
    renderSeries({}, false);
    await waitFor(() => expect(answer).not.toBeNull());
    fireEvent.click(screen.getAllByRole("button", { name: /^Skip / })[2]);
    const shown = screen
      .getAllByRole("listitem")
      .map(
        (row) =>
          row.textContent?.match(/[A-Z][a-z]{2}, \d+ [A-Z][a-z]{2}/)?.[0],
      );
    await act(async () => answer?.());

    await waitFor(() =>
      expect(screen.getAllByText("Outside your hours")).not.toHaveLength(0),
    );
    expect(
      screen
        .getAllByRole("listitem")
        .map(
          (row) =>
            row.textContent?.match(/[A-Z][a-z]{2}, \d+ [A-Z][a-z]{2}/)?.[0],
        ),
    ).toEqual(shown);
    expect(screen.getByText(/^Skipped/)).toBeVisible();
  });

  it("moved off a clock change that ran two sessions together: both are kept, and the save opens", () => {
    renderSeries({
      zone: "America/New_York",
      sessionMinutes: 90,
      totalSessions: 4,
    });
    fireEvent.change(screen.getByLabelText("First possible day"), {
      target: { value: "2027-03-14" },
    });
    const pick = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    pick("Day 1", "0");
    pick("Time 1", "90");
    press(/Add a day/);
    pick("Day 2", "0");
    pick("Time 2", "180");
    expect(screen.getByRole("alert")).toBeVisible();

    press("Move Sun, 14 Mar, 1:30 am");
    picker.next = "2027-03-15T22:00:00.000Z";
    press("pick");
    press("Move this date");

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/^Sun, 14 Mar, 3:00 am/)).toBeVisible();
    expect(screen.getByText("4 of 4 sessions")).toBeVisible();
  });

  it("undone: the date is back and the added one goes", () => {
    renderSeries();
    press("Skip Mon, 25 Jan, 6:00 pm");
    press("Undo the change to Mon, 25 Jan, 6:00 pm");
    expect(run("Mon, 4 Jan", "Mon, 22 Mar")).toBeVisible();
    expect(screen.queryByText(/^Skipped/)).toBeNull();
  });

  it("a moved date that the pattern then runs into stops the save and says so", () => {
    renderSeries();
    press("Move Mon, 25 Jan, 6:00 pm");
    picker.next = "2027-01-27T18:00:00.000Z";
    press("pick");
    press("Move this date");
    press(/Add a day/);
    fireEvent.change(screen.getByLabelText("Day 2"), {
      target: { value: "3" },
    });
    expect(screen.getAllByText("Overlaps another session")).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: "Schedule 12 sessions" }),
    ).toBeDisabled();
  });

  it("a date pushed past the class's own dates stops the save and names them", () => {
    renderSeries({
      hasSessions: true,
      period: {
        start: new Date("2027-01-04T18:00:00.000Z"),
        end: new Date("2027-03-24T00:00:00.000Z"),
      },
    });
    press("Skip Mon, 25 Jan, 6:00 pm");
    expect(
      screen.getByText("After this class's last day, 23 Mar 2027"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Schedule 12 sessions" }),
    ).toBeDisabled();
  });

  it("opens on the class's own first day when that is later than today", () => {
    renderSeries(
      {
        hasSessions: true,
        period: { start: new Date("2027-01-04T18:00:00Z") },
      },
      false,
    );
    expect(screen.getByLabelText("First possible day")).toHaveValue(
      "2027-01-04",
    );
  });

  it("is not offered while the sessions of a sold class are moved together", () => {
    renderSeries({ mode: "retime", appointmentId: "a-1", hasSessions: true });
    expect(screen.queryByRole("button", { name: /^Skip / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Move Mon/ })).toBeNull();
  });
});
