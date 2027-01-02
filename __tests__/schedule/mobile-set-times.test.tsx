/**
 * Setting times on a phone: a webinar gets its one time, and a part-scheduled
 * class gets only the sessions still missing, with the saved ones kept.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
}));
vi.mock("@/components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("@/components/ui/use-toast", () => ({ toast: vi.fn() }));
vi.mock("@/components/scheduling/TimePicker", () => ({
  TimePicker: () => <p>desktop calendar</p>,
}));
vi.mock("@/components/scheduling/ClassPatternScheduler", () => ({
  ClassPatternScheduler: ({ ownHoursOnly }: { ownHoursOnly?: boolean }) => (
    <p>weekly pattern{ownHoursOnly && ", the expert's hours only"}</p>
  ),
}));

/** The picker hands back the next of these on each press. */
const picker = vi.hoisted(() => ({
  next: [] as string[],
  props: null as Record<string, unknown> | null,
}));
vi.mock("@/components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: (props: {
    sessionMinutes: number;
    onChange: (v: { startsAt: string; endsAt: string }) => void;
  }) => {
    picker.props = props;
    return (
      <button
        type="button"
        onClick={() => {
          const startsAt = picker.next.shift() ?? "";
          props.onChange({
            startsAt,
            endsAt: new Date(
              Date.parse(startsAt) + props.sessionMinutes * 60_000,
            ).toISOString(),
          });
        }}
      >
        pick
      </button>
    );
  },
}));

import { ManageTimingsClient } from "@/app/dashboard/expert/[expertId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient";

const EVENT_ID = "3c9d1f2a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
const APRIL = (day: number, hour = 10) =>
  new Date(Date.UTC(2031, 3, day, hour)).toISOString();
const fetchMock = vi.fn();
const answer = (ok: boolean, status: number, body: unknown) =>
  fetchMock.mockResolvedValue({ ok, status, json: async () => body });
const sent = (call = 0) => ({
  url: fetchMock.mock.calls[call][0] as string,
  body: JSON.parse(fetchMock.mock.calls[call][1].body) as {
    isAuto: boolean;
    slots: string[];
  },
});

beforeEach(() => {
  push.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  answer(true, 200, { data: [] });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false }),
  });
});

const show = (subject: Record<string, unknown>, actsForHost?: boolean) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ManageTimingsClient
        title="System design"
        backHref="/back"
        actsForHost={actsForHost}
        subject={
          { expertProfileId: "cp-1", eventId: EVENT_ID, ...subject } as never
        }
      />
    </QueryClientProvider>,
  );
const saved = (days: number[]) =>
  days.map((day) => ({
    id: `s-${day}`,
    startsAt: APRIL(day),
    endsAt: APRIL(day, 11),
    isTentative: false,
    completionStatus: "SCHEDULED",
  }));
const partClass = () =>
  show({
    eventType: "class",
    totalSessions: 4,
    sessionsPerWeek: 2,
    sessionDurationInHours: 1,
    schedulingTimezone: "Asia/Kolkata",
    slots: saved([1, 2]),
  });
const press = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));

it("gives a webinar its time, both half hours of it, and goes back", async () => {
  show({ eventType: "webinar", durationInHours: 1, slots: [] });
  expect(screen.queryByText("desktop calendar")).toBeNull();
  expect(screen.getByRole("button", { name: "Set times" })).toBeDisabled();
  picker.next = [APRIL(5)];
  press("pick");
  press("Set times");
  await waitFor(() => expect(push).toHaveBeenCalledWith("/back"));
  expect(sent().url).toBe(`/api/bookings/webinars/${EVENT_ID}/allocate`);
  expect(sent().body).toMatchObject({
    isAuto: false,
    slots: [APRIL(5), "2031-04-05T10:30:00.000Z"],
  });
});

it("adds only the missing sessions of a class, and keeps the scheduled ones out of the save", async () => {
  partClass();
  expect(screen.getByText("2 of 4 scheduled · 2 left")).toBeInTheDocument();
  expect(screen.queryByText("weekly pattern")).toBeNull();
  // The picker leaves out the saved sessions' own times.
  expect(picker.props?.staying).toEqual([
    { startMs: Date.parse(APRIL(1)), endMs: Date.parse(APRIL(1, 11)) },
    { startMs: Date.parse(APRIL(2)), endMs: Date.parse(APRIL(2, 11)) },
  ]);
  picker.next = [APRIL(8), APRIL(9)];
  press("pick");
  expect(screen.getByRole("button", { name: "Set 1 of 2" })).toBeEnabled();
  press("pick");
  // Two are missing and two are picked, so there is nothing more to pick.
  expect(screen.queryByRole("button", { name: "pick" })).toBeNull();
  press("Set times");
  await waitFor(() => expect(push).toHaveBeenCalledWith("/back"));
  expect(sent().body.slots).toEqual([
    APRIL(8),
    "2031-04-08T10:30:00.000Z",
    APRIL(9),
    "2031-04-09T10:30:00.000Z",
  ]);
});

it("names the class's first and last day, the picks included", () => {
  partClass();
  expect(
    screen.getByText("First session Tue, 1 Apr · last session Wed, 2 Apr"),
  ).toBeVisible();
  picker.next = [APRIL(8)];
  press("pick");
  expect(
    screen.getByText("First session Tue, 1 Apr · last session Tue, 8 Apr"),
  ).toBeVisible();
});

it("a full day is not offered once the picks fill it", () => {
  partClass();
  picker.next = [APRIL(1, 14)];
  press("pick");
  const full = picker.props?.fullDays as { zone: string; days: Set<string> };
  expect([...full.days]).toEqual(["2031-04-01"]);
  expect(full.zone).toBe("Asia/Kolkata");
});

it("a time someone took leaves the list and the reason shows; the others stay", async () => {
  partClass();
  picker.next = [APRIL(8), APRIL(9)];
  press("pick");
  press("pick");
  answer(false, 409, {
    error: "8 April, 3:30 pm was just taken.",
    errorCode: "TIMES_TAKEN",
    takenSlotStarts: [APRIL(8)],
  });
  press("Set times");
  expect(await screen.findByRole("alert")).toHaveTextContent("just taken");
  expect(push).not.toHaveBeenCalled();
  expect(screen.getAllByRole("button", { name: /^Remove/ })).toHaveLength(1);
});

it("still plans the whole class again from a weekly pattern when asked", () => {
  partClass();
  press("Plan the whole class again");
  expect(screen.getByText("weekly pattern")).toBeInTheDocument();
});

it("an organisation acting for the expert gets the same picker on a wide screen, and a pattern kept to the expert's hours", () => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: true }),
  });
  show(
    {
      eventType: "class",
      totalSessions: 4,
      sessionsPerWeek: 2,
      sessionDurationInHours: 1,
      slots: saved([1, 2]),
    },
    true,
  );
  // The week grid reads the expert's own calendar, which an organisation cannot.
  expect(screen.queryByText("desktop calendar")).toBeNull();
  expect(screen.getByRole("button", { name: "pick" })).toBeInTheDocument();
  press("Plan the whole class again");
  expect(
    screen.getByText("weekly pattern, the expert's hours only"),
  ).toBeInTheDocument();
});

it("holds the picks still while they are being saved, and frees them when the save fails", async () => {
  partClass();
  let fail: (reason: Error) => void = () => undefined;
  fetchMock.mockImplementation(
    () => new Promise((_resolve, reject) => (fail = reject)),
  );
  picker.next = [APRIL(8), APRIL(9)];
  press("pick");
  press("Set 1 of 2");
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(screen.getByRole("button", { name: "pick" })).toBeDisabled();
  expect(screen.getByRole("button", { name: /^Remove/ })).toBeDisabled();

  fail(new Error("Failed to fetch"));
  expect(await screen.findByRole("alert")).toBeVisible();
  press("pick");
  expect(screen.getAllByRole("button", { name: /^Remove/ })).toHaveLength(2);
});
