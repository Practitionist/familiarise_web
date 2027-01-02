/**
 * "Add dates" on a sold class: the weekly pattern opened on the days the class promised, as many dates as fit
 * before it ends, and a warning on a date outside those days. The save is read by the route's own schema.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/hooks/use-now-tick", () => ({
  useNowTick: () => new Date("2027-01-06T12:00:00.000Z"),
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));

import { AddClassDatesButton } from "@/components/appointments/detail/AddClassDatesButton";
import { AddClassDatesSchema } from "@/schemas/class-dates";

const MONDAY = { weekday: 1, startMinutes: 18 * 60 };
const fetchMock = vi.fn();
let opensWith: {
  undated: number;
  sessionMinutes: number;
  schedulingTimezone: string;
  endsAt: string;
  usualTimes: { weekday: number; startMinutes: number }[];
  datedStarts: string[];
};

beforeEach(() => {
  // Mondays at 18:00 UTC; the last dated session is 4 January and the class ends on 2 February.
  opensWith = {
    undated: 6,
    sessionMinutes: 60,
    schedulingTimezone: "UTC",
    endsAt: "2027-02-02T00:00:00.000Z",
    usualTimes: [MONDAY],
    datedStarts: ["2026-12-28T18:00:00.000Z", "2027-01-04T18:00:00.000Z"],
  };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    json: async () =>
      url.endsWith("/add-sessions") && init?.method !== "POST"
        ? opensWith
        : { data: {} },
  }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

async function openDates(extra: { ownHoursOnly?: boolean } = {}) {
  const onAdded = vi.fn();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AddClassDatesButton
        appointmentId="apt-1"
        classId="class-1"
        expertProfileId="cp-1"
        sessionsPerWeek={1}
        onAdded={onAdded}
        {...extra}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Add dates" }));
  await screen.findByLabelText("How many dates");
  return onAdded;
}
const posted = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
async function save(label: string) {
  fireEvent.click(screen.getByRole("button", { name: label }));
  // No open hours are published in this calendar, so the host confirms a time outside them.
  await screen.findByText("Schedule outside your published hours?");
  fireEvent.click(screen.getByRole("button", { name: label }));
  await waitFor(() => expect(posted()).toHaveLength(1));
  const [url, init] = posted()[0];
  return { url, ...AddClassDatesSchema.parse(JSON.parse(String(init.body))) };
}

describe("adding dates to a sold class", () => {
  it("opens on the promised day, 7 days ahead, with the dates that fit before the class ends", async () => {
    const onAdded = await openDates();
    expect(screen.getByLabelText("How many dates")).toHaveValue(3);
    expect(
      screen.getByText("6 sessions you sold have no date yet."),
    ).toBeVisible();
    expect(screen.queryByText(/Any learner may give/)).toBeNull();

    expect(await save("Add 3 dates")).toEqual({
      url: "/api/appointments/apt-1/add-sessions",
      starts: [
        "2027-01-18T18:00:00.000Z",
        "2027-01-25T18:00:00.000Z",
        "2027-02-01T18:00:00.000Z",
      ],
    });
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
  });

  it("warns that a date on another day may be given back, before it is saved", async () => {
    await openDates();
    fireEvent.change(screen.getByLabelText("How many dates"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByLabelText("Day 1"), {
      target: { value: "4" },
    });
    expect(
      screen.getByText(/1 date is not on the class's usual days/),
    ).toBeVisible();
    expect((await save("Add 1 date")).starts).toEqual([
      "2027-01-14T18:00:00.000Z",
    ]);
  });

  it("says nothing of usual days for a class that promised none", async () => {
    opensWith = { ...opensWith, usualTimes: [] };
    await openDates();
    expect(screen.queryByText(/usual days\. Any learner/)).toBeNull();
  });

  it("opens the second time on the dates the class has by then", async () => {
    await openDates();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const before = [18, 25].map((day) => `2027-01-${day}T18:00:00.000Z`);
    opensWith = {
      ...opensWith,
      undated: 4,
      datedStarts: [...opensWith.datedStarts, ...before],
    };
    fireEvent.click(screen.getByRole("button", { name: "Add dates" }));
    await screen.findByText("4 sessions you sold have no date yet.");
    expect((await save("Add 1 date")).starts).toEqual([
      "2027-02-01T18:00:00.000Z",
    ]);
  });

  it("starts on the last dated day when the class meets later that day", async () => {
    opensWith = {
      ...opensWith,
      endsAt: "2027-01-18T19:00:00.000Z",
      usualTimes: [{ weekday: 1, startMinutes: 10 * 60 }, MONDAY],
      datedStarts: ["2027-01-18T10:00:00.000Z"],
    };
    await openDates();
    expect((await save("Add 1 date")).starts).toEqual([
      "2027-01-18T18:00:00.000Z",
    ]);
  });
});
