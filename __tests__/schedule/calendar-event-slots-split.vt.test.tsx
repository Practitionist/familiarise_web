// Fresh holds must not paint as "Being moved".
//
// The calendar used to split this event's slots on `isTentative` alone, so a
// fresh REQUEST_SUBMITTED hold (tentative + SCHEDULED — those times ARE the
// request) rendered amber "Being moved" exactly like a genuine reschedule
// release (tentative + RESCHEDULED). The list and dialog already gate on the
// release predicate; the grid did not, sending consultants hunting for a
// reschedule that never happened (preview E2E on #1682).
//
// Assertions are on the hook's slot buckets, deliberately: the bug was in
// classification, not in cell paint.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../lib/scheduling/allocationService", () => ({
  AllocationService: {
    fetchAvailabilitySlots: vi.fn(),
    fetchConsultantData: vi.fn(),
    fetchEventSlots: vi.fn(),
  },
}));

vi.mock("../../hooks/use-toast", () => {
  const toast = vi.fn();
  return { useToast: () => ({ toast }) };
});

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import {
  useCalendarData,
  type UseCalendarDataOptions,
} from "../../hooks/scheduling/useCalendarData";
import { AllocationService } from "../../lib/scheduling/allocationService";

const fetchAvailabilitySlots = AllocationService.fetchAvailabilitySlots as Mock;
const fetchConsultantData = AllocationService.fetchConsultantData as Mock;
const fetchEventSlots = AllocationService.fetchEventSlots as Mock;

let latest: ReturnType<typeof useCalendarData> | null = null;

function Probe({ options }: { options: UseCalendarDataOptions }) {
  latest = useCalendarData(options);
  return null;
}

let container: HTMLDivElement;
let root: Root;

const OPTIONS: UseCalendarDataOptions = {
  consultantId: "consultant-1",
  eventType: "consultation",
  eventId: "consult-1",
  view: "week",
  currentDate: new Date(2026, 2, 18, 12, 0, 0, 0),
  mode: "select",
};

function occurrence(
  startsAt: string,
  isTentative: boolean,
  completionStatus: string,
) {
  return {
    startsAt,
    endsAt: new Date(new Date(startsAt).getTime() + 30 * 60 * 1000),
    isTentative,
    completionStatus,
  };
}

beforeEach(() => {
  fetchAvailabilitySlots.mockResolvedValue({ weekly: [], custom: [] });
  fetchConsultantData.mockResolvedValue({ id: "consultant-1", name: "Ada" });
  fetchEventSlots.mockResolvedValue({
    data: [],
    weeklyConfirmedCallCounts: {},
  });
  vi.useFakeTimers({
    toNotFake: ["queueMicrotask", "setImmediate", "nextTick"],
  });

  latest = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("event slot buckets distinguish fresh holds from releases", () => {
  it("puts fresh tentative holds in eventSlots, not eventTentativeSlots", async () => {
    fetchEventSlots.mockResolvedValue({
      data: [
        {
          id: "apt-1",
          appointmentType: "CONSULTATION",
          consultation: { status: "APPROVED" },
          occurrences: [
            occurrence("2026-03-18T10:00:00.000Z", true, "SCHEDULED"),
            occurrence("2026-03-18T10:30:00.000Z", true, "SCHEDULED"),
          ],
        },
      ],
      weeklyConfirmedCallCounts: {},
    });

    await act(async () => {
      root.render(<Probe options={OPTIONS} />);
    });

    expect(latest?.eventSlots).toHaveLength(2);
    expect(latest?.eventTentativeSlots).toHaveLength(0);
  });

  it("keeps genuine reschedule releases in eventTentativeSlots", async () => {
    fetchEventSlots.mockResolvedValue({
      data: [
        {
          id: "apt-1",
          appointmentType: "CONSULTATION",
          consultation: { status: "APPROVED" },
          occurrences: [
            occurrence("2026-03-18T10:00:00.000Z", true, "RESCHEDULED"),
            occurrence("2026-03-18T10:30:00.000Z", true, "RESCHEDULED"),
          ],
        },
      ],
      weeklyConfirmedCallCounts: {},
    });

    await act(async () => {
      root.render(<Probe options={OPTIONS} />);
    });

    expect(latest?.eventSlots).toHaveLength(0);
    expect(latest?.eventTentativeSlots).toHaveLength(2);
  });

  it("keeps confirmed slots in eventSlots", async () => {
    fetchEventSlots.mockResolvedValue({
      data: [
        {
          id: "apt-1",
          appointmentType: "CONSULTATION",
          consultation: { status: "APPROVED" },
          occurrences: [
            occurrence("2026-03-18T10:00:00.000Z", false, "SCHEDULED"),
          ],
        },
      ],
      weeklyConfirmedCallCounts: {},
    });

    await act(async () => {
      root.render(<Probe options={OPTIONS} />);
    });

    expect(latest?.eventSlots).toHaveLength(1);
    expect(latest?.eventTentativeSlots).toHaveLength(0);
  });

  it("ignores soft-deleted occurrences when building eventSlots and eventTentativeSlots", async () => {
    fetchEventSlots.mockResolvedValue({
      data: [
        {
          id: "apt-1",
          appointmentType: "CONSULTATION",
          consultation: { status: "APPROVED" },
          occurrences: [
            {
              ...occurrence("2026-03-18T09:00:00.000Z", false, "RESCHEDULED"),
              deletedAt: "2026-03-17T12:00:00.000Z",
            },
            {
              ...occurrence("2026-03-18T09:30:00.000Z", true, "RESCHEDULED"),
              deletedAt: "2026-03-17T12:00:00.000Z",
            },
            occurrence("2026-03-18T10:00:00.000Z", false, "SCHEDULED"),
          ],
        },
      ],
      weeklyConfirmedCallCounts: {},
    });

    await act(async () => {
      root.render(<Probe options={OPTIONS} />);
    });

    expect(latest?.eventSlots).toHaveLength(1);
    expect(latest?.eventTentativeSlots).toHaveLength(0);
  });
});

describe("host-only cell flags", () => {
  const T = Date.UTC(2026, 2, 17, 10, 0);
  const ATOM = 30 * 60 * 1000;
  const slot = (startMs: number, extra: Record<string, unknown> = {}) => ({
    slotId: `slot-${startMs}`,
    startsAt: new Date(startMs).toISOString(),
    endsAt: new Date(startMs + ATOM).toISOString(),
    bookingStatus: "fully-booked",
    type: "CUSTOM",
    ...extra,
  });

  it("carries outsidePublishedHours and onHold onto the cell, and only where the route set them", async () => {
    fetchAvailabilitySlots.mockResolvedValue({
      weekly: [],
      custom: [
        slot(T, { outsidePublishedHours: true }),
        slot(T + ATOM),
        slot(T + 2 * ATOM, { onHold: true }),
      ],
    });
    await act(async () => {
      root.render(
        <Probe
          options={{
            ...OPTIONS,
            mode: "allocate",
            includeAppointmentDetails: true,
          }}
        />,
      );
    });

    const cells = latest?.serverCells;
    expect(cells?.get(T)).toMatchObject({
      outsidePublishedHours: true,
      onHold: false,
    });
    expect(cells?.get(T + ATOM)).toMatchObject({
      outsidePublishedHours: false,
      onHold: false,
    });
    expect(cells?.get(T + 2 * ATOM)).toMatchObject({
      outsidePublishedHours: false,
      onHold: true,
    });
  });
});
