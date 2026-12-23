/**
 * Every control that saves a class's times names the zone it shows them in, so
 * a refusal can name a time as the page does. The bodies are read back through
 * the allocate route's own schema.
 */
import { beforeEach, expect, it, vi } from "vitest";
import React, { useEffect } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/components/dashboard/ConfirmDialog", () => ({
  // Answers "outside your hours" with yes.
  ConfirmDialog: ({ onConfirm }: { onConfirm: () => void }) => (
    <button onClick={onConfirm}>Confirm</button>
  ),
}));
vi.mock("@/hooks/use-now-tick", () => ({
  useNowTick: () => new Date("2027-03-01T12:00:00.000Z"),
}));

import { ClassPatternScheduler } from "@/components/scheduling/ClassPatternScheduler";
import {
  useEventSlotAllocation,
  type UseEventSlotAllocationReturn,
} from "@/hooks/scheduling/useScheduling";
import { allocationRequestSchema } from "@/schemas/slotAllocation/validationSchemas";

const CLASS_ID = "0193b2c4-fe9e-747c-8bf2-c90a177ef274";
const ATOM = 30 * 60 * 1000;
const START = Date.UTC(2030, 5, 12, 4, 30);
const fetchMock = vi.fn();

/** The body the allocate route would act on, or undefined while none was sent. */
const sentBody = () => {
  const call = fetchMock.mock.calls.find(([url]) =>
    String(url).endsWith(`/api/bookings/classes/${CLASS_ID}/allocate`),
  );
  return call && allocationRequestSchema.parse(JSON.parse(call[1].body));
};

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async function (url: string) {
    return {
      ok: !String(url).endsWith("/allocate"),
      status: String(url).endsWith("/allocate") ? 409 : 200,
      headers: { get: () => null },
      json: async () => ({ data: {} }),
    };
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

let api: UseEventSlotAllocationReturn | null = null;
function Grid() {
  const value = useEventSlotAllocation({
    eventType: "class",
    eventId: CLASS_ID,
    consultantId: "consultant-1",
    sessionDurationInHours: 1,
    sessionsPerWeek: 1,
    startDate: new Date(Date.UTC(2030, 5, 10)),
    endDate: new Date(Date.UTC(2030, 5, 17)),
    maxTotalCalls: 1,
    displayZone: "Europe/Berlin",
  });
  useEffect(() => {
    api = value;
  });
  return null;
}

it.each(["manual", "auto"])("the grid's %s save", async (mode) => {
  render(<Grid />);
  act(() =>
    api?.setSelectedSlots(
      [0, 1].map((i) => ({
        startTime: new Date(START + i * ATOM),
        endTime: new Date(START + (i + 1) * ATOM),
        isAvailable: true,
        isBooked: false,
      })),
    ),
  );
  await act(async () => {
    await (mode === "auto" ? api?.autoAllocate([]) : api?.manualAllocate());
  });
  expect(sentBody()).toMatchObject({
    isAuto: mode === "auto",
    displayZone: "Europe/Berlin",
  });
});

it("the weekly pattern's save", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ClassPatternScheduler
        classId={CLASS_ID}
        consultantId="cp-1"
        zone="America/New_York"
        sessionMinutes={30}
        totalSessions={1}
        sessionsPerWeek={1}
        hasSessions={false}
        onSaved={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  await waitFor(() =>
    expect(sentBody()).toMatchObject({ displayZone: "America/New_York" }),
  );
});
