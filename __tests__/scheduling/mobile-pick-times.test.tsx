/**
 * An expert sets the times of a 1:1 or a mentorship by hand on a phone: the day list
 * learners have, and the save the week grid sends for the same picks, read by the
 * route's own schema.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/use-toast", () => ({
  toast,
  useToast: () => ({ toast }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/hooks/use-now-tick", () => ({
  useNowTick: () => new Date("2026-11-02T06:00:00.000Z"),
}));

import { TimePicker } from "@/components/scheduling/TimePicker";
import {
  allocatePolicy,
  type TimePickerSubject,
} from "@/components/scheduling/time-picker-policy";
import type { MentorshipEntitlement } from "@/lib/booking/entitlement";
import { allocationRequestSchema } from "@/schemas/slotAllocation/validationSchemas";

const HALF_HOUR = 30 * 60_000;
const EVENT_ID = "0190f1c2-7a3b-7c11-8a5e-1f2e3d4c5b6a";
const fetchMock = vi.fn();
const onSubmit = vi.fn();
const onConflict = vi.fn();
let answer: { status: number; body: unknown };

const atoms = (fromIso: string, count: number, extra: object = {}) =>
  Array.from({ length: count }, (_, i) => {
    const at = Date.parse(fromIso) + i * HALF_HOUR;
    return {
      startsAt: new Date(at).toISOString(),
      endsAt: new Date(at + HALF_HOUR).toISOString(),
      bookingStatus: "available",
      ...extra,
    };
  });

const entitlement = (
  change: Partial<MentorshipEntitlement> = {},
): MentorshipEntitlement => ({
  total: 6,
  completed: 0,
  scheduled: 0,
  rescheduling: 0,
  held: 0,
  remaining: 6,
  planEndsAt: new Date("2026-11-22T00:00:00.000Z"),
  cycle: {
    ordinal: 0,
    count: 3,
    nextBatch: 2,
    windowStart: new Date("2026-11-01T00:00:00.000Z"),
    windowEnd: new Date("2026-11-08T00:00:00.000Z"),
  } as MentorshipEntitlement["cycle"],
  ...change,
});

const MENTORSHIP: TimePickerSubject = {
  expertProfileId: "cp-1",
  eventType: "mentorship",
  eventId: EVENT_ID,
  sessionDurationInHours: 1,
  sessionsPerWeek: 2,
  totalSessions: 6,
  schedulingTimezone: "UTC",
  allowedStart: new Date("2026-11-01T00:00:00.000Z"),
  allowedEnd: new Date("2026-11-08T00:00:00.000Z"),
  entitlement: entitlement(),
  slots: [],
  hasReleasedSlots: false,
};

async function show(subject: TimePickerSubject) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TimePicker
        policy={allocatePolicy(
          { onSubmit, onConflict },
          { settled: true, replacing: subject.hasReleasedSlots === true },
        )}
        subject={subject}
        viewerZone="UTC"
      />
    </QueryClientProvider>,
  );
  await screen.findByRole("radiogroup", { name: "Day" });
}
const day = (name: RegExp) =>
  fireEvent.click(screen.getByRole("radio", { name }));
const press = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));
async function saved() {
  const call = () =>
    fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
  await waitFor(() => expect(call()).toBeDefined());
  const [url, init] = call() as [string, { body: string }];
  return {
    url,
    body: allocationRequestSchema.parse(JSON.parse(init.body)),
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  onSubmit.mockReset();
  onConflict.mockReset();
  toast.mockReset();
  answer = { status: 200, body: { data: [] } };
  fetchMock.mockImplementation(
    async (_url: string, init?: { method?: string }) => {
      const grid = {
        data: {
          "2026-11-03": atoms("2026-11-03T09:00:00.000Z", 4),
          "2026-11-05": [
            ...atoms("2026-11-05T09:00:00.000Z", 2),
            ...atoms("2026-11-05T12:00:00.000Z", 2, {
              bookingStatus: "fully-booked",
            }),
          ],
        },
      };
      const { status, body } =
        init?.method === "PATCH" ? answer : { status: 200, body: grid };
      return {
        status,
        ok: status < 400,
        headers: { get: () => null },
        json: async () => body,
      };
    },
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  });
});

it("a mentorship's open week: one time a day, saved as the grid saves them", async () => {
  await show(MENTORSHIP);
  // Auto-schedule stays the other way to do it.
  expect(
    screen.getByRole("button", { name: "Auto-schedule 2 sessions" }),
  ).toBeEnabled();
  expect(screen.getByRole("button", { name: "Save times" })).toBeDisabled();

  day(/^Tue, 3 Nov/);
  press(/^9:00 am – 10:00 am/);
  day(/^Thu, 5 Nov/);
  press(/^9:00 am – 10:00 am/);
  press("Save times");

  const { url, body } = await saved();
  expect(url).toBe(`/api/bookings/mentorships/${EVENT_ID}/allocate`);
  expect(body).toMatchObject({
    isAuto: false,
    initialAllocation: true,
    slots: [
      "2026-11-03T09:00:00.000Z",
      "2026-11-03T09:30:00.000Z",
      "2026-11-05T09:00:00.000Z",
      "2026-11-05T09:30:00.000Z",
    ],
  });
  expect(body.allowPartial).toBe(false);
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
});

it("part of the week is saved as a part, and says what waits", async () => {
  await show(MENTORSHIP);
  day(/^Tue, 3 Nov/);
  press(/^9:00 am – 10:00 am/);
  expect(
    screen.getByText(/^The other 1 session can get a time later\./),
  ).toBeVisible();
  press("Save 1 of 2");
  expect((await saved()).body).toMatchObject({ allowPartial: true });
});

it("a 1:1 may take the time it was asked for, which its own hold covers", async () => {
  await show({
    ...MENTORSHIP,
    eventType: "consultation",
    entitlement: undefined,
    allowedStart: undefined,
    allowedEnd: undefined,
    sessionDurationInHours: undefined,
    durationInHours: 1,
    slots: [
      {
        id: "occ-1",
        startsAt: "2026-11-05T12:00:00.000Z",
        endsAt: "2026-11-05T13:00:00.000Z",
        isTentative: true,
        completionStatus: "SCHEDULED",
      },
    ],
  });
  day(/^Thu, 5 Nov/);
  press(/^12:00 pm – 1:00 pm/);
  press("Save times");
  expect((await saved()).body.slots).toEqual([
    "2026-11-05T12:00:00.000Z",
    "2026-11-05T12:30:00.000Z",
  ]);
});

it("sessions being moved get new times all together, under the stale-page guard", async () => {
  const moving = (id: string, startsAt: string) => ({
    id,
    startsAt,
    endsAt: new Date(Date.parse(startsAt) + 2 * HALF_HOUR).toISOString(),
    isTentative: true,
    completionStatus: "RESCHEDULED",
  });
  await show({
    ...MENTORSHIP,
    hasReleasedSlots: true,
    entitlement: entitlement({ rescheduling: 2 }),
    slots: [
      moving("occ-1", "2026-11-05T12:00:00.000Z"),
      moving("occ-2", "2026-11-06T12:00:00.000Z"),
    ],
  });
  day(/^Tue, 3 Nov/);
  press(/^9:00 am – 10:00 am/);
  expect(screen.getByRole("button", { name: "Save 1 of 2" })).toBeDisabled();
  day(/^Thu, 5 Nov/);
  press(/^9:00 am – 10:00 am/);
  press("Save times");
  const { body } = await saved();
  expect(body).toMatchObject({
    initialAllocation: false,
    expectedTentativeSlotCount: 2,
  });
  expect(body.allowPartial).toBe(false);
});

it("a time someone else took leaves the picks, the other stays, and the server's words show", async () => {
  await show(MENTORSHIP);
  day(/^Tue, 3 Nov/);
  press(/^9:00 am – 10:00 am/);
  day(/^Thu, 5 Nov/);
  press(/^9:00 am – 10:00 am/);
  answer = {
    status: 409,
    body: {
      error: "One of these times was just booked.",
      errorCode: "TIMES_TAKEN",
      takenSlotStarts: ["2026-11-05T09:00:00.000Z"],
    },
  };
  press("Save times");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "One of these times was just booked.",
  );
  expect(screen.getByText("1 of 2 times picked")).toBeVisible();
  expect(onSubmit).not.toHaveBeenCalled();
});

it("says which zone the times are in, and holds the picks still while they are saved", async () => {
  await show(MENTORSHIP);
  expect(screen.getByTestId("zone-switch")).toHaveTextContent(
    "Times shown in UTC",
  );
  day(/^Tue, 3 Nov/);
  press(/^9:00 am – 10:00 am/);
  let settle: () => void = () => undefined;
  const first = fetchMock.getMockImplementation();
  fetchMock.mockImplementation(async (url, init) => {
    if (init?.method === "PATCH") {
      await new Promise<void>((resolve) => (settle = resolve));
    }
    return first?.(url, init);
  });
  press("Save 1 of 2");
  await saved();
  expect(screen.getByRole("radio", { name: /^Thu, 5 Nov/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: /^Auto-schedule/ })).toBeDisabled();
  settle();
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
});
