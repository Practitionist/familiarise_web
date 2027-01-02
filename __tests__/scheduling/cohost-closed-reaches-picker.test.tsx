/**
 * Time a co-host has closed beyond the host's own hours, from the grid route's answer to the click: with
 * "Place outside my hours" on, the host can pick their own closed time and never that one.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import { UnifiedCalendar } from "@/components/scheduling/UnifiedCalendar";
import { freezeDateAt } from "../fixtures/frozen-date";

const CLASS_ID = "0193b2c4-fe9e-747c-8bf2-c90a177ef274";
const at = (time: string) => `2030-06-12T${time}:00.000Z`;
const cell = (from: string, to: string) => ({
  slotId: `w-${from}`,
  availabilityWindowId: "w",
  startsAt: at(from),
  endsAt: at(to),
  bookingStatus: "available",
  type: "WEEKLY",
});

beforeEach(() => {
  toast.mockClear();
  window.sessionStorage.clear();
  freezeDateAt("2030-06-10T06:00:00.000Z");
  // Open 9 to 10 and 15 to 16. The route names a co-host's closed time as one run, with no window of its own.
  const data = {
    "2030-06-12": [
      cell("09:00", "09:30"),
      cell("09:30", "10:00"),
      cell("15:00", "15:30"),
      cell("15:30", "16:00"),
      {
        startsAt: at("12:00"),
        endsAt: at("13:00"),
        outsideCoHostHours: true,
        hostClosed: true,
      },
    ],
  };
  globalThis.fetch = vi.fn(async (url: string) => {
    const body = url.includes("availability-with-allocation")
      ? { data: url.includes("coHostClosed=1") ? data : {}, leadMs: 0 }
      : url.includes("/api/user/experts/")
        ? { data: { id: "expert-1", name: "Ada", timezone: "UTC" } }
        : { data: [] };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
    };
  }) as unknown as typeof fetch;
});

const button = (time: string) =>
  document.querySelector<HTMLElement>(`[data-slot-start="${at(time)}"]`);

it("leaves it alone and says why, and takes the host's own closed time", async () => {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <UnifiedCalendar
        expertId="expert-1"
        eventType="class"
        eventId={CLASS_ID}
        mode="allocate"
        sessionDurationInHours={1}
        sessionsPerWeek={1}
        totalSessions={4}
        viewerZone="UTC"
        outsideHoursAllowed
        focus={{ at: new Date(at("09:00")), precision: "session" }}
        allowedStart={new Date("2030-06-10T00:00:00.000Z")}
        allowedEnd={new Date("2030-07-31T00:00:00.000Z")}
      />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(button("09:00")).toHaveAttribute("data-slot-state", "available"),
  );
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Place outside my hours" }),
  );

  expect(button("12:00")).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(button("12:00") as HTMLElement);
  expect(button("12:00")).not.toHaveAttribute("data-slot-state", "selected");
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "Outside a co-host's hours" }),
  );

  expect(button("13:00")).not.toHaveAttribute("aria-disabled");
  fireEvent.click(button("13:00") as HTMLElement);
  expect(button("13:00")).toHaveAttribute("data-slot-state", "selected");
});
