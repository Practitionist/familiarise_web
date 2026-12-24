/**
 * Planning a class again with the weekly pattern: the class's own saved
 * sessions are replaced by the save, so the preview reads them as free.
 */
import { beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import {
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// The outside-hours question is not asked here: every time is inside published hours.
vi.mock("@/components/dashboard/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));
vi.mock("@/hooks/use-now-tick", () => ({
  useNowTick: () => new Date("2027-03-01T12:00:00.000Z"),
}));

import { ClassPatternScheduler } from "@/components/scheduling/ClassPatternScheduler";

const SAVED = "2027-03-15T10:00:00.000Z";
const fetchMock = vi.fn();
const coHostClosed = { current: false };

/** The grid as the server paints it: the saved time is busy unless the read frees the class's own sessions. */
function gridAnswer(url: string) {
  const freesOwn = url.includes("replan=1");
  return {
    status: 200,
    ok: true,
    headers: { get: () => null },
    json: async () => ({
      data: {
        "2027-03-15": [
          {
            startsAt: SAVED,
            endsAt: "2027-03-15T10:30:00.000Z",
            bookingStatus: freesOwn ? "available" : "booked",
            outsideCoHostHours: coHostClosed.current,
          },
        ],
      },
    }),
  };
}

function renderScheduler(hasSessions: boolean, ownHoursOnly?: boolean) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ClassPatternScheduler
        classId="class-1"
        expertId="cp-1"
        zone="UTC"
        sessionMinutes={30}
        totalSessions={1}
        sessionsPerWeek={1}
        hasSessions={hasSessions}
        ownHoursOnly={ownHoursOnly}
        onSaved={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("First possible day"), {
    target: { value: "2027-03-15" },
  });
  fireEvent.change(screen.getByLabelText("Day 1"), { target: { value: "1" } });
  fireEvent.change(screen.getByLabelText("Time 1"), {
    target: { value: "600" },
  });
}

const gridUrls = () =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.includes("availability-with-allocation"));

const saveButton = () =>
  screen.getByRole("button", { name: "Schedule 1 sessions" });

beforeEach(() => {
  fetchMock.mockReset();
  coHostClosed.current = false;
  fetchMock.mockImplementation(async (url: string) => gridAnswer(String(url)));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

it("re-plans an allocated draft while keeping one saved time", async () => {
  renderScheduler(true);
  await waitFor(() => expect(screen.getByText("Open")).toBeInTheDocument());
  expect(screen.queryByText("Booked")).toBeNull();
  expect(saveButton()).toBeEnabled();
  const [url] = gridUrls().slice(-1);
  expect(url).toContain("classId=class-1&replan=1");
  // Planning again is not a move, so the read does not ask for the 24-hour notice.
  expect(url).not.toContain("purpose=reschedule");

  fireEvent.click(saveButton());
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some(([target]) =>
        String(target).endsWith("/api/bookings/classes/class-1/allocate"),
      ),
    ).toBe(true),
  );
  const [, init] =
    fetchMock.mock.calls.find(([target]) =>
      String(target).endsWith("/allocate"),
    ) ?? [];
  expect(JSON.parse(init.body).slots).toEqual([SAVED]);
});

it("keeps another booking's time blocked on a first plan", async () => {
  renderScheduler(false);
  await waitFor(() => expect(screen.getByText("Booked")).toBeInTheDocument());
  expect(saveButton()).toBeDisabled();
  for (const url of gridUrls()) expect(url).not.toContain("replan");
});

it("blocks the save on a time a co-host has closed, and says whose hours", async () => {
  coHostClosed.current = true;
  renderScheduler(true);
  await waitFor(() =>
    expect(screen.getByText("Outside a co-host's hours")).toBeInTheDocument(),
  );
  expect(saveButton()).toBeDisabled();
  expect(
    screen.getByText(/^1 outside a co-host's hours — change/),
  ).toBeInTheDocument();
  expect(screen.queryByText(/clash with your calendar/)).toBeNull();
  // The read also asks for the co-hosts' closed time beyond the host's own hours.
  expect(gridUrls().at(-1)).toContain("coHostClosed=1");
});

it("reads the calendar again when the server refuses the save", async () => {
  renderScheduler(true);
  await waitFor(() => expect(screen.getByText("Open")).toBeInTheDocument());
  // The co-host closes the time while the form is open.
  coHostClosed.current = true;
  fetchMock.mockImplementation(async (url: string) =>
    String(url).includes("/allocate")
      ? { ok: false, json: async () => ({ error: "Pick another time." }) }
      : gridAnswer(String(url)),
  );
  fireEvent.click(saveButton());
  await waitFor(() =>
    expect(screen.getByText("Outside a co-host's hours")).toBeInTheDocument(),
  );
  expect(saveButton()).toBeDisabled();
});

it("someone acting for the host cannot save a time outside the host's hours; the host can", async () => {
  // Nothing published at that time: the grid has no cell for it.
  fetchMock.mockImplementation(async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    json: async () => ({ data: {} }),
  }));
  renderScheduler(false, true);
  await screen.findByText(/outside the expert's hours/);
  expect(saveButton()).toBeDisabled();
  expect(screen.queryByText(/You can still schedule them/)).toBeNull();
  cleanup();
  renderScheduler(false);
  await screen.findByText(/You can still schedule them/);
  expect(saveButton()).toBeEnabled();
});
