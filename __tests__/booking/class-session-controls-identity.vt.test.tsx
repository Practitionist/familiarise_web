/**
 * The class session doors are called with the caller's identity header, so the
 * server's `expectUser` check sees who is acting. The host reaches the cancel
 * door from the session's own row action, through one confirm dialog.
 */
import { expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockFetchWithIdentity = vi.hoisted(() =>
  vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({}), { status: 200 }),
  ),
);
vi.mock("../../lib/auth/identity-header", () => ({
  fetchWithIdentity: (url: string, init?: RequestInit) =>
    mockFetchWithIdentity(url, init),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
/** What the make-up dialog last handed the picker. */
const mockPicker: { props: Record<string, unknown> | null } = vi.hoisted(
  () => ({ props: null }),
);
vi.mock("../../components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: (props: {
    onChange: (value: { startsAt: string; endsAt: string } | null) => void;
  }) => {
    mockPicker.props = props;
    return (
      <button
        type="button"
        onClick={() =>
          props.onChange({
            startsAt: "2099-12-10T06:00:00.000Z",
            endsAt: "2099-12-10T07:30:00.000Z",
          })
        }
      >
        pick make-up time
      </button>
    );
  },
}));

import {
  useClassSessionActions,
  type ClassSessionRow,
} from "../../components/appointments/detail/ClassSessionControls";

function Harness({ sessions }: Readonly<{ sessions: ClassSessionRow[] }>) {
  const actions = useClassSessionActions({
    appointmentId: "apt-1",
    classId: "class-1",
    expertProfileId: "profile-1",
    role: "consultant",
    liveSeats: 1,
    schedulingZone: "Asia/Kolkata",
    seatPriceFree: false,
    unitLabel: null,
    onChanged: vi.fn(),
    sessions,
  });
  return (
    <>
      {sessions.flatMap((s) =>
        actions.rowActions(s.id).map((a) => (
          <button key={a.key} type="button" onClick={a.onSelect}>
            {a.label}
          </button>
        )),
      )}
      {actions.notices}
      {actions.dialog}
    </>
  );
}

it("cancels a class session through the identity-carrying fetch", async () => {
  const startsAt = new Date(Date.now() + 3 * 86_400_000);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness
        sessions={[
          { id: "occ-1", ordinal: 1, startsAt, completionStatus: "SCHEDULED" },
        ]}
      />
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Cancel this session" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(
    Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Cancel this session",
    )!,
  );

  await waitFor(() =>
    expect(mockFetchWithIdentity).toHaveBeenCalledWith(
      "/api/appointments/apt-1/occurrences/occ-1/cancel",
      expect.objectContaining({ method: "POST" }),
    ),
  );
});

it("offers no row action on a past or cancelled session", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness
        sessions={[
          {
            id: "occ-past",
            ordinal: 1,
            startsAt: new Date(Date.now() - 86_400_000),
            completionStatus: "SCHEDULED",
          },
          {
            id: "occ-gone",
            ordinal: 2,
            startsAt: new Date(Date.now() + 86_400_000),
            completionStatus: "CANCELLED",
          },
        ]}
      />
    </QueryClientProvider>,
  );
  expect(
    screen.queryByRole("button", { name: "Cancel this session" }),
  ).toBeNull();
});

it("schedules a make-up at the picked instant, unchanged", async () => {
  mockFetchWithIdentity.mockClear();
  const cancelledAt = new Date(Date.now() - 86_400_000);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness
        sessions={[
          {
            id: "occ-1",
            ordinal: 1,
            startsAt: cancelledAt,
            endsAt: new Date(cancelledAt.getTime() + 90 * 60_000),
            completionStatus: "CANCELLED",
            hostCancelledAt: cancelledAt,
          },
        ]}
      />
    </QueryClientProvider>,
  );
  // The cancelled session's row opens the make-up dialog.
  fireEvent.click(screen.getByRole("button", { name: "Schedule make-up" }));
  fireEvent.click(screen.getByRole("button", { name: "pick make-up time" }));
  const scheduleButtons = screen.getAllByRole("button", {
    name: "Schedule make-up",
  });
  fireEvent.click(scheduleButtons[scheduleButtons.length - 1]);
  await waitFor(() =>
    expect(mockFetchWithIdentity).toHaveBeenCalledWith(
      "/api/appointments/apt-1/occurrences/occ-1/make-up",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ startsAt: "2099-12-10T06:00:00.000Z" }),
      }),
    ),
  );
});

it("tells the make-up picker which days the class already meets twice, in the class's zone", () => {
  const cancelledAt = new Date(Date.now() - 86_400_000);
  const live = (id: string, ordinal: number, iso: string) => ({
    id,
    ordinal,
    startsAt: new Date(iso),
    completionStatus: "SCHEDULED",
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness
        sessions={[
          {
            id: "occ-1",
            ordinal: 1,
            startsAt: cancelledAt,
            completionStatus: "CANCELLED",
            hostCancelledAt: cancelledAt,
          },
          // Both on 9 March 2099 in Kolkata; the third is the 10th there.
          live("occ-2", 2, "2099-03-09T04:30:00Z"),
          live("occ-3", 3, "2099-03-09T12:30:00Z"),
          live("occ-4", 4, "2099-03-09T20:00:00Z"),
        ]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Schedule make-up" }));
  expect(mockPicker.props?.fullDays).toEqual({
    zone: "Asia/Kolkata",
    days: new Set(["2099-03-09"]),
  });
});

it("bounds the make-up picker by the latest start, the server's rule, not by the session's end", () => {
  const cancelledAt = new Date("2099-11-01T12:00:00Z");
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness
        sessions={[
          {
            id: "occ-1",
            ordinal: 1,
            startsAt: cancelledAt,
            completionStatus: "CANCELLED",
            hostCancelledAt: cancelledAt,
          },
        ]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Schedule make-up" }));
  expect(mockPicker.props?.latestStart).toEqual(
    new Date("2099-11-15T12:00:00Z"),
  );
  expect(mockPicker.props?.allowedEnd).toBeUndefined();
});

it("names a confirmed void's make-up deadline 14 days from its confirmation, not from the void", () => {
  const voidedAt = new Date("2099-11-01T12:00:00Z");
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness
        sessions={[
          {
            id: "occ-1",
            ordinal: 1,
            startsAt: voidedAt,
            completionStatus: "VOIDED",
            voidedAt,
            outcome: "HOST_ABSENT",
            outcomeConfirmedAt: new Date("2099-11-21T12:00:00Z"),
          },
        ]}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Schedule make-up" }));
  // 21 Nov plus 14 days.
  expect(screen.getByText(/make up by .*5 Dec/)).toBeTruthy();
});
