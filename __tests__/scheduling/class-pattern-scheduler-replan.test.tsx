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

import {
  ClassPatternScheduler,
  type ClassPatternSchedulerProps,
} from "@/components/scheduling/ClassPatternScheduler";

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
        "2027-03-22": [
          {
            startsAt: "2027-03-22T10:00:00.000Z",
            endsAt: "2027-03-22T10:30:00.000Z",
            bookingStatus: "available",
          },
        ],
      },
    }),
  };
}

function renderScheduler(
  hasSessions: boolean,
  ownHoursOnly?: boolean,
  extra: Partial<ClassPatternSchedulerProps> = {},
) {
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
        {...extra}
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

it("plans only what the sessions already given or starting within a day leave, and names the class's first and last day", async () => {
  renderScheduler(true, false, {
    totalSessions: 4,
    keptStarts: ["2027-02-22T10:00:00.000Z", "2027-03-01T20:00:00.000Z"],
  });

  expect(
    await screen.findByText(
      "2 sessions of this class stay: they have been given or start within 24 hours. This plans the other 2.",
    ),
  ).toBeVisible();
  expect(screen.getByText("2 of 2 sessions")).toBeVisible();
  // Mondays 15 and 22 March are new; 22 February was the first one given.
  expect(
    screen.getByText("First session Mon, 22 Feb · last session Mon, 22 Mar"),
  ).toBeVisible();

  // Both times are read and inside the hours, so Save asks nothing.
  await waitFor(() => expect(screen.getAllByText("Open")).toHaveLength(2));
  fireEvent.click(screen.getByRole("button", { name: "Schedule 2 sessions" }));
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/allocate")),
    ).toBe(true),
  );
  const [, init] =
    fetchMock.mock.calls.find(([url]) => String(url).endsWith("/allocate")) ??
    [];
  expect(JSON.parse(init.body).slots).toEqual([
    SAVED,
    "2027-03-22T10:00:00.000Z",
  ]);
});

it("names a time the expert has already proposed to a learner", async () => {
  fetchMock.mockImplementation(async (url: string) => {
    const answer = gridAnswer(String(url));
    return {
      ...answer,
      json: async () => ({
        ...(await answer.json()),
        proposals: [
          {
            startsAt: SAVED,
            endsAt: "2027-03-15T11:00:00.000Z",
            title: "Career chat",
            with: "Charlotte Reed",
          },
        ],
      }),
    };
  });
  renderScheduler(true);
  expect(
    await screen.findByText("Open · Proposed to Charlotte Reed"),
  ).toBeVisible();
  expect(saveButton()).toBeEnabled();
  expect(gridUrls().at(-1)).toContain("proposals=1");
});
