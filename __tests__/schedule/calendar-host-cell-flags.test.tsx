// The calendar hook carries the route's host-only cell flags into the cells
// the grid resolves, and leaves them off a cell the route did not flag.

jest.mock("../../lib/scheduling/allocationService", () => ({
  AllocationService: {
    fetchAvailabilitySlots: jest.fn(),
    fetchConsultantData: jest.fn(),
    fetchEventSlots: jest.fn(),
  },
}));

jest.mock("../../hooks/use-toast", () => {
  const toast = jest.fn();
  return { useToast: () => ({ toast }) };
});

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import {
  useCalendarData,
  type UseCalendarDataOptions,
  type UseCalendarDataReturn,
} from "../../hooks/scheduling/useCalendarData";
import { AllocationService } from "../../lib/scheduling/allocationService";

const fetchAvailabilitySlots =
  AllocationService.fetchAvailabilitySlots as jest.Mock;
const fetchConsultantData = AllocationService.fetchConsultantData as jest.Mock;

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

let latest: UseCalendarDataReturn | null = null;
function Probe({ options }: { options: UseCalendarDataOptions }) {
  latest = useCalendarData(options);
  return null;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  latest = null;
  fetchConsultantData.mockResolvedValue({ id: "consultant-1", name: "Ada" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("host-only cell flags", () => {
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
            consultantId: "consultant-1",
            view: "week",
            currentDate: new Date(2026, 2, 17, 12),
            mode: "allocate",
            includeAppointmentDetails: true,
          }}
        />,
      );
    });

    const cells = (latest as UseCalendarDataReturn | null)?.serverCells;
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
